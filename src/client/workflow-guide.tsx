/** Show where a step gets its instructions without changing the published definitions. */
import type { WorkflowSkill } from '../workflow-skills.ts'
import type { ApiResponse } from '../app/api.ts'
import type { ResourceVersion, Step } from '../workflow-template.ts'
import { usePanel } from './provider.tsx'
import { effective, findResource, label, type Flow } from './workflow-draft.ts'
import { presets } from '../workflow-steps.ts'

const translations: Record<string,string> = {
  'Inspect the repository. Define independent changes and acceptance criteria.': '阅读项目代码，提出技术方案，把工作分成可单独验收的任务。',
  'Implement the approved scope, add tests and verify changes.': '在你批准的范围内修改代码，补充测试并验证结果。',
  'Review the integrated changes against the issue and acceptance criteria.': '对照 Issue 和验收要求检查代码，指出需要修复的问题。',
  'Identify affected files, risks and tests': '找出需要修改的文件，列出风险和验证方法。',
  'Review the integrated diff and verification results': '检查代码改动和测试结果，指出风险。',
  'Break the design into independent implementation tasks with tests.': '把方案拆成可分别完成和验证的任务。',
  ...Object.fromEntries(Object.values(presets).filter(p=>p[3]).map(p=>[p[3],p[2]])),
}
export function explain(value: string, zh: boolean) {
  return zh && Object.hasOwn(translations,value) ? translations[value]! : value
}

type Library = ApiResponse<'GET workflows'>
export function StepSources({ step, flow, rows, data, compact }: {
  step: Step; flow: Flow; rows: ResourceVersion[]; data: Library; compact?:boolean
}) {
  const {t} = usePanel()
  const zh = t('lang') === 'zh'
  const groups = (refs: string[] = []) => refs.map(ref => (zh?'集合「':'Collection “') +
    (data.collections.find(c=>c.reference===ref)?.title ?? ref) + (zh?'」':'”'))
  const entries: {origin:string; skills:string[]; bundled:WorkflowSkill[]}[] = []
  const missing = new Set<string>()
  const seen = new Set<string>()
  const add = (origin:string, skills:string[], bundled:WorkflowSkill[]=[]) => {
    const key = JSON.stringify([origin,skills,bundled])
    if (!seen.has(key)) entries.push({origin,skills,bundled})
    seen.add(key)
  }
  const actor = (id:string, job:string) => {
    const key = flow.kind==='Workflow' && flow.roles?.[id] || id
    const role = findResource(rows,'Role',key)
    if (!role) { missing.add(id); return }
    add(job + ' · ' + (role.name || label(id,zh)), [
      ...(role.managed ?? []).map(m=>m.skill + (m.revision?' @'+m.revision:'') + (m.optional?(zh?'（可选）':' (optional)'):'')),
      ...groups(role.collections),
    ],role.skills)
  }
  if (step.type === 'task-graph') {
    actor(step.role,zh?'执行角色':'Role')
    for (const id of step.allowRoles ?? []) actor(id,zh?'子任务角色':'Subtask role')
  } else if (step.type === 'agent') actor(step.role,zh?'执行角色':'Role')
  if (step.type !== 'approval' && (step.skillNames?.length || step.skillGroups?.length || step.skills?.length)) add(zh?'本步骤额外技能':'Additional skills',[...step.skillNames ?? [],...groups(step.skillGroups)],step.skills)
  if (compact) {
    const labels = [...new Set(entries.flatMap(e=>[...e.bundled.map(id=>t(`skill.${id}`)),...e.skills]))]
    return <small>{missing.size ? zh?'需检查角色':'Check references' : labels.length ? (zh?'技能 · ':'Skills · ')+labels.join('、') : zh?'仅角色指令':'Role instructions only'}</small>
  }
  return <div className="dt-origins">
    {entries.map(({origin,skills,bundled},i)=><div key={i}>
      <strong>{origin}</strong>
      <div>{!!skills.length ? (zh?'技能 · ':'Skills · ')+skills.join('、') : bundled.length ? null : zh?'未添加额外技能':'No additional skills'}
        {!!bundled.length && <small>{zh?'内置技能':'Bundled skills'} · {bundled.map(r=>t(`skill.${r}`)).join('、')}</small>}</div>
    </div>)}
    {!!missing.size && <p className="dt-error">{zh?'未找到角色':'Unresolved role'} · {[...missing].join(', ')}</p>}
  </div>
}

export function describeFlow(flow: Flow, rows: ResourceVersion[]) {
  const spec = effective(flow, rows)
  let approvals = 0, writes = false, commands = false, unresolved = !spec
  const used = new Map<ResourceVersion['resource'],Set<string>>()
  for (const s of spec?.steps ?? []) {
  if (s.type === 'approval') { approvals++; continue }
  if (s.type === 'agent' && s.output === 'verify.v1') commands = true
  for (const id of [s.role,...s.type==='task-graph'?s.allowRoles:[]]) {
    const role = findResource(rows,'Role',spec?.kind==='Workflow' && spec.roles?.[id] || id)
    if (!role) { unresolved = true; continue }
    if (role.access==='write' && (s.type==='task-graph' || !s.access && s.output!=='verify.v1')) writes=true
    if (!used.has(role)) used.set(role,new Set())
    used.get(role)!.add(s.title || s.id)
  }
}
  return { used, approvals, writes, commands, unresolved, count:spec?.steps?.length ?? 0 }
}
