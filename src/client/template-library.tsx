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
import { StageBindings, StageEditor } from './stages.tsx'
import { WorkflowForm } from './workflow-form.tsx'
import { environmentName } from './workflows.tsx'
import { fresh, json, label, readSource, serialize, type Space } from './workflow-draft.ts'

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
    case 'Module': return stringify({ ...meta, steps: [{ type: 'agent', id: 'design', role: 'architect', output: 'analysis.v1',
      acceptance: [zh ? '列出受影响文件与验证方法。' : 'List affected files and verification steps.'] }] })
    case 'Contract': return stringify({ ...meta, base: 'analysis.v1', fields: { risks: 'strings' } })
    default: return stringify({ ...meta, parallelism: 1, steps: [{ type: 'module', id: 'spec', uses: 'design' }] })
  }
}

type Library = ApiResponse<'GET workflows'>
type Report = ApiResponse<'POST workflows'>
type Kind = Resource['kind']
const kinds: Kind[] = ['Workflow', 'Role', 'Module', 'Contract']
const nameOf = (v: ResourceVersion, zh: boolean) => v.scope === 'builtin' && zh ? label(v.resource.id, zh) : v.resource.name || v.resource.id
const kindName = (kind: Kind, zh: boolean) => zh ? { Workflow: '流程模板', Role: '角色', Module: '可复用步骤组', Contract: '输入输出格式' }[kind] : kind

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
  return <div className="dt-section">
    {report.resources.map(v => <div key={v.resource.kind + referenceOf(v)}>{kindName(v.resource.kind, zh)} · {referenceOf(v)}</div>)}
    {report.warnings.map(w => <p className="dt-error" key={w}>{w}</p>)}
    {report.plans.map((plan, index) => {
      const simulation = report.simulations[index]
      const nodes = simulation?.steps ?? plan.nodes
      const describe = (id: string) => {
        const node = nodes.find(n => n.id === id)
        if (!node) return id
        return zh && ['Accept delivery','Technical design',id].includes(node.title) ? label(id.split('--').at(-1)!, zh) : node.title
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
                <strong>{describe(id)}</strong> · {label(node.contract, zh)}
                {role && <div>{label(role.id, zh)} · {role.access === 'write' ? zh ? '读写' : 'Write' : zh ? '只读' : 'Read only'}
                  {' · '}{environmentName(node.environment, zh)}{node.writes.length > 0 && ' · ' + node.writes.join(', ')}</div>}
                {node.graph && <div>{zh ? '计划审批后执行，最多 ' : 'Plan approval required, task limit '}{node.graph.maxTasks}
                  {' · '}{node.graph.allowRoles.map(v => label(v, zh)).join(', ')} · {node.graph.writes.join(', ')}</div>}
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
  const [tab, setTab] = useState('flow')
  const [visited, visit] = useState(false)
  const [shared, openShared] = useState(false)
  if (!data) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  return <section className="dt-section dt-flow">
    <Filters label={t('workflow.library')} value={tab} change={v => { setTab(v); if (v === 'shared') openShared(true); if (v === 'rules') visit(true) }}
      options={[{ id: 'flow', label: kindName('Workflow', zh) }, { id: 'shared', label: zh ? '共享资源' : 'Shared resources' },
        { id: 'rules', label: t('stageSkill.stages') }]} />
    {error && <p className="dt-error">{error.message}</p>}
    {visited && <div hidden={tab !== 'rules'}><StageEditor onSaved={reload} /></div>}
    <div hidden={tab !== 'flow'}><Designer data={data} reload={reload} initial="Workflow" /></div>
    {shared && <div hidden={tab !== 'shared'}><Designer data={data} reload={reload} initial="Role" /></div>}
  </section>
}

type Draft = { source: string; scope: Space; base: string; saved?: string; draftId?: string; revision?: number }
function Designer({ data, reload, initial }: { data: Library; reload(): Promise<void>; initial: Kind }) {
  const { t, call, navigate } = usePanel()
  const zh = t('lang') === 'zh'
  const [kind, filter] = useState(initial)
  const [picker, browse] = useState(false)
  const [selected, select] = useState('')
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
    const original = current.resource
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
  const hasPinnedCopy = extras.some(r => (r.kind === 'Role' || r.kind === 'Module') &&
    source.includes(scope + ':' + r.id + '@1'))
  const isFlow = main?.kind === 'Workflow'
  const launchable = !draft && current?.resource.kind === 'Workflow' && data.templates.some(v => v.reference === reference)
  const confirm = report?.action === 'confirm'
  const changeScope = (next: Space) => {
    if (!draft) return
    reset()
    write({ ...draft, scope: next, saved: undefined, draftId: undefined, revision: undefined })
  }
  return <section className="dt-section dt-resource">
    {initial !== 'Workflow' && <Filters label={zh ? '资源类型' : 'Resource type'} value={kind} disabled={busy}
      change={v => { if (v !== kind && canLeave()) { filter(v); select(''); write(undefined); reset(); expand(false); input('') } }}
      options={kinds.slice(1).map(id => ({ id, label: kindName(id, zh) }))} />}
    <div className="wb-bar">
      <div className="wb-tools">
        <h2>{draft ? main?.name || main?.id || (zh ? '编辑草稿' : 'Draft') : current ? nameOf(current, zh) : kindName(kind, zh)}</h2>
        {draft ? <Badge tone="warn">{label(scope, zh)} · {dirty ? t('unsaved') : zh ? '已保存草稿' : 'Saved draft'}</Badge>
          : current && <Badge>{label(current.scope, zh)} · r{current.revision}</Badge>}
        <Button variant="outline" disabled={busy} onClick={() => browse(true)}>{kind === 'Workflow' ? zh ? '切换模板' : 'Switch template' : zh ? '切换资源' : 'Switch resource'}</Button>
        {!draft && <Button disabled={busy} onClick={start}>{zh ? '新建' + kindName(kind, zh) : 'New ' + kind}</Button>}
      </div>
      <div className="wb-tools">
        {!draft && current && <Button disabled={busy} onClick={() => customize()}>{current.scope === 'project' ? zh ? '编辑版本' : 'Edit revision' : zh ? '复制到项目' : 'Copy to project'}</Button>}
        {!draft && current?.scope === 'global' && <Button disabled={busy} onClick={() => customize(false, true)}>{zh ? '编辑全局版本' : 'Edit global revision'}</Button>}
        {!draft && current?.scope === 'project' && <Button disabled={busy} onClick={() => customize(true)}>{zh ? '另存副本' : 'Duplicate'}</Button>}
        {(isFlow || draft && resources.some(r => r.kind === 'Workflow')) && <Button variant="outline" disabled={busy || stale} onClick={() => run('simulate')}>{zh ? '预演流程' : 'Simulate'}</Button>}
        {launchable && <Button variant="primary" disabled={busy} onClick={() => navigate({ page: 'issues', query: { template: reference! } })}>{zh ? '用于 Issue →' : 'Use in Issue →'}</Button>}
      </div>
    </div>
    {!draft && current && <p className="dt-hint">{reference === 'builtin:standard-feature@1' ?
      zh ? '适合需要修改代码、审查和验收的功能需求。' : 'For features requiring implementation, review and acceptance.' :
      reference === 'builtin:analysis@1' ? zh ? '只分析需求和风险，不进入开发阶段。' : 'Analyze requirements and risks without implementing changes.' :
      reference}{isFlow && !launchable && (zh ? ' · 历史版本可预演，发布为新版本后可用于 Issue。' : ' · Publish a new revision before launching this historical version.')}</p>}
    {selected && !current && !draft && <p role="alert" className="dt-error">{zh ? '暂未加载所选版本，请刷新模板库。' : 'The selected revision is unavailable. Refresh the library.'}
      <Button onClick={reload}>{zh ? '刷新版本' : 'Refresh versions'}</Button></p>}
    {notice && <p role="status">{notice}</p>}
    {failure && <p role="alert" className="dt-error">{failure}</p>}
    {stale && <div role="alert" className="dt-error">{zh ? '模板、技能或规则已更新。请核对更改，再按最新版本验证。' : 'Catalog changed. Review changes before refreshing.'}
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
        <Button disabled={busy || stale} onClick={() => run('validate')}>{zh ? '验证配置' : 'Validate'}</Button>
        <Button variant="primary" disabled={busy || stale} onClick={() => run('confirm')}>{zh ? '发布新版本' : 'Publish revision'}</Button>
      </div>
    </div>}
    <fieldset className="dt-fieldset" disabled={busy}>
      {main && (draft || !isFlow) && <>
        <ResourceEditor source={mainSource} edit={editMain}
          data={data} global={scope === 'global'} disabled={!draft} />
        <StageBindings source={mainSource} edit={editMain} disabled={!draft}
          collections={data.collections.filter(c => scope === 'project' || c.reference.startsWith('global:'))} />
      </>}
      {main && (main.kind === 'Workflow' || main.kind === 'Module') &&
        <WorkflowForm key={reference ?? kind} data={data} editing={!!draft} flow={main} extras={extras} scope={scope}
          customize={() => customize()} update={items => edit(serialize(items, isJson))} />}
      {main?.kind === 'Contract' && <p>{label(main.base, zh)} · {Object.entries(main.fields ?? {}).map(([key, value]) => key + ' (' + value + ')').join(' · ')}</p>}
      {draft && main?.kind === 'Contract' && <p className="dt-hint">{zh ? '在高级配置中编辑字段名称和类型。' : 'Edit fields in advanced settings.'}</p>}
      {!main && draft && <p className="dt-hint">{zh ? '暂时无法显示表单，请检查高级配置。' : 'Check advanced configuration to restore the form.'}</p>}
      {extras.length > 0 && <p className="dt-hint">{zh ? '一同发布的资源，请在高级配置中核对' : 'Included resources, review in advanced settings'} · {extras.map(r => r.id).join(', ')}</p>}
      <Button className="dt-advanced" aria-expanded={advanced} onClick={() => expand(!advanced)}>{zh ? '高级配置' : 'Advanced configuration'}</Button>
      {advanced && <section className="dt-section">
        <div className="wb-tools">
          {['YAML', 'JSON'].map(f => <Button key={f} variant={isJson === (f === 'JSON') ? 'outline' : 'ghost'}
            disabled={!main} onClick={() => draft ? edit(serialize(resources, f === 'JSON')) : setFormat(f === 'JSON')}>{f}</Button>)}
          {kind === 'Workflow' && <Button onClick={() => { create(example); expand(true) }}>{zh ? '继承示例' : 'Inheritance example'}</Button>}
        </div>
        <p className="dt-hint">{zh ? '支持 YAML 多文档或 JSON 数组。切换格式或通过表单编辑会重新排版。相同范围、类型和 ID 将创建新版本。' :
          'YAML documents or a JSON array. Form edits and conversion reformat the source. Matching scope, type and ID create a revision.'}</p>
        <textarea className="dt-textarea dt-mono" rows={14} aria-label="YAML / JSON" value={source} onChange={e => edit(e.target.value)} />
        <label className="dt-field">{zh ? '预演示例输出（可选，按步骤 ID 填写）' : 'Optional simulation fixtures by step ID'}
          <textarea className="dt-textarea dt-mono" aria-label="Simulation JSON" rows={4} value={samples} placeholder='{"build":{"tasks":[]}}'
            onChange={e => { input(e.target.value); reset() }} /></label>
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
  </section>
}
