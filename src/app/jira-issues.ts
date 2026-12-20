/** Jira snapshots use stable site-local IDs. Keys may change independently of tickets and workflow history. */
import { CliError } from '../infra/commands.ts'
import { IssueConflict } from './issues.ts'
import type { Store } from './store.ts'
import type { JiraAccounts } from './jira-accounts.ts'
import type { IssueSyncScheduler, SyncError } from './github-sync.ts'
import { RemoteIssues, history, list, search } from './issue-provider.ts'
import { keyPattern, type JiraProject, type JiraSnapshot } from './jira-client.ts'

export interface JiraCacheOptions {
  binding: JiraProject; accounts: Pick<JiraAccounts, 'client'>; scheduler: IssueSyncScheduler
  busy(externalId: string): boolean
}
export interface JiraReference {
  externalId: string; key: string; url: string; status: string; category: string; type: string; priority?: string
  assignee?: string; reporter?: string; labels: string[]; components: string[]; versions: string[]; parent?: string
  subtasks: string[]; created?: string; dispatchable: boolean
}

/** Convert ADF to inert text. Never embed Jira HTML, external media or executable markup. */
export function jiraText(input: unknown, depth = 0): string {
  if (input == null) return ''
  if (typeof input === 'string') return input
  if (depth > 40 || typeof input !== 'object' || Array.isArray(input)) throw new CliError('Invalid Jira description', 422)
  const node = input as { type?: string; text?: string; attrs?: Record<string, unknown>; content?: unknown[] }
  if (!node.type || node.content && !Array.isArray(node.content)) throw new CliError('Invalid Jira document', 422)
  const content = node.content?.map(n => jiraText(n, depth + 1)) ?? []
  const text = content.join('')
  switch (node.type) {
    case 'text': return typeof node.text === 'string' ? node.text : ''
    case 'hardBreak': return '\n'
    case 'mention': case 'emoji': case 'inlineCard': case 'blockCard': case 'media':
      return String(node.attrs?.text ?? node.attrs?.shortName ?? node.attrs?.url ?? node.attrs?.alt ?? '[media]')
    case 'orderedList': case 'bulletList':
      return content.map((v, i) => (node.type === 'orderedList' ? (i + 1) + '. ' : '• ') + v.trim() + '\n').join('')
    case 'tableRow': return content.map(v => v.trim()).join(' | ') + '\n'
    case 'paragraph': case 'heading': case 'codeBlock': return text + '\n'
    default: return text
  }
}

/** Per-project JQL cache with incremental updates and periodic full membership reconciliation. */
export class JiraIssues extends RemoteIssues {
  readonly name = 'Jira'
  private readonly binding: JiraProject
  constructor(store: Store, private readonly jira: JiraCacheOptions) {
    const binding = jira.binding
    super(store, { scheduler: jira.scheduler, repoId: binding.site + '/' + binding.projectId, account: 'jira:' + binding.accountId }, 'jira')
    this.binding = binding
    store.atomic(() => {
      store.db.exec('CREATE TABLE IF NOT EXISTS issue_external_ref(issue INTEGER PRIMARY KEY REFERENCES local_issue(id), ' +
        'externalId TEXT UNIQUE NOT NULL, key TEXT NOT NULL COLLATE NOCASE, metadata TEXT NOT NULL, seen INTEGER NOT NULL, visible INTEGER NOT NULL);' +
        'CREATE INDEX IF NOT EXISTS jira_key ON issue_external_ref(key,visible);' +
        'CREATE TABLE IF NOT EXISTS jira_scope(signature TEXT PRIMARY KEY, reconciled INTEGER NOT NULL)')
      const signature = JSON.stringify([binding.accountId, binding.jql, binding.statuses])
      if (store.db.prepare('SELECT signature FROM jira_scope').get()?.signature !== signature) {
        store.db.exec('DELETE FROM jira_scope')
        store.db.prepare('INSERT INTO jira_scope VALUES(?,0)').run(signature)
        this.clearMembership()
      }
    })
  }
  private clearMembership() {
    this.store.db.exec("UPDATE issue_external_ref SET visible=0; DELETE FROM jira_sync_meta; " +
      "UPDATE jira_sync_state SET checkpoint='',nextPage=1,generation=generation+1")
  }
  protected invalidate(id: number, reason: SyncError) {
    if (reason === 'access') this.clearMembership()
    if (id > 0 && reason === 'missing') {
      this.applied.set(id, ++this.sequence)
      this.store.db.prepare('UPDATE issue_external_ref SET visible=0 WHERE issue=?').run(id)
      this.store.db.exec('UPDATE jira_sync_state SET generation=generation+1')
    }
  }
  visible(id: number) {
    return !!this.store.db.prepare('SELECT 1 FROM issue_external_ref WHERE issue=? AND visible=1').get(id)
  }
  reference(id: number): JiraReference | undefined {
    const row = this.store.db.prepare('SELECT metadata FROM issue_external_ref WHERE issue=?').get(id)
    return row && JSON.parse(String(row.metadata))
  }
  metadata(id: number) { return { jira: this.reference(id) } }
  label(id: number) { return this.reference(id)?.key ?? '#' + id }
  url(id: number) { return this.reference(id)?.url ?? '' }
  dispatchable(id: number) {
    return this.visible(id) && !this.state().blocked && !!this.reference(id)?.dispatchable
  }
  assertFree(id: number) {
    const ref = this.reference(id)
    if (!ref || this.jira.busy(ref.externalId)) throw new IssueConflict('Jira Issue already active in another project')
  }
  protected isKey(q: string) { return keyPattern.test(q) }
  exact(q: string) {
    if (!this.isKey(q)) return
    const row = this.store.db.prepare('SELECT issue FROM issue_external_ref WHERE key=? AND visible=1').get(q)
    return row ? Number(row.issue) : undefined
  }
  rows(q: string, state: string, offset: number) {
    const match = this.isKey(q) ? 'r.key=?' : '(instr(lower(i.title),lower(?)) OR instr(lower(r.key),lower(?)))'
    return this.store.db.prepare("SELECT i.id,i.title,i.state,i.revision,i.updated FROM local_issue i " +
      "JOIN issue_external_ref r ON i.id=r.issue WHERE r.visible=1 AND (?='' OR i.state=?) AND " + match +
      " ORDER BY i.updated DESC,i.id DESC LIMIT 51 OFFSET ?").all(state, state, ...this.isKey(q) ? [q] : [q,q], offset)
  }
  private save(row: JiraSnapshot, seq: number, strict: boolean) {
    const db = this.store.db, f = row.fields
    if (f.project.id !== this.binding.projectId) throw new CliError('Jira Issue moved outside the project', 404)
    const old = db.prepare('SELECT i.*,r.metadata,r.visible FROM local_issue i JOIN issue_external_ref r ON i.id=r.issue WHERE r.externalId=?').get(row.id)
    if (old && !strict && (this.applied.get(Number(old.id)) ?? 0) > seq) return
    const updated = new Date(f.updated).toISOString()
    if (old && String(old.updated) > updated) {
      if (strict) throw new IssueConflict('Jira returned an older revision. Refresh before dispatch.')
      return
    }
    const category = f.status.statusCategory.key, state = category === 'done' ? 'closed' : 'open'
    const ref: JiraReference = {
      externalId: row.id, key: row.key, url: this.binding.site + '/browse/' + row.key, status: f.status.name,
      category, type: f.issuetype.name, priority: f.priority?.name, assignee: f.assignee?.displayName, reporter: f.reporter?.displayName,
      labels: f.labels ?? [], components: f.components?.map(v => v.name) ?? [], versions: f.fixVersions?.map(v => v.name) ?? [],
      parent: f.parent?.key, subtasks: f.subtasks?.map(v => v.key) ?? [], created: f.created,
      dispatchable: state === 'open' && (!this.binding.statuses.length || this.binding.statuses.includes(f.status.name)),
    }
    const metadata = JSON.stringify(ref), body = jiraText(f.description).trimEnd()
    const id = old ? Number(old.id) : Number(db.prepare('INSERT INTO local_issue(title,body,state,updated) VALUES(?,?,?,?)')
      .run(f.summary, body, state, updated).lastInsertRowid)
    const changed = old && (old.title !== f.summary || old.body !== body || old.updated !== updated || old.metadata !== metadata)
    if (changed) db.prepare('UPDATE local_issue SET title=?,body=?,state=?,updated=?,revision=revision+1 WHERE id=?')
      .run(f.summary, body, state, updated, id)
    if (!old?.visible || changed) db.exec('UPDATE jira_sync_state SET generation=generation+1')
    db.prepare('INSERT INTO issue_external_ref VALUES(?,?,?,?,?,1) ON CONFLICT(issue) DO UPDATE SET ' +
      'key=excluded.key,metadata=excluded.metadata,seen=excluded.seen,visible=1').run(id, row.id, row.key, metadata, Date.now())
    this.checked(id)
    this.store.afterCommit(() => this.applied.set(id, strict ? ++this.sequence : seq))
  }
  private client(signal: AbortSignal) { return this.jira.accounts.client(this.binding.accountId, signal) }
  protected async retrieve(id: number, force: boolean, signal: AbortSignal) {
    try { await this.verify(id, force, signal) }
    catch (error) {
      if (error instanceof CliError && error.code === 404 && !signal.aborted && this.reference(id)) {
        throw new CliError('Jira Issue missing, moved or no longer matches JQL', 404)
      }
      throw error
    }
  }
  private async verify(id: number, force: boolean, signal: AbortSignal) {
    const external = this.reference(id)?.externalId
    if (!external) throw new IssueConflict('Unknown Jira Issue. Search by key first.')
    const seq = ++this.sequence
    const client = await this.client(signal)
    const row = await client.detail(external)
    if (row.id !== external || row.fields.project.id !== this.binding.projectId) throw new CliError('Jira Issue moved outside the binding', 404)
    if (this.binding.jql) {
      const { rows } = await client.search(this.binding, 'id = ' + external, '', external, 1)
      if (rows.length !== 1 || rows[0]!.id !== external) throw new CliError('Jira Issue no longer matches JQL', 404)
      if (Date.parse(rows[0]!.fields.updated) !== Date.parse(row.fields.updated)) throw new IssueConflict('Jira search is catching up. Retry later.')
    }
    signal.throwIfAborted()
    this.store.atomic(() => {
      this.save(row, seq, force)
      this.store.db.exec('UPDATE jira_sync_state SET blocked=0')
    })
  }
  protected async lookup(q: string, signal: AbortSignal) {
    const seq = ++this.sequence, client = await this.client(signal)
    const term = this.isKey(q) ? 'key = ' + q.toUpperCase() : 'summary ~ "' + q.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim() + '"'
    const { rows } = await client.search(this.binding, term)
    signal.throwIfAborted()
    this.store.atomic(() => {
      for (const row of rows) this.save(row, seq, false)
      this.checked(search)
    })
  }
  protected async pages(signal: AbortSignal, older: boolean) {
    const start = Date.now(), state = this.state()
    const last = Number(this.store.db.prepare('SELECT reconciled FROM jira_scope').get()!.reconciled)
    const full = older || !state.checkpoint || !state.nextPage && start - last >= 1800000
    const previous = this.meta(history)
    const since = Math.max(3, Math.ceil((start - Number(state.checkpoint)) / 60000) + 3)
    const extra = full ? '' : 'updated >= "-' + since + 'm"'
    let cursor = older ? previous.path : ''
    const client = await this.client(signal)
    const visited = new Set<string>()
    do {
      if (visited.has(cursor)) throw new CliError('Repeated Jira pagination cursor', 422)
      visited.add(cursor)
      const seq = ++this.sequence
      const response = await client.search(this.binding, extra, cursor).catch(error => {
        // An expired history token must not permanently strand a partial cache.
        if (older && error instanceof CliError && error.code === 400 && !signal.aborted)
          this.store.db.exec("UPDATE jira_sync_state SET checkpoint='',nextPage=1")
        throw error
      })
      signal.throwIfAborted()
      this.store.atomic(() => {
        for (const row of response.rows) this.save(row, seq, false)
        if (full) {
          const began = older ? Number(previous.etag) : start
          this.checked(history, response.next, String(began))
          this.store.db.prepare('UPDATE jira_sync_state SET nextPage=?').run(response.next ? 2 : 0)
          if (!response.next) {
            const gone = this.store.db.prepare('UPDATE issue_external_ref SET visible=0 WHERE visible=1 AND seen<?').run(began)
            if (gone.changes) this.store.db.exec('UPDATE jira_sync_state SET generation=generation+1')
            this.store.db.prepare('UPDATE jira_scope SET reconciled=?').run(start)
          }
        }
        if (!older && (full || !response.next)) {
          this.store.db.prepare('UPDATE jira_sync_state SET checkpoint=?,blocked=0').run(String(start))
          this.checked(list)
        }
      })
      cursor = response.next
    } while (!full && cursor)
  }
}
