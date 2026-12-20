/** Resource editor and dry runs share the compiler used by the issue launch action. */
import { Badge, Filters } from '../../packages/panel-ui/workbench.tsx'
import { ResourceEditor } from './resource-editor.tsx'
import { useRef, useState } from 'react'
import { stringify } from 'yaml'
import type { ApiResponse } from '../app/api.ts'
import type { LibraryRequest } from '../app/template-library.ts'
import { usePoll } from './api.ts'
import { StageBindings, StageEditor } from './stages.tsx'
import { Button, Input } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'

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
function starter(kind: string, zh: boolean) {
  const meta = { apiVersion: 2, kind, id: 'new-' + kind.toLowerCase() }
  switch (kind) {
    case 'Role': return stringify({ ...meta, access: 'read', instructions: zh ? '分析需求并报告风险。' : 'Analyze requirements and report risks.' })
    case 'Module': return stringify({ ...meta, steps: [{ type: 'agent', id: 'design', role: 'architect', output: 'analysis.v1',
      acceptance: [zh ? '列出受影响文件与验证方法。' : 'List affected files and verification steps.'] }] })
    case 'Contract': return stringify({ ...meta, base: 'analysis.v1', fields: { risks: 'strings' } })
    default: return stringify({ ...meta, parallelism: 1, steps: [{ type: 'module', id: 'spec', uses: 'design' }] })
  }
}
const json = (v: unknown) => JSON.stringify(v, null, 2)
type Report = ApiResponse<'POST workflows'>
type Version = ApiResponse<'GET workflows'>['resources'][number]
const key = (v: Version) => v.scope + ':' + v.resource.id + '@' + v.revision

export function TemplatePage() {
  const { t, call, navigate } = usePanel()
  const zh = t('lang') === 'zh'
  const { data, error, reload } = usePoll(() => call('GET workflows'), [], 15000)
  const [scope, setScope] = useState<'project' | 'global'>('project')
  const [source, write] = useState(example), [samples, input] = useState('')
  const [stages, toggleStages] = useState(false)
  const [kind, filter] = useState('Workflow')
  const [base, lock] = useState<string>()
  const [query, search] = useState('')
  const [range, limit] = useState('')
  const [history, expand] = useState(false)
  const [original, remember] = useState(example)
  const [selected, select] = useState('')
  const dirty = source !== original
  const [report, show] = useState<Report>()
  const editor = useRef<HTMLElement>(null)
  const [notice, say] = useState('')
  const edit = (text: string) => { write(text); show(undefined); say(''); lock(base ?? data?.generation) }
  const refresh = async () => { await reload(); lock(undefined); show(undefined); say('') }
  const { run, busy } = useAction(async (action: LibraryRequest['kind'], reference?: string) => {
    show(undefined); say('')
    const result = await call('POST workflows', { body: { kind: action, scope: reference ? 'project' : scope,
      source: reference ? '' : source, generation: reference ? data!.generation : base ?? data!.generation,
      ...(reference ? { reference } : {}), ...(samples.trim() && action === 'simulate' ? { samples: JSON.parse(samples) } : {}) } })
    if (action === 'publish') { remember(source); lock(result.generation); await reload() }
    show(result)
    say(action === 'publish' ? (zh ? '已发布' : 'Published') : action === 'simulate' ? (zh ? '模拟完成，未派发任务' : 'Simulated without dispatch') : zh ? '验证通过' : 'Valid')
  })
  if (!data) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  const stale = !!base && base !== data.generation
  const seen = new Set<string>()
  const versions = data.resources.filter(v => {
    if (v.resource.kind !== kind || range && v.scope !== range) return false
    const id = v.scope + ':' + v.resource.id
    if (!history && seen.has(id)) return false
    seen.add(id)
    return [key(v), v.resource.name].join(' ').toLowerCase().includes(query.toLowerCase().trim())
  })
  const load = (value: string, v?: Version) => {
    if (dirty && !window.confirm(zh ? '放弃未发布的更改并载入其他配置？' : 'Discard unpublished changes and load another resource?')) return
    edit(value); remember(value); select(v ? key(v) : ''); lock(data.generation)
    setScope(v?.scope === 'global' ? 'global' : 'project')
    editor.current?.scrollIntoView?.({ block: 'start' })
  }
  return <section className="dt-section dt-form">
    <div className="wb-bar">
      <Filters label={t('workflow.library')} value={kind} change={filter} options={['Workflow','Role','Module','Contract'].map((id,i) =>
        ({ id, label: zh ? ['工作流模板','角色','模块','契约'][i]! : id }))} />
      <div className="wb-tools">
        <Button variant={stages ? 'outline' : 'ghost'} aria-expanded={stages} onClick={() => toggleStages(!stages)}>{t('stageSkill.stages')}</Button>
        <Button onClick={() => navigate({ page: 'issues' })}>Issue ↗</Button>
      </div>
    </div>
    {stages && <div className="dt-card"><StageEditor onSaved={async () => { show(undefined); say(''); await reload() }} /></div>}
    <div className="dt-studio">
      <section className="dt-library dt-section">
        <div className="wb-bar">
          <h2 className="dt-title">{t('workflow.library')}</h2>
          <Button disabled={busy} variant="outline" onClick={() => load(starter(kind, zh))}>{zh ? '新建资源' : 'New resource'}</Button>
          <label><input type="checkbox" checked={history} onChange={e => expand(e.target.checked)} /> {zh ? '历史版本' : 'History'}</label>
        </div>
        <div className="wb-tools">
          <Input type="search" value={query} aria-label={zh ? '搜索资源' : 'Search resources'} placeholder={zh ? '名称或 ID' : 'Name or ID'} onChange={e => search(e.target.value)} />
          <select className="dt-select" aria-label={zh ? '资源范围' : 'Resource scope'} value={range} onChange={e => limit(e.target.value)}>
            <option value="">{zh ? '全部范围' : 'All scopes'}</option>
            <option value="project">{zh ? '项目' : 'Project'}</option><option value="global">{zh ? '全局' : 'Global'}</option>
            <option value="builtin">{zh ? '内置' : 'Built-in'}</option>
          </select>
        </div>
        {!versions.length && <p className="dt-hint">{zh ? '没有匹配资源。' : 'No matching resources.'}</p>}
        {versions.map(v => <div key={key(v)} className="dt-row" data-current={key(v) === selected}>
          <div className="dt-row-main"><strong>{v.resource.name ?? v.resource.id}</strong><div className="dt-mono">{key(v)}</div></div>
          <div className="dt-filters">
            {v.resource.kind === 'Workflow' && <Button disabled={busy} onClick={() => run('simulate', key(v))}>{zh ? '模拟此版本' : 'Simulate revision'}</Button>}
            {['YAML', 'JSON'].map(format => <Button key={format} disabled={busy} onClick={() =>
              load(format === 'JSON' ? json(v.resource) : stringify(v.resource), v)}>{format}</Button>)}
          </div>
        </div>)}
        <details>
          <summary>{zh ? '项目可用技能' : 'Project skills'} · {data.skills.length}</summary>
          {!data.connected && <p className="dt-hint">{zh ? '未连接技能管理插件，可用内置阶段技能。' : 'Skill Manager disconnected. Stage skills are available.'}</p>}
          {data.skills.map(skill => <div key={skill.id} className="dt-mono">{skill.name} · r{skill.revision} · {skill.enabled ? '✓' : '×'} · {json({ skill: skill.name, revision: skill.revision })}</div>)}
        </details>
        <details>
          <summary>{zh ? '技能集合' : 'Skill collections'} · {data.collections.length}</summary>
          {data.collections.map(c => <div key={c.reference} className="dt-mono">{c.title} · {c.reference} · r{c.revision} · {
            c.members.map(m => {
              const skill = data.skills.find(s => s.id === m.id)
              return skill ? skill.name + '@' + (m.revision ?? skill.revision) + (skill.enabled ? '' : ' ×') : '× ' + m.id
            }).join(' + ')
          }</div>)}
          <p className="dt-hint">{zh ? '在技能管理中维护集合。角色和模块可通过 collections 字段绑定。' : 'Edit collections in Skill Manager. Bind them with collections on roles and modules.'}</p>
        </details>
      </section>
      <section ref={editor} className="dt-section dt-resource">
        <div className="dt-filters">
          <strong>{zh ? '配置编辑器' : 'Resource editor'}</strong>
          {dirty && <Badge tone="warn">{t('unsaved')}</Badge>}
          <select className="dt-select" aria-label={zh ? '发布范围' : 'Publish scope'} value={scope} disabled={busy} onChange={e => { setScope(e.target.value as typeof scope); show(undefined); say('') }}>
            <option value="project">{zh ? '当前项目' : 'Project'}</option><option value="global">{zh ? '全局' : 'Global'}</option>
          </select>
          <Button disabled={busy} onClick={() => load(example)}>{zh ? '继承示例' : 'Inheritance example'}</Button>
          <Button disabled={busy} onClick={refresh}>{zh ? '刷新版本' : 'Refresh versions'}</Button>
        </div>
        <p className="dt-hint">{zh ? '支持 YAML 多文档或 JSON 数组。同范围、同类型和 ID 再次发布会创建新修订。全局发布影响其他项目。' :
          'Use multiple YAML documents or a JSON array. Publishing the same ID and kind creates a revision. Global changes affect other projects.'}</p>
        <ResourceEditor source={source} data={data} global={scope === 'global'} edit={edit} disabled={busy} />
        <StageBindings collections={data.collections.filter(c => scope === 'project' || c.reference.startsWith('global:'))} source={source} edit={edit} disabled={busy} />
        <textarea className="dt-textarea dt-mono" rows={12} aria-label="YAML / JSON" disabled={busy} value={source} onChange={e => edit(e.target.value)} />
        <details><summary>{zh ? '模拟输入 · 可选 JSON' : 'Simulation fixtures · optional JSON'}</summary>
          <p className="dt-hint">{zh ? '以步骤 ID 为键提供示例输出。动态步骤使用 {"build":{"tasks":[...]}}，留空时只展示拆解位置。' :
            'Key sample outputs by step ID. Use {"build":{"tasks":[...]}} for dynamic steps. Omit to show the planning boundary.'}</p>
          <textarea className="dt-textarea dt-mono" aria-label="Simulation JSON" rows={5} value={samples} onChange={e => { input(e.target.value); show(undefined); say('') }} />
        </details>
        {(error || stale) && <p className="dt-error">{error?.message ?? (zh ? '资源已变化，请先核对并刷新版本。' : 'Resources changed. Review and refresh versions.')}</p>}
        <div className="dt-filters dt-publish">
          <Button disabled={busy || stale} onClick={() => run('validate')}>{zh ? '验证配置' : 'Validate'}</Button>
          <Button disabled={busy || stale} onClick={() => run('simulate')}>{zh ? '模拟执行' : 'Simulate'}</Button>
          <Button variant="primary" disabled={busy || stale} onClick={() => run('publish')}>{zh ? '发布新版本' : 'Publish revision'}</Button>
        </div>
        {report && <div className="dt-card dt-report">
          <strong role="status">{notice}</strong>
          {report.resources.map(v => <div className="dt-mono" key={v.resource.kind + key(v)}>{v.resource.kind} · {key(v)}</div>)}
          {report.warnings.map(w => <p className="dt-error" key={w}>{w}</p>)}
          {report.plans.map((plan, index) => {
            const simulation = report.simulations[index]
            return <div key={plan.id}>
              <h3>{plan.name} · {zh ? '并发上限' : 'Parallelism'} {plan.parallelism}</h3>
              {plan.warnings.map(w => <p className="dt-error" key={w}>{w}</p>)}
              {simulation && <>
                <p className="dt-hint">{zh ? '预计批次，不含全局队列等待。' : 'Ideal batches excluding global queue delays.'}</p>
                {simulation.batches.map((batch, i) => <div key={i} className="dt-mono">{i + 1}. {batch.join(' + ')}</div>)}
                {!!simulation.pendingGraphs.length && <p>{zh ? '未展开的动态步骤' : 'Pending dynamic steps'} · {simulation.pendingGraphs.join(', ')}</p>}
                <p>{zh ? '人工确认' : 'Approvals'} · {simulation.approvals.join(', ') || '—'}</p>
              </>}
              <details><summary>{zh ? '解析结果与契约' : 'Resolved plan and contracts'}</summary>
                <pre className="dt-event-text dt-mono">{json({ ...plan, nodes: simulation?.steps ?? plan.nodes })}</pre></details>
            </div>
          })}
        </div>}
      </section>
    </div>
  </section>
}
