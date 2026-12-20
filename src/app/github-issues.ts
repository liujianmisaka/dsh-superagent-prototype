/** Persistent snapshots for a single project. Only an unconditional remote read can authorize execution. */
import { z } from 'zod'
import { CliError, type Commands } from '../infra/commands.ts'
import type { Store } from './store.ts'
import { IssueConflict } from './issues.ts'
import type { IssueSyncScheduler } from './github-sync.ts'
import { RemoteIssues, empty, history, list, search, issueNumber, type Metadata } from './issue-provider.ts'
const issue = z.object({ number: z.number().int().positive(), title: z.string(), body: z.string().nullable(),
  state: z.enum(['open', 'closed']), updated_at: z.string().datetime(), html_url: z.string(), pull_request: z.unknown().optional() })
type Snapshot = z.infer<typeof issue>
export interface GithubCacheOptions { repository: string; repoId: number; account: string; scheduler: IssueSyncScheduler }

/** GitHub transport, conditional requests and page-based snapshots. */
export class GithubIssues extends RemoteIssues {
  readonly name = 'GitHub'
  readonly githubThreads = true
  readonly repository: string
  constructor(store: Store, private readonly commands: Commands, options: GithubCacheOptions) {
    super(store, options, 'github')
    this.repository = options.repository
  }
  exact(query: string) { return issueNumber(query) }

  metadata(id: number) {
    const status = String(this.store.db.prepare('SELECT state FROM local_issue WHERE id=?').get(id)?.state)
    return { external: { provider: 'github' as const, instance: 'https://github.com', projectId: String(this.state().repo),
      externalId: String(id), key: '#' + id, url: this.url(id), status, dispatchable: status === 'open' } }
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

  protected async retrieve(id: number, force: boolean, signal: AbortSignal) {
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
  }
  protected async pages(signal: AbortSignal, older: boolean) {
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

  protected async lookup(q: string, signal: AbortSignal) {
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
  }
}
