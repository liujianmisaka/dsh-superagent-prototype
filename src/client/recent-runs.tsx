import { useState } from 'react'
import { usePoll } from './api.ts'
import { Button } from './controls.tsx'
import { AgentStatus } from './issues.tsx'
import { usePanel } from './provider.tsx'

function Snapshot({ issue, run }: { issue: number; run: string }) {
  const { t, call, navigate } = usePanel()
  const id = String(issue)
  const { data, error } = usePoll(() => call('GET issues/:id/workflow', { id, query: { run } }), [run], 10000)
  if (!data?.run) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  return <div className="dt-section">
    <div className="wb-bar">
      <small>{run}</small>
      <Button variant="outline" onClick={() => navigate({ page: 'issues', id })}>Issue {data.run.issue.external?.key ?? data.run.issue.jira?.key ?? '#' + id} ↗</Button>
    </div>
    {error && <p className="dt-error">{error.message}</p>}
    {data.run.nodes.map(node => <div className="dt-stage-line" key={node.id}>
      <strong>{node.title || node.id}</strong><span className="dt-hint">{node.role} · {t(`workflow.${node.state}`)}</span>
      {node.dependsOn.length > 0 && <small>← {node.dependsOn.join(', ')}</small>}
      {node.attempts.map(a => <Button key={a.ticket} onClick={() => navigate({ page: 'execution', id: a.ticket })}>{a.ticket} ↗</Button>)}
    </div>)}
  </div>
}

export function RecentRuns({ active = false }: { active?: boolean }) {
  const { t, call, navigate } = usePanel()
  const zh = t('lang') === 'zh'
  const [offset, move] = useState(0)
  const [selected, show] = useState('')
  const { data, error } = usePoll(() => call('GET workflow-runs', { query: { active: active ? 'yes' : 'all', offset } }), [active, offset])
  if (!data?.items.length && !offset && !error) return null
  const content = <>
    {error && <p className="dt-error">{error.message}</p>}
    {data?.items.map(row => <div key={row.id} className="dt-section">
      <button className="dt-issue-line" type="button" aria-expanded={active ? undefined : selected === row.id}
        onClick={() => active ? navigate({ page: 'issues', id: String(row.issue) }) : show(selected === row.id ? '' : row.id)}>
        <span className="wb-truncate" title={row.title}>{row.externalKey ?? '#' + row.issue} {row.title} · {row.name}</span>
        <AgentStatus agent={row.state} zh={zh} />
        <span title={new Date(row.updated).toLocaleString()}>{row.done} / {row.total}</span>
      </button>
      {!active && selected === row.id && <Snapshot key={row.id} issue={row.issue} run={row.id} />}
    </div>)}
    {(offset > 0 || data?.more) && <div className="wb-tools">
      <Button disabled={!offset} onClick={() => move(offset - 10)}>{t('issues.prev')}</Button>
      <Button disabled={!data?.more} onClick={() => move(offset + 10)}>{t('issues.next')}</Button>
    </div>}
  </>
  return active ? <section className="dt-section"><h2 className="dt-title">{zh ? '进行中的工作流' : 'Active workflows'}</h2>{content}</section>
    : <details className="dt-runs"><summary>{zh ? '工作流运行实例' : 'Workflow runs'}</summary>{content}</details>
}
