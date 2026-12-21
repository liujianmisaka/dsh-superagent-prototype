/** One selection and instruction draft for all dispatch modes. No launch on selection. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { Issue, IssueRequest } from '../app/issues.ts'
import { RoundStatus, RunSettings } from './run-settings.tsx'
import type { RunPolicy, ExecutionMode, WorkflowAction } from '../workflow.ts'
import { directMode, stageMode } from '../execution-mode.ts'
import { randomId, usePoll } from './api.ts'
import { Button } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { label, stepTitle } from './workflow-draft.ts'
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

export function DispatchPanel({ issue, template: preset, dispatch, local, busy: busyOutside, send, refresh }: {
  template?: string; issue: Issue; dispatch: Dispatch; local: boolean; busy: boolean
  send(action: Extract<IssueRequest['action'], { kind: 'send' | 'comment' }>): Promise<boolean>
  refresh(): Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const zh = t('lang') === 'zh'
  const id = String(issue.id)
  const [choice, select] = useState(preset)
  const [text, write] = useState('')
  const instruction = text.trim()
  const [environment, setEnvironment] = useState<ExecutionMode>('auto')
  const [settings, configure] = useState<RunPolicy>()
  const policy = settings && {...settings,writes:settings.writes.map(v=>v.trim()).filter(Boolean)}
  const [history, show] = useState('')
  const [confirm, setConfirm] = useState('')
  const request = useRef<{ key: string; id: string }>()
  const nextRequest = (choice: string) => {
    const key = JSON.stringify([choice, issue.revision, instruction, environment, policy])
    if (request.current?.key !== key) request.current = { key, id: randomId() }
    return request.current.id
  }
  const { data, error, reload } = usePoll(() => call('GET issues/:id/workflow', { id, query: { run: history } }), [id, history, dispatch], dispatch === 'workflow' ? 3000 : 15000)
  const { busy: submitting, run: submit } = useAction(async (body: WorkflowAction) => {
    await call('POST issues/:id/workflow', { id, body })
    if (body.kind === 'launch') { request.current = undefined; configure(undefined); write(''); setEnvironment('auto') }
    setConfirm('')
    await Promise.all([reload(), refresh()])
  })
  const [preview,setPreview] = useState<{key:string; steps:ApiResponse<'POST workflows'>['simulations'][number]['steps']}>()
  const previewKey = JSON.stringify([choice,policy,data?.library.generation,environment])
  const simulate = useAction(async () => {
    if (!data || !choice) return
    const report = await call('POST workflows',{body:{kind:'simulate',policy,scope:'project',source:'',reference:choice,generation:data.library.generation}})
    setPreview({key:previewKey,steps:report.simulations[0]!.steps})
  })
  const busy = submitting || busyOutside || simulate.busy
  const preferred = data?.library.defaultReference
  // Pin the initial revision while composing. Never silently switch to a newer revision.
  useEffect(() => {
    if (choice === undefined && preferred !== undefined && dispatch === 'idle') select(preferred)
  }, [preferred, choice, dispatch])
  const selected = choice ?? preferred ?? ''
  const { run, library } = data ?? {}
  const resource = library?.templates.find(s => s.reference === selected)
  const missing = !!data && !!selected && !resource
  const workflow = dispatch === 'workflow' || dispatch === 'idle' && !!selected
  const locked = busy || !data && dispatch === 'idle'
  const open = issue.state === 'open' && issue.external?.dispatchable !== false
  const follow = dispatch === 'direct'
  const sendNote = async (comment: boolean) => {
    if (await send(comment ? { kind: 'comment', text } : { kind: 'send', text, revision: issue.revision,
      ...(!follow && environment !== 'auto' ? { environment } : {}) })) {
      write('')
      if (!comment) setEnvironment('auto')
    }
  }
  const compose = <div className="dt-section">
    {open && dispatch === 'idle' && <EnvironmentChoice value={environment} change={setEnvironment} disabled={locked} workflow={workflow} />}
    {policy && environment==='in-place' && <small role="alert">{zh?'持续运行请选择隔离开发或只读分析':'Choose an isolated or read-only run'}</small>}
    {open && dispatch === 'idle' && !workflow && environment === 'auto' && <small role="status">
      {t('lang') === 'zh' ? '本次将使用' : 'Will use'} · {environmentName(directMode(environment, issue, text), t('lang') === 'zh')}
    </small>}
    <label className="dt-field">{t('dispatch.instruction')}
      <textarea className="dt-textarea" rows={3} value={text} maxLength={24000} disabled={locked} onChange={e => write(e.target.value)}
        aria-label={t('dispatch.instruction')} placeholder={t(workflow ? 'dispatch.workflowNote' : 'issues.note')} />
    </label>
    <div className="dt-toolbar">
      {local && <Button variant="outline" disabled={locked || !text.trim()} onClick={() => sendNote(true)}>{t('issues.comment')}</Button>}
      {!workflow && open && <Button variant="primary" disabled={locked || dispatch === 'pending' || (follow && !text.trim())}
        onClick={() => sendNote(false)}>{t(follow ? 'dispatch.follow' : text.trim() ? 'issues.send' : 'issues.assign')}</Button>}
    </div>
  </div>
  const gate = run?.nodes.find(n => n.id === run.checkpoint)
  const authorize = !!run?.schedule && !run.approved && !run.checkpoint
  const checkpoints = run?.nodes.filter(n => n.type === 'approval').map(n => stepTitle(n,zh)) ?? []
  const active = run && run.state !== 'completed' && run.state !== 'cancelled'
  const current = run && { revision: run.revision, runId: run.id }
  const recheck = issue.external?.provider === 'jira' || issue.external?.provider === 'gitlab'
  const closed = !open || recheck && !!run && active && run.issue.revision !== issue.revision
  const mark = (ref:string) => preferred === ref ? zh ? ' · 项目默认' : ' · Default' : ''
  return <section className="dt-card dt-dispatch" aria-label={t('dispatch.title')}>
    {error && <p role="alert" className="dt-error">{error.message} <Button onClick={()=>reload()}>{zh?'重试':'Retry'}</Button></p>}
    {dispatch === 'idle' && open && !history && !active && <div className="dt-field">
      <div className="wb-bar"><strong>{t('dispatch.title')}</strong>
        <Button disabled={busy} onClick={() => navigate({ page: 'workflows' })}>{t('workflow.library')}</Button>
      </div>
      <RunSettings value={settings} change={configure} zh={zh} disabled={locked}/>
      {policy && !selected && <strong>{zh?'请选择每轮执行的工作流':'Select a workflow for each round'}</strong>}
      <label className="dt-field">{t('dispatch.mode')}
        <select className="dt-select" aria-label={t('workflow.template')} disabled={locked} value={selected} onChange={e=>select(e.target.value)}>
          <option value="">{t('dispatch.direct')}{mark('')}</option>
          {missing && <option value={selected} disabled>{selected}</option>}
          {(['project','global','builtin'] as const).map(scope => {
            const items = library?.templates.filter(v=>v.scope === scope)
            return items?.length ? <optgroup key={scope} label={label(scope,zh)}>{items.map(v=>
              <option key={v.reference} value={v.reference}>{scope === 'builtin' && zh ? label(v.reference.split(':')[1]!.split('@')[0]!,zh) : v.name}{mark(v.reference)}</option>)}</optgroup> : null
          })}
        </select>
      </label>
      {resource?.description && <small>{resource.description}</small>}
      {resource?.steps && <div className="dt-sequence">{resource.steps.map(s=><span key={s.id}>{stepTitle(s,zh)} · {label(s.type,zh)}{s.role && ' · '+label(s.role,zh)}</span>)}</div>}
    </div>}
    <p className="dt-hint">{recheck && !open ? t('lang') === 'zh' ? '当前状态或项目规则不允许派发。' : 'Dispatch blocked by status or project rules.' : t(!open ? 'workflow.closed' : dispatch === 'workflow' ? 'dispatch.active' :
      dispatch === 'pending' ? 'dispatch.pending' : follow ? 'dispatch.inProgress' : workflow ? 'dispatch.workflowHint' : 'dispatch.directHint')}</p>
    {!policy && !workflow && !history && !active && (open || local) && compose}
    {workflow && local && (!open || dispatch !== 'idle') && <details><summary>{t('issues.comment')}</summary>{compose}</details>}
    {workflow && dispatch === 'idle' && !active && !history && !closed && !!data && <>
      {compose}
      {policy && resource && <>
        <Button disabled={busy} onClick={()=>simulate.run()}>{zh?'预演单轮':'Preview one round'}</Button>
        {preview?.key===previewKey && <ol>{preview.steps.map(n=><li key={n.id}>{stepTitle(n,zh)} · {label(n.type,zh)}
          {n.graph && (zh?' · 子任务校验后自动执行':' · Run validated tasks automatically')}
          {n.role && ' · '+label(n.role,zh)} · {(n.graph?.writes ?? n.writes).join(', ') || (zh?'无文件交付':'No file delivery')}</li>)}</ol>}
      </>}
      {missing ? <p className="dt-error" role="alert">{t('lang') === 'zh' ? '预选版本已不可用，请重新选择工作流。' : 'The selected revision is unavailable. Select a workflow.'}</p> : resource && library ? <div className="dt-toolbar">
        <Button disabled={busy || !!policy && (environment==='in-place'||policy.mode!=='loop' && (!policy.goal.trim()||!policy.criteria.trim()))} variant="primary" onClick={() => submit({ kind: 'launch', policy, environment, instruction: instruction || undefined,
          requestId: nextRequest(resource.reference + '/' + library.generation),
          reference: resource.reference, generation: library.generation, issueRevision: issue.revision })}>{t('workflow.launch')}</Button>
      </div> : null}
    </>}
    {data && data.history.length > 1 && <select className="dt-select" aria-label={t('workflow.history')} value={history} onChange={e => show(e.target.value)}>
      <option value="">{t('workflow.latest')}</option>
      {data.history.slice(1).map(item => <option key={item} value={item}>{data.rounds?.[item]? (zh?'第 '+data.rounds[item].round+' 轮':'Round '+data.rounds[item].round)+' · '+new Date(data.rounds[item].at).toLocaleString():item}</option>)}
    </select>}
    {run && current && <RunSection key={run.id} collapsed={!active && !history}
      title={[t('workflow.latest'), run.definition.name, t(`workflow.${run.state}`)].join(' · ')}>
      <div className="dt-filters">
        <strong>{run.definition.name} · {t(`workflow.${run.state}`)} · {run.nodes.filter(n => n.state === 'done').length}/{run.nodes.length}</strong>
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
      <div className={run.branch ? 'dt-error' : 'dt-hint'}>{t('lang') === 'zh' ? '执行环境' : 'Environment'} · {environmentName(run.environment, t('lang') === 'zh')}
        {run.branch && (t('lang') === 'zh' ? ' · 含原地开发，将直接修改分支 ' : ' · In-place changes on branch ') + run.branch}</div>
      {run.schedule && <>
        <RoundStatus s={run.schedule} zh={zh}/>
        <small>{run.definition.name} · r{run.templateRevision}
          {run.approved && (zh?' · 持续运行授权于 ':' · Authorized at ')+new Date(run.approved).toLocaleString()}</small>
      </>}
      {active && run.schedule?.wait && <Button disabled={busy || run.paused || closed} onClick={()=>submit({...current,kind:'wake'})}>{zh?'立即唤醒':'Wake now'}</Button>}
      {run.instruction && <div className="dt-section"><strong>{t('dispatch.savedInstruction')}</strong>
        <p className="dt-event-text">{run.instruction}</p></div>}
      {run.remoteHold && <span className="dt-error">{t('lang') === 'zh' ?
        '远程校验未通过。请检查连接和 Issue 状态后恢复，内容已变化时请取消并重新预演。' :
        'Remote validation failed. Check connectivity and issue status before resuming. If the issue changed, cancel and preview again.'}</span>}
      {run.paused && <span className="dt-hint">{t('workflow.paused')}</span>}
      {issue.revision !== run.issue.revision && <span className="dt-hint">{t('workflow.changed')}</span>}
      <details><summary>{t('workflow.versions')}</summary>
        <pre className="dt-event-text dt-mono">{run.definition.sources.join('\n')}</pre>
        {run.definition.roles.map(r => <div key={r.id} className="dt-mono">{r.id} · {r.access} · {[
          ...r.skills, ...r.collections, ...r.locked?.map(s => s.name + '@' + s.revision) ?? [],
        ].join(' + ')}</div>)}
      </details>
      {run.definition.warnings.map(line => <p key={line} className="dt-error">{line}</p>)}
      {run.state === 'approval' && <>
        {authorize ? <div className="dt-section">
          <strong>{zh?'授权此 Issue 持续运行':'Authorize recurring execution for this Issue'}</strong>
          <span>{zh?'后续轮次沿用本次流程版本、目标、权限和预算，按所选策略启动。你可以随时暂停或取消。':
            'Future rounds use this workflow revision, goal, permissions and budget. Pause or cancel at any time.'}</span>
        </div> : <strong>{gate ? stepTitle(gate,zh) : t('workflow.ready')}</strong>}
        {!gate && <div className="dt-section">
          <strong>{zh ? '启动后需人工确认的步骤' : 'Manual checkpoints after launch'} · {checkpoints.join(zh?'、':', ') || (zh?'无':'None')}</strong>
          {run.nodes.map(n=>n.graph && <span key={n.id}>{stepTitle(n,zh)} · {zh?'校验后自动执行，最多 ':'Run validated tasks automatically, limit '}{n.graph.maxTasks}
            {zh?' 项 · ':' · '}{n.graph.allowRoles.map(id=>run.definition.roles.find(r=>r.id===id)?.name || label(id,zh)).join(', ')}
            {' · '}{n.graph.writes.join(', ') || t('workflow.reads')}</span>)}
        </div>}
        <div><Button variant="primary" disabled={busy || run.paused || closed}
          onClick={() => submit({ ...current, kind: 'confirm' })}>{authorize ? zh?'授权并启动持续运行':'Authorize and start' : t('workflow.proceed')}</Button></div>
      </>}
      <RunTimeline run={run} disabled={busy || closed} retry={node=>submit({ ...current,kind:'retry',node })}/>
      {run.integrated !== run.base && <div><p className="dt-hint">{t('workflow.result')}</p>
        <pre className="dt-event-text dt-mono">git diff {run.base} {run.integrated}</pre></div>}
      <details><summary>{t('workflow.snapshot')}</summary><pre className="dt-event-text dt-mono">{pretty(run)}</pre></details>
    </RunSection>}
  </section>
}

function RunSection({ collapsed, title, children }: { collapsed: boolean; title: string; children: ReactNode }) {
  return collapsed ? <details className="dt-dispatch-history">
    <summary>{title}</summary><div className="dt-form">{children}</div>
  </details> : <>{children}</>
}

type WorkflowRun = NonNullable<ApiResponse<'GET issues/:id/workflow'>['run']>

/** Keep expanded children next to the planner, even when the runner appends them after delivery. */
export function RunTimeline({ run, retry, disabled }: {
  run: WorkflowRun; retry?(node: string): void; disabled?: boolean
}) {
  const { t, navigate } = usePanel()
  const zh = t('lang') === 'zh'
  const children = new Set<string>()
  const groups = new Map<string, WorkflowRun['nodes']>()
  for (const parent of run.nodes) {
    if (!parent.graph) continue
    const tasks = run.nodes.filter(n => n.id.startsWith(parent.id+'--') && n.dependsOn.includes(parent.id))
    for (const task of tasks) children.add(task.id)
    groups.set(parent.id, tasks)
  }
  const timeline = run.nodes.flatMap(n => children.has(n.id) ? [] : [n, ...groups.get(n.id) ?? []])
  return <ol className="dt-run-timeline" aria-label={zh?'执行时间线':'Execution timeline'}>
  {timeline.map(node => <li key={node.id} data-state={node.state} data-child={children.has(node.id)}>
    <div className="wb-tools"><strong>{stepTitle({id:node.id.split('--').at(-1)!,title:node.title === node.id ? undefined : node.title},zh)}</strong>
      <span>{node.id===run.checkpoint && run.state==='approval' ? zh?'等待你确认':'Awaiting you' : t(`workflow.${node.state}`)}</span>
      {node.role && <small>{run.definition.roles.find(r=>r.id===node.role)?.name || label(node.role,zh)} · {node.contract==='verify.v1' ? zh?'运行命令，不提交代码':'Run commands without commits' : node.contract==='code.v1'?zh?'可修改文件':'Can edit files':zh?'只读':'Read only'}</small>}
      {node.role && environmentName(node.attempts.at(-1)?.environment ?? stageMode(run, node), t('lang') === 'zh')}
      {node.state === 'blocked' && retry && <Button disabled={disabled} onClick={() => retry(node.id)}>{t('workflow.retry')}</Button>}
    </div>
    <small>{label(node.type,zh)}{node.type==='agent' && ' · '+label(node.contract,zh)}{node.fields && ' · '+Object.keys(node.fields).join(', ')}</small>
    {node.description && <div>{node.description}</div>}
    {node.confirmed && <small>{zh?'已确认':'Approved'} · {new Date(node.confirmed).toLocaleString()}</small>}
    {!!(node.graph?.writes ?? node.writes).length && <div className="dt-hint">{zh?'可写范围':'Write scope'} · {(node.graph?.writes ?? node.writes).map(p=>p==='*'?(zh?'整个仓库':'Whole repository'):p).join(', ')}</div>}
    {node.role && <small>MCP · {node.mcp ? node.mcp.join(', ') || (zh?'禁用':'Disabled') : zh?'继承项目授权':'Project permissions'}</small>}
    {node.role && <small>{[...new Set([...(run.definition.roles.find(r=>r.id===node.role)?.skills??[]),...node.stepSkills??[]])].map(id=>t(`skill.${id}`)).concat(
      run.definition.roles.find(r=>r.id===node.role)?.locked?.map(s=>s.name+' @'+s.revision)??[]).join(' · ')}</small>}
    {!!node.stepLocked?.length && <small>{node.stepLocked.map(s=>s.name+' @'+s.revision).join(' · ')}</small>}
    {node.acceptance.length > 0 && !node.graph && <div className="dt-hint">{node.acceptance.join(' · ')}</div>}
    <details><summary>{zh?'执行详情':'Execution details'}</summary>
    <div className="dt-mono">{node.id} {node.dependsOn.length > 0 && '← ' + node.dependsOn.join(', ')} · {node.role} · {node.contract} · {node.writes.join(', ') || (node.contract==='verify.v1'?label(node.contract,zh):t('workflow.reads'))}</div>
    {!!node.stepSkills?.length && <div className="dt-hint">{t('skill.bind')} · {node.stepSkills.map(s => t(`skill.${s}`)).join(' + ')}</div>}
    {!!node.stepCollections?.length && <div className="dt-hint">{t('skill.collections')} · {node.stepCollections.join(' + ')}
      {' · '}{node.stepLocked?.map(s => s.name + '@' + s.revision).join(' + ')}</div>}
    {node.graph && <div className="dt-hint">{node.graph.instructions} · ≤ {node.graph.maxTasks} · {node.graph.allowRoles.map(id=>run.definition.roles.find(r=>r.id===id)?.name || label(id,zh)).join(', ')} · {node.graph.writes.join(', ') || t('workflow.reads')}</div>}
    </details>
    {node.error && <p className="dt-error">{node.error}</p>}
    {node.attempts.map((attempt, index) => <details key={attempt.ticket}>
      <summary>{new Date(attempt.started).toLocaleString()} · {attempt.output ? zh?'查看报告':'Report' : zh?'执行记录':'Execution'}</summary>
      <Button onClick={() => navigate({ page: 'execution', id: attempt.ticket })}>#{index + 1} · {attempt.ticket} ↗</Button>
      {attempt.error && <p className="dt-error">{attempt.error}</p>}
      {attempt.output && <>
        <Markdown text={attempt.output.summary} ticket={attempt.ticket} />
        <details><summary>{t('lang') === 'zh' ? '原始输出' : 'Raw output'}</summary><pre className="dt-event-text">{pretty(attempt.output)}</pre></details>
      </>}
    </details>)}
  </li>)}
  </ol>
}
