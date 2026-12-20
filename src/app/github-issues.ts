/** Persistent snapshots for a single project. Only an unconditional remote read can authorize execution. */
import { z } from 'zod'
import { CliError, type Commands } from '../infra/commands.ts'
import type { Store } from './store.ts'
import { IssueConflict } from './issues.ts'
import { ProjectError } from './http.ts'
import { failureKind, type GithubSyncScheduler, type SyncError } from './github-sync.ts'

const issue = z.object({ number: z.number().int().positive(), title: z.string(), body: z.string().nullable(),
  state: z.enum(['open', 'closed']), updated_at: z.string().datetime(), html_url: z.string(), pull_request: z.unknown().optional() })
type Snapshot = z.infer<typeof issue>
export interface GithubCacheOptions { repository: string; repoId: number; account: string; scheduler: GithubSyncScheduler }
export type SyncRequest = { kind: 'refresh' } | { kind: 'history' } | { kind: 'search'; query: string }
export interface SyncStatus {
  hasCache: boolean; stale: boolean; refreshing: boolean; lastSuccess: number; historyComplete: boolean; syncingHistory: boolean
  generation: number; error?: SyncError; retryAt: number; blocked: boolean; pendingSearch?: string
}
interface State { repo: number; account: string; checkpoint: string; nextPage: number; generation: number; blocked: number }
interface Metadata { checked: number; path: string; etag: string; failure: SyncError | null; failures: number; retry: number }
const list = 0, history = -1, search = -2
const empty: Metadata = { checked: 0, path: '', etag: '', failure: null, failures: 0, retry: 0 }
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

/** Project-owned SQLite cache with independent detail, history, search and incremental refresh jobs. */
export class GithubIssues {
  readonly repository: string
  private controller = new AbortController()
  private suspended = false
  private stopped = false
  private active = new Map<number, Promise<void>>()
  private timer?: ReturnType<typeof setInterval>
  private visited = 0
  private fullHistory = false
  private refreshPending = false
  private query?: string
  private sequence = 0
  private applied = new Map<number, number>()

  constructor(private readonly store: Store, private readonly commands: Commands, private readonly options: GithubCacheOptions) {
    this.repository = options.repository
    store.atomic(() => {
      store.db.exec(`
        CREATE TABLE IF NOT EXISTS github_sync_state (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), repo INTEGER NOT NULL, account TEXT NOT NULL,
          checkpoint TEXT NOT NULL DEFAULT '', nextPage INTEGER NOT NULL DEFAULT 1,
          generation INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS github_sync_meta (
          id INTEGER PRIMARY KEY, checked INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL DEFAULT '',
          etag TEXT NOT NULL DEFAULT '', failure TEXT, failures INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS github_issue_updated ON local_issue(updated DESC,id DESC);
      `)
      store.db.prepare('INSERT OR IGNORE INTO github_sync_state(singleton,repo,account) VALUES(1,?,?)').run(options.repoId, options.account)
      const state = this.state()
      if (state.repo !== options.repoId) throw new IssueConflict('GitHub cache belongs to another repository')
      if (state.account !== options.account) {
        // Keep business history but require a successful check with the new binding before serving snapshots.
        store.db.exec('DELETE FROM github_sync_meta')
        store.db.prepare('UPDATE github_sync_state SET account=?,blocked=1').run(options.account)
      }
    })
    const until = store.db.prepare("SELECT max(retry) AS until FROM github_sync_meta WHERE failure='rate'").get()?.until
    if (until) options.scheduler.defer(options.account, Number(until))
  }
  private state() { return this.store.db.prepare('SELECT * FROM github_sync_state').get() as unknown as State }
  private meta(id: number): Metadata {
    return this.store.db.prepare('SELECT * FROM github_sync_meta WHERE id=?').get(id) as unknown as Metadata ?? empty
  }
  private checked(id: number, path = '', etag = '') {
    this.store.db.prepare('INSERT OR REPLACE INTO github_sync_meta(id,checked,path,etag) VALUES(?,?,?,?)')
      .run(id, Date.now(), path, etag)
  }
  private failed(id: number, error: unknown) {
    const reason = classify(error, id)
    const { scheduler, account } = this.options
    const failures = this.meta(id).failures + 1
    const backoff = reason === 'missing' || reason === 'access' || reason === 'invalid' ? 300000 :
      Math.min(600000, (reason === 'rate' ? 60000 : 10000) * 2 ** Math.min(6, failures - 1))
    const retry = scheduler.retryAt(account) > Date.now() ? scheduler.retryAt(account) : Date.now() + backoff
    if (reason === 'rate') scheduler.defer(account, retry)
    if (reason === 'access') {
      // A success from an older request must not unlock a revoked identity.
      this.controller.abort()
      this.controller = new AbortController()
      this.active.clear()
      this.fullHistory = false
      this.store.db.exec('UPDATE github_sync_state SET blocked=1')
    }
    this.store.db.prepare(`INSERT INTO github_sync_meta(id,failure,failures,retry) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET failure=excluded.failure,failures=excluded.failures,retry=excluded.retry`)
      .run(id, reason, failures, retry)
  }
  url(id: number) { return 'https://github.com/' + this.repository + '/issues/' + id }
  private save(value: Snapshot, sequence: number, strict = false) {
    if (value.pull_request || value.html_url.toLowerCase() !== this.url(value.number).toLowerCase())
      throw new IssueConflict('Expected an Issue in the bound GitHub repository')
    const id = value.number
    if (!strict && (this.applied.get(id) ?? 0) > sequence) return false
    const result = this.store.db.prepare(`INSERT INTO local_issue(id,title,body,state,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,state=excluded.state,
        updated=excluded.updated,revision=revision+1
      WHERE excluded.updated>=updated AND (title<>excluded.title OR body<>excluded.body OR state<>excluded.state OR updated<>excluded.updated)`)
      .run(id, value.title, value.body ?? '', value.state, value.updated_at)
    if (result.changes) this.store.db.exec('UPDATE github_sync_state SET generation=generation+1')
    else if (String(this.store.db.prepare('SELECT updated FROM local_issue WHERE id=?').get(id)?.updated) > value.updated_at) {
      if (strict) throw new IssueConflict('GitHub returned an older Issue. Reload before submitting.')
      return false
    }
    return true
  }

  /** Conditional validators belong to an exact request URL. Never use them for a mandatory check. */
  private async fetch(path: string, meta: Metadata, signal: AbortSignal) {
    const etag = meta.path === path ? meta.etag : ''
    let raw: string
    try {
      raw = await this.commands.withSignal(signal).api(path, '--include', ...etag ? ['-H', 'If-None-Match: ' + etag] : [])
    } catch (error) {
      if (etag && error instanceof CliError && error.code === 304) return
      throw error
    }
    signal.throwIfAborted()
    if (etag && /^HTTP\/\S+ 304\b/.test(raw)) return
    const split = /^HTTP\//.test(raw) ? /\r?\n\r?\n/.exec(raw) : undefined
    const headers = split ? raw.slice(0, split.index) : ''
    const body = split ? raw.slice(split.index + split[0].length) : raw
    return { body: JSON.parse(body) as unknown, etag: /^etag:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim() ?? '' }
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
    return this.run(id, force ? 0 : manual ? 1 : 2, async signal => {
      const seq = ++this.sequence
      const path = 'issues/' + id
      const response = force ? { body: await this.commands.withSignal(signal).api(issue, path), etag: '' }
        : await this.fetch(path, this.meta(id), signal)
      signal.throwIfAborted()
      if (!force && (this.applied.get(id) ?? 0) > seq) return
      const value = response && issue.parse(response.body)
      if (value && value.number !== id) throw new IssueConflict('Unexpected GitHub Issue number')
      this.store.atomic(() => {
        if (value && !this.save(value, seq, force)) return
        if (response) this.checked(id, path, response.etag)
        else this.checked(id, path, this.meta(id).etag)
        this.store.db.exec('UPDATE github_sync_state SET blocked=0')
      })
      this.applied.set(id, force ? ++this.sequence : seq)
    }, force)
  }

  private async pages(signal: AbortSignal, older: boolean) {
    const state = this.state()
    const since = !older && state.checkpoint ? '&since=' + encodeURIComponent(state.checkpoint) : ''
    let page = older ? state.nextPage : 1
    let newest = 0
    const meta = this.meta(list)
    while (page > 0) {
      const path = 'issues?state=all&sort=updated&direction=desc&per_page=100&page=' + page + since
      const seq = ++this.sequence
      const response = await this.fetch(path, older || page !== 1 ? empty : meta, signal)
      signal.throwIfAborted()
      const rows = response ? z.array(issue).parse(response.body) : []
      const more = rows.length === 100
      const first = !state.checkpoint
      const applied: number[] = []
      this.store.atomic(() => {
        for (const row of rows) {
          newest = Math.max(newest, Date.parse(row.updated_at))
          if (!row.pull_request && this.save(row, seq)) {
            applied.push(row.number)
            this.checked(row.number)
          }
        }
        if (older || first) {
          this.store.db.prepare('UPDATE github_sync_state SET nextPage=?').run(more ? page + 1 : 0)
          this.checked(history)
        }
        // Commit the watermark only after all incremental pages. Overlap covers ties at second precision.
        if (!older && (first || !more)) {
          const checkpoint = newest ? new Date(newest - 2000).toISOString().replace(/\.\d{3}Z$/, 'Z') : state.checkpoint || '1970-01-01T00:00:00Z'
          this.store.db.prepare('UPDATE github_sync_state SET checkpoint=max(checkpoint,?), blocked=0').run(checkpoint)
          this.checked(list, path, page === 1 ? response?.etag ?? meta.etag : '')
        }
      })
      for (const id of applied) this.applied.set(id, seq)
      if (first || older || !more) break
      page++
    }
  }

  private schedule(manual = false, background = false) {
    if (this.active.has(list)) return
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
    const number = issueNumber(q)
    this.schedule(manual && !number)
    if (number && !this.state().blocked) void this.refresh(number, false, manual)
  }
  async read(id: number) {
    this.visit()
    if (this.suspended || this.stopped) throw new IssueConflict('Restart to apply the changed project source')
    const exists = this.store.db.prepare('SELECT 1 FROM local_issue WHERE id=?').get(id)
    const blocked = this.state().blocked
    if (blocked) {
      if (this.meta(list).checked === 0 && this.meta(id).retry === 0) await this.refresh(id, false, true)
      if (this.state().blocked) throw new IssueConflict('GitHub access needs verification')
      return
    }
    const request = this.refresh(id)
    if (!exists) await request
    if (this.state().blocked) throw new IssueConflict('GitHub access needs verification')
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
      if (issueNumber(q)) this.browse(q, true)
      else if (!this.active.has(search) && this.due(search, 0, true) && !this.state().blocked) {
        this.query = q
        void this.run(search, 1, async signal => {
          // Only literal title text enters the account-scoped query. Validate all returned URLs before commit.
          const phrase = q.replace(/["\\\r\n]/g, ' ')
          const path = 'search/issues?per_page=100&q=' + encodeURIComponent('repo:' + this.repository + ' is:issue in:title "' + phrase + '"')
          const seq = ++this.sequence
          const raw = await this.commands.withSignal(signal).gh<unknown>(['api', path])
          signal.throwIfAborted()
          const result = z.object({ items: z.array(issue) }).parse(raw)
          const applied: number[] = []
          this.store.atomic(() => {
            for (const row of result.items) if (!row.pull_request && this.save(row, seq)) applied.push(row.number)
            this.checked(search)
          })
          for (const id of applied) this.applied.set(id, seq)
        })
      }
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
