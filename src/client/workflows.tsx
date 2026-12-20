/** Per-issue controls keep unsaved JSON separate from polled execution snapshots. */
import { useRef, useState } from 'react'
import type { Issue } from '../app/issues.ts'
import type { Template, WorkflowAction } from '../workflow.ts'
import { randomId, usePoll } from './api.ts'
import { Button } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'

const pretty = (value: unknown) => JSON.stringify(value, null, 2)

export function WorkflowPanel({ issue }: { issue: Issue }) {
  const { t } = usePanel()
  const [open, toggle] = useState(false)
  return <section className="dt-section">
    <Button variant="outline" aria-expanded={open} onClick={() => toggle(!open)}>{t('workflow.title')}</Button>
    {open && <Workflow issue={issue} />}
  </section>
}

function Workflow({ issue }: { issue: Issue }) {
  const { t, call, navigate } = usePanel()
  const id = String(issue.id)
  const [selected, select] = useState(''), [history, show] = useState('')
  const [editor, edit] = useState<{ text: string; id: string; revision: number }>()
  const [draft, update] = useState<{ run: string; text: string }>()
  const [confirm, setConfirm] = useState('')
  const request = useRef<string>()
  const { data, error, reload } = usePoll(() => call('GET issues/:id/workflow', { id, query: { run: history } }), [id, history], 3000)
  const { busy, run: submit } = useAction(async (action: WorkflowAction | (() => WorkflowAction)) => {
    const body = typeof action === 'function' ? action() : action
    await call('POST issues/:id/workflow', { id, body })
    if (body.kind === 'save') { edit(undefined); select(body.template.id) }
    if (body.kind === 'start') request.current = undefined
    setConfirm('')
    await reload()
  })
  if (!data) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  const { templates, run } = data
  const saved = templates.find(item => item.template.id === selected) ?? templates[0]!
  const { template, revision } = saved
  const active = run && run.state !== 'completed' && run.state !== 'cancelled'
  const current = run && { revision: run.revision, runId: run.id }
  const closed = issue.state === 'closed'
  const start = (auto: boolean) => submit({ kind: 'start', requestId: request.current ??= randomId(), auto,
    issueRevision: issue.revision, templateId: template.id, revision })
  return <div className="dt-form">
    {error && <p className="dt-error">{error.message}</p>}
    {closed && <p className="dt-hint">{t('workflow.closed')}</p>}
    <div className="dt-filters">
      <select className="dt-select" aria-label={t('workflow.template')} disabled={!!editor || busy} value={template.id} onChange={e => select(e.target.value)}>
        {templates.map(({ template, revision }) => <option key={template.id} value={template.id}>{template.name} · {template.id} v{revision}</option>)}
      </select>
      <Button disabled={busy} onClick={() => edit(editor ? undefined : { text: pretty(template), id: template.id, revision })}>
        {editor ? t('cancel') : t('workflow.edit')}</Button>
    </div>
    {editor ? <>
      <span className="dt-hint">{t('workflow.hint')}</span>
      <textarea aria-label={t('workflow.template')} className="dt-textarea dt-mono" rows={16} value={editor.text} onChange={e => edit({ ...editor, text: e.target.value })} />
      <div><Button disabled={busy} variant="primary" onClick={() => submit(() => {
        const value = JSON.parse(editor.text) as Template
        return { kind: 'save', template: value, revision: value.id === editor.id ? editor.revision : 0 }
      })}>{t('save')}</Button></div>
    </> : !active && !history && !closed && <>
      <span className="dt-hint">{t('workflow.gate')}</span>
      <div className="dt-filters">
        <Button disabled={busy} variant="primary" onClick={() => start(true)}>{t('workflow.auto')}</Button>
        <Button disabled={busy} variant="outline" onClick={() => start(false)}>{t('workflow.manual')}</Button>
      </div>
    </>}
    {data.history.length > 1 && <select className="dt-select" aria-label={t('workflow.history')} value={history} onChange={e => show(e.target.value)}>
      <option value="">{t('workflow.latest')}</option>
      {data.history.slice(1).map(item => <option key={item} value={item}>{item}</option>)}
    </select>}
    {run && current && <>
      <div className="dt-filters">
        <strong>{run.template.name} · {t(`workflow.${run.state}`)} · {run.nodes.filter(n => n.state === 'done').length}/{run.nodes.length}</strong>
        <span className="dt-hint">{new Date(run.created).toLocaleString()}</span>
        {active && <>
          <Button disabled={busy || (run.paused && closed)} onClick={() => submit({ ...current, kind: run.paused ? 'resume' : 'pause' })}>
            {t(run.paused ? 'workflow.resume' : 'workflow.pause')}</Button>
          {confirm === run.id ? <>
            <span>{t('workflow.confirm')}</span>
            <Button disabled={busy} onClick={() => submit({ ...current, kind: 'cancel' })}>{t('confirm')}</Button>
            <Button onClick={() => setConfirm('')}>{t('cancel')}</Button>
          </> : <Button disabled={busy} onClick={() => setConfirm(run.id)}>{t('workflow.stop')}</Button>}
        </>}
      </div>
      {run.paused && <span className="dt-hint">{t('workflow.paused')}</span>}
      {issue.revision !== run.issue.revision && <span className="dt-hint">{t('workflow.changed')}</span>}
      {run.state === 'approval' && <>
        <span className="dt-hint">{t('workflow.review')}</span>
        {run.template.roles.map(role => <div key={role.id} className="dt-mono">{role.id} · {role.access} · {role.skills.join(' + ')}</div>)}
        <textarea aria-label={t('workflow.draft')} className="dt-textarea dt-mono" rows={14}
          value={draft?.run === run.id ? draft.text : pretty(run.draft)} onChange={e => update({ run: run.id, text: e.target.value })} />
        <div><Button variant="primary" disabled={busy || run.paused || closed} onClick={() => submit(() =>
          ({ ...current, kind: 'approve', tasks: draft?.run === run.id ? JSON.parse(draft.text) : run.draft }))}>{t('workflow.approve')}</Button></div>
      </>}
      {run.nodes.map(node => <div className="dt-card" key={node.id}>
        <div className="dt-filters"><strong>{node.title}</strong> · {t(`workflow.${node.state}`)}
          {node.state === 'blocked' && <Button disabled={busy || closed} onClick={() => submit({ ...current, kind: 'retry', node: node.id })}>{t('workflow.retry')}</Button>}
        </div>
        <div className="dt-mono">{node.id} {node.dependsOn.length > 0 && '← ' + node.dependsOn.join(', ')} · {node.role} · {node.contract} · {node.writes.join(', ') || t('workflow.reads')}</div>
        {node.error && <p className="dt-error">{node.error}</p>}
        {node.attempts.map((attempt, index) => <div key={attempt.ticket}>
          <Button onClick={() => navigate({ page: 'execution', id: attempt.ticket })}>#{index + 1} · {attempt.ticket} ↗</Button>
          {attempt.output && <details><summary>{attempt.output.summary}</summary><pre className="dt-event-text">{pretty(attempt.output)}</pre></details>}
        </div>)}
      </div>)}
      {run.integrated !== run.base && <div><p className="dt-hint">{t('workflow.result')}</p>
        <pre className="dt-event-text dt-mono">git diff {run.base} {run.integrated}</pre></div>}
      <details><summary>{t('workflow.snapshot')}</summary><pre className="dt-event-text dt-mono">{pretty(run)}</pre></details>
    </>}
  </div>
}
