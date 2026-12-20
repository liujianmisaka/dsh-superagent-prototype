/** Persistent snapshots for a single project. Only an unconditional remote read can authorize execution. */
import { z } from 'zod'
import { RateLimit } from './issue-http.ts'
import type { GitlabReference } from './gitlab-issues.ts'
import type { JiraReference } from './jira-issues.ts'
import type { Store } from './store.ts'
import { IssueConflict } from './issues.ts'
import { ProjectError } from './http.ts'
import { failureKind, type IssueSyncScheduler, type SyncError } from './github-sync.ts'

export interface ExternalReference {
  provider: 'github' | 'jira' | 'gitlab'; instance: string; projectId: string; externalId: string
  key: string; url: string; status: string; dispatchable: boolean
}
export interface ProviderMetadata { external?: ExternalReference; jira?: JiraReference; gitlab?: GitlabReference }
export type SyncRequest = { kind: 'refresh' } | { kind: 'history' } | { kind: 'search'; query: string }
export interface SyncStatus {
  hasCache: boolean; stale: boolean; refreshing: boolean; lastSuccess: number; historyComplete: boolean; syncingHistory: boolean
  generation: number; error?: SyncError; retryAt: number; blocked: boolean; pendingSearch?: string
}
interface State { repo: string | number; account: string; checkpoint: string; nextPage: number; generation: number; blocked: number }
export interface Metadata { checked: number; path: string; etag: string; failure: SyncError | null; failures: number; retry: number }
export const list = 0, history = -1, search = -2
export const empty: Metadata = { checked: 0, path: '', etag: '', failure: null, failures: 0, retry: 0 }
export function issueNumber(q: string) {
  const id = Number(/^#?([1-9]\d*)$/.exec(q.trim())?.[1])
  return Number.isSafeInteger(id) ? id : undefined
}
function classify(error: unknown, key: number): SyncError {
  if (error instanceof ProjectError) {
    if (!error.cause || error.cause instanceof z.ZodError || error.cause instanceof SyntaxError) return 'access'
    const code = failureKind(error.cause)
    return code === 'missing' ? 'access' : code
  }
  if (error instanceof IssueConflict || error instanceof z.ZodError || error instanceof SyntaxError) return 'invalid'
  const code = failureKind(error)
  return code === 'missing' && key <= 0 ? 'access' : code
}

/** The local provider owns the native issue namespace. Remote providers project into the same schema. */
export class IssueProvider {
  readonly name: 'Local' | 'GitHub' | 'Jira' | 'GitLab' = 'Local'
  readonly githubThreads: boolean = false
  constructor(protected readonly store: Store) {}
  readonly recheckBatches: boolean = false
  get capabilities() {
    const local = this.name === 'Local'
    return { create: local, edit: local, comment: local, close: local, remoteSearch: !local, incrementalSync: !local,
      directDispatch: true, workflow: true, recheckBatches: this.recheckBatches }
  }
  metadata(_id: number): ProviderMetadata { return {} }
  assertFree(_id: number) {}
  exact(_query: string): number | undefined { return undefined }
  rows(query: string, state: string, offset: number) {
    const exact = this.exact(query)
    if (exact) return this.store.db.prepare("SELECT id,title,state,revision,updated FROM local_issue WHERE id=? AND (?='' OR state=?) LIMIT 1 OFFSET ?")
      .all(exact, state, state, offset)
    return this.store.db.prepare(`SELECT id,title,state,revision,updated FROM local_issue
      WHERE (?='' OR state=?) AND (instr(lower(title),lower(?)) OR CAST(id AS TEXT)=?) ORDER BY updated DESC,id DESC LIMIT 51 OFFSET ?`)
      .all(state, state, query, query.replace(/^#/, ''), offset)
  }
  label(id: number) { return '#' + id }
  url(_id: number) { return '' }
  visible(id: number) { return !!this.store.db.prepare('SELECT 1 FROM local_issue WHERE id=?').get(id) }
  dispatchable(id: number) { return this.visible(id) }
}
interface CacheOptions { repoId: string | number; account: string; scheduler: IssueSyncScheduler }

/** Project-owned SQLite cache with independent detail, history, search and incremental refresh jobs. */
export abstract class RemoteIssues extends IssueProvider {
  protected abstract pages(signal: AbortSignal, older: boolean): Promise<void>
  protected abstract retrieve(id: number, force: boolean, signal: AbortSignal): Promise<void>
  protected abstract lookup(query: string, signal: AbortSignal): Promise<void>
  protected isKey(_query: string) { return false }
  protected invalidate(_id: number, _reason: SyncError) {}

  private controller = new AbortController()
  private suspended = false
  private stopped = false
  private active = new Map<number, Promise<void>>()
  private timer?: ReturnType<typeof setInterval>
  private visited = 0
  private fullHistory = false
  private refreshPending = false
  private query?: string
  protected sequence = 0
  protected applied = new Map<number, number>()

  constructor(store: Store, private readonly options: CacheOptions, private readonly prefix: 'github' | 'jira' | 'gitlab') {
    super(store)
    store.atomic(() => {
      store.db.exec(`
        CREATE TABLE IF NOT EXISTS ${this.prefix}_sync_state (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), repo INTEGER NOT NULL, account TEXT NOT NULL,
          checkpoint TEXT NOT NULL DEFAULT '', nextPage INTEGER NOT NULL DEFAULT 1,
          generation INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS ${this.prefix}_sync_meta (
          id INTEGER PRIMARY KEY, checked INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL DEFAULT '',
          etag TEXT NOT NULL DEFAULT '', failure TEXT, failures INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS ${this.prefix}_issue_updated ON local_issue(updated DESC,id DESC);
      `)
      store.db.prepare(`INSERT OR IGNORE INTO ${this.prefix}_sync_state(singleton,repo,account) VALUES(1,?,?)`).run(options.repoId, options.account)
      const state = this.state()
      if (state.repo !== options.repoId) throw new IssueConflict('Issue cache belongs to another binding')
      if (state.account !== options.account) {
        // Keep business history but require a successful check with the new binding before serving snapshots.
        store.db.exec(`DELETE FROM ${this.prefix}_sync_meta`)
        store.db.prepare(`UPDATE ${this.prefix}_sync_state SET account=?,blocked=1`).run(options.account)
      }
    })
    const until = store.db.prepare(`SELECT max(retry) AS until FROM ${this.prefix}_sync_meta WHERE failure='rate'`).get()?.until
    if (until) options.scheduler.defer(options.account, Number(until))
  }
  protected state() { return this.store.db.prepare(`SELECT * FROM ${this.prefix}_sync_state`).get() as unknown as State }
  protected meta(id: number): Metadata {
    return this.store.db.prepare(`SELECT * FROM ${this.prefix}_sync_meta WHERE id=?`).get(id) as unknown as Metadata ?? empty
  }
  protected checked(id: number, path = '', etag = '') {
    this.store.db.prepare(`INSERT OR REPLACE INTO ${this.prefix}_sync_meta(id,checked,path,etag) VALUES(?,?,?,?)`)
      .run(id, Date.now(), path, etag)
  }
  private failed(id: number, error: unknown) {
    const reason = classify(error, id)
    this.invalidate(id, reason)
    const { scheduler, account } = this.options
    const failures = this.meta(id).failures + 1
    const backoff = reason === 'missing' || reason === 'access' || reason === 'invalid' ? 300000 :
      Math.min(600000, (reason === 'rate' ? 60000 : 10000) * 2 ** Math.min(6, failures - 1))
    const retry = Math.max(error instanceof RateLimit ? error.until : 0,
      scheduler.retryAt(account) > Date.now() ? scheduler.retryAt(account) : Date.now() + backoff)
    if (reason === 'rate') scheduler.defer(account, retry)
    if (reason === 'access') {
      // A success from an older request must not unlock a revoked identity.
      this.controller.abort()
      this.controller = new AbortController()
      this.active.clear()
      this.fullHistory = false
      this.store.db.exec(`UPDATE ${this.prefix}_sync_state SET blocked=1`)
    }
    this.store.db.prepare(`INSERT INTO ${this.prefix}_sync_meta(id,failure,failures,retry) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET failure=excluded.failure,failures=excluded.failures,retry=excluded.retry`)
      .run(id, reason, failures, retry)
  }
  private run(id: number, priority: number, task: (signal: AbortSignal) => Promise<void>, force = false) {
    const existing = this.active.get(id)
    if (!force && existing) return existing
    const { scheduler, account } = this.options
    const { signal } = this.controller
    const result: Promise<void> = scheduler.schedule(account, priority, signal, async () => {
      signal.throwIfAborted()
      await task(signal)
    }).catch(error => {
      if (!signal.aborted) this.failed(id, error)
      if (this.recheckBatches && error instanceof Error && error.name !== 'AbortError' && !(error instanceof IssueConflict)) {
        const message = error instanceof z.ZodError ? 'Invalid ' + this.name + ' data. Check the site and deployment.' : error.message
        throw new IssueConflict(message)
      }
      throw error
    }).finally(() => { if (this.active.get(id) === result) this.active.delete(id) })
    if (!force) this.active.set(id, result)
    // Ordinary callers return the SQLite view immediately. Cold reads and forced checks still observe failures.
    void result.catch(() => {})
    return result
  }
  private due(id: number, ttl: number, manual = false) {
    if (this.suspended || this.stopped || this.options.scheduler.retryAt(this.options.account) > Date.now()) return false
    const meta = this.meta(id)
    if (manual) return true
    if (meta.retry) return meta.retry <= Date.now()
    return !meta.checked || meta.checked + ttl <= Date.now()
  }

  refresh(id: number, force = false, manual = false): Promise<void> {
    if (this.suspended || this.stopped) throw new IssueConflict('Restart to apply the changed project source')
    const pending = this.active.get(id)
    if (!force && pending) return pending
    if (!force && !this.due(id, 30000, manual)) return Promise.resolve()
    return this.run(id, force ? 0 : manual ? 1 : 2, signal => this.retrieve(id, force, signal), force)
  }

  private schedule(manual = false, background = false) {
    if (this.active.has(list) || this.options.scheduler.retryAt(this.options.account) > Date.now()) return
    if (manual) this.refreshPending = true
    if (this.active.has(history)) return
    if (this.due(list, background ? 600000 : 60000, this.refreshPending)) {
      void this.run(list, this.refreshPending ? 1 : background ? 3 : 2, signal => this.pages(signal, false))
      this.refreshPending = false
    } else if (!this.meta(list).failure && this.state().nextPage > 1 && !this.state().blocked && this.due(history, 2500) &&
      (this.fullHistory || Date.now() - this.visited < 30000))
      void this.run(history, this.fullHistory ? 2 : 4, signal => this.pages(signal, true))
  }
  private visit() {
    this.visited = Date.now()
    if (this.timer || this.suspended || this.stopped) return
    this.timer = setInterval(() => {
      const age = Date.now() - this.visited
      if (this.fullHistory && this.state().nextPage === 0) this.fullHistory = false
      if (age > 1800000 && !this.fullHistory) {
        clearInterval(this.timer)
        this.timer = undefined
      } else this.schedule(false, age > 30000)
    }, 3000)
    this.timer.unref()
  }
  browse(q: string, manual = false) {
    this.visit()
    if (this.suspended || this.stopped) return
    if (manual && !this.active.has(search)) this.query = undefined
    const number = this.exact(q)
    this.schedule(manual && !number)
    if (number && !this.state().blocked) void this.refresh(number, false, manual)
    if (!number && this.isKey(q) && !this.state().blocked && (manual || this.query !== q || this.due(search, 60000))) this.find(q)
  }
  private find(q: string) {
    if (this.active.has(search) || !this.due(search, 0, true) || this.state().blocked) return
    this.query = q
    void this.run(search, 1, signal => this.lookup(q, signal))
  }
  async read(id: number) {
    this.visit()
    if (this.suspended || this.stopped) throw new IssueConflict('Restart to apply the changed project source')
    const exists = this.visible(id)
    const blocked = this.state().blocked
    if (blocked) {
      if (this.meta(list).checked === 0 && this.meta(id).retry === 0) await this.refresh(id, false, true)
      if (this.state().blocked || !this.visible(id)) throw new IssueConflict('Remote access needs verification')
      return
    }
    const request = this.refresh(id)
    if (!exists) await request
    if (this.state().blocked || !this.visible(id)) throw new IssueConflict('Issue missing or inaccessible')
  }

  request(action: SyncRequest) {
    this.visit()
    if (this.suspended || this.stopped) throw new IssueConflict('Restart to apply the changed project source')
    if (action.kind === 'history') {
      this.fullHistory = this.state().nextPage !== 0
      this.schedule()
    } else if (action.kind === 'refresh') this.browse('', true)
    else {
      const q = action.query.trim()
      if (this.exact(q)) this.browse(q, true)
      else this.find(q)
    }
    return this.status()
  }
  status(id?: number): SyncStatus {
    const state = this.state()
    const meta = this.meta(id ?? list)
    const errors = id ? [meta] : [meta, this.meta(history), ...(this.query ? [this.meta(search)] : [])]
    const failure = errors.find(v => v.failure)
    const cooldown = this.options.scheduler.retryAt(this.options.account)
    const blocked = !!state.blocked || this.suspended
    const hasCache = !blocked && (id ? !!this.store.db.prepare('SELECT 1 FROM local_issue WHERE id=?').get(id)
      : !!meta.checked || !!this.store.db.prepare('SELECT 1 FROM local_issue LIMIT 1').get())
    return {
      hasCache, stale: blocked || !!failure || !meta.checked || meta.checked + (id ? 30000 : 60000) <= Date.now(),
      lastSuccess: meta.checked, generation: state.generation,
      historyComplete: state.nextPage === 0,
      refreshing: this.active.has(id ?? list) || !id && this.refreshPending, syncingHistory: this.active.has(history) || this.fullHistory && state.nextPage > 0,
      pendingSearch: this.active.has(search) ? this.query : undefined,
      blocked, error: this.suspended ? 'access' :
        cooldown > Date.now() ? 'rate' : failure?.failure ?? (state.blocked ? 'access' : undefined),
      retryAt: Math.max(failure?.retry ?? 0, cooldown > Date.now() ? cooldown : 0),
    }
  }
  revoke() { this.failed(list, new ProjectError('Account must be verified again')) }
  suspend(value: boolean) {
    if (this.suspended === value) return
    this.suspended = value
    this.controller.abort()
    this.active.clear()
    clearInterval(this.timer)
    this.timer = undefined
    this.fullHistory = false
    this.refreshPending = false
    if (!value) this.controller = new AbortController()
  }
  stop() { this.stopped = true; this.suspend(true) }
}
