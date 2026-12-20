/** GitLab project cache. The local numeric key is the project IID, pinned to a verified immutable remote ID. */
import { CliError } from '../infra/commands.ts'
import type { Store } from './store.ts'
import type { GitlabAccounts } from './gitlab-accounts.ts'
import type { IssueSyncScheduler } from './github-sync.ts'
import { IssueConflict } from './issues.ts'
import { issueNumber, list, history, search } from './issue-provider.ts'
import { ScopedIssues } from './scoped-issues.ts'
import { inScope, gitlabPeople, type GitlabProject, type GitlabSnapshot } from './gitlab-client.ts'

export interface GitlabCacheOptions {
  binding: GitlabProject; accounts: Pick<GitlabAccounts, 'client'>; scheduler: IssueSyncScheduler
  busy(externalId: string): boolean
}
export interface GitlabReference {
  externalId: string; key: string; url: string; status: string; type: string; dispatchable: boolean; confidential: boolean
  labels: string[]; assignees: string[]; assigned: boolean; archived?: boolean; author?: string; milestone?: string; due?: string
  created?: string; comments?: number
}
function parseFilter(query: string) {
  const labels: string[] = []
  let assignee = '', milestone = '', state = ''
  const text = query.replace(/(?:^|\s)(label|assignee|milestone|state):(?:"([^"]+)"|(\S+))/gi, (_, name: string, phrase: string, word: string) => {
    const value = phrase || word
    switch (name.toLowerCase()) {
      case 'label': labels.push(value); break
      case 'assignee': assignee = value.replace(/^@/, ''); break
      case 'milestone': milestone = value; break
      case 'state': state = value === 'opened' ? 'open' : value; break
    }
    return ' '
  }).trim()
  return { text, labels, assignee, milestone, state }
}

/** On every path, apply the same membership rules before storing a response. */
export class GitlabIssues extends ScopedIssues<GitlabReference> {
  readonly name = 'GitLab'
  private readonly binding: GitlabProject
  constructor(store: Store, private readonly gitlab: GitlabCacheOptions) {
    const b = gitlab.binding
    super(store, gitlab, 'gitlab', JSON.stringify([b.accountId,b.userId,b.filters]))
    this.binding = b
  }
  metadata(id: number) {
    const gitlab = this.reference(id)
    return gitlab ? { gitlab, external: this.external(gitlab) } : {}
  }
  exact(query: string) {
    const { text } = parseFilter(query)
    const { site, path } = this.binding
    if (text.startsWith(path + '#')) return issueNumber(text.slice(path.length))
    const prefix = site + '/' + path + '/-/issues/'
    if (!text.startsWith(prefix)) return issueNumber(text)
    return issueNumber(/^([1-9]\d*)\/?(?:[?#].*)?$/.exec(text.slice(prefix.length))?.[1] ?? '')
  }
  rows(query: string, state: string, offset: number) {
    const f = parseFilter(query)
    const conditions = ['r.visible=1'], args: (string | number)[] = []
    const where = (clause: string, value: string | number) => { conditions.push(clause); args.push(value) }
    const iid = this.exact(query)
    if (iid) where('i.id=?', iid)
    else if (f.text) {
      where('(instr(lower(i.title),lower(?)) OR instr(lower(i.body),lower(?)))', f.text)
      args.push(f.text)
    }
    for (const filter of [state, f.state]) if (filter) where('i.state=?', filter)
    for (const label of f.labels.slice(0,40)) where("EXISTS(SELECT 1 FROM json_each(r.metadata,'$.labels') WHERE value=? COLLATE NOCASE)", label)
    if (f.assignee === 'me') conditions.push("r.metadata ->> '$.assigned'=1")
    else if (f.assignee) where("EXISTS(SELECT 1 FROM json_each(r.metadata,'$.assignees') WHERE value=? COLLATE NOCASE)", f.assignee)
    if (f.milestone) where("r.metadata ->> '$.milestone'=? COLLATE NOCASE", f.milestone)
    return this.store.db.prepare('SELECT i.id,i.title,i.state,i.revision,i.updated FROM local_issue i ' +
      'JOIN issue_external_ref r ON i.id=r.issue WHERE ' + conditions.join(' AND ') +
      ' ORDER BY i.updated DESC,i.id DESC LIMIT 51 OFFSET ?').all(...args, offset)
  }
  private async client(signal: AbortSignal) {
    const api = await this.gitlab.accounts.client(this.binding.accountId, signal)
    const project = await api.project(this.binding.projectId).catch(error => {
      if (error instanceof CliError && error.code === 404) throw new CliError('GitLab project no longer accessible', 403)
      throw error
    })
    return { api, path: project.path_with_namespace, archived: !!project.archived }
  }
  private save(row: GitlabSnapshot, project: { path: string; archived: boolean }, seq: number, strict = false) {
    const db = this.store.db, id = row.iid, binding = this.binding
    if (!strict && (this.applied.get(id) ?? 0) > seq) return
    const old = db.prepare('SELECT i.updated,r.externalId,r.metadata,r.visible FROM local_issue i JOIN issue_external_ref r ON r.issue=i.id WHERE i.id=?').get(id)
    if (old && old.externalId !== String(row.id)) throw new CliError('GitLab Issue identity changed', 404)
    const updated = new Date(row.updated_at).toISOString()
    if (old && String(old.updated) > updated) {
      if (strict) throw new IssueConflict('GitLab returned an older Issue. Refresh before dispatch.')
      return
    }
    if (!inScope(binding, row)) {
      if (old?.visible) this.invalidate(id, 'missing')
      return
    }
    const state = row.state === 'opened' ? 'open' : 'closed', people = gitlabPeople(row)
    const assigned = people.some(p => p.id === binding.userId)
    const ref: GitlabReference = {
      externalId: String(row.id), key: '#' + id, url: binding.site + '/' + project.path + '/-/issues/' + id,
      status: row.state, type: row.issue_type ?? 'issue', labels: row.labels, confidential: row.confidential, assigned, archived: project.archived,
      assignees: people.map(a => a.username), author: row.author?.username, milestone: row.milestone?.title,
      due: row.due_date ?? undefined, created: row.created_at, comments: row.user_notes_count,
      dispatchable: !project.archived && state === 'open' && (!binding.filters.assignedToMe || assigned) &&
        binding.filters.dispatchLabels.every(label => row.labels.includes(label)),
    }
    const metadata = JSON.stringify(ref)
    const result = db.prepare('INSERT INTO local_issue(id,title,body,state,updated) VALUES(?,?,?,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,state=excluded.state,updated=excluded.updated,' +
      'revision=revision+1 WHERE title<>excluded.title OR body<>excluded.body OR state<>excluded.state OR updated<>excluded.updated OR ?')
      .run(id,row.title,row.description ?? '',state,updated,Number(metadata !== old?.metadata))
    if (!old?.visible || result.changes) db.exec('UPDATE gitlab_sync_state SET generation=generation+1')
    db.prepare('INSERT INTO issue_external_ref VALUES(?,?,?,?,?,1) ON CONFLICT(issue) DO UPDATE SET ' +
      'metadata=excluded.metadata,seen=excluded.seen,visible=1').run(id,ref.externalId,ref.key,metadata,Date.now())
    this.checked(id)
    this.store.afterCommit(() => this.applied.set(id, strict ? ++this.sequence : seq))
  }
  protected async retrieve(id: number, force: boolean, signal: AbortSignal) {
    const seq = ++this.sequence, client = await this.client(signal)
    const row = await client.api.detail(this.binding, id)
    signal.throwIfAborted()
    this.store.atomic(() => {
      this.save(row, client, seq, force)
      this.store.db.exec('UPDATE gitlab_sync_state SET blocked=0')
    })
  }
  protected async lookup(q: string, signal: AbortSignal) {
    const seq = ++this.sequence, client = await this.client(signal)
    const f = parseFilter(q)
    const params: Record<string,string> = {}
    if (f.text) params.search = f.text
    if (f.labels.length && !this.binding.filters.labels.length) params.labels = f.labels.join(',')
    if (f.assignee === 'me' && !this.binding.filters.assignee) params.assignee_id = String(this.binding.userId)
    if (f.milestone && !this.binding.filters.milestone) params.milestone = f.milestone
    const result = await client.api.page(this.binding, '', params)
    signal.throwIfAborted()
    this.store.atomic(() => {
      for (const row of result.rows) this.save(row, client, seq)
      this.checked(search)
    })
  }
  protected async pages(signal: AbortSignal, older: boolean) {
    const start = Date.now(), state = this.state(), previous = this.meta(history)
    const last = Number(this.store.db.prepare('SELECT reconciled FROM gitlab_scope').get()!.reconciled)
    const full = older || !state.checkpoint || !state.nextPage && start - last >= 1800000
    const began = older ? Number(previous.etag) : start
    const extra: Record<string,string> = { updated_before: new Date(began).toISOString() }
    if (!full) extra.updated_after = new Date(Number(state.checkpoint) - 60000).toISOString()
    let cursor = older ? previous.path : ''
    const client = await this.client(signal)
    const visited = new Set<string>()
    do {
      if (visited.has(cursor)) throw new CliError('Repeated GitLab pagination cursor', 422)
      visited.add(cursor)
      const seq = ++this.sequence
      const page = await client.api.page(this.binding, cursor, extra).catch(error => {
        if (older && error instanceof CliError && [400,422].includes(error.code ?? 0) && !signal.aborted)
          this.store.db.exec("UPDATE gitlab_sync_state SET checkpoint='',nextPage=1")
        throw error
      })
      signal.throwIfAborted()
      this.store.atomic(() => {
        for (const row of page.rows) this.save(row, client, seq)
        if (full) {
          this.checked(history, page.next, String(began))
          this.store.db.prepare('UPDATE gitlab_sync_state SET nextPage=?').run(page.next ? 2 : 0)
          if (!page.next) this.completeScan(began, start)
        }
        if (!older && (full || !page.next)) {
          this.store.db.prepare('UPDATE gitlab_sync_state SET checkpoint=?,blocked=0').run(String(start))
          this.checked(list)
        }
      })
      cursor = page.next
    } while (!full && cursor)
  }
}
