import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'
import type { Store } from './store.ts'
import { IssueConflict } from './issues.ts'

const issue = z.object({ number: z.number().int().positive(), title: z.string(), body: z.string().nullable(),
  state: z.enum(['open', 'closed']), updated_at: z.string(), html_url: z.string(), pull_request: z.unknown().optional() })

/** Read-through GitHub Issue snapshots. Only the GitHub API supplies remote titles, numbers and lifecycle state. */
export class GithubIssues {
  private queue = Promise.resolve()
  private refreshed = new Map<number, number>()
  private lastPage = 0
  private more = true
  constructor(private readonly store: Store, private readonly commands: Commands, readonly repository: string) {}

  private serialize<T>(action: () => Promise<T>) {
    const result = this.queue.then(action)
    this.queue = result.then(() => {}, () => {})
    return result
  }
  private recent(key: number) { return Date.now() - (this.refreshed.get(key) ?? 0) < 60000 }
  private save(value: z.infer<typeof issue>) {
    if (value.pull_request || value.html_url.toLowerCase() !== this.url(value.number).toLowerCase())
      throw new IssueConflict('Expected an Issue in the bound GitHub repository')
    this.store.db.prepare(`INSERT INTO local_issue(id,title,body,state,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,state=excluded.state,
        updated=excluded.updated,revision=revision+1
      WHERE excluded.updated>=updated AND (title<>excluded.title OR body<>excluded.body OR state<>excluded.state OR updated<>excluded.updated)`)
      .run(value.number, value.title, value.body ?? '', value.state, value.updated_at)
  }
  url(id: number) { return 'https://github.com/' + this.repository + '/issues/' + id }
  refresh(id: number, force = false) {
    return this.serialize(async () => {
      if (!force && this.recent(id)) return
      const data = await this.commands.api(issue, 'issues/' + id)
      if (data.number !== id) throw new IssueConflict('Unexpected GitHub Issue number')
      this.save(data)
      this.refreshed.set(id, Date.now())
    })
  }
  /** A list request can walk older pages without downloading the entire repository at startup. */
  browse(query: string, enough: () => boolean) {
    const number = /^#?([1-9]\d*)$/.exec(query.trim())?.[1]
    if (number && Number.isSafeInteger(Number(number))) return this.refresh(Number(number)).then(() => false)
    return this.serialize(async () => {
      const fetch = async (page: number) => {
        const rows = await this.commands.api(z.array(issue), 'issues?state=all&sort=updated&direction=desc&per_page=100&page=' + page)
        this.store.atomic(() => { for (const row of rows) if (!row.pull_request) this.save(row) })
        this.lastPage = page
        this.more = rows.length === 100
      }
      if (!this.recent(0)) {
        await fetch(1)
        this.refreshed.set(0, Date.now())
      }
      // Bound each request, including repositories with long runs of pull requests.
      for (let i = 0; i < 3 && this.more && !enough(); i++) await fetch(this.lastPage + 1)
      return this.more
    })
  }
}
