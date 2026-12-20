/** Project catalog, shared worker environment and cross-project scheduling. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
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
import { GitlabAccounts } from './gitlab-accounts.ts'
import { gitlabTarget, gitlabOrigin, type GitlabProject } from './gitlab-client.ts'
import { JiraAccounts } from './jira-accounts.ts'
import { jiraTarget, type JiraProject } from './jira-client.ts'
import { IssueSyncScheduler } from './github-sync.ts'
import { GithubAccounts, githubOrigin, githubTarget, verifyOrigin, type GithubProject } from './github-accounts.ts'
import { Runtime } from './runtime.ts'
import { executorLoad } from './views/tickets.ts'

const input = z.strictObject({
  github: githubTarget.optional(), jira: jiraTarget.optional(), gitlab: gitlabTarget.optional(),
  name: z.string().trim().min(1).max(80),
  path: z.string().trim().max(4096).refine(isAbsolute),
  ref: z.string().trim().min(1).max(255).default('HEAD'),
})
interface Project extends Omit<z.output<typeof input>, 'github' | 'jira' | 'gitlab'> { id: string; github?: GithubProject; jira?: JiraProject; gitlab?: GitlabProject }
interface Entry extends Project { runtime: Runtime; dispose(): Promise<void> }
export interface ProjectContext {
  id: string
  name: string
  manager: Projects
  github?: GithubProject
  jira?: JiraProject
  gitlab?: GitlabProject
  prepared: Promise<void>
  changed(): void
  canLaunch(): boolean
  reserve(launch: boolean): boolean
}

/** Owns the only HTTP listener and process environment for all project runtimes in a profile. */
export class Projects {
  readonly stateDir: string
  readonly ready: Promise<void>
  private readonly release: () => void
  private readonly db: DatabaseSync
  readonly accounts: GithubAccounts
  readonly gitlab: GitlabAccounts
  readonly jira: JiraAccounts
  readonly issueSync = new IssueSyncScheduler()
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
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS project(id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, ref TEXT NOT NULL)')
      this.db.exec('CREATE TABLE IF NOT EXISTS archived_project(project TEXT PRIMARY KEY REFERENCES project(id))')
      this.gitlab = new GitlabAccounts(this.db, root, this.lifetime.signal, (id, refresh) => {
        for (const entry of this.entries.values()) {
          const remote = entry.runtime.issues?.remote
          if (entry.gitlab?.accountId !== id || !remote) continue
          remote.revoke()
          if (refresh && !entry.runtime.sourceChangePending) remote.request({ kind: 'refresh' })
        }
      })
      this.jira = new JiraAccounts(this.db, root, this.lifetime.signal)
      this.accounts = new GithubAccounts(this.db, root, this.lifetime.signal)
    } catch (error) { this.db.close(); this.release(); throw error }
    this.ready = this.initialize()
  }

  private async initialize(): Promise<void> {
    this.db.exec(`CREATE TABLE IF NOT EXISTS scheduler(id INTEGER PRIMARY KEY CHECK(id=1), workers INTEGER NOT NULL);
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
    const rows = this.db.prepare('SELECT * FROM project WHERE id NOT IN (SELECT project FROM archived_project) ORDER BY rowid').all() as unknown as Project[]
    for (const project of rows) this.mount({ ...project, github: this.accounts.load(project.id), jira: this.jira.load(project.id), gitlab: this.gitlab.load(project.id) }, prepared)
    await Promise.all([...this.entries.values()].map(entry => entry.runtime.ready))
    if (this.lifetime.signal.aborted) return
    for (const id of this.entries.keys()) this.published.add(id)
    this.unregister = registerHttp(this.ctx, this.runtime('default')!.httpHost())
    this.enabled = true
    for (const entry of this.entries.values()) entry.runtime.startGithub()
    this.wake()
  }

  private save({ id, name, path, ref, github, jira, gitlab }: Project): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`INSERT INTO project VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE
        SET name=excluded.name, ref=excluded.ref`).run(id, name, path, ref)
      this.db.prepare('DELETE FROM archived_project WHERE project=?').run(id)
      this.accounts.save(id, github)
      this.jira.save(id, jira)
      this.gitlab.save(id, gitlab)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private mount(project: Project, prepared: Promise<void>): Runtime {
    const { id, name, path, ref } = project
    // Dynamic projects own a Cordis scope so their services and listeners can be registered again after removal.
    const scope = id === 'default' ? undefined : this.ctx.plugin(() => {})
    try {
      const runtime = new Runtime(scope?.ctx ?? this.ctx, { ...this.machine,
        stateDir: join(this.stateDir, project.gitlab ? 'gitlab-projects' : project.jira ? 'jira-projects' : project.github ? 'github-projects' : 'projects', id),
        localRepository: path, localRef: ref }, this.restart, {
        id, name, manager: this, github: project.github, jira: project.jira, gitlab: project.gitlab, prepared, changed: () => this.wake(),
        canLaunch: () => this.canLaunch(id), reserve: launch => this.reserve(id, launch),
      })
      const dispose = async () => {
        try { await runtime.stop() } finally { await scope?.dispose() }
      }
      this.entries.set(id, { ...project, runtime, dispose })
      return runtime
    } catch (error) {
      void scope?.dispose()
      throw error
    }
  }
  get templateDatabase(): DatabaseSync { return this.db }
  runtime(id: string): Runtime | undefined { return this.published.has(id) ? this.entries.get(id)?.runtime : undefined }

  /** One queue guards changes to accounts, bindings and project registrations across browser tabs. */
  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.changes.then(() => {
      if (!this.enabled) throw new ProjectError('Project manager is stopping')
      return action()
    })
    this.changes = pending.then(() => {}, () => {})
    return pending
  }
  /** Inspect a local checkout without starting a project or contacting GitHub. */
  private async checkout(raw: unknown) {
    const { path } = input.pick({ path: true }).parse(raw)
    const probe = workerProbe(this.ctx.subprocess, this.stateDir, this.stateDir, this.lifetime.signal)
    const root = await realpath(path).catch(() => '')
    const top = root && await probe(['git', '-C', root, 'rev-parse', '--show-toplevel']).catch(() => '')
    if (!top || !sameDirectory(top.trim(), root)) throw new ProjectError('Select the root directory of a local Git repository')
    return { root, probe }
  }
  async detect(raw: unknown) {
    const { root, probe } = await this.checkout(raw)
    return { repository: await githubOrigin(probe, root) }
  }
  async detectGitlab(raw: unknown) {
    const { root, probe } = await this.checkout(raw)
    const remote = await probe(['git', '-C', root, 'remote', 'get-url', 'origin']).catch(() => '')
    return { matches: this.gitlab.list().flatMap(account => {
      const path = gitlabOrigin(remote.trim(), account.site)
      return path ? [{ accountId: account.id, path }] : []
    }) }
  }
  changeGitlab(raw: unknown) {
    return this.serialize(() => this.gitlab.change(raw, id => [...this.entries.values()].some(e => e.gitlab?.accountId === id)))
  }
  changeAccount(raw: unknown) {
    return this.serialize(async () => {
      const remove = z.object({ kind: z.literal('remove'), id: z.string() }).safeParse(raw)
      if (remove.success && [...this.entries.values()].some(e => e.github?.accountId === remove.data.id))
        throw new ProjectError('Account still in use by a project')
      return this.accounts.change(raw)
    })
  }
  changeJira(raw: unknown) {
    return this.serialize(() => this.jira.change(raw, id => [...this.entries.values()].some(e => e.jira?.accountId === id)))
  }
  /** Called synchronously inside dispatch transactions. Mounted stores also cover restored work after a restart. */
  externalBusy(project: string, provider: 'jira' | 'gitlab', site: string, externalId: string) {
    for (const entry of this.entries.values()) {
      if (entry.id === project || entry[provider]?.site !== site) continue
      const row = entry.runtime.store.db.prepare('SELECT issue FROM issue_external_ref WHERE externalId=?').get(externalId)
      if (row && entry.runtime.issues!.dispatchState(Number(row.issue)) !== 'idle') return true
    }
    return false
  }
  private idle(runtime: Runtime) {
    const master = this.ctx.agents.get(runtime.masterId as SessionId)
    const store = runtime.store
    if (master && master.status !== 'idle' || store.threads.active().length || store.receipts.waiting().length ||
      store.tickets.open().length || runtime.executor.occupied().size || store.db.prepare('SELECT 1 FROM workflow_run WHERE active=1').get())
      throw new ProjectError('Finish active sessions, evaluations, replies, tickets and workflows first')
  }
  /** Unmount an idle project. Retain its identity and databases for re-registration of the same checkout. */
  remove(id: string, raw: unknown) {
    return this.serialize(async () => {
      const entry = this.entries.get(id)
      if (!entry || id === 'default' || z.strictObject({ id: z.string() }).parse(raw).id !== id)
        throw new ProjectError('Select a non-default project to remove')
      this.idle(entry.runtime)
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.accounts.save(id)
        this.jira.save(id)
        this.gitlab.save(id)
        this.db.prepare('INSERT INTO archived_project VALUES(?)').run(id)
        this.db.exec('COMMIT')
      } catch (error) { this.db.exec('ROLLBACK'); throw error }
      this.published.delete(id)
      this.entries.delete(id)
      await entry.dispose()
      await this.refreshEnvironment()
      this.wake()
      return { id }
    })
  }
  /** A source change takes effect at the next start. Never move pending work between identities or issue namespaces. */
  bind(id: string, raw: unknown) {
    return this.serialize(async () => {
      const entry = this.entries.get(id)
      if (!entry) throw new ProjectError('Unknown project')
      const { github, jira, gitlab } = z.strictObject({ github: githubTarget.nullable().optional(), jira: jiraTarget.optional(), gitlab: gitlabTarget.optional() }).parse(raw)
      if (github === undefined && !jira && !gitlab) throw new ProjectError('Select an Issue source')
      if ([github, jira, gitlab].filter(Boolean).length > 1) throw new ProjectError('Choose one Issue source')
      const nextGitlab = gitlab ? await this.gitlab.bind(gitlab, id) : undefined
      const nextJira = jira ? await this.jira.bind(jira, id) : undefined
      const next = github ? await this.accounts.bind(github, id) : undefined
      if (next) await verifyOrigin(workerProbe(this.ctx.subprocess, this.stateDir, this.stateDir, this.lifetime.signal), entry.path, next.repository)
      const runtime = entry.runtime
      this.idle(runtime)
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.accounts.save(id, next)
        this.jira.save(id, nextJira)
        this.gitlab.save(id, nextGitlab)
        this.db.exec('COMMIT')
      } catch (error) { this.db.exec('ROLLBACK'); throw error }
      runtime.sourceChangePending = JSON.stringify(entry.gitlab) !== JSON.stringify(nextGitlab) ||
        JSON.stringify(entry.jira) !== JSON.stringify(nextJira) ||
        entry.github?.accountId !== next?.accountId || entry.github?.repository !== next?.repository
      this.wake()
      runtime.issues?.remote?.suspend(runtime.sourceChangePending)
      return { restartRequired: runtime.sourceChangePending }
    })
  }
  add(value: unknown): Promise<{ id: string }> {
    return this.serialize(async () => {
      const parsed = input.parse(value)
      if ([parsed.github, parsed.jira, parsed.gitlab].filter(Boolean).length > 1) throw new ProjectError('Choose one Issue source')
      const path = await realpath(parsed.path).catch(() => { throw new ProjectError('Repository directory is unavailable') })
      for (const entry of this.entries.values()) {
        if (entry.name.toLowerCase() === parsed.name.toLowerCase() || sameDirectory(entry.path, path))
          throw new ProjectError('Project name or repository is already registered')
      }
      await resolveDeployment({ ...this.machine, localRepository: path, localRef: parsed.ref }, undefined,
        workerProbe(this.ctx.subprocess, this.stateDir, this.stateDir, this.lifetime.signal))
      const archived = this.db.prepare('SELECT id,path FROM project JOIN archived_project ON project.id=archived_project.project')
        .all().find(row => sameDirectory(String(row.path), path))
      const id = archived ? String(archived.id) : randomUUID()
      const project = { ...parsed, id, path, jira: parsed.jira ? await this.jira.bind(parsed.jira, id) : undefined,
        gitlab: parsed.gitlab ? await this.gitlab.bind(parsed.gitlab, id) : undefined,
        github: parsed.github ? await this.accounts.bind(parsed.github, id) : undefined }
      const runtime = this.mount(project, this.refreshEnvironment())
      try {
        await runtime.ready
        if (!runtime.configured()) throw new ProjectError(runtime.setupProblem?.detail ?? 'Project setup failed')
        this.save(project)
        this.published.add(id)
        runtime.startGithub()
        return { id }
      } catch (error) {
        const entry = this.entries.get(id)!
        this.entries.delete(id)
        await entry.dispose()
        throw error
      }
    })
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
      const { name, path, ref, runtime, github, jira, gitlab } = this.entries.get(id)!
      const { paused, executor } = runtime.store.settings()
      const occupied = runtime.executor.occupied()
      return { id, name, path, ref, paused, ...jira && { jira }, ...gitlab && { gitlab },
        github: github && { repository: github.repository, accountId: github.accountId, login: github.account.login },
        restartRequired: runtime.sourceChangePending, configured: runtime.configured(), limit: executor.maxWorkers,
        ...executorLoad(runtime.store, occupied.size, occupied) }
    })
    const gitlabAccounts = this.gitlab.list()
    const jiraAccounts = this.jira.list()
    return { current, ...gitlabAccounts.length > 0 && { gitlabAccounts }, ...jiraAccounts.length > 0 && { jiraAccounts }, accounts: this.accounts.list(), limit: this.limit, items, running: items.reduce((n, item) => n + item.running, 0),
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
      if (runtime.configured() && !runtime.sourceChangePending && !settings.paused && runtime.executor.occupied().size < settings.executor.maxWorkers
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
      const results = await Promise.allSettled([...this.entries.values()].map(entry => entry.dispose()))
      for (const result of results) if (result.status === 'rejected') this.ctx.logger.warn('Project shutdown failed: %s', String(result.reason))
    } finally {
      this.restore?.()
      try { this.db.close() } finally { this.release() }
    }
  }
}
