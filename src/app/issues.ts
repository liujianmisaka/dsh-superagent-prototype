/** Single-operator issues share the orchestrator connection so dispatch and its source message commit together. */
import { GithubIssues, type GithubCacheOptions } from './github-issues.ts'
import { JiraIssues, type JiraCacheOptions } from './jira-issues.ts'
import { GitlabIssues, type GitlabCacheOptions } from './gitlab-issues.ts'
import { IssueProvider, type ProviderMetadata, type RemoteIssues, type SyncStatus } from './issue-provider.ts'
import { z } from 'zod'
import { key, latestAssignment, type Engine, type OutboundMessage, type Ticket } from '../core/index.ts'
import { ticketStage } from '../core/stage.ts'
import type { Commands } from '../infra/commands.ts'
import { localBase } from '../infra/local-git.ts'
import { executionMode } from '../workflow.ts'
import { directMode } from '../execution-mode.ts'
import { sameDirectory } from '../infra/environment.ts'
import { KV } from '../kv.ts'
import { allowedSender } from '../policy.ts'
import type { SourceKind } from '../sources/kind.ts'
import type { Store } from './store.ts'

const actor = { source: 'local', id: 'operator' }
const fields = { title: z.string().trim().min(1).max(240), body: z.string().trim().max(24000) }
const revision = z.number().int().positive()
const action = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create'), ...fields }),
  z.object({ kind: z.literal('edit'), revision, ...fields }),
  z.object({ kind: z.enum(['close', 'reopen']), revision }),
  z.object({ kind: z.literal('comment'), text: z.string().trim().min(1).max(24000) }),
  z.object({ kind: z.literal('send'), revision, text: z.string().trim().max(24000), environment: executionMode.optional() }),
])
const request = z.object({ requestId: z.string().min(1).max(100), action })
export type IssueRequest = z.infer<typeof request>
type AgentState = 'none' | 'pending' | 'planning' | 'approval' | 'running' | 'queued' | 'paused' | 'completed'
  | 'failed' | 'blocked' | 'attention' | 'cancelled' | 'waiting' | 'ended'
export interface Issue extends ProviderMetadata { id: number; title: string; body: string; state: 'open' | 'closed'; revision: number; updated: string }
interface Message { id: string; author: string; text: string; at: string; kind: string; triggerId: string | null }
/** The client must refresh its issue or choose a different operation. */
export class IssueConflict extends Error {}

export function bindLocalStore(store: Store, repository?: string): void {
  const bound = store.get(KV.runtime.localRepository)
  if (bound && (!repository || !sameDirectory(bound, repository)) || repository && !bound && store.get(KV.runtime.masterId))
    throw new Error('Use a separate stateDir for each local repository and GitHub deployment')
  if (!repository) return
  store.atomic(() => {
    if (!bound) {
      store.set(KV.runtime.localRepository, repository)
      const settings = store.settings()
      settings.policy.sources.local ??= { allowed: [{ id: actor.id }], admission: {} }
      store.saveSettings(settings)
    }
    // Additive local-only tables. No changes to the shared schema or existing GitHub profiles.
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS local_issue (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', revision INTEGER NOT NULL DEFAULT 1, updated TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_message (id TEXT PRIMARY KEY, issue INTEGER NOT NULL, author TEXT NOT NULL,
        text TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, triggerId TEXT UNIQUE);
      CREATE INDEX IF NOT EXISTS local_thread ON local_message(issue);
      CREATE TABLE IF NOT EXISTS local_request (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, issue INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS local_delivery (ticket TEXT NOT NULL, assignment TEXT PRIMARY KEY, head TEXT NOT NULL, summary TEXT NOT NULL);
    `)
  })
}

/** Local issue persistence and Source adapter for a single deployment. */
export class LocalIssues {
  readonly provider: IssueProvider
  readonly remote?: RemoteIssues
  constructor(private readonly store: Store, private readonly commands: Commands,
    private readonly host: { scope?: string; github?: GithubCacheOptions; jira?: JiraCacheOptions; gitlab?: GitlabCacheOptions; engine: Pick<Engine, 'receive'>; enabled(): boolean; requestPass(): void }) {
    if ([host.jira, host.github, host.gitlab].filter(Boolean).length > 1) throw new IssueConflict('Choose one Issue provider')
    if (host.gitlab) this.remote = new GitlabIssues(store, host.gitlab)
    if (host.jira) this.remote = new JiraIssues(store, host.jira)
    if (host.github) this.remote = new GithubIssues(store, commands, host.github)
    this.provider = this.remote ?? new IssueProvider(store)
  }

  async browse(query: string, state: string, offset: number) {
    this.remote?.browse(query)
    return this.list(query, state, offset)
  }
  async read(id: number, offset: number) {
    await this.remote?.read(id)
    return this.detail(id, offset)
  }

  list(query: string, state: string, offset: number) {
    const status = this.sync(this.provider.exact(query))
    if (status.sync?.blocked) return { items: [], more: false, ...status }
    const rows = this.provider.rows(query, state, offset) as unknown as Omit<Issue, 'body'>[]
    // Only project the newest run's status. Never hydrate whole workflow snapshots or refresh each remote issue.
    const latest = this.store.db.prepare(`SELECT active, value ->> '$.state' AS state, value ->> '$.updated' AS updated,
      value ->> '$.paused' AS paused, EXISTS (SELECT 1 FROM json_each(workflow_run.value, '$.nodes') n
        WHERE n.value ->> '$.state' = 'blocked') AS blocked
      FROM workflow_run WHERE issue=? ORDER BY rowid DESC LIMIT 1`)
    const items = rows.slice(0, 50).map(row => {
      const run = latest.get(row.id)
      const agent = this.agentStatus(row.id, run)
      return { ...row, ...this.provider.metadata(row.id), agent }
    })
    return { items, more: rows.length > 50, ...status }
  }

  private sync(id?: number): { sync?: SyncStatus } {
    return this.remote ? { sync: this.remote.status(id) } : {}
  }

  private agentStatus(id: number, run?: Record<string, unknown>): AgentState {
    if (run?.active) {
      if (run.paused) return 'paused'
      if (run.state === 'approval') return 'approval'
      if (run.blocked) return 'blocked'
      return run.state === 'planning' ? 'planning' : 'running'
    }
    const threads = [this.store.threads.get('local:' + id), this.provider.githubThreads ? this.store.threads.get('github:' + id) : undefined]
    if (threads.some(thread => thread?.evaluating || thread?.pending.length)) return 'pending'
    let last: Ticket | undefined
    for (const thread of threads) for (const key of thread?.subscriptions ?? []) {
      if (thread?.context?.includes(key)) continue
      const ticket = this.store.tickets.get(key)
      if (!ticket) continue
      const stage = ticketStage(ticket)
      if (stage.stage === 'working') return stage.action ?? 'running'
      if (stage.stage === 'person') return stage.action === 'failed' ? 'failed' : stage.action === 'blocked' ? 'blocked' : 'attention'
      if (stage.stage === 'idle') return 'waiting'
      if (!last || last.updatedAt < ticket.updatedAt) last = ticket
    }
    if (run && (!last || last.updatedAt <= String(run.updated))) return run.state === 'completed' ? 'completed' : 'cancelled'
    if (!last) return 'none'
    return last.ended?.outcome === 'completed' || last.ended?.outcome === 'merged' ? 'completed' : 'ended'
  }
  enabled(): boolean { return this.host.enabled() && !!allowedSender(this.store.settings(), actor) }
  canDispatch(issue: Issue) {
    return issue.state === 'open' && this.enabled() && this.provider.dispatchable(issue.id)
  }
  assertFree(id: number) {
    this.provider.assertFree(id)
  }
  issue(id: number): Issue {
    const issue = this.store.db.prepare('SELECT * FROM local_issue WHERE id=?').get(id)
    if (!issue) throw new IssueConflict('Issue not found')
    return { ...issue as unknown as Issue, ...this.provider.metadata(id) }
  }
  private messages(id: number, offset: number, limit: number) {
    return this.store.db.prepare('SELECT * FROM local_message WHERE issue=? ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(id, limit, offset) as unknown as Message[]
  }
  /** Called inside the same transaction as dispatch so concurrent panel requests cannot start competing work. */
  dispatchState(id: number): 'idle' | 'pending' | 'direct' | 'workflow' {
    if (this.store.db.prepare('SELECT 1 FROM workflow_run WHERE issue=? AND active=1').get(id)) return 'workflow'
    const threads = [this.store.threads.get('local:' + id), this.provider.githubThreads ? this.store.threads.get('github:' + id) : undefined]
    if (threads.some(thread => thread?.evaluating || thread?.pending.length)) return 'pending'
    const live = threads.some(thread => thread?.subscriptions.some(ticket => {
      const work = this.store.tickets.get(ticket)
      return work && !work.ended && !thread.context?.includes(ticket)
    }))
    return live ? 'direct' : 'idle'
  }
  detail(id: number, offset = 0) {
    const issue = this.issue(id)
    const thread = this.store.threads.get('local:' + id)
    const github = this.provider.githubThreads ? this.store.threads.get('github:' + id) : undefined
    const tickets = [...new Set([...thread?.subscriptions ?? [], ...github?.subscriptions ?? []])].flatMap(ticketId => {
      const ticket = this.store.tickets.get(ticketId)
      if (!ticket) return []
      const execution = ticket.execution
      const base = this.store.triggers.get(ticket.origin.triggerId)?.meta.localBase
      const deliveries = this.store.db.prepare('SELECT head, summary FROM local_delivery WHERE ticket=? ORDER BY rowid DESC')
        .all(ticketId) as unknown as { head: string; summary: string }[]
      return [{ id: ticketId, title: ticket.title, status: ticket.ended?.outcome ?? latestAssignment(ticket)?.report?.state ?? ticketStage(ticket).stage,
        summary: latestAssignment(ticket)?.report?.summary, environment: execution?.mode ?? 'isolated',
        branch: execution && (execution.mode === 'read-only' ? undefined : execution.branch ?? 'agent/' + execution.name), directory: execution?.directory,
        base: execution?.mode !== 'read-only' && typeof base === 'string' ? base : undefined, deliveries }]
    })
    const messages = this.messages(id, offset, 51)
    return { ...this.sync(id), issue, tickets, dispatch: this.dispatchState(id), thread: github && !thread ? 'github' : 'local', messages: messages.slice(0, 50).reverse(), more: messages.length > 50, pending: !!(thread?.evaluating || thread?.pending.length || github?.evaluating || github?.pending.length) }
  }
  recordDelivery(ticket: Ticket, head: string, summary: string): void {
    const assignment = latestAssignment(ticket)
    if (!assignment) throw new IssueConflict('Missing ticket assignment')
    this.store.db.prepare('INSERT OR REPLACE INTO local_delivery VALUES(?,?,?,?)').run(ticket.id, assignment.id, head, summary)
  }

  /** Only compare a recorded delivery to its original snapshot. Never pass user-supplied revisions to Git. */
  async diff(id: number, ticketId: string, head: string) {
    const thread = this.store.threads.get('local:' + id)
    const ticket = this.store.tickets.get(ticketId)
    const base = ticket && this.store.triggers.get(ticket.origin.triggerId)?.meta.localBase
    const delivery = this.store.db.prepare('SELECT head FROM local_delivery WHERE ticket=? AND head=?').get(ticketId, head)
    if (!thread?.subscriptions.includes(ticketId) || !delivery || typeof base !== 'string'
      || !/^[0-9a-f]{40,64}$/.test(base) || !/^[0-9a-f]{40,64}$/.test(head)) throw new IssueConflict('Unknown delivery')
    const patch = await this.commands.git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', '--patch', base, String(delivery.head), '--'],
      this.commands.checkout)
    return { text: patch.slice(0, 100000), truncated: patch.length > 100000 }
  }

  async change(id: number | undefined, input: unknown): Promise<{ id: number }> {
    const { requestId, action } = request.parse(input)
    if ((id === undefined) !== (action.kind === 'create')) throw new IssueConflict('Invalid issue operation')
    const fingerprint = key(String(id), JSON.stringify(action))
    const prior = () => {
      const row = this.store.db.prepare('SELECT * FROM local_request WHERE id=?').get(requestId)
      if (row && row.fingerprint !== fingerprint) throw new IssueConflict('Request ID was already used')
      return row && { id: Number(row.issue) }
    }
    const previous = prior()
    if (previous) return previous
    if (this.remote) {
      if (action.kind !== 'send' || !id) throw new IssueConflict('Manage this issue on ' + this.remote.name)
      await this.remote.refresh(id, true)
    }
    const base = action.kind === 'send' ? await localBase(this.commands) : undefined
    const branch = action.kind === 'send' && action.environment === 'in-place'
      ? (await this.commands.git(['branch', '--show-current'], this.commands.checkout)).trim() : undefined
    if (branch === '') throw new IssueConflict('原地开发需要切换到本地分支 / In-place work requires a local branch')
    return this.store.atomic(() => {
      const replay = prior()
      if (replay) return replay
      const now = new Date().toISOString(), db = this.store.db
      if (action.kind === 'create') {
        id = Number(db.prepare('INSERT INTO local_issue(title,body,updated) VALUES(?,?,?)').run(action.title, action.body, now).lastInsertRowid)
      } else {
        const issue = this.issue(id!)
        if ('revision' in action && action.revision !== issue.revision) throw new IssueConflict('Issue changed. Reload before submitting.')
        if (action.kind === 'comment' || action.kind === 'send') {
          const send = action.kind === 'send'
          if (send && !this.canDispatch(issue))
            throw new IssueConflict('Dispatch requires an open issue, the local source and an allowed operator')
          if (send) {
            this.assertFree(issue.id)
            const state = this.dispatchState(issue.id)
            if (state === 'direct' && action.environment && action.environment !== 'auto')
              throw new IssueConflict('已有工单不能切换执行环境 / Cannot change environment on a follow-up')
            if (state === 'workflow' || state === 'pending')
              throw new IssueConflict('This issue already has a pending request or active workflow')
            if (state === 'direct') {
              const last = db.prepare("SELECT text FROM local_message WHERE issue=? AND kind='send' ORDER BY rowid DESC LIMIT 1").get(issue.id)
              if (!action.text || action.text === last?.text)
                throw new IssueConflict('Already dispatched. Enter a new follow-up instruction.')
            }
          }
          const message = key('local-message', ...this.host.scope ? [this.host.scope] : [], requestId)
          const triggerId = send ? key('local', message) : null
          const text = action.text || [issue.external ? issue.external.key + ' ' + issue.title : issue.title, issue.body].filter(Boolean).join('\n\n')
          db.prepare('INSERT INTO local_message VALUES(?,?,?,?,?,?,?)').run(message, issue.id, actor.id, text, now, action.kind, triggerId)
          if (triggerId && send) {
            const number = String(issue.id)
            const result = this.host.engine.receive({ id: triggerId, source: 'local', threads: [{ source: 'local', id: number }],
              actor, human: true, addressed: 'direct', at: now, text, meta: { message, number, localBase: base,
                environment: directMode(action.environment, issue, action.text), ...(branch ? { branch } : {}) },
              channel: { source: 'local', thread: 'local:' + number, address: { number } } })
            if (result !== 'stored') throw new IssueConflict('Issue could not be dispatched')
            this.store.afterCommit(() => this.host.requestPass())
          }
        } else if (action.kind === 'edit') {
          db.prepare('UPDATE local_issue SET title=?, body=?, revision=revision+1 WHERE id=?').run(action.title, action.body, issue.id)
        } else {
          db.prepare('UPDATE local_issue SET state=?, revision=revision+1 WHERE id=?').run(action.kind === 'close' ? 'closed' : 'open', issue.id)
        }
        if (!this.remote) db.prepare('UPDATE local_issue SET updated=? WHERE id=?').run(now, issue.id)
        if (this.store.threads.get('local:' + issue.id)) this.store.threads.describe('local:' + issue.id, { label: this.provider.label(issue.id) + ' ' + this.issue(issue.id).title })
      }
      db.prepare('INSERT INTO local_request VALUES(?,?,?)').run(requestId, fingerprint, id!)
      return { id: id! }
    })
  }

  private reply(message: OutboundMessage): 'sent' | 'gone' {
    return this.store.atomic(() => {
      const id = Number(message.channel.address.number), db = this.store.db
      if (!db.prepare('SELECT id FROM local_issue WHERE id=?').get(id)) return 'gone'
      const now = new Date().toISOString()
      const inserted = db.prepare('INSERT OR IGNORE INTO local_message VALUES(?,?,?,?,?,?,NULL)')
        .run('out:' + message.id, id, 'agent', message.text, now, message.kind)
      if (inserted.changes && !this.remote) db.prepare('UPDATE local_issue SET updated=? WHERE id=?').run(now, id)
      return 'sent'
    })
  }

  kind(): SourceKind {
    return {
      kind: 'local', title: this.remote ? { zh: '面板派发', en: 'Panel dispatch' } : { zh: '本地 Issue', en: 'Local issues' }, description: { zh: '接收面板中明确发送给智能体的请求。', en: 'Requests sent from the local issues panel.' },
      schema: z.object({}).strict(), fields: [], health: [],
      policy: {
        schema: z.object({ allowed: z.array(z.object({ id: z.literal('operator') })).default([]) }),
        fields: [{ key: 'allowed', type: 'rows', label: { zh: '允许派发的本地用户', en: 'Local operators' },
          columns: [{ key: 'id', type: 'text', pattern: 'operator', label: { zh: '用户 (operator)', en: 'User (operator)' } }] }],
        explicit: { zh: '本地用户点击发送给智能体。', en: 'The operator sends the request to the agent.' },
      },
      find: query => {
        const id = this.provider.exact(query) ?? (/^#?\d+$/.test(query) ? query.replace(/^#/, '') : undefined)
        return { threads: id ? ['local:' + id] : [], terms: [] }
      },
      channel: {
        send: async (_, message) => this.reply(message),
        link: ({ number }) => {
          const label = this.provider.label(Number(number))
          return this.remote ? { url: this.remote.url(Number(number)), label: { zh: this.remote.name + ' ' + label, en: this.remote.name + ' ' + label } }
            : { url: '', label: { zh: '本地 ' + label, en: 'Local ' + label } }
        },
      },
      threadContext: {
        messageId: trigger => String(trigger.meta.message),
        read: async (_, trigger, part, cursor) => {
          const id = Number(trigger.meta.number), issue = this.issue(id), offset = Number(cursor ?? 0)
          const rows = this.messages(id, offset, 21)
          const messages = part === 'thread' ? rows.slice(0, 20).reverse().map(row => ({
            id: row.id, from: row.author, text: row.text, at: row.at, ...row.author === 'agent' ? { bot: true as const } : {},
          })) : [{ id: 'issue-' + id, from: actor.id, text: (issue.external ? issue.external.key + ' ' + issue.external.status + ' ' + issue.external.url + '\n' : '') + issue.title + '\n' + issue.body, at: issue.updated }]
          return { messages, body: { messages }, ...part === 'thread' && rows.length > 20 ? { next: String(offset + 20) } : {} }
        },
      },
    }
  }
}
