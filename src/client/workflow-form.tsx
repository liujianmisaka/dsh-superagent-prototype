/** Only canonical, sequential steps can be rewired automatically. */
import { isSequential, sequential, makeStep, presets, type Preset } from '../workflow-steps.ts'
import { useState } from 'react'
import { Badge } from '../../packages/panel-ui/workbench.tsx'
import type { ApiResponse } from '../app/api.ts'
import type { Resource, Step } from '../workflow-template.ts'
import { WORKFLOW_SKILLS } from '../workflow-skills.ts'
import { lookup, referenceOf, unique } from '../workflow-resolution.ts'
import { Button, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { ResourceEditor } from './resource-editor.tsx'
import { EnvironmentChoice, environmentName } from './workflows.tsx'
import { StepSources, explain } from './workflow-guide.tsx'
import { SkillBindings } from './skill-bindings.tsx'
import { effective, findResource, fresh, json, label, stepTitle, type Flow, type Space, type Binding } from './workflow-draft.ts'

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
  const sources = steps.filter(s => s !== step && s.type === 'agent').map(s => s.id)
  const set = (items: typeof entries) => update({ ...step, input: Object.fromEntries(items) })
  return <section>
    <strong>{zh ? '传入上一步的结果' : 'Input mappings'} · {entries.length}</strong>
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
          change={contract => patch(key, { ...input, contract:contract as typeof input.contract })} />
        <Button onClick={() => set(entries.filter((_, n) => n !== i))}>{zh ? '移除输入' : 'Remove input'}</Button>
      </div>
    })}
    <Button disabled={!sources.length} onClick={() => {
      const source = steps.find(s => s.id === sources[0])
      set([...entries, [fresh('input', Object.keys(step.input ?? {})), { from: sources[0]!, contract: source?.type === 'agent' ? source.output : 'analysis.v1' }]])
    }}>{zh ? '添加输入' : 'Add input'}</Button>
  </section>
}

type AgentStep = Extract<Step,{type:'agent'}>
function ExtraFields({step,change,zh}:{step:AgentStep;change(s:AgentStep):void;zh:boolean}) {
  const [key,setKey]=useState('')
  const fields=step.fields ?? {}
  const valid=/^[a-z][a-z0-9-]{0,39}$/.test(key) && !key.includes('--') && !['constructor','planner-internal'].includes(key) && !Object.hasOwn(fields,key)
  const types={string:zh?'文本':'Text',strings:zh?'文本列表':'Text list',number:zh?'数字':'Number',boolean:zh?'是或否':'Boolean'}
  return <div className="dt-section">
    {Object.entries(fields).map(([name,type])=><div className="wb-tools" key={name}>
      <Choice title={name} values={Object.keys(types)} value={type} display={v=>types[v as keyof typeof types]}
        change={v=>change({...step,fields:{...fields,[name]:v as typeof type}})} />
      <Button onClick={()=>{
        const next={...fields}
        delete next[name]
        change({...step,fields:Object.keys(next).length?next:undefined})
      }}>{zh?'移除':'Remove'}</Button>
    </div>)}
    <div className="wb-tools"><Input aria-label={zh?'新字段名称':'New field name'} value={key} maxLength={40}
      placeholder={zh?'额外交付字段，如 risks':'Extra field, e.g. risks'} onChange={e=>setKey(e.target.value)} />
      <Button disabled={!valid || Object.keys(fields).length>=24} onClick={()=>{change({...step,fields:{...fields,[key]:'string'}});setKey('')}}>{zh?'添加字段':'Add field'}</Button>
      {key && !valid && <small>{zh?'请使用唯一的小写英文标识，可含数字和短横线。':'Use a unique lowercase identifier.'}</small>}
    </div>
  </div>
}

function StepOptions({ data, step, patch, scope, zh, readOnly }: {
  data: Library; step: Exclude<Step,{type:'approval'}>; patch(s: Step): void; scope: Space; zh: boolean; readOnly: boolean
}) {
  const { t } = usePanel()
  const [filter, search] = useState('')
  const enabled = data.skills.filter(s=>s.enabled && (scope==='project' || s.scope==='global'))
  const groups = data.collections.filter(c=>scope==='project' || c.reference.startsWith('global:'))
  const keys = data.mcp.filter(tool=>!readOnly || tool.access==='read')
  const list = (field:'skillNames'|'skillGroups'|'mcp', options:{key:string;title:string}[])=>{
    const selected = step[field] ?? []
    const known = new Map(options.map(item=>[item.key,item.title]))
    return <div className="dt-step-options">{unique([...selected,...known.keys()]).map(key=>{
      const title = known.get(key) ?? key
      if (field!=='mcp' && !selected.includes(key) && !title.toLowerCase().includes(filter.trim().toLowerCase())) return null
      return <label key={key} title={key}><input type="checkbox" checked={selected.includes(key)}
        onChange={e=>patch({...step,[field]:e.target.checked ? [...selected,key] : selected.filter(id=>id!==key)})}/>
        {title}{!known.has(key) && (zh?' · 当前不可用':' · Unavailable')}</label>
    })}</div>
  }
  return <>
    <section className="dt-step-fold">
      <strong>{zh?'本步骤额外技能':'Additional skills'}</strong>
      <div className="dt-section">
        <small>{zh?'只影响这一步，角色自带的技能仍然保留。拆解步骤添加的技能也会用于它的子任务。':'These augment the role. Publication checks for conflicts.'}</small>
        {!data.connected && <small>{zh?'可使用内置技能。接入技能管理后可选择更多技能与集合。':'Bundled skills are available. Connect Skill Manager for collections.'}</small>}
        <Input type="search" placeholder={zh?'搜索技能与集合':'Search skills and collections'} value={filter} onChange={e=>search(e.target.value)}/>
        <div className="dt-step-options">{WORKFLOW_SKILLS.map(id=>{
          const included = step.skills?.includes(id) ?? false
          const title = t(`skill.${id}`)
          if (!included && !title.toLowerCase().includes(filter.trim().toLowerCase())) return null
          return <label key={id}><input type="checkbox" checked={included}
            onChange={()=>patch({...step,skills:included?step.skills?.filter(v=>v!==id):[...step.skills??[],id]})}/>
            {t('skill.bind')} · {title}</label>
        })}</div>
        {list('skillGroups',groups.map(c=>({key:c.reference,title:(zh?'集合 · ':'Collection · ')+c.title})))}
        {list('skillNames',enabled.map(s=>({key:s.name,title:s.name})))}
      </div>
    </section>
    <section className="dt-step-fold">
      <strong>MCP · {step.mcp===undefined ? zh?'继承项目授权':'Project policy' : step.mcp.length ? (zh?'仅允许 ':'Allowed ')+step.mcp.length : zh?'禁用':'Disabled'}</strong>
      <div className="dt-section">
        <small>{zh?'只能缩小项目授权范围。只读角色不能使用写入工具，自动拆解的子任务沿用该限制。':'This can only narrow project permissions. Subtasks inherit the limit and read roles cannot write.'}</small>
        <label><input type="checkbox" checked={step.mcp===undefined}
          onChange={e=>patch({...step,mcp:e.target.checked?undefined:[]})}/>{zh?'继承项目授权':'Inherit project access'}</label>
        {!keys.length && <small>{zh?'暂无可用工具，请先在 MCP 管理中授权。':'Grant tools in MCP Manager first.'}</small>}
        {step.mcp!==undefined && list('mcp',keys.map(({key,access})=>({key,title:key+' · '+(access==='read'?zh?'只读':'Read':zh?'可写':'Write')})))}
      </div>
    </section>
  </>
}
export function WorkflowForm({ data, flow, extras, scope, editing, customize, update }: Props) {
  const { t } = usePanel()
  const zh = t('lang') === 'zh'
  const [cursor, go] = useState(0)
  const [expanded, reveal] = useState(false)
  const [adding, add] = useState(false)
  const [manual, setManual] = useState(false)
  // Only remove companions created by this editor. Imported resources can be standalone.
  const [created, track] = useState<string[]>([])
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
  const ids = (kind: Resource['kind']) => rows.filter(v => v.resource.kind === kind).map(v => v.resource.id)
  const roles = unique([...Object.keys(aliases), ...ids('Role')])
  const outputs:AgentStep['output'][] = ['analysis.v1','code.v1','review.v1','verify.v1']
  const resolve = <K extends Binding['kind']>(kind: K, ref: string) => findResource(rows, kind, ref)
  const actor = (s: Step) => {
    const alias = 'role' in s ? s.role : ''
    const role = alias ? resolve('Role', aliases[alias] ?? alias) : undefined
    return {alias,role,who: s.type==='approval' ? zh?'你':'You' : role?.name || label(alias,zh)}
  }
  const access = (s: Step) => {
    const {role}=actor(s)
    if (s.type === 'approval') return label('approval', zh)
    if (s.type === 'task-graph') return zh ? '校验后按依赖自动执行' : 'Run validated tasks in dependency order'
    if (s.type==='agent' && s.output==='verify.v1') return zh?'运行命令 · 不提交':'Commands only'
    if (s.type==='agent' && s.access==='read') return zh?'只读':'Read only'
    return role ? role.access === 'write' ? zh ? '读写' : 'Write' : zh ? '只读' : 'Read only' : zh ? '待验证' : 'Unresolved'
  }
  const simple = !inherited && isSequential(steps)
  const auto = simple && !manual
  const uses = (s:Step,target:Binding) => actor(s).role===target || s.type==='task-graph' &&
    s.allowRoles?.some(alias=>resolve('Role',aliases[alias] ?? alias)===target)
  const setSteps = (next: Step[]) => {
    const detached = extras.filter(r => r.kind === 'Role' && created.includes(r.id)
      && steps.some(s => uses(s, r)) && !next.some(s => uses(s, r)))
    const structural = next.length !== steps.length || next.some((s, i) => {
      const prev = steps[i]!
      return s.id !== prev.id || s.type !== prev.type || s.type === 'agent' && prev.type === 'agent' && s.output !== prev.output
    })
    const revised = { ...flow, steps: auto && structural ? sequential(next) : next }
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
  const outcome = (s:Step) => {
    if (s.description) return s.description
    if (s.type==='approval' && s===steps.at(-1)) return zh?'检查交付结果，由你确认是否完成。':'Review the results and confirm completion.'
    if (s.type==='approval') return zh?'等你确认后才会继续。':'Wait for your approval.'
    if (s.type==='task-graph') return zh?'自动拆解任务，校验角色、依赖和可写范围后执行。':'Generate tasks and run them after checking roles, dependencies and write scope.'
    return explain(s.instructions || '',zh) || label(s.output ?? '',zh)
  }
  const owner = (s:Step) => s.type==='task-graph' ? actor(s).who + (zh?' 拆解 → ':' plans → ') +
    (s.allowRoles ?? []).map(r=>resolve('Role',aliases[r] ?? r)?.name || label(r,zh)).join(' / ') + (zh?' 实施':' implements') :
    s.type==='approval' ? zh?'你来确认':'You approve' : actor(s).who + ' · ' + access(s)
  const detail = (s: Step) => {
    const {role,who}=actor(s)
    const binding=role
    const local = binding && extras.includes(binding) && !steps.some(other => other !== s && uses(other, binding))
    const inputs = 'input' in s ? Object.values(s.input ?? {}).map(i => i.from) : []
    const deps = unique([...(s.dependsOn ?? []), ...inputs])
    const output=s.type==='agent'?label(s.output||'',zh):s.type==='task-graph'?zh?'任务清单和执行结果':'Plan and task results':zh?'确认后继续':'Continue after approval'
    const isolate = (blank = false) => {
      if (!binding) return
      const id = fresh(flow.id + '-' + s.id + '-' + binding.kind.toLowerCase(), [
        ...ids(binding.kind), ...Object.keys(aliases), ...extras.map(r => r.id), ...steps.map(x => 'role' in x ? x.role : '')])
      track(list => [...list, id])
      const ref = scope + ':' + id + '@1'
      const next = steps.map((v,n)=>n!==index || v.type==='approval'?v:{...v,role:id})
      const copy = blank && binding.kind==='Role' ? { ...binding, id, name:zh?'新角色':'New role',
        access: s.type==='agent' && (s.output==='code.v1'||s.output==='verify.v1') ? 'write' as const : 'read' as const,
        skills:[], managed:[], collections:[], model:undefined, instructions:'' } :
        { ...binding, instructions:explain(binding.instructions,zh), id, name: stepTitle(s, zh) + ' · ' + who }
      update([{ ...flow, steps: next, ...(binding.kind === 'Role' && flow.kind === 'Workflow' ? { roles: { ...aliases, [id]: ref } } : {}) }, ...extras, copy])
    }
    const editBinding = (value: string) => update([flow, ...extras.map(item => item === binding ? JSON.parse(value) : item)])
    const resultType = s.type==='agent'?s.output:undefined
    const write = resultType==='code.v1'
    const verify = resultType==='verify.v1'
    const limited = s.type==='agent' && (s.access==='read' || role?.access==='read')
    const canWrite = write || verify
    const inline = !editing
    const changeMode=(type:Step['type'])=>{
      if (s.type===type) return
      const common={id:s.id,title:s.title,description:s.description,dependsOn:s.dependsOn}
      if (s.type==='approval' || type==='approval' || s.type==='task-graph' || s.fields || write || verify) {
        if (!window.confirm(zh?'切换会清除不适用的配置，并可能改变确认环节。请在发布前核对流程。':'Switch mode and discard incompatible settings? Check approvals before publishing.')) return
      }
      if (type==='approval') return patch({...common,type})
      const shared=s.type==='approval'?{input:{},instructions:''}:{
        skills:s.skills,skillNames:s.skillNames,skillGroups:s.skillGroups,mcp:s.mcp,
        instructions:s.instructions,input:s.input,environment:s.environment}
      const selected=s.type!=='approval' && role?.access==='read'?s.role:roles.find(id=>resolve('Role',aliases[id]??id)?.access==='read')??'architect'
      if (type==='agent') patch({...common,...shared,type,role:selected,output:'analysis.v1',writes:[]})
      else patch({...common,...shared,type,role:selected,allowRoles:[],writes:[],maxTasks:8})
    }
    const next = steps.filter(other=>other.dependsOn?.includes(s.id) || 'input' in other && Object.values(other.input ?? {}).some(i=>i.from===s.id))
    return <section className="dt-card dt-step-detail">
      <div className="wb-bar">{inline ? <strong>{s.type==='approval' ? zh?'你要确认什么':'What you approve' : zh?'执行分工与技能':'Responsibilities and skills'}</strong> :
        <div className="wb-tools"><h3>{stepTitle(s, zh)}</h3><Badge tone="info">{access(s)}</Badge></div>}
        {!editing && <Button variant="outline" onClick={customize}>{zh ? '定制这一步' : 'Customize step'}</Button>}
      </div>
      {(!editing || inherited) ? <>
        {!inline && <p className="dt-hint">{outcome(s)}</p>}
        <dl>
          {'role' in s && <><dt>{zh ? '执行环境' : 'Environment'}</dt><dd>{environmentName(s.environment, zh)}</dd></>}
          {!inline && <><dt>{zh ? '执行角色' : 'Assigned to'}</dt><dd>{owner(s)}</dd></>}
          <dt>{zh ? '接收' : 'Requires'}</dt><dd>{deps.length ? deps.map(title).join(' + ') : zh ? 'Issue 标题、正文和补充指令' : 'Issue and instructions'}</dd>
          <dt>{zh ? '产出' : 'Produces'}</dt><dd>{output}</dd>
          {!!next.length && <><dt>{zh?'后续步骤':'Next steps'}</dt><dd>{next.map(v=>stepTitle(v,zh)).join('、')}</dd></>}
          {'writes' in s && !!s.writes?.length && <><dt>{zh ? '可写范围' : 'Write scope'}</dt><dd>{s.writes.map(path=>path==='*' ? zh?'整个仓库':'Whole repository':path).join(', ')}</dd></>}
        </dl>
        {s.type!=='approval' && <>
          <StepSources step={s} flow={spec} rows={rows} data={data} />
          <small>MCP · {s.mcp ? s.mcp.join('、') || (zh?'禁用':'Disabled') : zh?'继承项目授权':'Project permissions'}</small>
          <p>{zh?'执行指令':'Instructions'} · {explain(s.instructions||'',zh)}</p>
        </>}
        {editing && inherited && spec.kind === 'Workflow' && <><p className="dt-hint">{zh ? '展开后保留当前生效步骤，不再跟随父模板。也可在高级配置中保留继承并编辑补丁。' : 'Detach to edit effective steps, or keep inheritance and edit patches in advanced settings.'}</p>
          <Button variant="outline" onClick={() => update([{ ...spec, extends: undefined, patches: [] }, ...extras])}>{zh ? '展开为独立步骤' : 'Detach steps'}</Button></>}
      </> : <>
        <div className="wb-tools">
          <label className="dt-field">{zh ? '步骤名称' : 'Step name'}<Input value={s.title ?? ''} placeholder={label(s.id, zh)} maxLength={240}
            aria-label={zh ? '步骤名称' : 'Step name'} onChange={e => patch({ ...s, title: e.target.value || undefined })} /></label>
        </div>
        <label className="dt-field">{zh?'步骤说明':'Step description'}
          <Input value={s.description??''} maxLength={4000} onChange={e=>patch({...s,description:e.target.value||undefined})}/></label>
        <div className="wb-tools"><strong>{zh?'执行方式':'Mode'}</strong>
          {(['agent','task-graph','approval'] as const).map(mode=><Button key={mode} aria-pressed={s.type===mode}
            variant={mode===s.type?'primary':'outline'} onClick={()=>changeMode(mode)}>{label(mode,zh)}</Button>)}</div>
        {s.type==='approval' && <p>{zh?'到达此步骤会暂停，等你确认后继续。':'Pause here for your approval.'}</p>}
        {s.type==='agent' && <div className="dt-section">
          <div className="wb-tools"><strong>{zh?'交付内容':'Deliverable'}</strong>
          {outputs.map(output=><Button key={output} aria-pressed={output===s.output} variant={output===s.output?'primary':'outline'}
            onClick={()=>{
              if(output===s.output)return
              const command=output==='verify.v1'
              const code=output==='code.v1'
              if ((code||command||write) && !window.confirm(command ? zh?'在隔离工作区运行测试命令？不提交代码，清除附加字段。':'Run test commands in isolation and clear extra fields?' :
                code ? zh?'允许修改文件？请指定可交付的文件范围。':'Enable changes? Specify paths.' : zh?'切换为只读并清空写入范围？':'Clear delivery paths and switch to read only?')) return
              patch({...s,output,fields:command?undefined:s.fields,
                environment:command?'isolated':code && s.environment==='read-only'?'auto':s.environment,
                access:command||code?undefined:role?.access==='write'?'read':undefined,
                role:(code||command)&&role?.access!=='write'?'developer':s.role,writes:[]})
            }}>{label(output,zh)}</Button>)}</div>
          {!verify && <ExtraFields key={s.id} step={s} change={patch} zh={zh}/>}
        </div>}
        {'role' in s && <div className="dt-section">
          <div className="wb-bar"><strong>{zh?'执行角色':'Role'}</strong>
            {role && !local && <Button variant="outline" onClick={()=>isolate()}>{zh?'复制并定制':'Customize skills and instructions'}</Button>}
            {role && !local && <Button onClick={()=>isolate(true)}>{zh?'＋ 新建角色':'New role'}</Button>}</div>
          <div className="dt-choice-grid">{roles.map(id=>{
            const option = resolve('Role',aliases[id] ?? id)
            const incompatible = option && (canWrite ? option.access!=='write' : s.type==='task-graph' && option.access!=='read')
            const limitedOption = !canWrite && option?.access==='write'
            return <button key={id} type="button" aria-pressed={id===s.role} data-role={id} disabled={incompatible}
              onClick={()=>patch(s.type==='agent'?{...s,role:id,access:limitedOption?'read':s.access}:{...s,role:id})}>
              <strong>{option?.name || label(id,zh)}</strong>
              <small>{!option ? zh?'待验证':'Unresolved' : incompatible ? zh?'权限不匹配':'Incompatible access' :
                limitedOption?zh?'本步限制为只读':'Read only here':option.access==='read'?zh?'只读':'Read only':zh?'可修改文件':'Can edit'}</small>
              {option && <small>{explain(option.instructions,zh)}</small>}
              {option && <small>{[...option.skills?.map(key=>t(`skill.${key}`))??[],...option.managed?.map(m=>m.skill)??[],
                ...option.collections?.map(ref=>data.collections.find(c=>c.reference===ref)?.title||ref)??[]].join(' · ')}</small>}
            </button>
          })}</div>
          {binding?.kind==='Role' && local && <>
            <label>{zh?'角色名称':'Role name'} <Input aria-label={zh?'角色名称':'Role name'} value={binding.name ?? ''}
              onChange={e=>editBinding(json({...binding,name:e.target.value}))} /></label>
            <ResourceEditor binding source={json(binding)} edit={editBinding} data={data} global={scope==='global'} disabled={false}/>
            <SkillBindings source={json(binding)} edit={editBinding} disabled={false} collections={data.collections.filter(c=>scope==='project'||c.reference.startsWith('global:'))}/>
          </>}
        </div>}
        {s.type==='agent' && role && (canWrite && limited || write!==!!s.writes?.length) &&
          <p role="alert" className="dt-error">{zh?'请核对角色权限、交付内容和文件范围。':'Check access, deliverable and paths.'}</p>}
        {s.type === 'task-graph' && <>
          <div className="wb-tools">{zh ? '子任务执行角色' : 'Allowed roles'}{unique([...roles, ...s.allowRoles ?? []]).map(r =>
            <label key={r}><input type="checkbox" checked={s.allowRoles?.includes(r) ?? false} onChange={e => patch({ ...s,
              allowRoles: e.target.checked ? [...s.allowRoles ?? [], r] : s.allowRoles.filter(k => k !== r) })} /> {resolve('Role', aliases[r] ?? r)?.name || label(r, zh)} · {resolve('Role', aliases[r] ?? r)?.access==='write'?zh?'可修改文件':'Write':zh?'只读':'Read only'}</label>)}</div>

          <Choice title={zh ? '子任务上限' : 'Task limit'} values={Array.from({ length: 16 }, (_, i) => String(i + 1))}
            value={String(s.maxTasks ?? 8)} change={v => patch({ ...s, maxTasks: Number(v) })} />
        </>}
        {s.type!=='approval' && <label className="dt-field">{zh?'执行指令':'Instructions'}<textarea className="dt-textarea" rows={3} value={s.instructions??''}
          onChange={e=>patch({...s,instructions:e.target.value})}/></label>}
        {verify && <strong>{zh?'执行环境 · 隔离工作区，仅运行测试':'Isolated verification only'}</strong>}
        {'role' in s && !verify && <EnvironmentChoice step value={s.environment} change={environment => patch({ ...s, environment })} />}
        {(s.type==='task-graph'||s.type==='agent' && (write || !!s.writes?.length)) &&
          <label className="dt-field">{zh?'允许交付的文件范围（每行一项，* 表示整个仓库）':'Delivery paths (one per line, * for entire repository)'}
            <textarea rows={2} className="dt-textarea" value={s.writes?.join('\n') ?? ''}
              onChange={e=>patch({...s,writes:e.target.value?e.target.value.split('\n'):[]})}/></label>}
        {simple && <label><input type="checkbox" checked={auto} onChange={e=>{setManual(!e.target.checked);add(false)}}/>
          {zh?'按顺序执行，自动传递上一步结果':'Run in sequence and pass the previous result'}</label>}
        {!auto && <><div className="wb-tools">{zh ? '等待以下步骤完成' : 'Wait for'}
          {steps.length === 1 && <small>{zh ? '无前置步骤' : 'None'}</small>}
          {steps.filter(v => v !== s).map((v, i) => <label key={i}><input type="checkbox" disabled={inputs.includes(v.id)}
            checked={deps.includes(v.id)} onChange={e => patch({ ...s, dependsOn: e.target.checked ? [...s.dependsOn ?? [], v.id] :
              s.dependsOn.filter(id => id !== v.id) })} /> {stepTitle(v, zh)}</label>)}
        </div>
        {s.type !== 'approval' && <Inputs step={s} steps={steps} flow={flow} outputs={outputs} update={patch} zh={zh} />}
        </>}
        {s.type !== 'approval' && <StepSources step={s} flow={spec} rows={rows} data={data} />}
        {s.type !== 'approval' && <StepOptions key={s.id} data={data} step={s} patch={patch} scope={scope} zh={zh}
          readOnly={limited || verify}/>}
        <div className="wb-tools">{[-1, 1].map(d => <Button key={d} disabled={!steps[index + d]}
          aria-label={s.id + (d < 0 ? zh ? ' 上移' : ' up' : zh ? ' 下移' : ' down')}
          onClick={() => { const list = steps.slice(); list.splice(index, 1); list.splice(index + d, 0, s); setSteps(list); go(index + d) }}>{d < 0 ? '↑' : '↓'}</Button>)}
          <Button disabled={steps.length >= 64} onClick={() => insert({ ...s, id: fresh(s.id, steps.map(v => v.id)) })}>{zh ? '复制步骤' : 'Duplicate step'}</Button>
          <Button disabled={steps.length < 2} onClick={() => {
            if (!window.confirm(auto ? zh?'删除此步骤并重新连接前后步骤？':'Delete and reconnect adjacent steps?' : zh ? '删除此步骤？请检查后续步骤的输入和依赖。' : 'Delete this step? Check downstream inputs and dependencies.')) return
            setSteps(steps.filter(v => v !== s).map(v => v.dependsOn?.includes(s.id) ? { ...v, dependsOn: v.dependsOn.filter(id => id !== s.id) } : v))
          }}>{zh ? '删除步骤' : 'Delete step'}</Button>
        </div>
        <small>{auto ? zh?'移动或删除后自动更新依赖和输入。':'Moving or deleting rewires inputs and dependencies.' : zh ? '上下移动只调整列表顺序。执行顺序取决于依赖和输入。' : 'Reordering preserves dependencies and inputs.'}</small>
      </>}
    </section>
  }
  if (!editing && spec.kind==='Workflow') return <div className="dt-journey">
    <div className="wb-bar"><h3>{zh?'这项工作怎么完成':'How the work gets done'}</h3>
      <small>{auto ? zh?'按下列顺序执行，上一步的结果会自动传下去。':'Each step passes results to the next.' :
        zh?'按每一步的等待条件执行，互不依赖的步骤可以并行。':'Steps run when their prerequisites are met.'}</small></div>
    <ol className="dt-step-list dt-journey-list">{steps.map((s,i)=>{
      const active = i===index && expanded
      const required = unique([...(s.dependsOn ?? []), ...('input' in s ? Object.values(s.input ?? {}).map(v=>v.from):[])])
      return <li key={s.id} data-human={s.type!=='agent'}>
        <button type="button" aria-expanded={active} onClick={()=>{go(i); reveal(!active)}}>
          <span>{i+1}</span>
          <span><strong>{stepTitle(s,zh)}</strong><small>{outcome(s)}</small>
            {s.type!=='approval' && <StepSources compact step={s} flow={spec} rows={rows} data={data}/>}
            {!auto && <small>{required.length ? (zh?'等待 ':'After ')+required.map(title).join('、') : zh?'启动后即可开始':'Ready at launch'}</small>}</span>
          <span>{owner(s)}</span>
          <span>{active ? zh?'收起':'Close' : s.type==='approval' ? zh?'查看详情':'Details' : zh?'查看技能与详情':'Skills and details'}</span>
        </button>
        {active && detail(s)}
      </li>
    })}</ol>
    <p className="dt-hint">{zh?'流程按步骤推进。AI 执行时会带上角色的技能，你也可以只给某一步添加技能。':'Roles bring their skills to each step. Add skills to one step without changing the others.'}</p>
  </div>
  return <div className="dt-studio">
    <section className="dt-section">
      <strong>{zh ? '执行步骤' : 'Steps'} · {steps.length}</strong>
      <small>{auto ? zh?'按顺序执行 · 自动传递结果':'Sequential · pass results' : zh?'自定义依赖 · 按配置执行':'Custom dependencies'}</small>
      <div className="dt-step-list">{steps.map((s, i) => <button key={i} type="button" aria-pressed={index === i}
        onClick={() => {go(i);add(false)}}><span>{i + 1}</span><span><strong>{stepTitle(s, zh)}</strong>
          <small>{s.type === 'agent' ? actor(s).who + ' · ' : ''}{access(s)}</small></span></button>)}</div>
      {editing && !inherited && <>
        {!!steps.length && <Button variant="outline" aria-expanded={adding} onClick={()=>add(!adding)}>{zh?'+ 添加步骤':'+ Add step'}</Button>}
      </>}
      {spec.kind === 'Workflow' && <small>{zh ? '启动须确认 · 并发上限 ' : 'Approval required · Parallelism '}{String(spec.parallelism ?? 2)}</small>}
    </section>
    {editing && !inherited && (adding || !step) ? <section className="dt-section">
      <h3>{zh?'下一步要做什么？':'What happens next?'}</h3>
      <div className="dt-choice-grid">{(Object.keys(presets) as Preset[]).map(type=>{
        const item = makeStep(type,fresh(type,steps.map(s=>s.id)),zh)
        return <button key={type} data-preset={type} type="button" disabled={steps.length>=64} onClick={()=>{
          insert({...item,dependsOn:steps.length?[steps.at(-1)!.id]:[]});add(false)
        }}>
          <strong>{stepTitle(item,zh)}</strong><small>{'role' in item && (zh?'推荐 · ':'Suggested · ')}{owner(item)}</small>
          <small>{outcome(item)}</small>
        </button>
      })}</div>
      <CopySteps rows={rows} aliases={aliases} steps={steps} auto={auto} zh={zh} append={(list,roles)=>{
        update([{...flow,roles,steps:auto?sequential([...steps,...list]):[...steps,...list]},...extras])
        go(steps.length);add(false)
      }}/>
    </section> : step && detail(step)}
  </div>
}

function CopySteps({rows,aliases,steps,auto,zh,append}:{
  rows:Library['resources'];aliases:Record<string,string>;steps:Step[];auto:boolean;zh:boolean
  append(steps:Step[],roles:Record<string,string>):void
}) {
  const [source,select]=useState('')
  const [picked,pick]=useState<string[]>([])
  const flows=rows.filter((v,i)=>v.resource.kind==='Workflow' &&
    rows.findIndex(w=>w.scope===v.scope && w.resource.kind==='Workflow' && w.resource.id===v.resource.id)===i)
  const selected=flows.find(v=>referenceOf(v)===source)
  const flow=selected?.resource.kind==='Workflow'?effective(selected.resource,rows):undefined
  const list=flow?.steps?.filter(s=>picked.includes(s.id))??[]
  const roles={...aliases}
  const names=new Map<string,string>()
  const taken=steps.map(s=>s.id)
  let invalid=false
  function mapRole(id:string){
    const ref=flow?.roles?.[id]??id
    if(names.has(ref))return names.get(ref)!
    try {
      const pin=referenceOf(lookup(rows,'Role',ref))
      const name=fresh('copy-'+id,[...Object.keys(roles),...rows.map(v=>v.resource.id)])
      names.set(ref,name)
      roles[name]=pin
      return name
    } catch { invalid=true;return id }
  }
  const copies=list.map((s):Step=>{
    const id=fresh(s.id,taken)
    const dependsOn=!auto&&taken.length?[taken.at(-1)!]:[]
    taken.push(id)
    const common={id,dependsOn,title:selected?.scope==='builtin'?stepTitle(s,zh):s.title||s.id}
    if(s.type==='approval')return {...s,...common}
    const work={...common,input:{},role:mapRole(s.role),instructions:selected?.scope==='builtin'?explain(s.instructions,zh):s.instructions}
    return s.type==='agent'?{...s,...work}:{...s,...work,allowRoles:s.allowRoles.map(mapRole)}
  })
  return <section className="dt-section">
    <strong>{zh?'从已有流程复制步骤':'Copy steps from a workflow'}</strong>
    <div className="wb-tools">{flows.map(v=><Button key={referenceOf(v)} aria-pressed={source===referenceOf(v)}
      onClick={()=>{select(referenceOf(v));pick([])}}>{v.scope==='builtin'?label(v.resource.id,zh):v.resource.name||v.resource.id}</Button>)}</div>
    {flow && <>
      <small>{zh?'按原顺序追加所选步骤，重新连接依赖和输入。角色版本保持锁定。':'Append in order and rebuild links. Role revisions stay pinned.'}</small>
      <div className="wb-tools">{flow.steps?.map(s=><label key={s.id}><input type="checkbox" checked={picked.includes(s.id)}
        onChange={e=>pick(e.target.checked?[...picked,s.id]:picked.filter(id=>id!==s.id))}/>{stepTitle(s,zh)}</label>)}</div>
      <Button disabled={invalid||!copies.length||taken.length>64} onClick={()=>append(copies,roles)}>{zh?'添加所选步骤':'Append selected steps'}</Button>
    </>}
  </section>
}
