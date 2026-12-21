/** Form projection only. Publication and simulation always use the server compiler. */
import { parseAllDocuments, stringify } from 'yaml'
import type { Resource, ResourceVersion, Spec, Step } from '../workflow-template.ts'
import { lookup, resolveSpec } from '../workflow-resolution.ts'

export type Flow = Spec | Extract<Resource, { kind: 'Module' }>
export type Binding = Extract<Resource, { kind: 'Role' | 'Module' }>
export type Space = 'project' | 'global'
export const json = (v: unknown) => JSON.stringify(v, null, 2)
export function serialize(resources: Resource[], asJson: boolean) {
  return asJson ? json(resources.length === 1 ? resources[0] : resources) : resources.map(r => stringify(r)).join('---\n')
}
export function fresh(base: string, taken: string[]) {
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 34).replace(/^-+|-+$/g, '')
  const stem = /^[a-z]/.test(slug) ? slug : 'step'
  let id = stem
  for (let n = 2; taken.includes(id); n++) id = stem + '-' + n
  return id
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const string = (value: unknown) => typeof value === 'string'
const strings = (value: unknown) => value === undefined || Array.isArray(value) && value.every(string)
function safeStep(step: unknown): step is Step {
  return record(step) && string(step.id) && ['agent','module','approval','task-graph'].includes(String(step.type))
    && ['type','title','output','instructions','uses','role','environment'].every(k => step[k] === undefined || string(step[k]))
    && ['acceptance','writes','allowRoles','dependsOn'].every(k => strings(step[k]))
    && (step.input === undefined || record(step.input) && Object.values(step.input).every(v => record(v) && string(v.from) && string(v.contract)))
}
export function readSource(source: string): Resource[] {
  if (source.length > 240000) return []
  try {
    const all = parseAllDocuments(source, { prettyErrors: false }).flatMap(doc => {
      if (doc.errors.length || doc.warnings.length) throw Error()
      const value = doc.toJS({ maxAliasCount: 0 })
      return Array.isArray(value) ? value : [value]
    })
    if (all.every(r => record(r) && ['Role','Workflow','Module','Contract'].includes(String(r.kind))
      && string(r.kind) && ['base','output','instructions','access'].every(k => r[k] === undefined || string(r[k]))
      && (r.fields === undefined || record(r.fields) && Object.values(r.fields).every(string))
      && (r.kind !== 'Module' || Array.isArray(r.steps))
      && (r.id === undefined || string(r.id)) && (r.name === undefined || string(r.name))
      && strings(r.skills) && strings(r.collections)
      && (r.managed === undefined || Array.isArray(r.managed) && r.managed.every(m => record(m) && string(m.skill) && (m.revision === undefined || typeof m.revision === 'number')))
      && (r.steps === undefined || Array.isArray(r.steps) && r.steps.every(safeStep))
      && ['roles','modules','inputs'].every(k => r[k] === undefined || record(r[k]) && Object.values(r[k]).every(string))
      && (r.patches === undefined || Array.isArray(r.patches))
      && (r.extends === undefined || string(r.extends)))) return all
  } catch { /* Keep partially typed YAML available in advanced mode. */ }
  return []
}

export function findResource<K extends Resource['kind']>(rows: ResourceVersion[], kind: K, ref: string) {
  try { return lookup(rows, kind, ref).resource as Extract<Resource, { kind: K }> } catch { return undefined }
}

export function effective(flow: Flow, rows: ResourceVersion[]) {
  if (flow.kind !== 'Workflow' || !flow.extends && !flow.patches?.length) return flow
  try {
    const result = resolveSpec('', key => key ? lookup(rows, 'Workflow', key).resource as Spec : {
      ...flow, steps: flow.steps?.map(s => ({ ...s, dependsOn: s.dependsOn ?? [] })),
      patches: (flow.patches ?? []).map(p => p.op === 'disable' ? p :
        { ...p, step: { ...p.step, dependsOn: p.step.dependsOn ?? [] } }),
    })
    if (result.steps?.every(safeStep)) return result
  } catch { /* Compiler reports invalid inheritance on validation. */ }
}

export function label(id: string, zh: boolean): string {
  const names: Record<string,string> = { 'standard-feature': '标准开发', analysis: '需求分析', architect: '架构师', developer: '开发者',
    reviewer: '审查员', spec: '技术设计', design: '技术设计', build: '拆解与实现', review: '代码审查', delivery: '人工验收',
    'analysis.v1': '分析报告', 'code.v1': '代码变更', 'review.v1': '审查报告', 'plan.v1': '任务计划',
    agent: 'Agent 执行', approval: '人工确认', module: '步骤组', 'task-graph': '动态拆解', builtin: '系统内置', global: '全局', project: '当前项目' }
  return zh && Object.hasOwn(names, id) ? names[id]! : id
}
export function stepTitle(step: Step, zh: boolean) {
  if (zh && (step.title === 'Accept delivery' || step.title === 'Technical design')) return label(step.id, zh)
  return step.title || label(step.id, zh)
}
export function newStep(type: Step['type'], steps: Step[], zh: boolean): Step {
  const id = fresh(type, steps.map(s => s.id))
  const last = steps.at(-1)
  const common = { id, dependsOn: last ? [last.id] : [] }
  switch (type) {
    case 'approval': return { ...common, type }
    case 'module': return { ...common, type, uses: 'design', input: {} }
    case 'agent': return { ...common, type, role: 'architect', output: 'analysis.v1', writes: [], input: {},
      acceptance: [zh ? '列出风险与验证方法。' : 'List risks and verification steps.'] }
    case 'task-graph': return { ...common, type, role: 'architect', maxTasks: 8, allowRoles: ['developer'], input: {}, writes: [],
      instructions: zh ? '拆解为可独立验证的子任务。' : 'Plan independently verifiable tasks.' }
  }
}
