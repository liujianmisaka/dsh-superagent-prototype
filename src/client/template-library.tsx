/** Select a published version first. Drafts never become launch targets until confirmed. */
import { useMemo, useState } from 'react'
import { stringify } from 'yaml'
import { Badge, Filters } from '../../packages/panel-ui/workbench.tsx'
import type { ApiResponse } from '../app/api.ts'
import type { WorkflowDraft } from '../app/template-library.ts'
import type { Resource, ResourceVersion } from '../workflow-template.ts'
import { referenceOf } from '../workflow-resolution.ts'
import { usePoll } from './api.ts'
import { Button, Input, Modal } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { ResourceEditor } from './resource-editor.tsx'
import { SkillBindings } from './skill-bindings.tsx'
import { describeFlow, explain } from './workflow-guide.tsx'
import { WorkflowForm } from './workflow-form.tsx'
import { environmentName } from './workflows.tsx'
import { fresh, json, label, stepTitle, readSource, serialize, type Space } from './workflow-draft.ts'

const example = `apiVersion: 2
kind: Workflow
id: project-feature
name: Feature
extends: builtin:standard-feature@1
parallelism: 2
patches:
  - op: before
    target: build
    step:
      id: design-check
      title: Approve design
      type: approval
`
function starter(kind: string, zh: boolean, id: string) {
  const meta = { apiVersion: 2, kind, id }
  switch (kind) {
    case 'Role': return stringify({ ...meta, access: 'read', instructions: zh ? '分析需求并报告风险。' : 'Analyze requirements and report risks.' })
    default: return stringify({ ...meta, name: zh ? '新工作流' : 'New workflow', parallelism: 1, steps: [] })
  }
}

type Library = ApiResponse<'GET workflows'>
type Report = ApiResponse<'POST workflows'>
type Kind = Resource['kind']
function editable(v:ResourceVersion,zh:boolean): Resource {
  const r=v.resource
  if (v.scope!=='builtin' || !zh) return r
  if (r.kind==='Role') return {...r,instructions:explain(r.instructions,zh)}
  return {...r,steps:r.steps?.map(s=>({...s,title:stepTitle(s,zh),
    ...(s.type==='approval'?{}:{instructions:explain(s.instructions,zh)})}))}
}
const nameOf = (v: ResourceVersion, zh: boolean) => v.scope === 'builtin' && zh ? label(v.resource.id, zh) : v.resource.name || v.resource.id
const kindName = (kind: Kind, zh: boolean) => zh ? { Workflow: '流程模板', Role: '角色' }[kind] : kind

function Picker({ data, kind, pick, resume, close, create }: {
  data: Library; kind: Kind; pick(v: ResourceVersion): void; resume(d: WorkflowDraft): void; close(): void; create(): void
}) {
  const { t, call } = usePanel()
  const zh = t('lang') === 'zh'
  const [query, search] = useState('')
  const [range, limit] = useState('')
  const [history, expand] = useState(false)
  const drafts = usePoll(() => call('GET workflows/drafts'), [], 15000)
  const { run, busy } = useAction(async (id: string) => resume(await call('GET workflows/drafts/:id', { id })))
  const seen = new Set<string>()
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase())
  const versions = data.resources.filter(v => {
    if (v.resource.kind !== kind || range && v.scope !== range) return false
    const id = v.scope + ':' + v.resource.id
    if (!history && seen.has(id)) return false
    seen.add(id)
    return matches(referenceOf(v) + ' ' + nameOf(v, zh) + ' ' + v.resource.name)
  })
  const saved = drafts.data?.filter(d => (!range || d.scope === range) && d.resources.some(r => r.kind === kind && matches(r.id))) ?? []
  return <Modal open title={kind === 'Workflow' ? t('workflow.library') : kindName(kind, zh)} className="dt-flow-dialog"
    onClose={close} closeLabel={t('close')} footer={<Button variant="primary" onClick={create}>{zh ? '新建' + kindName(kind, zh) : 'New ' + kind}</Button>}>
    <div className="dt-section dt-library">
      <div className="wb-tools">
        <Input type="search" value={query} aria-label={zh ? '搜索资源' : 'Search resources'} placeholder={zh ? '名称或 ID' : 'Name or ID'} onChange={e => search(e.target.value)} />
        <select className="dt-select" aria-label={zh ? '资源范围' : 'Resource scope'} value={range} onChange={e => limit(e.target.value)}>
          <option value="">{zh ? '全部范围' : 'All scopes'}</option>
          {['project','global','builtin'].map(v => <option key={v} value={v}>{label(v, zh)}</option>)}
        </select>
        <label><input type="checkbox" checked={history} onChange={e => expand(e.target.checked)} /> {zh ? '历史版本' : 'History'}</label>
      </div>
      {drafts.error && <p className="dt-error">{drafts.error.message}</p>}
      {saved.map(d => <button key={d.id} disabled={busy} className="dt-row" onClick={() => run(d.id)}>
        <strong>{zh ? '草稿' : 'Draft'} · {d.resources.map(r => r.id).join(' + ')}</strong>
        <small>{label(d.scope, zh)} · r{d.revision} · {new Date(d.updated).toLocaleString()}</small>
      </button>)}
      {!versions.length && !saved.length && <p className="dt-hint">{zh ? '没有匹配资源。' : 'No matching resources.'}</p>}
      {versions.map(v => <button key={referenceOf(v)} disabled={busy} className="dt-row" onClick={() => pick(v)}>
        <strong>{nameOf(v, zh)}</strong><small>{referenceOf(v)}</small>
      </button>)}
    </div>
  </Modal>
}

function Result({ report, zh }: { report: Report; zh: boolean }) {
  const { t } = usePanel()
  return <div className="dt-section">
    {report.resources.map(v => <div key={v.resource.kind + referenceOf(v)}>{kindName(v.resource.kind, zh)} · {v.resource.name || label(v.resource.id,zh)} · {label(v.scope,zh)} · r{v.revision}
      {v.resource.kind==='Role' && <p>{v.resource.access==='write'?zh?'可修改文件':'Can edit files':zh?'只读':'Read only'} · {explain(v.resource.instructions,zh)}</p>}</div>)}
    {report.warnings.map(w => <p className="dt-error" key={w}>{w}</p>)}
    {report.plans.map((plan, index) => {
      const simulation = report.simulations[index]
      const nodes = simulation?.steps ?? plan.nodes
      const describe = (id: string) => {
        const node = nodes.find(n => n.id === id)
        if (!node) return id
        return stepTitle({id:id.split('--').at(-1)!, title:node.title === id ? undefined : node.title}, zh)
      }
      return <section key={plan.id} className="dt-section">
        <strong>{plan.name} · {zh ? '并发上限' : 'Parallelism'} {plan.parallelism}</strong>
        {plan.warnings.map(w => <p className="dt-error" key={w}>{w}</p>)}
        <p className="dt-hint">{zh ? '启动需人工确认。预计批次不含全局排队时间。' : 'Launch requires approval. Estimates exclude global queue delays.'}</p>
        {(simulation?.batches ?? nodes.map(node => [node.id])).map((batch, i) =>
          <div className="dt-flow-batch" key={i}>
            {simulation && <strong>{zh ? '批次 ' : 'Batch '}{i + 1}</strong>}
            {batch.map(id => {
              const node = nodes.find(n => n.id === id)!
              const role = plan.roles.find(r => r.id === node.role)
              return <div key={id}>
                <strong>{describe(id)}</strong> · {label(node.type, zh)} {node.type==='agent' && label(node.contract,zh)}
                {node.description && <p>{node.description}</p>}
                {node.fields && <small>{zh?'附加字段':'Extra fields'} · {Object.keys(node.fields).join(', ')}</small>}
                {role && <div>{role.name || label(role.id, zh)} · {node.contract==='verify.v1' ? zh?'仅运行测试':'Verify' : (node.access ?? role.access) === 'write' ? zh ? '读写' : 'Write' : zh ? '只读' : 'Read only'}
                  {' · '}{environmentName(node.environment, zh)}{node.writes.length > 0 && ' · ' + node.writes.map(path=>path==='*'&&zh?'整个仓库':path).join(', ')}</div>}
                {role && <small>{[...[...new Set([...role.skills,...node.stepSkills??[]])].map(id=>t(`skill.${id}`)),...role.locked?.map(s=>s.name+' @'+s.revision)??[]].join(' · ')}</small>}
                {role && <div>MCP · {node.mcp ? node.mcp.join(', ') || (zh?'禁用':'Disabled') : zh?'继承项目授权':'Project permissions'}</div>}
                {!!node.stepLocked?.length && <div>{node.stepLocked.map(s=>s.name+' @'+s.revision).join(', ')}</div>}
                {node.graph && <div>{zh ? '子任务校验后自动执行，最多 ' : 'Run validated tasks automatically, task limit '}{node.graph.maxTasks}
                  {' · '}{node.graph.allowRoles.map(v => plan.roles.find(r=>r.id===v)?.name || label(v, zh)).join(', ')} · {node.graph.writes.map(path=>path==='*'&&zh?'整个仓库':path).join(', ')}</div>}
              </div>
            })}
          </div>)}
        {!!simulation?.pendingGraphs.length && <p>{zh ? '待运行时拆解' : 'Planned at runtime'} · {simulation.pendingGraphs.map(describe).join(', ')}</p>}
        {simulation && <p>{zh ? '人工确认' : 'Approvals'} · {simulation.approvals.map(describe).join(', ') || '—'}</p>}
        <details><summary>{zh ? '解析结果与契约' : 'Resolved plan and contracts'}</summary>
          <pre className="dt-event-text dt-mono">{json({ ...plan, nodes })}</pre></details>
      </section>
    })}
  </div>
}

export function TemplatePage() {
  const { t, call } = usePanel()
  const zh = t('lang') === 'zh'
  const { data, error, reload } = usePoll(() => call('GET workflows'), [], 15000)
  const [roles, openRoles] = useState(false)
  const [tab, setTab] = useState('flow')
  if (!data) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  return <section className="dt-section dt-flow">
    <div className="wb-bar">
      <Filters label={t('workflow.library')} value={tab} change={id=>{setTab(id);if(id==='roles')openRoles(true)}}
        options={[{ id: 'flow', label: zh?'流程管理':'Workflows' }, { id: 'roles', label: zh?'角色管理':'Roles' }]} />
    </div>
    {error && <p className="dt-error">{error.message}</p>}
    <div hidden={tab !== 'flow'}><Designer data={data} reload={reload} initial="Workflow" /></div>
    {roles && <div hidden={tab !== 'roles'}><Designer data={data} reload={reload} initial="Role" /></div>}
  </section>
}

type Draft = { source: string; scope: Space; base: string; saved?: string; draftId?: string; revision?: number }
function Designer({ data, reload, initial }: { data: Library; reload(): Promise<void>; initial: Kind }) {
  const { t, call, navigate } = usePanel()
  const zh = t('lang') === 'zh'
  const [kind, filter] = useState(initial)
  const [picker, browse] = useState(false)
  const [selected, select] = useState(initial === 'Workflow' ? data.defaultReference : '')
  const [advanced, expand] = useState(false)
  const [format, setFormat] = useState(false)
  const [draft, write] = useState<Draft>()
  const [samples, input] = useState('')
  const [failure, fail] = useState('')
  const [report, show] = useState<{ result: Report; action: 'confirm' | 'simulate' | 'validate' }>()
  const [notice, say] = useState('')
  const versions = data.resources.filter(v => v.resource.kind === kind)
  const current = selected ? versions.find(v => referenceOf(v) === selected)
    : versions.find(v => referenceOf(v) === 'builtin:standard-feature@1') ?? versions[0]
  const preferred = versions.find(v => referenceOf(v) === data.defaultReference)
  const reference = current && referenceOf(current)
  const source = draft?.source ?? (current ? serialize([current.resource], format) : '')
  const resources = useMemo(() => readSource(source), [source])
  const [main, ...extras] = resources
  const isJson = /^[\s]*[\[{]/.test(source)
  const scope = draft?.scope ?? 'project'
  const stale = !!draft && draft.base !== data.generation
  const dirty = draft && source !== draft.saved
  const canLeave = () => !dirty || window.confirm(zh ? '放弃未保存的草稿修改？' : 'Discard unsaved draft changes?')
  const reset = () => { show(undefined); fail(''); say('') }
  const load = (value?: Draft, v?: ResourceVersion) => {
    if (!canLeave()) return
    reset(); write(value); if (v) select(referenceOf(v))
    input(''); browse(false); expand(false); setFormat(false)
  }
  const create = (value: string) => load({ source: value, scope: 'project', base: data.generation })
  const start = () => {
    const id = 'new-' + kind.toLowerCase()
    create(starter(kind, zh, fresh(id, versions.map(v => v.resource.id))))
  }
  const edit = (value: string) => {
    reset()
    write({ ...draft, scope, source: value, base: draft?.base ?? data.generation })
  }
  const mainSource = main && extras.length ? json(main) : source
  const editMain = (value: string) => edit(extras.length ? serialize([JSON.parse(value), ...extras], isJson) : value)
  const customize = (copy = false, global = false) => {
    if (!current) return
    const original = editable(current, zh)
    const clone = copy || !global && current.scope !== 'project'
    const id = clone ? fresh('my-' + original.id, versions.map(v => v.resource.id)) : original.id
    const value = clone ? { ...original, id, name: nameOf(current, zh) + (zh ? ' · 副本' : ' · Copy') } : original
    reset(); write({ source: serialize([value], format), scope: global ? 'global' : 'project', base: data.generation })
  }
  const { run, busy } = useAction(async (action: 'validate' | 'simulate' | 'confirm' | 'publish' | 'save') => {
    fail(''); say('')
    const generation = draft?.base ?? data.generation
    try {
      if (action === 'save' && draft) {
        const { draftId, revision } = await call('POST workflows/drafts', { body: {
          scope, generation, source, draftId: draft.draftId, revision: draft.revision } })
        write({ ...draft, draftId, revision, saved: source })
        say(zh ? '草稿已保存，可从模板库或资源列表重新打开。' : 'Draft saved to the library.')
        return
      }
      if (action === 'save') return
      const result = await call('POST workflows', { body: { kind: action === 'confirm' ? 'validate' : action,
        generation, scope, source: draft ? source : '', reference: draft ? undefined : reference,
        ...(action === 'simulate' && samples.trim() ? { samples: JSON.parse(samples) } : {}) } })
      if (action === 'publish') {
        const v = result.resources.find(r => r.resource.kind === kind) ?? result.resources[0]!
        await reload()
        show(undefined); write(undefined); expand(false); input('')
        filter(v.resource.kind); select(referenceOf(v)); setFormat(false)
        say((zh ? '已发布 ' : 'Published ') + referenceOf(v))
      } else show({ action, result })
    } catch (e) {
      show(undefined)
      fail(e instanceof Error ? e.message : String(e))
    }
  })
  const hasPinnedCopy = extras.some(r => r.kind === 'Role' &&
    source.includes(scope + ':' + r.id + '@1'))
  const isFlow = main?.kind === 'Workflow'
  const empty = isFlow && !main.extends && !main.steps?.length
  const launchable = !draft && current?.resource.kind === 'Workflow' && data.templates.some(v => v.reference === reference)
  const preference = useAction(async (reference: string) => {
    await call('PUT workflows/default', { body: { reference, expected:data.defaultReference, generation:data.generation } })
    await reload()
    say(reference ? zh ? '已设为项目默认。新派发会选中最新发布版本，启动时仍需授权。' : 'Default saved. New dispatches use the latest revision and still require approval.' :
      zh ? '默认使用直接执行。' : 'Direct dispatch restored.')
  })
  const confirm = report?.action === 'confirm'
  const changeScope = (next: Space) => {
    if (!draft) return
    reset()
    write({ ...draft, scope: next, saved: undefined, draftId: undefined, revision: undefined })
  }
  const available = versions.filter((v,i)=>versions.findIndex(other=>other.scope===v.scope && other.resource.id===v.resource.id)===i)
  const overview = initial==='Workflow' && !draft
  const profiles = useMemo(()=>data.resources.flatMap(v=>v.resource.kind==='Workflow' && data.templates.some(t=>t.reference===referenceOf(v))
    ? [{ v, info:describeFlow(v.resource,data.resources) }] : []),[data])
  const users = current && kind==='Role' ? profiles.filter(p=>p.info.used.has(current.resource)) : []
  return <div className="dt-catalog" data-edit={!!draft}>
    {!draft && <aside className="dt-catalog-index">
      <Button variant="outline" disabled={busy} onClick={start}>{zh?'新建'+kindName(kind,zh):'New '+kind}</Button>
      {(['project','global','builtin'] as const).map(group=>{
        const list=available.filter(v=>v.scope===group)
        return !!list.length && <section key={group}>
          <small>{label(group,zh)}</small>
          {list.map(v=>{
            const key = referenceOf(v), item = v.resource
            const info = profiles.find(p=>p.v===v)?.info
            return <button key={key} data-ref={key} type="button" aria-pressed={key===reference} disabled={busy} onClick={()=>load(undefined,v)}>
              <strong>{nameOf(v,zh)}{key===data.defaultReference && (zh?' · 默认':' · Default')}</strong>
              {info && <small>{info.unresolved ? zh?'需检查引用':'Check references' :
                zh ? info.count+' 步 · '+(info.writes?'可改文件':info.commands?'运行命令':'只读')+' · 人工确认 '+info.approvals+' 处'
                : info.count+' steps · '+(info.writes?'Write':info.commands?'Commands':'Read')+' · '+info.approvals+' checkpoints'}</small>}
              {item.kind==='Role' && <small>{item.access==='write'?zh?'可改文件':'Write':zh?'只读':'Read'} · {explain(item.instructions,zh)}</small>}
            </button>
          })}
        </section>
      })}
    </aside>}
    <div className="dt-section dt-resource">
    {overview && <div className="dt-flow-select">
      <Button disabled={busy} onClick={()=>browse(true)}>{zh?'草稿与历史版本':'Drafts and history'}</Button>
      <div className="wb-tools">
        <small>{zh?'项目默认':'Project default'} · {data.defaultReference ? preferred ? nameOf(preferred,zh) : (zh?'不可用':'Unavailable') : t('dispatch.direct')}</small>
        {launchable && reference !== data.defaultReference && <Button disabled={busy || preference.busy} onClick={()=>preference.run(reference!)}>
          {zh?'设为项目默认':'Set as project default'}</Button>}
        {data.defaultReference && <Button disabled={preference.busy} onClick={()=>preference.run('')}>{zh?'恢复直接执行':'Restore direct dispatch'}</Button>}
      </div>
    </div>}
    <div className="wb-bar">
      <div className="wb-tools">
        <h2>{draft ? main?.name || main?.id || (zh ? '编辑草稿' : 'Draft') : current ? nameOf(current, zh) : kindName(kind, zh)}</h2>
        {draft ? <Badge tone="warn">{label(scope, zh)} · {dirty ? t('unsaved') : zh ? '已保存草稿' : 'Saved draft'}</Badge>
          : current && <Badge>{label(current.scope, zh)}{!launchable && isFlow && ' · r'+current.revision}</Badge>}
        {!overview && <Button disabled={busy} onClick={()=>browse(true)}>{zh?'草稿与历史版本':'Drafts and history'}</Button>}
      </div>
      <div className="wb-tools">
        {!draft && current && <Button disabled={busy} onClick={() => customize()}>{current.scope === 'project' ? zh ? '编辑版本' : 'Edit revision' : zh ? isFlow ? '调整流程' : '创建项目副本' : 'Customize for project'}</Button>}
        {!draft && current?.scope === 'global' && <Button disabled={busy} onClick={() => customize(false, true)}>{zh ? '编辑全局版本' : 'Edit global revision'}</Button>}
        {!draft && current?.scope === 'project' && <Button disabled={busy} onClick={() => customize(true)}>{zh ? '另存副本' : 'Duplicate'}</Button>}
        {(isFlow || draft && resources.some(r => r.kind === 'Workflow')) && <Button variant="outline" disabled={busy || stale || empty} onClick={() => run('simulate')}>{zh ? '预演流程' : 'Simulate'}</Button>}

        {launchable && <Button variant="primary" disabled={busy} onClick={() => navigate({ page: 'issues', query: { template: reference! } })}>{zh ? '用于 Issue →' : 'Use in Issue →'}</Button>}
      </div>
    </div>
    {!draft && current && <p className="dt-hint">{reference === 'builtin:standard-feature@1' ?
      zh ? '适合需要修改代码、审查和验收的功能需求。' : 'For features requiring implementation, review and acceptance.' :
      reference === 'builtin:analysis@1' ? zh ? '只分析需求和风险，不进入开发阶段。' : 'Analyze requirements and risks without implementing changes.' :
      reference === 'builtin:quick-fix@1' ? zh ? '修复问题并补充测试，再由只读审查员检查变更。' : 'Implement a fix with tests, then review the changes.' :
      reference === 'builtin:code-review@1' ? zh ? '只读检查当前代码，列出风险和改进建议。' : 'Inspect code and report risks without editing files.' :
      reference === 'builtin:full-feature@1' ? zh ? '确认设计方案后自动拆解并实施，再进行测试、审查与人工验收。' : 'Approve the design, then run planning, implementation, testing, review and acceptance.' :
      kind==='Role' ? zh?'角色决定谁来做、能否修改代码，以及每次执行时自带哪些技能。':'Roles define responsibility, write access and default skills.' :
      current.resource.kind==='Workflow' ? current.resource.description : ''}{isFlow && !launchable && (zh?' · 历史版本需发布为新版本后用于 Issue。':' · Publish this revision before dispatch.')}</p>}
    {selected && !current && !draft && <p role="alert" className="dt-error">{zh ? '暂未加载所选版本，请刷新模板库。' : 'The selected revision is unavailable. Refresh the library.'}
      <Button onClick={reload}>{zh ? '刷新版本' : 'Refresh versions'}</Button></p>}
    {notice && <p role="status">{notice}</p>}
    {failure && <p role="alert" className="dt-error">{failure}</p>}
    {stale && <div role="alert" className="dt-error">{zh ? '模板、角色或技能已更新。请核对更改，再按最新版本验证。' : 'Catalog changed. Review changes before refreshing.'}
      <Button disabled={busy} onClick={() => { reset(); write({ ...draft!, base: data.generation }) }}>{zh ? '刷新版本' : 'Refresh versions'}</Button></div>}
    {picker && <Picker data={data} kind={kind} close={() => browse(false)} create={start}
      pick={v => load(undefined, v)} resume={d => load({ source: d.source, saved: d.source, draftId: d.id, revision: d.revision, scope: d.scope, base: d.generation })} />}
    {draft && hasPinnedCopy && <small>{zh ? '专用副本已锁定发布范围，与流程共同发布。' : 'Dedicated copies are pinned to the publication scope.'}</small>}
    {draft && <div className="wb-bar">
      <label className="wb-tools">{zh ? '发布范围' : 'Publish scope'}
        <select className="dt-select" aria-label={zh ? '发布范围' : 'Publish scope'} value={scope} disabled={busy || hasPinnedCopy}
          onChange={e => changeScope(e.target.value as Space)}>
          <option value="project">{zh ? '当前项目' : 'Project'}</option><option value="global">{zh ? '全局' : 'Global'}</option>
        </select>
      </label>
      <div className="wb-tools">
        <Button disabled={busy} onClick={() => load(undefined, current)}>{zh ? '退出编辑' : 'Exit editor'}</Button>
        <Button disabled={busy || stale || !dirty} onClick={() => run('save')}>{zh ? '保存草稿' : 'Save draft'}</Button>
        <Button disabled={busy || stale || empty} onClick={() => run('validate')}>{zh ? '验证配置' : 'Validate'}</Button>
        <Button variant="primary" disabled={busy || stale || empty} onClick={() => run('confirm')}>{zh ? '发布新版本' : 'Publish revision'}</Button>
      </div>
    </div>}
    <fieldset className="dt-fieldset" disabled={busy}>
      {!draft && main?.kind==='Role' && <section className="dt-card">
        <div className="wb-tools"><Badge>{main.access==='write'?zh?'可以修改代码':'Can edit files':zh?'只读':'Read only'}</Badge>
          {explain(main.instructions,zh)}</div>
        <div>{zh?'绑定的技能与集合':'Skills and collections'} · {[...(main.managed ?? []).map(v=>v.skill),...(main.collections ?? []).map(ref=>data.collections.find(c=>c.reference===ref)?.title ?? ref)].join('、') || (zh?'未添加':'None')}</div>
        <div>{zh?'内置技能':'Bundled skills'} · {main.skills.map(v=>t(`skill.${v}`)).join('、') || (zh?'无':'None')}</div>
        <div>{zh?'使用此角色的流程':'Used by'} · {users.map(p=>nameOf(p.v,zh)+'（'+[...p.info.used.get(current!.resource)!].map(title=>stepTitle({id:title,title},zh)).join('、')+'）').join('、') || (zh?'暂无':'None')}</div>
      </section>}
      {empty && draft && <section className="dt-section">
        <strong>{zh?'选下方的工作作为第一步，或从已有流程复制步骤':'Choose a first step below or copy a workflow'}</strong>
        <div className="wb-tools">{available.map(v=><Button key={referenceOf(v)} variant="outline" onClick={()=>{
          const original = editable(v,zh)
          if(original.kind==='Workflow') edit(serialize([{...original,id:main.id,name:main.name},...extras],isJson))
        }}>{zh?'从「'+nameOf(v,zh)+'」开始':'Start from '+nameOf(v,zh)}</Button>)}</div>
      </section>}
      {main && draft && <>
        <ResourceEditor key={main.kind} source={mainSource} edit={editMain}
          data={data} global={scope === 'global'} disabled={!draft} />
        <SkillBindings source={mainSource} edit={editMain} disabled={!draft}
          collections={data.collections.filter(c => scope === 'project' || c.reference.startsWith('global:'))} />
      </>}
      {main && main.kind === 'Workflow' &&
        <WorkflowForm key={reference ?? kind} data={data} editing={!!draft} flow={main} extras={extras} scope={scope}
          customize={() => customize()} update={items => edit(serialize(items, isJson))} />}
      {!main && draft && <p className="dt-hint">{zh ? '暂时无法显示表单，请检查高级配置。' : 'Check advanced configuration to restore the form.'}</p>}
      {extras.length > 0 && <p className="dt-hint">{zh ? '随流程一起发布' : 'Included resources, review in advanced settings'} · {extras.map(r => r.name || r.id).join(', ')}</p>}
      {(current || draft) && <Button className="dt-advanced" aria-expanded={advanced} onClick={() => expand(!advanced)}>{advanced ? zh?'收起源码':'Hide source' : zh ? '高级配置 · 编辑源码' : 'Advanced · edit source'}</Button>}
      {advanced && <section className="dt-section">
        <div className="wb-tools">
          {['YAML', 'JSON'].map(f => <Button key={f} variant={isJson === (f === 'JSON') ? 'outline' : 'ghost'}
            disabled={!main} onClick={() => draft ? edit(serialize(resources, f === 'JSON')) : setFormat(f === 'JSON')}>{f}</Button>)}
          {kind === 'Workflow' && <Button onClick={() => { create(example); expand(true) }}>{zh ? '继承示例' : 'Inheritance example'}</Button>}
        </div>
        <p className="dt-hint">{zh ? '支持 YAML 多文档或 JSON 数组。切换格式或通过表单编辑会重新排版。相同范围、类型和 ID 将创建新版本。' :
          'YAML documents or a JSON array. Form edits and conversion reformat the source. Matching scope, type and ID create a revision.'}</p>
        <textarea className="dt-textarea dt-mono" rows={14} aria-label="YAML / JSON" value={source} onChange={e => edit(e.target.value)} />
        {isFlow && <label className="dt-field">{zh ? '预演示例输出（可选，按步骤 ID 填写）' : 'Optional simulation fixtures by step ID'}
          <textarea className="dt-textarea dt-mono" aria-label="Simulation JSON" rows={4} value={samples} placeholder='{"build":{"tasks":[]}}'
            onChange={e => { input(e.target.value); reset() }} /></label>}
        <details><summary>{zh ? '项目可用技能和集合' : 'Available skills and collections'} · {data.skills.length} / {data.collections.length}</summary>
          {!data.connected && <p>{zh ? '技能管理插件未连接' : 'Skill Manager unavailable'}</p>}
          {data.skills.map(s => <div key={s.id}>{s.name} · r{s.revision} · {s.enabled ? '✓' : '×'}</div>)}
          {data.collections.map(c => <div key={c.reference}>{c.title} · {c.reference} · r{c.revision} · {c.members.map(m => {
            const skill = data.skills.find(s => s.id === m.id)
            return skill ? skill.name + '@' + (m.revision ?? skill.revision) + (skill.enabled ? '' : ' ×') : '× ' + m.id
          }).join(' + ')}</div>)}
        </details>
      </section>}
    </fieldset>
    {report && <Modal open className="dt-flow-dialog" closeLabel={t('close')} onClose={() => { if (!busy) show(undefined) }}
      title={confirm ? zh ? '确认发布' : 'Confirm publication' : report.action === 'simulate' ? zh ? '流程预演 · 未派发任务' : 'Simulation · no dispatch' : zh ? '验证通过' : 'Validated'}
      footer={confirm && <>
        <Button disabled={busy} onClick={() => show(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy || stale || report.result.generation !== data.generation} onClick={() => run('publish')}>{zh ? '确认发布' : 'Confirm publication'}</Button>
      </>}>
      {confirm && <>
        <p>{scope === 'global' ? zh ? '全局发布会影响其他项目，请核对所有资源。' : 'Global publication can affect other projects.' :
          zh ? '仅发布到当前项目。同名资源会新增版本，使用浮动引用的流程可能受影响。' : 'Project only. Floating references may use the new revision.'}</p>
        <p>{zh ? '不启动任务，不修改运行中的快照。' : 'No dispatch or change to running snapshots.'}</p>
        {stale && <p role="alert">{zh ? '版本已变化，请取消并刷新。' : 'Catalog changed. Cancel and refresh.'}</p>}
      </>}
      <Result report={report.result} zh={zh} />
    </Modal>}
    </div>
  </div>
}
