/** Ordered steps are a view over dependencies. Reordering never rewires user inputs. */
import { useState } from 'react'
import { Badge } from '../../packages/panel-ui/workbench.tsx'
import type { ApiResponse } from '../app/api.ts'
import type { Resource, Step } from '../workflow-template.ts'
import { unique } from '../workflow-resolution.ts'
import { Button, Input } from './controls.tsx'
import { usePoll } from './api.ts'
import { resolveSkills, type Stage } from '../stages.ts'
import { usePanel } from './provider.tsx'
import { ResourceEditor } from './resource-editor.tsx'
import { EnvironmentChoice, environmentName } from './workflows.tsx'
import { StageBindings } from './stages.tsx'
import { effective, findResource, fresh, json, label, newStep, stepTitle, type Flow, type Space, type Binding } from './workflow-draft.ts'

type Library = ApiResponse<'GET workflows'>
type Props = {
  data: Library; flow: Flow; extras: Resource[]; scope: Space; editing: boolean
  customize(): void; update(resources: Resource[]): void
}
function Choice({ title, values, value, change, display = v => v }: {
  title: string; values: string[]; value: string; change(value: string): void; display?(value: string): string
}) {
  return <label className="dt-field">{title}
    <select className="dt-select" aria-label={title} value={value} onChange={e => change(e.target.value)}>
      {unique([value, ...values]).map(v => <option key={v} value={v}>{display(v)}</option>)}
    </select></label>
}

function Inputs({ step, steps, flow, outputs, update, zh }: {
  step: Exclude<Step, { type: 'approval' }>; steps: Step[]; flow: Flow; outputs: string[]; update(s: Step): void; zh: boolean
}) {
  const entries = Object.entries(step.input ?? {})
  const sources = steps.filter(s => s !== step && (s.type === 'agent' || s.type === 'module')).map(s => s.id)
  if (flow.kind === 'Module') sources.push(...Object.keys(flow.inputs ?? {}).map(k => '$input.' + k))
  const set = (items: typeof entries) => update({ ...step, input: Object.fromEntries(items) })
  return <details>
    <summary>{zh ? '传入上一步的结果' : 'Input mappings'} · {entries.length}</summary>
    {entries.map(([key, input], i) => {
      const patch = (name: string, value: typeof input) => {
        const items = entries.slice()
        items[i] = [name, value]
        set(items)
      }
      return <div className="wb-tools" key={i}>
        <label className="dt-field">{zh ? '输入名' : 'Input name'}<Input value={key} maxLength={40}
          onChange={e => { if (!Object.hasOwn(step.input, e.target.value)) patch(e.target.value, input) }} /></label>
        <Choice title={zh ? '取自' : 'From'} values={sources} value={input.from} change={from => patch(key, { ...input, from })} />
        <Choice title={zh ? '格式' : 'Format'} values={outputs} value={input.contract} display={v => label(v, zh)}
          change={contract => patch(key, { ...input, contract })} />
        <Button onClick={() => set(entries.filter((_, n) => n !== i))}>{zh ? '移除输入' : 'Remove input'}</Button>
      </div>
    })}
    <Button disabled={!sources.length} onClick={() => {
      const source = steps.find(s => s.id === sources[0])
      set([...entries, [fresh('input', Object.keys(step.input ?? {})), { from: sources[0]!, contract: source?.type === 'agent' ? source.output : 'analysis.v1' }]])
    }}>{zh ? '添加输入' : 'Add input'}</Button>
  </details>
}

function RuleSources({ stages, generation }: { stages: Stage[]; generation: string }) {
  const { t, call } = usePanel()
  const { data, error } = usePoll(() => call('GET workflows/stages'), [generation], 30000)
  if (!data) return <p className="dt-hint">{error?.message ?? t('loading')}</p>
  const entries = resolveSkills(data.defaults, data.overrides, data.teamNames)
  return <>{entries.filter(v => stages.includes(v.stage)).map(v => <details key={v.stage}>
    <summary>{t(`stageSkill.${v.stage}`)} · {t(`stageSkill.${data.overrides[v.stage]?.mode ?? 'inherit'}`)}</summary>
    <pre className="dt-event-text dt-mono">{v.content}</pre>
  </details>)}</>
}

export function WorkflowForm({ data, flow, extras, scope, editing, customize, update }: Props) {
  const { t } = usePanel()
  const zh = t('lang') === 'zh'
  const [cursor, go] = useState(0)
  const [adding, add] = useState<Step['type']>('agent')
  // Only remove companions created by this editor. Imported resources can be standalone.
  const [created, track] = useState<string[]>([])
  const [inspect, inspectRules] = useState(false)
  const catalog = data.resources.filter(v => scope === 'project' || v.scope !== 'project')
  const rows = [...extras.map(resource => ({
    scope, resource, revision: 1 + (catalog.find(v => v.scope === scope && v.resource.kind === resource.kind && v.resource.id === resource.id)?.revision ?? 0),
  })), ...catalog]
  const spec = effective(flow, rows)
  if (!spec) return <p className="dt-error">{zh ? '无法展开继承关系，请在高级配置中验证。' : 'Cannot resolve inheritance. Validate in advanced settings.'}</p>
  const inherited = spec !== flow
  const steps = spec.steps ?? []
  const index = Math.min(cursor, Math.max(0, steps.length - 1))
  const step = steps[index]
  const aliases = spec.kind === 'Workflow' ? spec.roles ?? {} : {}
  const modules = spec.kind === 'Workflow' ? spec.modules ?? {} : {}
  const ids = (kind: Resource['kind']) => rows.filter(v => v.resource.kind === kind).map(v => v.resource.id)
  const roles = unique([...Object.keys(aliases), ...ids('Role')])
  const outputs = ['analysis.v1', 'code.v1', 'review.v1', ...ids('Contract')]
  const resolve = <K extends Binding['kind']>(kind: K, ref: string) => findResource(rows, kind, ref)
  const actor = (s: Step) => {
    const group = s.type === 'module' ? resolve('Module', modules[s.uses] ?? s.uses) : undefined
    const first = group?.steps?.[0]
    const alias = 'role' in s ? s.role : first && 'role' in first ? first.role : ''
    const role = alias ? resolve('Role', aliases[alias] ?? alias) : undefined
    return { group, alias, role, who: s.type === 'approval' ? zh ? '由你确认' : 'You' :
      group && group.steps.length > 1 ? group.steps.length + (zh ? ' 个步骤' : ' steps') :
      (role?.name || label(alias || (s.type === 'module' ? s.uses : '') || '—', zh)) }
  }
  const access = (s: Step) => {
    const { role, group } = actor(s)
    if (s.type === 'approval') return label('approval', zh)
    if (s.type === 'task-graph') return zh ? '先确认计划，再并行执行' : 'Approve plan before execution'
    if (group && group.steps.length > 1) return label('module', zh)
    return role ? role.access === 'write' ? zh ? '读写' : 'Write' : zh ? '只读' : 'Read only' : zh ? '待验证' : 'Unresolved'
  }
  const uses = (s: Step, target: Binding) => {
    const { role, group } = actor(s)
    return role === target || group === target || s.type === 'task-graph' &&
      s.allowRoles?.some(alias => resolve('Role', aliases[alias] ?? alias) === target)
  }
  const setSteps = (next: Step[]) => {
    const detached = extras.filter(r => (r.kind === 'Role' || r.kind === 'Module') && created.includes(r.id)
      && steps.some(s => uses(s, r)) && !next.some(s => uses(s, r)))
    const revised = { ...flow, steps: next }
    if (revised.kind === 'Workflow' && detached.length) {
      revised.roles = { ...aliases }
      for (const r of detached) if (r.kind === 'Role') delete revised.roles[r.id]
    }
    update([revised, ...extras.filter(item => !detached.includes(item))])
  }
  const patch = (s: Step) => setSteps(steps.map((v, n) => n === index ? s : v))
  const insert = (s: Step) => { setSteps([...steps, s]); go(steps.length) }
  const title = (id: string) => {
    const s = steps.find(item => item.id === id)
    return s ? stepTitle(s, zh) : id
  }
  const detail = (s: Step) => {
    const { group, alias, role, who } = actor(s)
    const binding = s.type === 'module' ? group : role
    const local = binding && extras.includes(binding) && !steps.some(other => other !== s && uses(other, binding))
    const inputs = 'input' in s ? Object.values(s.input ?? {}).map(i => i.from) : []
    const deps = unique([...(s.dependsOn ?? []), ...inputs])
    const skills = unique([...(role?.skills ?? []), ...(group?.skills ?? [])])
    const collections = unique([...(role?.collections ?? []), ...(group?.collections ?? [])])
    const exported = group?.steps.find(v => v.id === group.output)
    const design = group?.id === 'design' && exported?.type === 'agent' && exported.output === 'analysis.v1'
    const groupOutput = design && zh ? '技术方案，包含影响范围、风险和验证方法'
      : exported?.type === 'agent' ? label(exported.output, zh)
      : group?.output ? label(group.output, zh) : zh ? '完成步骤组' : 'Group completed'
    const output = s.type === 'agent' ? label(s.output || '—', zh) : s.type === 'module' ? groupOutput
      : s.type === 'task-graph' ? zh ? '任务计划与子任务结果' : 'Plan and task results' : zh ? '确认后继续' : 'Continue after approval'
    const isolate = () => {
      if (!binding) return
      const id = fresh(flow.id + '-' + s.id + '-' + binding.kind.toLowerCase(), [
        ...ids(binding.kind), ...Object.keys(aliases), ...extras.map(r => r.id), ...steps.map(x => 'role' in x ? x.role : '')])
      track(list => [...list, id])
      const ref = scope + ':' + id + '@1'
      const next = steps.map((v, n) => n !== index ? v : v.type === 'module' ? { ...v, uses: ref } : { ...v, role: id })
      const copy = { ...binding, id, name: stepTitle(s, zh) + ' · ' + who }
      update([{ ...flow, steps: next, ...(binding.kind === 'Role' && flow.kind === 'Workflow' ? { roles: { ...aliases, [id]: ref } } : {}) }, ...extras, copy])
    }
    const editBinding = (value: string) => update([flow, ...extras.map(item => item === binding ? JSON.parse(value) : item)])
    const supplement = zh ? '验收与补充要求（每行一项）' : 'Acceptance criteria (one per line)'
    return <section className="dt-card dt-step-detail">
      <div className="wb-bar"><div className="wb-tools"><h3>{stepTitle(s, zh)}</h3><Badge tone="info">{access(s)}</Badge></div>
        {!editing && <Button variant="outline" onClick={customize}>{zh ? '定制这一步' : 'Customize step'}</Button>}
      </div>
      {(!editing || inherited) ? <>
        <p className="dt-hint">{s.type === 'approval' ? zh ? '执行暂停，等待人工批准。' : 'Execution pauses for approval.' :
          s.type === 'task-graph' ? zh ? '根据输入拆解任务，审批通过后由授权角色执行。' : 'Allowed roles execute the approved task plan.' :
          design && zh ? '分析现有实现，给出可落地的技术方案。' : s.type === 'module' ? zh ? '复用一组步骤，完成后向后续步骤交付结果。' : 'Run a reusable group of steps.' :
          s.output === 'review.v1' && zh ? '检查变更是否符合需求，报告风险与验证结果。' : s.acceptance?.join(' · ')}</p>
        <dl>
          {'role' in s && <><dt>{zh ? '执行环境' : 'Environment'}</dt><dd>{environmentName(s.environment, zh)}</dd></>}
          <dt>{zh ? '由谁执行' : 'Assigned to'}</dt><dd>{who}{s.type === 'task-graph' && ' → ' + (s.allowRoles ?? []).map(r => label(r, zh)).join(' / ')}</dd>
          <dt>{zh ? '需要什么' : 'Requires'}</dt><dd>{deps.length ? deps.map(title).join(' + ') : zh ? 'Issue 标题、正文和补充指令' : 'Issue and instructions'}</dd>
          <dt>{zh ? '完成后得到' : 'Produces'}</dt><dd>{output}</dd>
          {'writes' in s && !!s.writes?.length && <><dt>{zh ? '可写范围' : 'Write scope'}</dt><dd>{s.writes.join(', ')}</dd></>}
        </dl>
        {binding && <>
          <strong>{zh ? '生效规则' : 'Effective rules'}</strong>
          <div className="wb-tools">{skills.map(k => <Badge key={k}>{t(`stageSkill.${k}`)}</Badge>)}
            {collections.map(c => <Badge key={c} tone="info">{data.collections.find(item => item.reference === c)?.title ?? c}</Badge>)}
            {role?.managed?.map(m => <Badge key={m.skill}>{m.skill}{m.revision && ' @' + m.revision}</Badge>)}
            {!skills.length && !collections.length && !role?.managed?.length && <span className="dt-hint">{zh ? '仅使用指令' : 'Instructions only'}</span>}
          </div>
          <details onToggle={e => inspectRules(e.currentTarget.open)}><summary>{zh ? '查看规则来源与指令' : 'Rule sources and instructions'}</summary>
            <p>{aliases[alias] ?? alias} {group && ' · ' + group.id}</p>
            <p>{role?.instructions}</p>
            {inspect && skills.length > 0 && <RuleSources stages={skills} generation={data.generation} />}
            <p>{s.type === 'task-graph' ? s.instructions : s.type === 'agent' ? s.acceptance?.join(' · ') : group?.steps.map(v => stepTitle(v, zh)).join(' → ')}</p>
          </details>
        </>}
        {editing && inherited && spec.kind === 'Workflow' && <><p className="dt-hint">{zh ? '展开后保留当前生效步骤，不再跟随父模板。也可在高级配置中保留继承并编辑补丁。' : 'Detach to edit effective steps, or keep inheritance and edit patches in advanced settings.'}</p>
          <Button variant="outline" onClick={() => update([{ ...spec, extends: undefined, patches: [] }, ...extras])}>{zh ? '展开为独立步骤' : 'Detach steps'}</Button></>}
      </> : <>
        <div className="wb-tools">
          <label className="dt-field">{zh ? '步骤名称' : 'Step name'}<Input value={s.title ?? ''} placeholder={label(s.id, zh)} maxLength={240}
            aria-label={zh ? '步骤名称' : 'Step name'} onChange={e => patch({ ...s, title: e.target.value || undefined })} /></label>
          {'role' in s && <Choice title={s.id + (zh ? ' 角色' : ' role')} value={s.role ?? ''} values={roles}
            display={v => label(v, zh)} change={role => patch({ ...s, role })} />}
          {s.type === 'module' && <Choice title={zh ? '复用步骤组' : 'Step group'} value={s.uses ?? ''} values={[...Object.keys(modules), ...ids('Module')]}
            display={v => label(v, zh)} change={uses => patch({ ...s, uses })} />}
          {s.type === 'agent' && <Choice title={zh ? '输出格式' : 'Output'} value={s.output ?? ''} values={outputs}
            display={v => label(v, zh)} change={output => patch({ ...s, output })} />}
        </div>
        {'role' in s && <EnvironmentChoice step value={s.environment} change={environment => patch({ ...s, environment })} />}
        <small>{s.id} · {label(s.type, zh)} · {who}</small>
        {s.type === 'agent' && role && ((role.access === 'write') !== (s.output === 'code.v1') && s.output?.endsWith('.v1')
          || (role.access === 'write') !== !!s.writes?.length) && <p role="alert" className="dt-error">
          {zh ? '读写角色需要代码变更格式和可写路径。只读角色应使用分析或审查格式，并清空可写路径。' :
            'Write roles need code output and write paths. Read-only roles need analysis or review output without write paths.'}
        </p>}
        {s.type === 'agent' && <label className="dt-field">{supplement}<textarea className="dt-textarea" rows={3} aria-label={supplement}
          value={s.acceptance?.join('\n') ?? ''} onChange={e => patch({ ...s, acceptance: e.target.value.split('\n') })} /></label>}
        {s.type === 'task-graph' && <>
          <label className="dt-field">{zh ? '拆解指令' : 'Planning instructions'}<textarea className="dt-textarea" rows={3} value={s.instructions ?? ''}
            onChange={e => patch({ ...s, instructions: e.target.value })} /></label>
          <Choice title={zh ? '子任务上限' : 'Task limit'} values={Array.from({ length: 16 }, (_, i) => String(i + 1))}
            value={String(s.maxTasks ?? 8)} change={v => patch({ ...s, maxTasks: Number(v) })} />
          <div className="wb-tools">{zh ? '允许执行的角色' : 'Allowed roles'}{unique([...roles, ...s.allowRoles ?? []]).map(r =>
            <label key={r}><input type="checkbox" checked={s.allowRoles?.includes(r) ?? false} onChange={e => patch({ ...s,
              allowRoles: e.target.checked ? [...s.allowRoles ?? [], r] : s.allowRoles.filter(k => k !== r) })} /> {label(r, zh)}</label>)}</div>
        </>}
        {(s.type === 'task-graph' || s.type === 'agent' && (role?.access === 'write' || !!s.writes?.length)) &&
          <label className="dt-field">{zh ? '可写路径（每行一个，* 表示整个仓库）' : 'Write paths (one per line, * for entire repository)'}
            <textarea rows={2} className="dt-textarea" value={s.writes?.join('\n') ?? ''}
              onChange={e => patch({ ...s, writes: e.target.value ? e.target.value.split('\n') : [] })} /></label>}
        <div className="wb-tools">{zh ? '等待以下步骤完成' : 'Wait for'}
          {steps.length === 1 && <small>{zh ? '无前置步骤' : 'None'}</small>}
          {steps.filter(v => v !== s).map((v, i) => <label key={i}><input type="checkbox" disabled={inputs.includes(v.id)}
            checked={deps.includes(v.id)} onChange={e => patch({ ...s, dependsOn: e.target.checked ? [...s.dependsOn ?? [], v.id] :
              s.dependsOn.filter(id => id !== v.id) })} /> {stepTitle(v, zh)}</label>)}
        </div>
        {s.type !== 'approval' && <Inputs step={s} steps={steps} flow={flow} outputs={outputs} update={patch} zh={zh} />}
        {binding && (local ? <>
          <strong>{zh ? '专用副本 · 随模板一起发布' : 'Dedicated copy · published with template'}</strong>
          {binding.kind === 'Module' && binding.steps.map((nested, i) => nested.type === 'agent' && <div className="dt-section" key={i}>
            <Choice title={stepTitle(nested, zh) + (zh ? ' · 角色' : ' · Role')} values={roles} value={nested.role} display={v => label(v, zh)}
              change={role => editBinding(json({ ...binding, steps: binding.steps.map(v => v === nested ? { ...nested, role } : v) }))} />
            <EnvironmentChoice step value={nested.environment}
              change={environment => editBinding(json({ ...binding, steps: binding.steps.map(v => v === nested ? { ...nested, environment } : v) }))} />
            <label className="dt-field">{stepTitle(nested, zh)} · {supplement}
              <textarea className="dt-textarea" rows={3} value={nested.acceptance?.join('\n') ?? ''}
                onChange={e => editBinding(json({ ...binding, steps: binding.steps.map(v => v === nested ? { ...nested, acceptance: e.target.value.split('\n') } : v) }))} />
            </label>
          </div>)}
          <StageBindings source={json(binding)} edit={editBinding} disabled={false} collections={data.collections.filter(c => scope === 'project' || c.reference.startsWith('global:'))} />
          {binding.kind === 'Role' && <ResourceEditor binding source={json(binding)} edit={editBinding} data={data} global={scope === 'global'} disabled={false} />}
        </> : <div>
          <Button variant="outline" onClick={isolate}>{zh ? '定制技能与指令' : 'Customize skills and instructions'}</Button>
          <p className="dt-hint">{zh ? '为这一步创建专用副本，共享资源保持不变。' : 'Create a copy without changing shared resources.'}</p>
        </div>)}
        <div className="wb-tools">{[-1, 1].map(d => <Button key={d} disabled={!steps[index + d]}
          aria-label={s.id + (d < 0 ? zh ? ' 上移' : ' up' : zh ? ' 下移' : ' down')}
          onClick={() => { const list = steps.slice(); list.splice(index, 1); list.splice(index + d, 0, s); setSteps(list); go(index + d) }}>{d < 0 ? '↑' : '↓'}</Button>)}
          <Button disabled={steps.length >= 64} onClick={() => insert({ ...s, id: fresh(s.id, steps.map(v => v.id)) })}>{zh ? '复制步骤' : 'Duplicate step'}</Button>
          <Button disabled={steps.length < 2} onClick={() => {
            if (!window.confirm(zh ? '删除此步骤？请检查后续步骤的输入和依赖。' : 'Delete this step? Check downstream inputs and dependencies.')) return
            setSteps(steps.filter(v => v !== s).map(v => v.dependsOn?.includes(s.id) ? { ...v, dependsOn: v.dependsOn.filter(id => id !== s.id) } : v))
          }}>{zh ? '删除步骤' : 'Delete step'}</Button>
        </div>
        <small>{zh ? '上下移动只调整列表顺序。执行顺序取决于依赖和输入。' : 'Reordering preserves dependencies and inputs.'}</small>
      </>}
    </section>
  }
  return <div className="dt-studio">
    <section className="dt-section">
      <strong>{zh ? '执行步骤' : 'Steps'} · {steps.length}</strong>
      <div className="dt-step-list">{steps.map((s, i) => <button key={i} type="button" aria-pressed={index === i}
        onClick={() => go(i)}><span>{i + 1}</span><span><strong>{stepTitle(s, zh)}</strong>
          <small>{s.type === 'agent' || s.type === 'module' ? actor(s).who + ' · ' : ''}{access(s)}</small></span></button>)}</div>
      {editing && !inherited && <div className="wb-tools">
        <Choice title={zh ? '新增类型' : 'Step type'} value={adding} values={['agent','module','task-graph','approval']}
          display={v => label(v, zh)} change={v => add(v as Step['type'])} />
        <Button variant="outline" disabled={steps.length >= 64} onClick={() => insert(newStep(adding, steps, zh))}>{zh ? '+ 添加步骤' : '+ Add step'}</Button>
      </div>}
      {spec.kind === 'Workflow' && <small>{zh ? '启动须确认 · 并发上限 ' : 'Approval required · Parallelism '}{String(spec.parallelism ?? 2)}</small>}
    </section>
    {step && detail(step)}
  </div>
}
