/** Local issue management. Editing and commenting never dispatch a request. */
import { useRef, useState } from 'react'
import type { Issue, IssueRequest } from '../app/issues.ts'
import { randomId, usePoll } from './api.ts'
import { Button, Input } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { WorkflowPanel } from './workflows.tsx'
import { MarkdownLite } from './widgets.tsx'

export function IssuesPage({ id }: { id?: string }) {
  if (!id) return <IssueList />
  return id === 'new' ? <Editor /> : <Detail id={id} />
}

function Paging({ offset, more, move }: { offset: number; more: boolean; move: (offset: number) => void }) {
  const { t } = usePanel()
  return offset || more ? <div className="dt-toolbar">
    <Button disabled={!offset} onClick={() => move(offset - 50)}>{t('issues.prev')}</Button>
    <Button disabled={!more} onClick={() => move(offset + 50)}>{t('issues.next')}</Button>
  </div> : null
}

function IssueList() {
  const { t, call, navigate } = usePanel()
  const [state, filter] = useState(''), [q, search] = useState(''), [offset, move] = useState(0)
  const { data, error } = usePoll(() => call('GET issues', { query: { q, state, offset } }), [q, state, offset])
  return <section className="dt-section">
    <div className="dt-filters">
      {(['all', 'open', 'closed'] as const).map(key => <Button key={key} variant={(state || 'all') === key ? 'outline' : 'ghost'}
        onClick={() => { filter(key === 'all' ? '' : key); move(0) }}>{t(`issues.${key}`)}</Button>)}
      <Input type="search" value={q} placeholder={t('issues.search')} aria-label={t('issues.search')} onChange={event => { search(event.target.value); move(0) }} />
      <Button variant="primary" onClick={() => navigate({ page: 'issues', id: 'new' })}>{t('issues.create')}</Button>
    </div>
    {error && <p className="dt-error">{error.message}</p>}
    {data?.items.map(issue => <div className="dt-row" key={issue.id}>
      <div className="dt-row-main">
        <div><Button onClick={() => navigate({ page: 'issues', id: String(issue.id) })}>#{issue.id} {issue.title}</Button></div>
        <span className="dt-hint">{new Date(issue.updated).toLocaleString()}</span>
      </div>
      <span className="dt-hint">{t(`issues.${issue.state}`)}</span>
    </div>)}
    {!error && !data?.items.length && <p className="dt-hint">{t(data ? 'issues.empty' : 'loading')}</p>}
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

function Editor({ issue, done }: { issue?: Issue; done?: () => void }) {
  const { t, back, navigate } = usePanel()
  const [title, setTitle] = useState(issue?.title ?? ''), [body, setBody] = useState(issue?.body ?? '')
  const [revision] = useState(issue?.revision)
  const change = useMutation(issue && String(issue.id))
  const save = useAction(async () => {
    const result = await change(revision ? { kind: 'edit', title, body, revision } : { kind: 'create', title, body })
    if (done) done()
    else navigate({ page: 'issues', id: String(result.id) }, true)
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

function Detail({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const [editing, edit] = useState(false), [text, write] = useState(''), [offset, move] = useState(0)
  const { data, error, reload } = usePoll(() => call('GET issues/:id', { id, query: { offset } }), [id, offset], 3000)
  const change = useMutation(id)
  const { run, busy } = useAction(async (action: IssueRequest['action']) => {
    await change(action)
    if (action.kind === 'comment' || action.kind === 'send') { write(''); move(0) }
    await reload()
  })
  if (!data) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  const { issue, tickets, messages } = data
  const { state, revision } = issue
  if (editing) return <Editor issue={issue} done={() => { edit(false); void reload() }} />
  return <div className="dt-form">
    {error && <p className="dt-error">{error.message}</p>}
    <section className="dt-section">
      <div className="dt-filters">
        <Button onClick={() => navigate({ page: 'issues' }, true)}>← {t('tab.issues')}</Button>
        <span className="dt-hint">{t(`issues.${state}`)}</span>
        <Button disabled={busy} onClick={() => edit(true)}>{t('issues.edit')}</Button>
        <Button disabled={busy} variant="outline" onClick={() => run({ kind: state === 'open' ? 'close' : 'reopen', revision })}>
          {t(state === 'open' ? 'close' : 'issues.reopen')}</Button>
      </div>
      <h2 className="dt-title">#{id} {issue.title}</h2>
      <MarkdownLite text={issue.body} />
      {(tickets.length > 0 || data.pending) && <div className="dt-filters">
        <Button onClick={() => navigate({ page: 'trigger', id: 'local:' + id })}>{t('issues.thread')}</Button>
        <span className="dt-hint">{data.pending && t('issues.pending')} {t('issues.keep')}</span>
      </div>}
    </section>
    <WorkflowPanel key={id} issue={issue} />
    {tickets.map(ticket => <section key={ticket.id} className="dt-section">
      <div className="dt-filters"><Button variant="outline" onClick={() => navigate({ page: 'execution', id: ticket.id })}>{ticket.title} ↗</Button>
        <span className="dt-hint">{ticket.status}</span></div>
      <div className="dt-mono">{ticket.branch} · {ticket.directory}</div>
      {ticket.summary && <MarkdownLite text={ticket.summary} />}
      {ticket.deliveries.map((item, i) => <details key={item.head + i}><summary className="dt-mono">{item.head}</summary>
        {ticket.base && <div className="dt-mono">git diff {ticket.base} {item.head}</div>}<MarkdownLite text={item.summary} />
        {ticket.base && <Diff id={id} ticket={ticket.id} head={item.head} />}</details>)}
    </section>)}
    <section className="dt-section">
      <Paging offset={offset} move={move} more={data.more} />
      {messages.map(message => <article className="dt-row" key={message.id}><div className="dt-row-main">
        <div className="dt-event-foot"><strong>{message.author}</strong> · {message.kind} · {new Date(message.at).toLocaleString()}</div>
        <MarkdownLite text={message.text} />
      </div></article>)}
      <textarea className="dt-textarea" rows={4} value={text} maxLength={24000} disabled={busy} onChange={event => write(event.target.value)}
        aria-label={t('issues.note')} placeholder={t('issues.note')} />
      <div className="dt-toolbar">
        <Button variant="outline" disabled={busy || !text.trim()} onClick={() => run({ kind: 'comment', text })}>{t('issues.comment')}</Button>
        {state === 'open' && <Button variant="primary" disabled={busy} onClick={() => run({ kind: 'send', text, revision })}>
          {t(text.trim() ? 'issues.send' : 'issues.assign')}</Button>}
      </div>
    </section>
  </div>
}
