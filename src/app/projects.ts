/** Local project catalog, shared worker environment and cross-project scheduling. */
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, realpath, rename } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lockSync } from 'proper-lockfile'
import { z } from 'zod'
import { resolveDeployment, workerProbe, type Machine } from '../deployment.ts'
import { applyEnvironment, localVariables, sameDirectory, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import { ProjectError, registerHttp } from './http.ts'
import { Runtime } from './runtime.ts'
import { executorLoad } from './views/tickets.ts'

const input = z.object({
  name: z.string().trim().min(1).max(80),
  path: z.string().trim().max(4096).refine(isAbsolute),
  ref: z.string().trim().min(1).max(255).default('HEAD'),
})
interface Project extends z.output<typeof input> { id: string }
interface Entry extends Project { runtime: Runtime }
export interface ProjectContext {
  id: string
  name: string
  manager: Projects
  prepared: Promise<void>
  changed(): void
  canLaunch(): boolean
  reserve(launch: boolean): boolean
}

/** Owns the only HTTP listener and process environment for all local runtimes in a profile. */
export class Projects {
  readonly stateDir: string
  readonly ready: Promise<void>
  private readonly release: () => void
  private readonly db: DatabaseSync
  private readonly lifetime = new AbortController()
  private readonly entries = new Map<string, Entry>()
  private readonly published = new Set<string>()
  private restore?: () => void
  private unregister?: () => void
  private changes = Promise.resolve()
  private writes = Promise.resolve()
  private stopping?: Promise<void>
  private enabled = false
  private last?: string
  private limit = 3

  constructor(private readonly ctx: Context, private readonly machine: Machine, private readonly restart: () => void) {
    const root = this.stateDir = machine.stateDir
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (existsSync(join(root, 'orchestrator.sqlite'))) throw new Error('Choose a separate stateDir for multi-project mode')
    this.release = lockSync(root, { stale: 30_000, onCompromised: error => {
      ctx.logger.error('Lost project catalog lock: %s', String(error))
      void this.stop()
    } })
    try { this.db = new DatabaseSync(join(root, 'projects.sqlite')) }
    catch (error) { this.release(); throw error }
    this.ready = this.initialize()
  }

  private async initialize(): Promise<void> {
    this.db.exec(`CREATE TABLE IF NOT EXISTS project(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, ref TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scheduler(id INTEGER PRIMARY KEY CHECK(id=1), workers INTEGER NOT NULL);
      INSERT OR IGNORE INTO scheduler VALUES(1,3)`)
    this.limit = Number(this.db.prepare('SELECT workers FROM scheduler').get()!.workers)
    const root = this.stateDir
    const path = withoutDirectory(process.env.PATH ?? '', workerBin(root))
    this.restore = applyEnvironment(localVariables(root), root, path)
    if (!this.db.prepare("SELECT id FROM project WHERE id='default'").get()) {
      const directory = join(root, 'Default')
      if (existsSync(directory)) throw new Error('Default already exists. Choose an unused multi-project stateDir.')
      const temporary = await mkdtemp(join(root, '.initializing-'))
      const probe = workerProbe(this.ctx.subprocess, root, temporary, this.lifetime.signal)
      await probe(['git', 'init', '-q', '--initial-branch=main'])
      await probe(['git', '-c', 'user.name=SuperAgent', '-c', 'user.email=agent@localhost', 'commit', '--allow-empty', '-qm', 'Initialize Default'])
      await rename(temporary, directory)
      this.save({ id: 'default', name: 'Default', path: directory, ref: 'HEAD' })
    }
    // Construct all stores before writing the shared shims or dispatching any restored work.
    const prepared = this.refreshEnvironment()
    const rows = this.db.prepare('SELECT * FROM project ORDER BY rowid').all() as unknown as Project[]
    for (const project of rows) this.mount(project, prepared)
    await Promise.all([...this.entries.values()].map(entry => entry.runtime.ready))
    if (this.lifetime.signal.aborted) return
    for (const id of this.entries.keys()) this.published.add(id)
    this.unregister = registerHttp(this.ctx, this.runtime('default')!.httpHost())
    this.enabled = true
    this.wake()
  }

  private save({ id, name, path, ref }: Project): void {
    this.db.prepare('INSERT INTO project VALUES(?,?,?,?)').run(id, name, path, ref)
  }
  private mount(project: Project, prepared: Promise<void>): Runtime {
    const { id, name, path, ref } = project
    const runtime = new Runtime(this.ctx, { ...this.machine, stateDir: join(this.stateDir, 'projects', id),
      localRepository: path, localRef: ref }, this.restart, {
      id, name, manager: this, prepared, changed: () => this.wake(), canLaunch: () => this.canLaunch(id), reserve: launch => this.reserve(id, launch),
    })
    this.entries.set(id, { ...project, runtime })
    return runtime
  }
  get templateDatabase(): DatabaseSync { return this.db }
  runtime(id: string): Runtime | undefined { return this.published.has(id) ? this.entries.get(id)?.runtime : undefined }

  /** Serialize registrations across browser tabs, including path canonicalization and duplicate checks. */
  add(value: unknown): Promise<{ id: string }> {
    const pending = this.changes.then(async () => {
      if (!this.enabled) throw new ProjectError('Project manager is stopping')
      const parsed = input.parse(value)
      const path = await realpath(parsed.path).catch(() => { throw new ProjectError('Repository directory is unavailable') })
      for (const entry of this.entries.values()) {
        if (entry.name.toLowerCase() === parsed.name.toLowerCase() || sameDirectory(entry.path, path))
          throw new ProjectError('Project name or repository is already registered')
      }
      await resolveDeployment({ ...this.machine, localRepository: path, localRef: parsed.ref }, undefined,
        workerProbe(this.ctx.subprocess, this.stateDir, this.stateDir, this.lifetime.signal))
      const id = randomUUID()
      const project = { ...parsed, id, path }
      const runtime = this.mount(project, this.refreshEnvironment())
      try {
        await runtime.ready
        if (!runtime.configured()) throw new ProjectError(runtime.setupProblem?.detail ?? 'Project setup failed')
        this.save(project)
        this.published.add(id)
        return { id }
      } catch (error) {
        this.entries.delete(id)
        await runtime.stop()
        throw error
      }
    })
    this.changes = pending.then(() => {}, () => {})
    return pending
  }

  /** DSH workers inherit one PATH. Never remove a block that another project still requires. */
  refreshEnvironment(): Promise<void> {
    const pending = this.writes.then(() => writeEnvironment({ stateDir: this.stateDir, repository: '' },
      [...this.entries.values()].flatMap(entry => entry.runtime.store.settings().executor.blockedCommands)))
    this.writes = pending.catch(() => {})
    return pending
  }
  view(current: string) {
    const items = [...this.published].map(id => {
      const { name, path, ref, runtime } = this.entries.get(id)!
      const { paused, executor } = runtime.store.settings()
      const occupied = runtime.executor.occupied()
      return { id, name, path, ref, paused, configured: runtime.configured(), limit: executor.maxWorkers,
        ...executorLoad(runtime.store, occupied.size, occupied) }
    })
    return { current, limit: this.limit, items, running: items.reduce((n, item) => n + item.running, 0),
      queued: items.reduce((n, item) => n + item.queued, 0) }
  }
  setLimit(value: unknown) {
    const { limit } = z.object({ limit: z.number().int().min(1).max(64) }).parse(value)
    this.db.prepare('UPDATE scheduler SET workers=? WHERE id=1').run(limit)
    this.limit = limit
    this.wake()
    return { limit }
  }
  private wake(): void { for (const entry of this.entries.values()) entry.runtime.effects.kick() }
  private available(): boolean {
    if (!this.enabled) return false
    let used = 0
    for (const { runtime } of this.entries.values()) {
      used += runtime.executor.occupied().size
      if (used >= this.limit) return false
    }
    return true
  }
  /** Round robin across runnable projects. Each project's existing durable queue preserves launch order. */
  private canLaunch(id: string): boolean {
    if (!this.available()) return false
    const ids = [...this.published]
    const start = this.last ? ids.indexOf(this.last) + 1 : 0
    for (let i = 0; i < ids.length; i++) {
      const next = ids[(start + i) % ids.length]!
      const runtime = this.runtime(next)!
      const settings = runtime.store.settings()
      if (runtime.configured() && !settings.paused && runtime.executor.occupied().size < settings.executor.maxWorkers
        && runtime.effects.waitingLaunch()) return next === id
    }
    return false
  }
  /** WorkerSlots records the reservation synchronously before the next launch or wake can run. */
  private reserve(id: string, launch: boolean): boolean {
    if (!this.available() || !this.published.has(id)) return false
    if (launch) {
      this.last = id
      this.wake()
    }
    return true
  }

  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.enabled = false
    this.lifetime.abort()
    this.unregister?.()
    try {
      await Promise.allSettled([this.ready, this.changes, this.writes])
      await Promise.allSettled([...this.entries.values()].map(({ runtime }) => runtime.ready))
      const results = await Promise.allSettled([...this.entries.values()].map(({ runtime }) => runtime.stop()))
      for (const result of results) if (result.status === 'rejected') this.ctx.logger.warn('Project shutdown failed: %s', String(result.reason))
    } finally {
      this.restore?.()
      try { this.db.close() } finally { this.release() }
    }
  }
}
