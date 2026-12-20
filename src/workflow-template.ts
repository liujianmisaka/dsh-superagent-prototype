/** Declarative workflow resources. Resolution and simulation have no access to the executor or Git. */
import { z } from 'zod'
import { parseAllDocuments } from 'yaml'
import { STAGES } from './stages.ts'
import { RoleModelSchema } from './policy.ts'
import { defaultTemplate, examples, covers, overlaps, parseOutput, planSchema, writePath,
  type Role, type Task, type Output } from './workflow.ts'
import type { LockedSkill } from '../packages/dsh-skill-manager/src/types.ts'

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).refine(s => !s.includes('--') && s !== 'constructor' && s !== 'planner-internal')
const ref = z.string().regex(/^(?:(?:builtin|global|project):)?[a-z][a-z0-9-]{0,39}(?:@[1-9][0-9]{0,8})?$/)
const text = z.string().trim().min(1).max(4000)
const name = z.string().trim().min(1).max(240)
const meta = { apiVersion: z.literal(2), id, name: name.optional() }
const stageSkills = z.array(z.enum(STAGES)).max(STAGES.length)
  .refine(items => new Set(items).size === items.length, 'Duplicate stage skill').default([])
const collections = z.array(z.string().regex(/^(?:global|project):[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(72)).max(16)
  .refine(items => new Set(items).size === items.length, 'Duplicate skill collection').default([])
const role = z.strictObject({ ...meta, kind: z.literal('Role'), instructions: text, access: z.enum(['read', 'write']),
  skills: stageSkills, collections, model: RoleModelSchema.optional(),
  managed: z.array(z.strictObject({ skill: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100),
    revision: z.number().int().positive().optional(), optional: z.boolean().default(false) })).max(24).default([]),
}).refine(r => new Set(r.managed.map(s => s.skill)).size === r.managed.length, 'Duplicate role skill')
const contract = z.strictObject({ ...meta, kind: z.literal('Contract'), base: z.enum(['analysis.v1', 'code.v1', 'review.v1']),
  fields: z.record(id, z.enum(['string', 'number', 'boolean', 'strings'])).refine(v => Object.keys(v).length > 0 && Object.keys(v).length <= 24),
})
const output = z.union([z.enum(['analysis.v1', 'code.v1', 'review.v1']), ref])
const common = { id, title: name.optional(), dependsOn: z.array(id).max(64).default([]) }
const input = z.record(id, z.strictObject({ from: z.string().regex(/^(?:\$input\.)?[a-z][a-z0-9-]{0,39}$/), contract: output })).default({})
const writes = z.array(writePath).max(24)
const step = z.discriminatedUnion('type', [
  z.strictObject({ ...common, type: z.literal('agent'), role: id, input, output, writes: writes.default([]), acceptance: z.array(text).min(1).max(8) }),
  z.strictObject({ ...common, type: z.literal('approval') }),
  z.strictObject({ ...common, type: z.literal('module'), uses: ref, input }),
  z.strictObject({ ...common, type: z.literal('task-graph'), role: id, input, allowRoles: z.array(id).min(1).max(16),
    writes, maxTasks: z.number().int().min(1).max(16).default(8), instructions: text }),
])
const steps = z.array(step).min(1).max(64)
const moduleSchema = z.strictObject({ ...meta, kind: z.literal('Module'), steps, skills: stageSkills, collections,
  inputs: z.record(id, output).default({}), output: id.optional() })
const patch = z.discriminatedUnion('op', [
  z.strictObject({ op: z.enum(['before', 'after', 'replace']), target: id, step }),
  z.strictObject({ op: z.literal('disable'), target: id }),
])
const workflow = z.strictObject({ ...meta, kind: z.literal('Workflow'), extends: ref.optional(),
  parallelism: z.number().int().min(1).max(16).optional(), roles: z.record(id, ref).default({}),
  modules: z.record(id, ref).default({}), steps: steps.optional(), patches: z.array(patch).max(64).default([]),
})
const schema = z.discriminatedUnion('kind', [role, contract, moduleSchema, workflow])
export type Resource = z.infer<typeof schema>
type Step = z.infer<typeof step>
type Spec = z.infer<typeof workflow>
type Custom = z.infer<typeof contract>
export type Scope = 'builtin' | 'global' | 'project'
export interface ResourceVersion { scope: Scope; revision: number; resource: Resource }
export type ResolvedRole = Role & { collections: string[]; managed: z.infer<typeof role>['managed']; locked?: LockedSkill[] }
export type Graph = Extract<Step, { type: 'task-graph' }>
export type StageNode = Omit<Task, 'contract'> & {
  contract: Task['contract'] | 'plan.v1' | 'approval'
  moduleSkills?: Role['skills']
  moduleCollections?: string[]; moduleLocked?: LockedSkill[]
  input?: Record<string, string>; custom?: Custom; graph?: Graph
}
export interface Compiled {
  name: string; id: string; parallelism: number; roles: ResolvedRole[]; nodes: StageNode[]
  sources: string[]; warnings: string[]
}
export type StageResult = Output & { data?: Record<string, unknown> }

export function parseResources(source: string): Resource[] {
  if (!source.trim() || source.length > 240000) throw new Error('Expected 1–240000 characters')
  const docs = parseAllDocuments(source, { schema: 'core', prettyErrors: false })
  const values = docs.flatMap(doc => {
    if (doc.errors.length || doc.warnings.length) throw new Error('Invalid YAML or JSON. Check duplicate keys and unsupported tags.')
    const value = doc.toJS({ maxAliasCount: 0 })
    return Array.isArray(value) ? value : [value]
  })
  const result = z.array(schema).min(1).max(64).parse(values)
  if (new Set(result.map(s => s.kind + ':' + s.id)).size !== result.length) throw new Error('Duplicate resource')
  return result
}

export const builtins: ResourceVersion[] = [
  ...defaultTemplate.roles.map(r => ({ ...r, apiVersion: 2, kind: 'Role' })),
  { apiVersion: 2, kind: 'Module', id: 'design', output: 'design', steps: [
    { type: 'agent', id: 'design', title: 'Technical design', role: 'architect', output: 'analysis.v1', acceptance: ['Identify affected files, risks and tests'] },
  ] },
  { apiVersion: 2, kind: 'Workflow', id: 'standard-feature', name: 'Design → Plan → Implement → Review', parallelism: 3, steps: [
    { type: 'module', id: 'spec', uses: 'design' },
    { type: 'task-graph', id: 'build', role: 'architect', input: { design: { from: 'spec', contract: 'analysis.v1' } },
      allowRoles: ['developer'], writes: ['*'], instructions: 'Break the design into independent implementation tasks with tests.' },
    { type: 'agent', id: 'review', role: 'reviewer', dependsOn: ['build'], output: 'review.v1', acceptance: ['Review the integrated diff and verification results'] },
    { type: 'approval', id: 'delivery', dependsOn: ['review'], title: 'Accept delivery' },
  ] },
  { apiVersion: 2, kind: 'Workflow', id: 'analysis', name: 'Analysis', steps: [{ type: 'module', id: 'spec', uses: 'design' }] },
].map(value => ({ scope: 'builtin', revision: 1, resource: schema.parse(value) }))

export function stageResult(node: StageNode, raw: unknown): StageResult {
  if (node.contract === 'plan.v1' || node.contract === 'approval') throw new Error('Not an agent output')
  if (!node.custom) return parseOutput(node.contract, raw)
  const fields = { string: text, strings: z.array(text).max(32), boolean: z.boolean(), number: z.number() }
  const shape = Object.fromEntries(Object.entries(node.custom.fields).map(([key, type]) => [key, fields[type]]))
  const { data, ...rest } = z.looseObject({ data: z.strictObject(shape) }).parse(raw)
  return { ...parseOutput(node.contract, rest), data }
}
export function stageExample(node: StageNode) {
  if (node.contract === 'plan.v1' || node.contract === 'approval') return
  const values = { string: 'text', number: 1, boolean: true, strings: ['text'] }
  return { ...examples[node.contract], ...node.custom ? {
    data: Object.fromEntries(Object.entries(node.custom.fields).map(([key, type]) => [key, values[type]])),
  } : {} }
}

function applyPatches(inherited: Step[], patches: Spec['patches']) {
  const list = structuredClone(inherited)
  for (const change of patches) {
    for (const step of list) step.dependsOn = connections(step)
    const index = list.findIndex(step => step.id === change.target)
    const target = list[index]
    if (!target) throw new Error('Unknown patch target ' + change.target)
    const rewire = (to: string[]) => {
      for (const s of list) if (s !== target) s.dependsOn = [...new Set(s.dependsOn.flatMap(dep => dep === target.id ? to : [dep]))]
    }
    if (change.op === 'disable') {
      if (target.type === 'approval') throw new Error('Cannot remove an approval by patch')
      rewire(target.dependsOn)
      list.splice(index, 1)
    } else {
      const item = structuredClone(change.step)
      if (change.op === 'replace') {
        if (item.id !== target.id || target.type === 'approval' && item.type !== 'approval') throw new Error('Replacement must preserve ID and approvals')
        if (!item.dependsOn.length) item.dependsOn = target.dependsOn
        list[index] = item
      } else if (change.op === 'before') {
        item.dependsOn = [...new Set([...item.dependsOn, ...target.dependsOn])]
        target.dependsOn = [item.id]
        list.splice(index, 0, item)
      } else {
        rewire([item.id])
        item.dependsOn = [...new Set([...item.dependsOn, target.id])]
        list.splice(index + 1, 0, item)
      }
    }
  }
  return list
}

/** Resolve a pinned or floating reference. An explicit scope bypasses local shadowing. */
export function lookup(resources: ResourceVersion[], kind: Resource['kind'], reference: string) {
  const [value, revision] = reference.split('@')
  const [scope, key] = value!.includes(':') ? value!.split(':') : [undefined, value]
  for (const layer of scope ? [scope] : ['project', 'global', 'builtin']) {
    const matches = resources.filter(r => r.scope === layer && r.resource.kind === kind && r.resource.id === key)
    if (!matches.length) continue
    const match = revision ? matches.find(r => r.revision === Number(revision)) : matches.reduce((a, b) => a.revision > b.revision ? a : b)
    if (match) return match
    break
  }
  throw new Error('Missing ' + kind + ' ' + reference)
}
export const referenceOf = (v: ResourceVersion) => v.scope + ':' + v.resource.id + '@' + v.revision
const unique = <T>(items: T[]) => [...new Set(items)]
const connections = (s: Step) => unique([...s.dependsOn, ...('input' in s ? Object.values(s.input)
  .filter(i => !i.from.startsWith('$input.')).map(i => i.from) : [])])
export function compile(resources: ResourceVersion[], reference: string): Compiled {
  const sources = new Set<string>()
  function get<K extends Resource['kind']>(kind: K, key: string) {
    const version = lookup(resources, kind, key)
    sources.add(kind + ' ' + referenceOf(version))
    return version.resource as Extract<Resource, { kind: K }>
  }
  function inherit(key: string, stack: Spec[]): Spec {
    const current = get('Workflow', key)
    if (stack.includes(current) || stack.length >= 12) throw new Error('Workflow inheritance cycle or depth exceeded')
    const parent = current.extends ? inherit(current.extends, [...stack, current]) : undefined
    const steps = (current.steps ?? parent?.steps ?? []).map(s => ({ ...s, dependsOn: connections(s) }))
    return { ...current, parallelism: current.parallelism ?? parent?.parallelism ?? 2,
      roles: { ...parent?.roles, ...current.roles }, modules: { ...parent?.modules, ...current.modules },
      steps: applyPatches(steps, current.patches) }
  }
  const spec = inherit(reference, [])
  for (const value of Object.values(spec.roles)) get('Role', value)
  for (const value of Object.values(spec.modules)) get('Module', value)
  const roles = new Map<string, ResolvedRole>()
  function bind(alias: string) {
    const role = get('Role', spec.roles[alias] ?? alias)
    const { access, instructions, skills, managed, collections = [], model } = role
    roles.set(alias, { id: alias, access, instructions, skills, managed, collections, model })
    return role
  }
  const nodes: StageNode[] = []
  type Result = { exits: string[]; value?: StageNode }
  const schemaFor = (key: string) => key.endsWith('.v1') ? key : get('Contract', key)
  function flatten(steps: Step[], prefix: string, parents: string[], params: Map<string, Result>, stack: Resource[], moduleSkills: Role['skills'] = [], exported?: string): Result {
    const moduleCollections = unique(stack.flatMap(m => m.kind === 'Module' ? m.collections ?? [] : []))
    const waiting = new Map(steps.map(s => [s.id, s]))
    if (!waiting.size || waiting.size !== steps.length) throw new Error('Expected nonempty steps with unique IDs in ' + (prefix || spec.id))
    const done = new Map<string, Result>()
    while (waiting.size) {
      const s = [...waiting.values()].find(step => connections(step).every(dep => done.has(dep)))
      if (!s) throw new Error('Dependency cycle or missing dependency: ' + [...waiting.keys()].join(', '))
      waiting.delete(s.id)
      const id = prefix + s.id
      if (id.length > 120 || nodes.length >= 64) throw new Error('Workflow exceeds expansion limits')
      const inputs = new Map<string, Result>()
      const fields: Record<string, string> = {}
      if ('input' in s) for (const [key, input] of Object.entries(s.input)) {
        const result = input.from.startsWith('$input.') ? params.get(input.from.slice(7)) : done.get(input.from)
        if (!result?.value || (result.value.custom ?? result.value.contract) !== schemaFor(input.contract))
          throw new Error('Input contract mismatch at ' + id + '.' + key)
        fields[key] = result.value.id
        inputs.set(key, result)
      }
      const deps = connections(s)
      const dependsOn = unique([...(deps.length ? deps.flatMap(key => done.get(key)!.exits) : parents), ...Object.values(fields)])
      if (s.type === 'module') {
        const mod = get('Module', spec.modules[s.uses] ?? s.uses)
        if (stack.includes(mod) || stack.length >= 8) throw new Error('Module cycle or depth exceeded: ' + s.uses)
        if (inputs.size !== Object.keys(mod.inputs).length || Object.entries(mod.inputs).some(([key, value]) =>
          !s.input[key] || schemaFor(s.input[key]!.contract) !== schemaFor(value))) throw new Error('Module input mismatch: ' + id)
        const start = nodes.length
        done.set(s.id, flatten(mod.steps, id + '--', dependsOn, inputs, [...stack, mod], unique([...moduleSkills, ...mod.skills]), mod.output))
        if (mod.collections?.length && nodes.slice(start).every(n => n.contract === 'approval'))
          throw new Error('Skill collections require an agent in module ' + mod.id)
        continue
      }
      const node: StageNode = { id, title: s.title ?? s.id, dependsOn, input: fields,
        role: '', acceptance: [], contract: 'approval', writes: [] }
      if (s.type === 'agent') {
        const output = schemaFor(s.output)
        if (typeof output !== 'string') node.custom = output
        node.contract = (typeof output === 'string' ? output : output.base) as Task['contract']
        const role = bind(s.role)
        if ((role.access === 'write') !== (node.contract === 'code.v1') || (role.access === 'write') !== !!s.writes.length)
          throw new Error('Incompatible role, write paths or contract: ' + id)
        Object.assign(node, { role: s.role, writes: s.writes, acceptance: s.acceptance })
      } else if (s.type === 'task-graph') {
        if (bind(s.role).access !== 'read' || unique(s.allowRoles).length !== s.allowRoles.length) throw new Error('Invalid planner or duplicate allowed role')
        for (const alias of s.allowRoles) if (bind(alias).access === 'write' && !s.writes.length) throw new Error('Missing graph write scope')
        Object.assign(node, { role: s.role, contract: 'plan.v1', graph: s, acceptance: [s.instructions] })
      }
      if (moduleSkills.length && s.type !== 'approval') node.moduleSkills = moduleSkills
      if (moduleCollections.length && s.type !== 'approval') node.moduleCollections = moduleCollections
      nodes.push(node)
      done.set(s.id, { exits: [id], value: s.type === 'agent' ? node : undefined })
    }
    const internal = new Set(steps.flatMap(connections))
    const value = exported ? done.get(exported)?.value : undefined
    if (exported && !value) throw new Error('Unknown module output ' + exported)
    return { exits: [...done].flatMap(([key, v]) => internal.has(key) ? [] : v.exits), value }
  }
  flatten(spec.steps!, '', [], new Map(), [])
  if (nodes.reduce((total, node) => total + (node.graph?.maxTasks ?? 0), nodes.length) > 128) throw new Error('Workflow may exceed 128 tasks')
  return { id: spec.id, name: spec.name ?? spec.id, parallelism: spec.parallelism!, roles: [...roles.values()], nodes, sources: [...sources], warnings: [] }
}

/** Validate both a model proposal and the human-edited version against the approved graph boundary. */
export function proposal(roles: Role[], graph: Graph, raw: unknown) {
  const { tasks } = planSchema({ roles }).parse(raw)
  if (tasks.length > graph.maxTasks) throw new Error('Graph task limit exceeded')
  for (const node of tasks) {
    if (node.id.includes('--') || !graph.allowRoles.includes(node.role)) throw new Error('Disallowed task ID or role: ' + node.id)
    if (node.writes.some(file => !graph.writes.some(scope => covers(scope, file)))) throw new Error('Outside graph write scope: ' + node.id)
  }
  return tasks
}
export function expandGraph(nodes: StageNode[], planner: StageNode, tasks: Task[]): StageNode[] {
  const prefix = planner.id + '--'
  const children = tasks.map(t => ({ ...t, id: prefix + t.id, input: planner.input, moduleSkills: planner.moduleSkills,
    moduleCollections: planner.moduleCollections, moduleLocked: planner.moduleLocked,
    dependsOn: unique([...planner.dependsOn, planner.id, ...t.dependsOn.map(id => prefix + id)]) }))
  if (children.some(child => nodes.some(n => n.id === child.id))) throw new Error('Duplicate graph expansion')
  for (const node of nodes) if (node.dependsOn.includes(planner.id)) {
    node.dependsOn = unique(node.dependsOn.flatMap(dep => dep === planner.id ? children.map(child => child.id) : [dep]))
  }
  return children
}

/** Deterministic idealized batches, with the same dependency and path constraints as dispatch. */
export function simulate(plan: Compiled, samples: Record<string, unknown> = {}) {
  const nodes = structuredClone(plan.nodes)
  const pendingGraphs: string[] = []
  for (const node of [...nodes]) if (node.graph) {
    if (Object.hasOwn(samples, node.id)) nodes.push(...expandGraph(nodes, node, proposal(plan.roles, node.graph, samples[node.id])))
    else pendingGraphs.push(node.id)
  }
  for (const [id, raw] of Object.entries(samples)) {
    const node = nodes.find(n => n.id === id)
    if (!node) throw new Error('No such sample step: ' + id)
    if (!node.graph) {
      const output = stageResult(node, raw)
      if ('verdict' in output && output.verdict === 'changes_requested') throw new Error('Review would block: ' + id)
    }
  }
  const done = new Set<string>()
  const batches: string[][] = []
  while (done.size < nodes.length) {
    const batch: StageNode[] = []
    for (const node of nodes) {
      if (done.has(node.id) || !node.dependsOn.every(id => done.has(id))) continue
      if (batch.length && (node.contract === 'approval' || node.graph && batch.some(n => n.graph))) continue
      if (!batch.some(other => overlaps(node.writes, other.writes))) batch.push(node)
      if (batch.length >= plan.parallelism || node.contract === 'approval') break
    }
    if (!batch.length) throw new Error('Unreachable tasks')
    for (const node of batch) done.add(node.id)
    batches.push(batch.map(node => node.id))
  }
  return { batches, pendingGraphs, approvals: nodes.filter(n => n.graph || n.contract === 'approval').map(n => n.id),
    steps: nodes.map(node => ({ ...node, example: stageExample(node),
      inputs: Object.fromEntries(Object.entries(node.input ?? {}).map(([key, id]) => [key,
        samples[id] ?? stageExample(nodes.find(n => n.id === id)!)])) })) }
}
