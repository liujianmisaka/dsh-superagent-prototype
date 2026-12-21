/** Project issue management. Editing and commenting never dispatch a request. */
import { Badge, Filters, Glyph } from '../../packages/panel-ui/workbench.tsx'
import type { ApiResponse } from '../app/api.ts'
import { useEffect, useRef, useState } from 'react'
import type { SyncRequest, SyncStatus } from '../app/issue-provider.ts'
import type { GitlabProject } from '../app/gitlab-client.ts'
import { GitlabDescription } from './gitlab.tsx'
import type { JiraProject } from '../app/jira-client.ts'
import type { Issue, IssueRequest } from '../app/issues.ts'
import { ApiError, randomId, usePoll } from './api.ts'
import { Button, Input } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { DispatchPanel, environmentName } from './workflows.tsx'
import { Markdown } from './markdown-view.tsx'

export function IssuesPage({ id, repository, template, jira, gitlab }: { gitlab?: GitlabProject; jira?: JiraProject; template?: string; id?: string; repository?: string }) {
  const { t, navigate } = usePanel()
  const [full, expand] = useState(false)
  const creating = id === 'new' && !repository && !jira && !gitlab
  const selected = id !== 'new' ? id : undefined
  const zh = t('lang') === 'zh'
  const [generation, bump] = useState(0)
  const detail = useRef<HTMLDivElement>(null)
  useEffect(() => {
    detail.current?.closest('.wb-content')?.scrollTo?.(0, 0)
  }, [id])
  return <>
    {template && !selected && <div className="wb-bar">
      <span className="dt-hint">{zh ? '选择 Issue 后预选流程，不会自动派发' : 'Select an issue to prefill the workflow without dispatch'} · {template}</span>
      <Button onClick={() => navigate({ page: 'issues', id }, true)}>{zh ? '清除预选' : 'Clear selection'}</Button>
    </div>}
    <div className="dt-issues" data-detail={!!selected || creating} data-full={!!selected && full}>
    <IssueList gitlab={gitlab} jira={jira} template={template} repository={repository} selected={selected} generation={generation} />
    {(selected || creating) && <div ref={detail} className="dt-section">
      <div className="wb-bar">
        <Button onClick={() => navigate({ page: 'issues', query: template ? { template } : undefined }, true)}>← {gitlab ? 'GitLab Issue' : jira ? 'Jira Issue' : repository ? 'GitHub Issue' : t('tab.issues')}</Button>
        {selected && <Button className="dt-expand" aria-pressed={full} onClick={() => expand(!full)}>{full ? zh ? '恢复分栏' : 'Split view' : zh ? '全宽阅读' : 'Full width'}</Button>}
      </div>
      {creating ? <Editor template={template} key="new" /> : selected && <Detail gitlab={gitlab} jira={jira} template={template} key={selected} id={selected} repository={repository} changed={() => bump(v => v + 1)} />}
    </div>}
  </div></>
}

function Paging({ offset, more, move }: { offset: number; more: boolean; move: (offset: number) => void }) {
  const { t } = usePanel()
  return offset || more ? <div className="dt-toolbar">
    <Button disabled={!offset} onClick={() => move(offset - 50)}>{t('issues.prev')}</Button>
    <Button disabled={!more} onClick={() => move(offset + 50)}>{t('issues.next')}</Button>
  </div> : null
}

const labels = {
  none: ['未派发', 'Not dispatched'], pending: ['评估中', 'Evaluating'], planning: ['规划中', 'Planning'],
  approval: ['待审批', 'Approval'], running: ['执行中', 'Running'], queued: ['排队中', 'Queued'],
  paused: ['已暂停', 'Paused'], completed: ['已完成', 'Completed'], failed: ['失败', 'Failed'],
  blocked: ['受阻', 'Blocked'], attention: ['待处理', 'Needs input'], cancelled: ['已取消', 'Cancelled'],
  waiting: ['等待中', 'Waiting'], ended: ['已结束', 'Ended'],
}
export function AgentStatus({ agent, zh }: { agent: ApiResponse<'GET issues'>['items'][number]['agent']; zh: boolean }) {
  if (!agent || !labels[agent]) return <span>—</span>
  return <Badge tone={agent === 'completed' ? 'success' : ['attention','approval','paused'].includes(agent) ? 'warn'
    : ['blocked','failed'].includes(agent) ? 'error' : ['running','pending','planning','queued'].includes(agent) ? 'info' : 'muted'}>
    {labels[agent][zh ? 0 : 1]}</Badge>
}

function SyncBar({ sync, reload, id, query, cached, jira, gitlab }: { gitlab?: GitlabProject; jira?: JiraProject;
  sync: SyncStatus; reload(): Promise<void>; id?: string; query?: string; cached: boolean
}) {
  const { t, call } = usePanel()
  const zh = t('lang') === 'zh'
  const service = gitlab ? 'GitLab' : jira ? 'Jira' : 'GitHub'
  const numeric = !jira && query && /^#?[1-9]\d*$/.test(query) ? query.replace('#', '') : undefined
  const { run, busy } = useAction(async (action: SyncRequest) => {
    const target = id ?? numeric
    if (query && query.length <= 200 && action.kind === 'refresh' &&
      (gitlab && !numeric && !sync.blocked || jira && /^[A-Z][A-Z0-9_]*-[1-9]\d*$/i.test(query))) await call('POST issues/sync', { body: { kind: 'search', query } })
    else if (target && action.kind === 'refresh') await call('POST issues/:id/sync', { id: target })
    else await call('POST issues/sync', { body: action })
    await reload()
  })
  const loading = sync.refreshing || !!sync.pendingSearch
  const time = (stamp: number) => new Date(stamp).toLocaleString(zh ? 'zh-CN' : 'en-US')
  const messages = {
    network: zh ? '无法连接 ' + service : service + ' unavailable',
    access: gitlab ? zh ? '请检查 GitLab 令牌和项目权限' : 'Check GitLab token and project access' : jira ? zh ? '请检查 Jira 登录和项目权限' : 'Check Jira login and project permissions' : zh ? '请检查 GitHub 登录和仓库权限' : 'Check GitHub login and repository access',
    rate: service + (zh ? ' 请求受限' : ' rate limit'),
    invalid: gitlab ? zh ? '请检查 GitLab 数据与筛选条件' : 'Check GitLab response and filters' : jira ? zh ? '请检查 Jira 数据与 JQL 条件' : 'Check Jira data and JQL' : zh ? 'GitHub 返回的数据无效' : 'Invalid GitHub response',
    missing: zh ? 'Issue 已删除或不可访问' : 'Issue missing or inaccessible',
  }
  const limited = sync.error === 'rate' && sync.retryAt > Date.now()
  return <div className="dt-sync wb-bar">
    <span className="dt-hint" role="status">
      {sync.error && <span className="dt-error">{messages[sync.error]} · </span>}
      {sync.pendingSearch ? (zh ? '正在搜索 ' : 'Searching ') + service :
        loading ? sync.hasCache ? zh ? '正在同步 · 显示缓存' : 'Syncing · cached' : zh ? '正在同步' : 'Syncing' : !id && sync.syncingHistory ? zh ? '正在补齐历史' : 'Loading history' :
          sync.blocked ? zh ? '缓存已锁定' : 'Cache locked' : (sync.error || sync.stale) && cached ? zh ? '显示缓存' : 'Showing cache' :
            sync.lastSuccess ? zh ? '已同步' : 'Synced' : zh ? '尚未同步' : 'Not synced'}
      {sync.lastSuccess > 0 && ' · ' + time(sync.lastSuccess)}
      {sync.retryAt > Date.now() && (zh ? ' · 下次重试 ' : ' · Retry after ') + time(sync.retryAt)}
      {!id && !numeric && !sync.historyComplete && !sync.blocked && (zh ? ' · 历史尚未同步完整' : ' · Partial history')}
    </span>
    <div className="wb-tools">
      <Button size="sm" disabled={busy || loading || limited} onClick={() => run({ kind: 'refresh' })}>
        {id ? zh ? '刷新详情' : 'Refresh issue' : zh ? '刷新' : 'Refresh'}</Button>
      {!id && !numeric && !sync.blocked && !sync.historyComplete && <>
        {query && <Button size="sm" disabled={busy || loading || limited || query.length > 200}
          onClick={() => run({ kind: 'search', query })}>{(zh ? '继续搜索 ' : 'Search ') + service}</Button>}
        <Button size="sm" disabled={busy || limited || sync.syncingHistory}
          onClick={() => run({ kind: 'history' })}>{zh ? '补齐历史' : 'Sync history'}</Button>
      </>}
    </div>
  </div>
}

function IssueList({ repository, selected, generation, template, jira, gitlab }: { gitlab?: GitlabProject; jira?: JiraProject; template?: string; repository?: string; selected?: string; generation: number }) {
  const { t, call, navigate } = usePanel()
  const zh = t('lang') === 'zh'
  const [state, filter] = useState('all'), [q, search] = useState(''), [offset, move] = useState(0)
  const [query, commit] = useState('')
  useEffect(() => {
    if (q.trim() === query) return
    const timer = setTimeout(() => { commit(q.trim()); move(0) }, 250)
    return () => clearTimeout(timer)
  }, [q, query])
  const key = JSON.stringify([query, state, offset])
  const list = useRef<HTMLElement>(null)
  const { data: latest, error, reload } = usePoll(async () => ({ key, page: await call('GET issues', {
    query: { q: query, state: state === 'all' ? '' : state, offset },
  }) }), [key, generation])
  const [accepted, accept] = useState<typeof latest>()
  const data = latest?.key === key ? latest.page : undefined
  const sync = data?.sync
  const previous = accepted?.key === key ? accepted.page : undefined
  const changed = (!jira && !gitlab || previous?.items.every(p => data?.items.some(v => v.id === p.id))) && !!sync && !!previous && !sync.blocked && previous.items.length > 0 &&
    (previous.items.length !== data!.items.length || previous.items.some((v, i) =>
      v.id !== data!.items[i]?.id || v.revision !== data!.items[i]?.revision))
  useEffect(() => {
    const container = list.current
    if (!changed || !container || Math.max(container.scrollTop, container.closest('.wb-content')?.scrollTop ?? 0) < 48) accept(latest)
  }, [changed, latest])
  const items = changed ? previous!.items.map(item => {
    const live = data?.items.find(v => v.id === item.id)
    return live ? { ...item, agent: live.agent } : item
  }) : data?.items
  useEffect(() => {
    if (!sync?.refreshing && !sync?.pendingSearch) return
    const timer = setInterval(() => { if (!document.hidden) void reload() }, 1500)
    return () => clearInterval(timer)
  }, [sync?.refreshing, sync?.pendingSearch, reload])
  return <section ref={list} className="dt-section dt-issue-list">
    <div className="wb-bar">
      <Filters label={zh ? 'Issue 状态' : 'Issue state'} value={state} change={v => { filter(v); move(0) }}
        options={(['all', 'open', 'closed'] as const).map(id => ({ id, label: t(`issues.${id}`) }))} />
      <div className="wb-tools">
        <Input type="search" value={q} placeholder={gitlab ? zh ? '标题、#编号或 Issue 链接' : 'Title, #IID or issue URL' : jira ? zh ? '搜索标题或 ' + jira.key + '-123' : 'Title or ' + jira.key + '-123' : t('issues.search')} aria-label={t('issues.search')} onChange={event => search(event.target.value)} />
        {gitlab ? <a target="_blank" rel="noreferrer" href={gitlab.site + '/' + gitlab.path + '/-/issues'}>GitLab ↗</a> : jira ? <a target="_blank" rel="noreferrer" href={jira.site + '/browse/' + jira.key}>{jira.key} ↗</a> : repository ? <a className="wb-primary" target="_blank" rel="noreferrer" href={'https://github.com/' + repository + '/issues/new'}>{t('issues.create')} ↗</a> :
          <Button variant="primary" onClick={() => navigate({ page: 'issues', query: template ? { template } : undefined, id: 'new' })} aria-label={t('issues.create')}>+ {t('issues.create')}</Button>}
      </div>
    </div>
    {error && <p role="alert" className="dt-error">{error.message}</p>}
    {gitlab && <details className="dt-project-options">
      <summary>{zh ? '筛选标签、负责人和里程碑' : 'Filter by label, assignee and milestone'}</summary>
      <div className="dt-filters">{(['label','assignee','milestone'] as const).map((key,i) =>
        <label key={key} className="dt-field">{zh ? ['标签','负责人','里程碑'][i] : key}
          <Input placeholder={['Bug','me','Release 1'][i]} value={q.match(new RegExp('(?:^|\\s)' + key + ':"([^"]*)"', 'i'))?.[1] ?? ''}
            onChange={event => {
              const term = event.target.value.replaceAll('"','')
              search((q.replace(new RegExp('(?:^|\\s)' + key + ':"[^"]*"', 'ig'), '').trim() + (term ? ' ' + key + ':"' + term + '"' : '')).trim())
            }} />
        </label>)}</div>
    </details>}
    {sync && <SyncBar gitlab={gitlab} jira={jira} sync={sync} reload={reload} query={query} cached={!!items?.length} />}
    {changed && <Button className="dt-issue-updates" variant="outline" onClick={() => {
      accept(latest)
      list.current?.scrollTo?.(0, 0)
      if (!selected) list.current?.closest('.wb-content')?.scrollTo?.(0, 0)
    }}>{zh ? '↑ Issue 列表有更新，点击查看' : '↑ Show updated issues'}</Button>}
    <div className="dt-issue-grid">
      <div className="dt-issue-line dt-issue-legend"><span>{gitlab ? gitlab.path : jira ? jira.projectName + (jira.jql ? ' · ' + jira.jql : '') : repository ?? (zh ? '议题' : 'Issue')}</span>
        <span>{zh ? 'Agent 状态' : 'Agent status'}</span><span>{zh ? '更新于' : 'Updated'}</span></div>
      {items?.map(issue => <button className="dt-issue-line" key={issue.id} type="button"
        aria-current={selected === String(issue.id) ? 'true' : undefined}
        onClick={() => navigate({ page: 'issues', query: template ? { template } : undefined, id: String(issue.id) }, !!selected)}>
        <span className="dt-issue-name">
          <span data-state={issue.state} aria-label={t(`issues.${issue.state}`)} title={t(`issues.${issue.state}`)} role="img">
            <Glyph name={issue.state === 'open' ? 'issues' : 'closed'} />
          </span>
          {issue.gitlab ? <span className="dt-jira-row">
            <small>{[issue.gitlab.key, issue.gitlab.confidential ? zh ? '机密' : 'Confidential' : '', ...issue.gitlab.labels,
              ...issue.gitlab.assignees.map(name => '@' + name), issue.gitlab.milestone].filter(Boolean).join(' · ')}</small>
            <span className="wb-truncate" title={issue.title}>{issue.title}</span>
          </span> : issue.jira ? <span className="dt-jira-row">
            <small>{issue.jira.key} · {issue.jira.status} · {issue.jira.type}{issue.jira.assignee && ' · ' + issue.jira.assignee}</small>
            <span className="wb-truncate" title={issue.title}>{issue.title}</span>
          </span> : <><span className="dt-hint">#{issue.id}</span>
            <span className="wb-truncate" title={issue.title}>{issue.title}</span></>}
        </span>
        <AgentStatus agent={issue.agent} zh={zh} />
        <time title={new Date(issue.updated).toLocaleString()} dateTime={issue.updated}>{new Date(issue.updated).toLocaleDateString(zh ? 'zh-CN' : 'en-US',
          { month: 'short', day: 'numeric' })}</time>
      </button>)}
    </div>
    {!error && !sync?.blocked && !sync?.refreshing && !sync?.pendingSearch && !items?.length && <p className="dt-hint">{t(data ? 'issues.empty' : 'loading')}</p>}
    <Paging offset={offset} more={!!data?.more} move={move} />
  </section>
}

/** Retain an operation ID across a transport failure, until the action changes or succeeds. */
function useMutation(id?: string) {
  const { call } = usePanel()
  const pending = useRef<IssueRequest>()
  return async (action: IssueRequest['action']) => {
    if (!pending.current || JSON.stringify(pending.current.action) !== JSON.stringify(action)) pending.current = { action, requestId: randomId() }
    const body = pending.current
    const result = await (id ? call('POST issues/:id', { id, body }) : call('POST issues', { body }))
    pending.current = undefined
    return result
  }
}

function Editor({ issue, done, template }: { template?: string; issue?: Issue; done?: () => void }) {
  const { t, back, navigate } = usePanel()
  const [title, setTitle] = useState(issue?.title ?? ''), [body, setBody] = useState(issue?.body ?? '')
  const [revision] = useState(issue?.revision)
  const change = useMutation(issue && String(issue.id))
  const save = useAction(async () => {
    const result = await change(revision ? { kind: 'edit', title, body, revision } : { kind: 'create', title, body })
    if (done) done()
    else navigate({ page: 'issues', query: template ? { template } : undefined, id: String(result.id) }, true)
  })
  return <form className="dt-form" onSubmit={event => { event.preventDefault(); void save.run() }}>
    <label className="dt-field">{t('issues.title')}<Input aria-label={t('issues.title')} value={title} maxLength={240} required onChange={event => setTitle(event.target.value)} /></label>
    <label className="dt-field">{t('issues.body')}<textarea aria-label={t('issues.body')} className="dt-textarea" rows={10} maxLength={24000} value={body} onChange={event => setBody(event.target.value)} /></label>
    <div className="dt-toolbar"><Button disabled={save.busy} onClick={done ?? back}>{t('cancel')}</Button>
      <Button type="submit" variant="primary" disabled={save.busy || !title.trim()}>{t('save')}</Button></div>
  </form>
}

function Diff({ id, ticket, head }: { id: string; ticket: string; head: string }) {
  const { t, call } = usePanel()
  const [patch, setPatch] = useState<{ text: string; truncated: boolean }>()
  const load = useAction(async () => setPatch(await call('GET issues/:id/diff/:ticket/:head', { id, ticket, head })))
  return patch ? <>
    <pre className="dt-event-text dt-mono">{patch.text || t('issues.same')}</pre>
    {patch.truncated && <p className="dt-hint">{t('issues.cut')}</p>}
  </> : <Button disabled={load.busy} onClick={() => load.run()}>{t('issues.diff')}</Button>
}

function GithubDescription({ issue, repository }: { issue: Issue; repository: string }) {
  const { t } = usePanel()
  const url = 'https://github.com/' + repository + '/issues/' + issue.id
  return <article className="dt-gh-issue">
    <div className="dt-filters">
      <a target="_blank" rel="noopener noreferrer" href={url}>{repository} ↗</a>
    </div>
    <h2>{issue.title} <span>#{issue.id}</span></h2>
    <div className="dt-filters">
      <span className="dt-gh-status" data-state={issue.state}>
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
          <circle cx="8" cy="8" r="6.6" />
          {issue.state === 'open' ? <circle cx="8" cy="8" r="1.6" fill="currentColor" /> : <path d="M4.5 8l2.3 2.3 4.6-4.6" />}
        </svg>
        {t(`issues.${issue.state}`)}
      </span>
      <span className="dt-hint">{t('lang') === 'zh' ? '更新于 ' : 'Updated '}<time dateTime={issue.updated}>{new Date(issue.updated).toLocaleString()}</time></span>
    </div>
    <Markdown text={issue.body} url={url} />
  </article>
}

function JiraDescription({ issue }: { issue: Issue }) {
  const { t } = usePanel()
  const zh = t('lang') === 'zh', jira = issue.jira!
  const fields = [
    [zh ? '负责人' : 'Assignee', jira.assignee], [zh ? '报告人' : 'Reporter', jira.reporter],
    [zh ? '组件' : 'Components', jira.components.join(', ')], [zh ? '标签' : 'Labels', jira.labels.join(', ')],
    [zh ? '修复版本' : 'Fix versions', jira.versions.join(', ')], [zh ? '父项' : 'Parent', jira.parent],
    [zh ? '子任务' : 'Subtasks', jira.subtasks.join(', ')],
    [zh ? '更新于' : 'Updated', new Date(issue.updated).toLocaleString()],
  ]
  return <article className="dt-section">
    <div className="dt-filters"><a href={jira.url} target="_blank" rel="noreferrer">{jira.key} ↗</a>
      <Badge tone={issue.state === 'closed' ? 'muted' : 'info'}>{jira.status}</Badge>
      <span>{[jira.type, jira.priority].filter(Boolean).join(' · ')}</span>
    </div>
    <h2 className="dt-title">{issue.title}</h2>
    <div className="dt-filters">{fields.map(([label, value]) => value && <span key={label}><small className="dt-hint">{label}</small> {value}</span>)}</div>
    <p className="dt-event-text">{issue.body}</p>
    <small className="dt-hint">{zh ? 'Jira 只读，派发和回复仅保存在本项目。' : 'Read-only Jira. Dispatch and replies stay in this project.'}</small>
  </article>
}

function OfflineControls({ id }: { id: string }) {
  const { t, call } = usePanel()
  const { data, reload } = usePoll(() => call('GET issues/:id/workflow', { id, query: { run: '' } }), [id], 5000)
  const [confirm, ask] = useState(false)
  const run = data?.run
  const change = useAction(async (kind: 'pause' | 'cancel') => {
    if (!run) return
    await call('POST issues/:id/workflow', { id, body: { kind, runId: run.id, revision: run.revision } })
    await reload()
  })
  if (!run || run.state === 'completed' || run.state === 'cancelled') return null
  return <div className="dt-filters">
    {!run.paused && <Button disabled={change.busy} onClick={() => change.run('pause')}>{t('workflow.pause')}</Button>}
    <Button disabled={change.busy} onClick={() => confirm ? change.run('cancel') : ask(true)}>{t(confirm ? 'confirm' : 'workflow.stop')}</Button>
    {confirm && <Button onClick={() => ask(false)}>{t('cancel')}</Button>}
  </div>
}

function Detail({ id, repository, changed, template, jira, gitlab }: { gitlab?: GitlabProject; jira?: JiraProject; template?: string; changed(): void; id: string; repository?: string }) {
  const { t, call, navigate } = usePanel()
  const [editing, edit] = useState(false), [offset, move] = useState(0)
  const { data, error, reload } = usePoll(() => call('GET issues/:id', { id, query: { offset } }), [id, offset], 3000)
  const change = useMutation(id)
  const { run, busy } = useAction(async (action: IssueRequest['action']) => {
    await change(action)
    changed()
    if (action.kind === 'comment' || action.kind === 'send') move(0)
    await reload()
  })
  if ((jira || gitlab) && error) return <><p className="dt-error">{error.message}</p><OfflineControls id={id} /></>
  if (!data || repository && error instanceof ApiError && (error.status === 409 || error.status === 400)) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  const { issue, tickets, messages } = data
  const { state, revision } = issue
  if (editing) return <Editor issue={issue} done={() => { edit(false); changed(); void reload() }} />
  return <div className="dt-form">
    {error && <p className="dt-error">{error.message}</p>}
    {data.sync && <SyncBar gitlab={gitlab} jira={jira} id={id} cached sync={data.sync} reload={reload} />}
    <section className="dt-section">
      {gitlab ? issue.gitlab && <GitlabDescription project={gitlab} issue={issue} /> : jira ? issue.jira && <JiraDescription issue={issue} /> : repository ? <GithubDescription issue={issue} repository={repository} /> : <>
        <div className="dt-filters">
          <span className="dt-hint">{t(`issues.${state}`)}</span>
          <Button disabled={busy} onClick={() => edit(true)}>{t('issues.edit')}</Button>
          <Button disabled={busy} variant="outline" onClick={() => run({ kind: state === 'open' ? 'close' : 'reopen', revision })}>
            {t(state === 'open' ? 'close' : 'issues.reopen')}</Button>
        </div>
        <h2 className="dt-title">#{id} {issue.title}</h2>
        <Markdown text={issue.body} issue={issue.id} />
      </>}
      {(tickets.length > 0 || data.pending) && <div className="dt-filters">
        <Button onClick={() => navigate({ page: 'trigger', id: data.thread + ':' + id })}>{t('issues.thread')}</Button>
        <span className="dt-hint">{data.pending && t('issues.pending')} {t('issues.keep')}</span>
      </div>}
    </section>
    <DispatchPanel template={template} key={id} issue={issue} dispatch={data.dispatch} local={!repository && !jira && !gitlab} busy={busy} send={run} refresh={() => { changed(); return reload() }} />
    {tickets.map(ticket => <section key={ticket.id} className="dt-section">
      <div className="dt-filters"><Button variant="outline" onClick={() => navigate({ page: 'execution', id: ticket.id })}>{ticket.title} ↗</Button>
        <span className="dt-hint">{ticket.status}</span></div>
      <div className="dt-mono">{[environmentName(ticket.environment ?? 'isolated', t('lang') === 'zh'), ticket.branch, ticket.directory].filter(Boolean).join(' · ')}</div>
      {ticket.summary && <Markdown text={ticket.summary} ticket={ticket.id} />}
      {ticket.deliveries.map((item, i) => <details key={item.head + i}><summary className="dt-mono">{item.head}</summary>
        {ticket.base && <div className="dt-mono">git diff {ticket.base} {item.head}</div>}<Markdown text={item.summary} ticket={ticket.id} />
        {ticket.base && <Diff id={id} ticket={ticket.id} head={item.head} />}</details>)}
    </section>)}
    <section className="dt-section">
      <Paging offset={offset} move={move} more={data.more} />
      {messages.map(message => <article className="dt-row" key={message.id}><div className="dt-row-main">
        <div className="dt-event-foot"><strong>{message.author}</strong> · {message.kind} · {new Date(message.at).toLocaleString()}</div>
        <Markdown text={message.text} issue={issue.id} ticket={message.author === 'agent' && tickets.length === 1 ? tickets[0]?.id : undefined} />
      </div></article>)}
    </section>
  </div>
}
