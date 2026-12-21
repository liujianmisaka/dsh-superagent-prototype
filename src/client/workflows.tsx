/** Per-issue controls keep unsaved JSON separate from polled execution snapshots. */
import { useRef, useState, type ReactNode } from 'react'
import type { Issue, IssueRequest } from '../app/issues.ts'
import type { ExecutionMode, Template, WorkflowAction } from '../workflow.ts'
import { directMode, stageMode } from '../execution-mode.ts'
import { randomId, usePoll } from './api.ts'
import { Button, SegmentedControl } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { Markdown } from './markdown-view.tsx'

const pretty = (value: unknown) => JSON.stringify(value, null, 2)

const environments = {
  auto: ['自动选择', 'Automatic'], 'read-only': ['只读分析', 'Read-only analysis'],
  isolated: ['隔离开发', 'Isolated worktree'], 'in-place': ['原地开发', 'In-place development'],
} as const
export function environmentName(mode: ExecutionMode = 'auto', zh: boolean) {
  return environments[mode]?.[zh ? 0 : 1] ?? mode
}
export function EnvironmentChoice({ value = 'auto', change, disabled, workflow, step }: {
  value?: ExecutionMode; change(mode: ExecutionMode): void; disabled?: boolean; workflow?: boolean; step?: boolean
}) {
  const zh = usePanel().t('lang') === 'zh'
  const title = zh ? '执行环境' : 'Execution environment'
  const hint = value === 'in-place' ? zh ? '写入任务会直接修改当前分支。请先提交改动或使用 git stash，保持工作区干净。' :
    'Writes to the current branch. Commit or stash local changes before starting.' :
    value === 'isolated' ? zh ? '使用独立 Git 工作树，不包含未提交的修改。' : 'Uses a separate Git worktree without uncommitted changes.' :
    value === 'read-only' ? zh ? '禁用写入和命令执行。只读流程不能包含写入任务。' : 'No shell or writes. Code tasks are incompatible.' :
    workflow ? zh ? '沿用步骤设置。只读角色保留只读权限，写入默认隔离。' : 'Use step settings. Read roles stay read-only and writes default to isolation.' :
    step ? zh ? '按角色选择，只读角色不获得写入权限。' : 'Follow role permissions. Read roles never gain write access.' :
    zh ? '分析、评估等请求只读查看当前工程，其余任务默认隔离。' : 'Analyze the current checkout for analysis requests. Isolate other tasks.'
  return <label className="dt-field">{title}
    <select className="dt-select" aria-label={title} disabled={disabled} value={value} onChange={e => change(e.target.value as ExecutionMode)}>
      {(Object.keys(environments) as ExecutionMode[]).map(mode => <option key={mode} value={mode}>{environmentName(mode, zh)}</option>)}
    </select>
    <small className={value === 'in-place' ? 'dt-error' : undefined}>{hint}</small>
  </label>
}

type Dispatch = ReturnType<import('../app/issues.ts').LocalIssues['dispatchState']>

export function DispatchPanel({ issue, template, dispatch, local, busy, send, refresh }: {
  template?: string; issue: Issue; dispatch: Dispatch; local: boolean; busy: boolean
  send(action: Extract<IssueRequest['action'], { kind: 'send' | 'comment' }>): Promise<boolean>
  refresh(): Promise<void>
}) {
  const { t } = usePanel()
  const [mode, choose] = useState<'direct' | 'workflow'>(template && dispatch === 'idle' ? 'workflow' : 'direct')
  const [text, write] = useState('')
  const [environment, setEnvironment] = useState<ExecutionMode>('auto')
  const [posting, setPosting] = useState(false)
  const [selected, select] = useState(template ?? '')
  if (!dispatch) return <p role="alert" className="dt-error">{t('dispatch.restart')}</p>
  const workflow = dispatch === 'workflow' || mode === 'workflow'
  const open = issue.state === 'open' && (issue.external ?? issue.gitlab ?? issue.jira)?.dispatchable !== false
  const locked = busy || posting
  const follow = dispatch === 'direct'
  const submit = async (comment: boolean) => {
    if (await send(comment ? { kind: 'comment', text } : { kind: 'send', text, revision: issue.revision,
      ...(!follow && environment !== 'auto' ? { environment } : {}) })) {
      write('')
      if (!comment) setEnvironment('auto')
    }
  }
  const compose = <div className="dt-section">
    {open && dispatch === 'idle' && <EnvironmentChoice value={environment} change={setEnvironment} disabled={locked} workflow={workflow} />}
    {open && dispatch === 'idle' && !workflow && environment === 'auto' && <small role="status">
      {t('lang') === 'zh' ? '本次将使用' : 'Will use'} · {environmentName(directMode(environment, issue, text), t('lang') === 'zh')}
    </small>}
    <label className="dt-field">{t('dispatch.instruction')}
      <textarea className="dt-textarea" rows={3} value={text} maxLength={24000} disabled={locked} onChange={e => write(e.target.value)}
        aria-label={t('dispatch.instruction')} placeholder={t(workflow ? 'dispatch.workflowNote' : 'issues.note')} />
    </label>
    <div className="dt-toolbar">
      {local && <Button variant="outline" disabled={locked || !text.trim()} onClick={() => submit(true)}>{t('issues.comment')}</Button>}
      {!workflow && open && <Button variant="primary" disabled={locked || dispatch === 'pending' || (follow && !text.trim())}
        onClick={() => submit(false)}>{t(follow ? 'dispatch.follow' : text.trim() ? 'issues.send' : 'issues.assign')}</Button>}
    </div>
  </div>
  return <section className="dt-card dt-dispatch" aria-label={t('dispatch.title')}>
    <div className="dt-filters">
      <strong>{t('dispatch.title')}</strong>
      <SegmentedControl<'direct' | 'workflow'> label={t('dispatch.mode')} value={workflow ? 'workflow' : 'direct'} onChange={choose}
        disabled={locked || dispatch === 'workflow'} options={[
          { value: 'direct', label: t('dispatch.direct') }, { value: 'workflow', label: t('dispatch.workflow') },
        ]} />
    </div>
    <p className="dt-hint">{(issue.gitlab || issue.jira) && !open ? t('lang') === 'zh' ? '当前状态或项目规则不允许派发。' : 'Dispatch blocked by status or project rules.' : t(!open ? 'workflow.closed' : dispatch === 'workflow' ? 'dispatch.active' :
      dispatch === 'pending' ? 'dispatch.pending' : follow ? 'dispatch.inProgress' : workflow ? 'dispatch.workflowHint' : 'dispatch.directHint')}</p>
    {workflow ? <Workflow issue={issue} selected={selected} select={select} available={dispatch === 'idle'} environment={environment} instruction={text.trim()} busyOutside={busy}
      posting={setPosting} refresh={refresh} clear={() => { write(''); setEnvironment('auto') }}>
      {open && dispatch === 'idle' && compose}
    </Workflow> : (open || local) && compose}
    {workflow && local && (!open || dispatch !== 'idle') && <details>
      <summary>{t('issues.comment')}</summary>{compose}
    </details>}
  </section>
}

function RunSection({ collapsed, title, children }: { collapsed: boolean; title: string; children: ReactNode }) {
  return collapsed ? <details className="dt-dispatch-history">
    <summary>{title}</summary><div className="dt-form">{children}</div>
  </details> : <>{children}</>
}

function Workflow({ issue, selected, select, available, environment, instruction, busyOutside, posting, refresh, clear, children }: {
  environment: ExecutionMode
  issue: Issue; selected: string; select(id: string): void; available: boolean; instruction: string; busyOutside: boolean; posting(busy: boolean): void
  refresh(): Promise<void>; clear(): void; children: ReactNode
}) {
  const { t, call, navigate } = usePanel()
  const id = String(issue.id)
  const [history, show] = useState('')
  const [editor, edit] = useState<{ text: string; id: string; revision: number }>()
  const [draft, update] = useState<{ run: string; text: string }>()
  const [confirm, setConfirm] = useState('')
  const request = useRef<{ key: string; id: string }>()
  const nextRequest = (choice: string) => {
    const key = JSON.stringify([choice, issue.revision, instruction, environment])
    if (request.current?.key !== key) request.current = { key, id: randomId() }
    return request.current.id
  }
  const { data, error, reload } = usePoll(() => call('GET issues/:id/workflow', { id, query: { run: history } }), [id, history], 3000)
  const { busy: submitting, run: submit } = useAction(async (action: WorkflowAction | (() => WorkflowAction)) => {
    const body = typeof action === 'function' ? action() : action
    posting(true)
    try {
      await call('POST issues/:id/workflow', { id, body })
      if (body.kind === 'save') { edit(undefined); select(body.template.id) }
      if (body.kind === 'start' || body.kind === 'launch') { request.current = undefined; clear() }
      setConfirm('')
      await Promise.all([reload(), refresh()])
    } finally { posting(false) }
  })
  const busy = submitting || busyOutside
  if (!data) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  const { templates, run, library } = data
  const resource = library.templates.find(s => s.reference === (selected || 'builtin:standard-feature@1'))
  const missing = selected.includes(':') && !resource
  const gate = run?.nodes.find(n => n.id === run.checkpoint)
  const draftKey = (run?.id ?? '') + '/' + (run?.checkpoint ?? '')
  const saved = templates.find(item => item.template.id === selected) ?? templates[0]!
  const { template, revision } = saved
  const active = run && run.state !== 'completed' && run.state !== 'cancelled'
  const current = run && { revision: run.revision, runId: run.id }
  const closed = issue.state === 'closed' || (issue.external ?? issue.gitlab ?? issue.jira)?.dispatchable === false || !!(issue.jira || issue.gitlab) && !!run && active && run.issue.revision !== issue.revision
  const start = (auto: boolean) => submit({ kind: 'start', requestId: nextRequest([template.id, revision, auto].join('/')), auto, instruction: instruction || undefined,
    issueRevision: issue.revision, templateId: template.id, revision, environment })
  return <div className="dt-form">
    {error && <p className="dt-error">{error.message}</p>}
    {!active && !history && <div className="dt-filters">
      <select className="dt-select" aria-label={t('workflow.template')} disabled={!!editor || busy} value={missing ? selected : resource?.reference ?? template.id} onChange={e => select(e.target.value)}>
        {missing && <option value={selected} disabled>{selected}</option>}
        <optgroup label={t('workflow.library')}>
          {library.templates.map(item => <option key={item.reference} value={item.reference}>{item.name} · {item.reference}</option>)}
        </optgroup>
        {templates.map(({ template, revision }) => <option key={template.id} value={template.id}>{template.name} · {template.id} v{revision}</option>)}
      </select>
      <Button onClick={() => navigate({ page: 'workflows' })}>{t('workflow.library')}</Button>
      {!resource && !missing && <Button disabled={busy} onClick={() => edit(editor ? undefined : { text: pretty(template), id: template.id, revision })}>
        {editor ? t('cancel') : t('workflow.edit')}</Button>}
    </div>}
    {editor && !active && !history ? <>
      <span className="dt-hint">{t('workflow.hint')}</span>
      <textarea aria-label={t('workflow.template')} className="dt-textarea dt-mono" rows={16} value={editor.text} onChange={e => edit({ ...editor, text: e.target.value })} />
      <div><Button disabled={busy} variant="primary" onClick={() => submit(() => {
        const value = JSON.parse(editor.text) as Template
        return { kind: 'save', template: value, revision: value.id === editor.id ? editor.revision : 0 }
      })}>{t('save')}</Button></div>
    </> : available && !active && !history && !closed && <>
      {children}
      {missing ? <p className="dt-error" role="alert">{t('lang') === 'zh' ? '预选版本已不可用，请重新选择工作流。' : 'The selected revision is unavailable. Select a workflow.'}</p> : resource ? <div className="dt-toolbar">
        <Button disabled={busy} variant="primary" onClick={() => submit({ kind: 'launch', environment, instruction: instruction || undefined,
          requestId: nextRequest(resource.reference + '/' + library.generation),
          reference: resource.reference, generation: library.generation, issueRevision: issue.revision })}>{t('workflow.launch')}</Button>
      </div> : <>
        <span className="dt-hint">{t('workflow.gate')}</span>
        <div className="dt-toolbar">
          <Button disabled={busy} variant="outline" onClick={() => start(false)}>{t('workflow.manual')}</Button>
          <Button disabled={busy} variant="primary" onClick={() => start(true)}>{t('workflow.auto')}</Button>
        </div>
      </>}
    </>}
    {data.history.length > 1 && <select className="dt-select" aria-label={t('workflow.history')} value={history} onChange={e => show(e.target.value)}>
      <option value="">{t('workflow.latest')}</option>
      {data.history.slice(1).map(item => <option key={item} value={item}>{item}</option>)}
    </select>}
    {run && current && <RunSection key={run.id} collapsed={!active && !history}
      title={[t('workflow.latest'), run.template.name, t(`workflow.${run.state}`)].join(' · ')}>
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
      <div className={run.branch ? 'dt-error' : 'dt-hint'}>{t('lang') === 'zh' ? '执行环境' : 'Environment'} · {environmentName(run.environment ?? 'isolated', t('lang') === 'zh')}
        {run.branch && (t('lang') === 'zh' ? ' · 含原地开发，将直接修改分支 ' : ' · In-place changes on branch ') + run.branch}</div>
      {run.instruction && <div className="dt-section"><strong>{t('dispatch.savedInstruction')}</strong>
        <p className="dt-event-text">{run.instruction}</p></div>}
      {(run.remoteHold || run.jiraHold) && <span className="dt-error">{t('lang') === 'zh' ?
        '远程校验未通过。请检查连接和 Issue 状态后恢复，内容已变化时请取消并重新预演。' :
        'Remote validation failed. Check connectivity and issue status before resuming. If the issue changed, cancel and preview again.'}</span>}
      {run.paused && <span className="dt-hint">{t('workflow.paused')}</span>}
      {issue.revision !== run.issue.revision && <span className="dt-hint">{t('workflow.changed')}</span>}
      {run.definition && <>
        <details><summary>{t('workflow.versions')}</summary>
          <pre className="dt-event-text dt-mono">{run.definition.sources.join('\n')}</pre></details>
        {run.definition.warnings.map(line => <p key={line} className="dt-error">{line}</p>)}
        {run.definition.roles.map(r => <div key={r.id} className="dt-mono">{r.id} · {r.access} · {[
          ...r.skills, ...r.collections ?? [], ...r.locked?.map(s => s.name + '@' + s.revision) ?? [],
        ].join(' + ')}</div>)}
      </>}
      {run.state === 'approval' && (run.definition && !gate?.graph ? <>
        <strong>{gate?.title ?? t('workflow.ready')}</strong>
        <div><Button variant="primary" disabled={busy || run.paused || closed}
          onClick={() => submit({ ...current, kind: 'confirm' })}>{t('workflow.proceed')}</Button></div>
      </> : <>
        <span className="dt-hint">{t('workflow.review')}</span>
        {!run.definition && run.template.roles.map(role => <div key={role.id} className="dt-mono">{role.id} · {role.access} · {role.skills.join(' + ')}</div>)}
        <textarea aria-label={t('workflow.draft')} className="dt-textarea dt-mono" rows={14}
          value={draft?.run === draftKey ? draft.text : pretty(run.draft)} onChange={e => update({ run: draftKey, text: e.target.value })} />
        <div><Button variant="primary" disabled={busy || run.paused || closed} onClick={() => submit(() =>
          ({ ...current, kind: 'approve', tasks: draft?.run === draftKey ? JSON.parse(draft.text) : run.draft }))}>{t('workflow.approve')}</Button></div>
      </>)}
      {run.nodes.map(node => <div className="dt-card" key={node.id}>
        <div className="dt-filters"><strong>{node.title}</strong> · {t(`workflow.${node.state}`)}
          {node.role && environmentName(node.attempts.at(-1)?.environment ?? stageMode(run, node), t('lang') === 'zh')}
          {node.state === 'blocked' && <Button disabled={busy || closed} onClick={() => submit({ ...current, kind: 'retry', node: node.id })}>{t('workflow.retry')}</Button>}
        </div>
        <div className="dt-mono">{node.id} {node.dependsOn.length > 0 && '← ' + node.dependsOn.join(', ')} · {node.role} · {node.contract} · {node.writes.join(', ') || t('workflow.reads')}</div>
        {!!node.moduleSkills?.length && <div className="dt-hint">{t('stageSkill.stages')} · {node.moduleSkills.map(s => t(`stageSkill.${s}`)).join(' + ')}</div>}
        {!!node.moduleCollections?.length && <div className="dt-hint">{t('stageSkill.collections')} · {node.moduleCollections.join(' + ')}
          {' · '}{node.moduleLocked?.map(s => s.name + '@' + s.revision).join(' + ')}</div>}
        {node.graph && <div className="dt-hint">{node.graph.instructions} · ≤ {node.graph.maxTasks} · {node.graph.allowRoles.join(', ')} · {node.graph.writes.join(', ') || t('workflow.reads')}</div>}
        {node.acceptance.length > 0 && !node.graph && <div className="dt-hint">{node.acceptance.join(' · ')}</div>}
        {node.error && <p className="dt-error">{node.error}</p>}
        {node.attempts.map((attempt, index) => <div key={attempt.ticket}>
          <Button onClick={() => navigate({ page: 'execution', id: attempt.ticket })}>#{index + 1} · {attempt.ticket} ↗</Button>
          {attempt.output && <>
            <Markdown text={attempt.output.summary} ticket={attempt.ticket} />
            <details><summary>{t('lang') === 'zh' ? '原始输出' : 'Raw output'}</summary><pre className="dt-event-text">{pretty(attempt.output)}</pre></details>
          </>}
        </div>)}
      </div>)}
      {run.integrated !== run.base && <div><p className="dt-hint">{t('workflow.result')}</p>
        <pre className="dt-event-text dt-mono">git diff {run.base} {run.integrated}</pre></div>}
      <details><summary>{t('workflow.snapshot')}</summary><pre className="dt-event-text dt-mono">{pretty(run)}</pre></details>
    </RunSection>}
  </div>
}
