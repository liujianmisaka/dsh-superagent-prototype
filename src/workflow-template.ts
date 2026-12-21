/** Declarative workflow resources. Resolution and simulation have no access to the executor or Git. */
import { connections, lookup, referenceOf, resolveSpec, unique } from './workflow-resolution.ts'
export { lookup, referenceOf } from './workflow-resolution.ts'
import { makeStep, sequential, type Preset } from './workflow-steps.ts'
import { z } from 'zod'
import { parseAllDocuments } from 'yaml'
import { WORKFLOW_SKILLS } from './workflow-skills.ts'
import { RoleModelSchema } from './policy.ts'
import { defaultRoles, examples, covers, overlaps, parseOutput, planSchema, writePath, executionMode,
  type Role, type Task, type Output } from './workflow.ts'
import type { LockedSkill } from '../packages/dsh-skill-manager/src/types.ts'

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).refine(s => !s.includes('--') && s !== 'constructor' && s !== 'planner-internal')
const ref = z.string().regex(/^(?:(?:builtin|global|project):)?[a-z][a-z0-9-]{0,39}(?:@[1-9][0-9]{0,8})?$/)
const text = z.string().trim().min(1).max(4000)
const name = z.string().trim().min(1).max(240)
const meta = { apiVersion: z.literal(2), id, name: name.optional() }
const bundledSkills = z.array(z.enum(WORKFLOW_SKILLS)).max(WORKFLOW_SKILLS.length)
  .refine(items => new Set(items).size === items.length, 'Duplicate bundled skill').default([])
const collections = z.array(z.string().regex(/^(?:global|project):[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(72)).max(16)
  .refine(items => new Set(items).size === items.length, 'Duplicate skill collection').default([])
const role = z.strictObject({ ...meta, kind: z.literal('Role'), instructions: text, access: z.enum(['read', 'write']),
  skills: bundledSkills, collections, model: RoleModelSchema.optional(),
  managed: z.array(z.strictObject({ skill: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100),
    revision: z.number().int().positive().optional(), optional: z.boolean().default(false) })).max(24).default([]),
}).refine(r => new Set(r.managed.map(s => s.skill)).size === r.managed.length, 'Duplicate role skill')
const fieldsSchema = z.record(id, z.enum(['string', 'number', 'boolean', 'strings']))
  .refine(v => Object.keys(v).length > 0 && Object.keys(v).length <= 24)
const output = z.enum(['analysis.v1', 'code.v1', 'review.v1', 'verify.v1'])
const common = { id, title: name.optional(), description: text.optional(), dependsOn: z.array(id).max(64).default([]) }
const input = z.record(id, z.strictObject({ from: id, contract: output })).default({})
const writes = z.array(writePath).max(24)
// Absence inherits the live project policy. An empty list denies every MCP tool.
const stepAccess = {
  skills: bundledSkills.optional(),
  mcp: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,32}\/[A-Za-z0-9_-]{1,64}$/)).max(256).optional(),
  skillNames: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100)).max(24).optional(),
  skillGroups: collections.optional(),
}
const execution = { ...common, ...stepAccess, environment: executionMode.optional(), role: id, input, instructions: text }
const step = z.discriminatedUnion('type', [
  z.strictObject({ ...execution, type: z.literal('agent'), access: z.literal('read').optional(), output, writes: writes.default([]), fields: fieldsSchema.optional() }),
  z.strictObject({ ...execution, type: z.literal('task-graph'), allowRoles: z.array(id).min(1).max(16), writes, maxTasks: z.number().int().min(1).max(16).default(8) }),
  z.strictObject({ ...common, type: z.literal('approval') }),
])
const steps = z.array(step).min(1).max(64)
const patch = z.discriminatedUnion('op', [
  z.strictObject({ op: z.enum(['before', 'after', 'replace']), target: id, step }),
  z.strictObject({ op: z.literal('disable'), target: id }),
])
const workflow = z.strictObject({ ...meta, kind: z.literal('Workflow'), extends: ref.optional(),
  parallelism: z.number().int().min(1).max(16).optional(), roles: z.record(id, ref).default({}),
  description: text.optional(), steps: steps.optional(), patches: z.array(patch).max(64).default([]),
})
const schema = z.discriminatedUnion('kind', [role, workflow])
export type Resource = z.infer<typeof schema>
export type Step = z.infer<typeof step>
export type Spec = z.infer<typeof workflow>
export type Scope = 'builtin' | 'global' | 'project'
export interface ResourceVersion { scope: Scope; revision: number; resource: Resource }
export type ResolvedRole = Role & { name?: string; collections: string[]; managed: z.infer<typeof role>['managed']; locked?: LockedSkill[] }
export type Graph = Extract<Step, { type: 'task-graph' }>
export type StageNode = Omit<Task, 'contract'> & {
  description?: string; type: Step['type']
  environment?: z.infer<typeof executionMode>
  access?: 'read'
  contract: Task['contract'] | 'verify.v1' | 'plan.v1' | 'approval'
  mcp?: string[]; skillNames?: string[]
  stepSkills?: Role['skills']
  stepCollections?: string[]; stepLocked?: LockedSkill[]
  input?: Record<string, string>; fields?: z.infer<typeof fieldsSchema>; graph?: Graph
}
export interface Compiled {
  description?: string; name: string; id: string; parallelism: number; roles: ResolvedRole[]; nodes: StageNode[]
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

function sequence(id: string, name: string, types: Preset[]) {
  const steps = types.map((type,i) => makeStep(type, type === 'approval' ? i === types.length - 1 ? 'delivery' : 'consent' : type, false))
  return { apiVersion: 2, kind: 'Workflow', id, name, parallelism: 3, steps: sequential(steps) }
}

export const builtins: ResourceVersion[] = [
  ...defaultRoles.map(r => ({ ...r, apiVersion: 2, kind: 'Role' })),
  { apiVersion: 2, kind: 'Workflow', id: 'standard-feature', name: 'Standard development', parallelism: 3,
    steps: sequential([
      { ...makeStep('design','spec',false), title:'Technical design' },
      { ...makeStep('build','build',false), title:'Plan and implement' },
      makeStep('review','review',false),
      { ...makeStep('approval','delivery',false), title:'Accept delivery' },
    ]) },
  { apiVersion: 2, kind: 'Workflow', id: 'analysis', name: 'Analysis', steps: [makeStep('analysis','spec',false)] },
  sequence('quick-fix', 'Quick fix', ['fix','review']),
  sequence('code-review', 'Code review', ['review']),
  sequence('full-feature', 'Full development', ['analysis','design','approval','build','test','review','approval']),
].map(value => ({ scope: 'builtin', revision: 1, resource: schema.parse(value) }))

export function stageResult(node: StageNode, raw: unknown): StageResult {
  if (node.contract === 'plan.v1' || node.contract === 'approval') throw new Error('Not an agent output')
  if (node.contract === 'verify.v1') return z.strictObject({
    summary: text, passed: z.boolean(), checks: z.array(text).min(1).max(20),
  }).parse(raw)
  if (!node.fields) return parseOutput(node.contract, raw)
  const fields = { string: text, strings: z.array(text).max(32), boolean: z.boolean(), number: z.number() }
  const shape = Object.fromEntries(Object.entries(node.fields).map(([key, type]) => [key, fields[type]]))
  const { data, ...rest } = z.looseObject({ data: z.strictObject(shape) }).parse(raw)
  return { ...parseOutput(node.contract, rest), data }
}
export function stageExample(node: StageNode) {
  if (node.contract === 'plan.v1' || node.contract === 'approval') return
  if (node.contract === 'verify.v1') return { summary: 'Test results', checks: ['Command and actual output'], passed: true }
  const values = { string: 'text', number: 1, boolean: true, strings: ['text'] }
  return { ...examples[node.contract], ...node.fields ? {
    data: Object.fromEntries(Object.entries(node.fields).map(([key, type]) => [key, values[type]])),
  } : {} }
}

export function compile(resources: ResourceVersion[], reference: string): Compiled {
  const sources = new Set<string>()
  function get<K extends Resource['kind']>(kind: K, key: string) {
    const version = lookup(resources, kind, key)
    sources.add(kind + ' ' + referenceOf(version))
    return version.resource as Extract<Resource, { kind: K }>
  }
  const spec = resolveSpec(reference, key => get('Workflow', key))
  for (const value of Object.values(spec.roles)) get('Role', value)
  const roles = new Map<string, ResolvedRole>()
  function bind(alias: string) {
    const role = get('Role', spec.roles[alias] ?? alias)
    const { access, instructions, skills, managed, collections, model } = role
    roles.set(alias, { id: alias, name: role.name, access, instructions, skills, managed, collections, model })
    return role
  }
  const nodes: StageNode[] = []
  const waiting = new Map(spec.steps?.map(s => [s.id, s]))
  if (!waiting.size || waiting.size > 64 || waiting.size !== spec.steps?.length) throw new Error('Expected 1–64 steps with unique IDs')
  const done = new Map<string, StageNode>()
  while (waiting.size) {
    const s = [...waiting.values()].find(step => connections(step).every(dep => done.has(dep)))
    if (!s) throw new Error('Dependency cycle or missing dependency: ' + [...waiting.keys()].join(', '))
    const id = s.id
    waiting.delete(id)
    const node: StageNode = { id, title: s.title ?? id, description: s.description, type: s.type,
      dependsOn: connections(s), role: '', acceptance: [], contract: 'approval', writes: [] }
    if (s.type !== 'approval') {
      node.input = {}
      for (const [key, input] of Object.entries(s.input)) {
        if (done.get(input.from)?.contract !== input.contract) throw new Error('Input contract mismatch at ' + id + '.' + key)
        node.input[key] = input.from
      }
      Object.assign(node, { role:s.role, acceptance:[s.instructions], mcp:s.mcp, stepSkills:s.skills,
        skillNames:s.skillNames, stepCollections:s.skillGroups, environment:s.environment })
    }
    if (s.type === 'agent') {
      node.contract = s.output
      node.fields = s.fields
      if (s.fields && s.output === 'verify.v1') throw new Error('Test results have fixed fields')
      const role = bind(s.role)
      if (s.access) node.access = s.access
      const writable = role.access === 'write' && !s.access
      if (node.contract === 'verify.v1') {
        if (!writable || s.writes.length || s.environment && !['auto','isolated'].includes(s.environment))
          throw new Error('Verification requires a command-capable role in an isolated checkout with no delivery paths: ' + id)
        node.environment = 'isolated'
      } else if (writable !== (node.contract === 'code.v1') || writable !== !!s.writes.length)
        throw new Error('Incompatible role, write paths or contract: ' + id)
      if (writable && s.environment === 'read-only') throw new Error('Read-only environment cannot run a code step: ' + id)
      node.writes = s.writes
    } else if (s.type === 'task-graph') {
      if (bind(s.role).access !== 'read' || unique(s.allowRoles).length !== s.allowRoles.length) throw new Error('Invalid planner or duplicate allowed role')
      for (const alias of s.allowRoles) if (bind(alias).access === 'write' && !s.writes.length) throw new Error('Missing graph write scope')
      if (s.environment === 'read-only' && s.writes.length) throw new Error('Read-only graph cannot allow writes')
      node.contract = 'plan.v1'
      node.graph = s
    }
    nodes.push(node)
    done.set(id, node)
  }
  if (nodes.reduce((total, node) => total + (node.graph?.maxTasks ?? 0), nodes.length) > 128) throw new Error('Workflow may exceed 128 tasks')
  return { description:spec.description, id: spec.id, name: spec.name ?? spec.id, parallelism: spec.parallelism!, roles: [...roles.values()], nodes, sources: [...sources], warnings: [] }
}

/** Validate the complete task list against the authorized graph before expanding any task. */
export function proposal(roles: Role[], graph: Graph, raw: unknown) {
  const { tasks } = planSchema(roles).parse(raw)
  if (tasks.length > graph.maxTasks) throw new Error('Graph task limit exceeded')
  for (const node of tasks) {
    if (graph.environment === 'read-only' && node.writes.length) throw new Error('Read-only graph cannot run a code task')
    if (node.id.includes('--') || !graph.allowRoles.includes(node.role)) throw new Error('Disallowed task ID or role: ' + node.id)
    if (node.writes.some(file => !graph.writes.some(scope => covers(scope, file)))) throw new Error('Outside graph write scope: ' + node.id)
  }
  return tasks
}
export function expandGraph(nodes: StageNode[], planner: StageNode, tasks: Task[]): StageNode[] {
  const prefix = planner.id + '--'
  const children = tasks.map(t => ({ ...t, type:'agent' as const, environment: planner.environment, id: prefix + t.id, input: planner.input, mcp: planner.mcp, skillNames: planner.skillNames, stepSkills: planner.stepSkills,
    stepCollections: planner.stepCollections, stepLocked: planner.stepLocked,
    dependsOn: unique([...planner.dependsOn, planner.id, ...t.dependsOn.map(id => prefix + id)]) }))
  if (children.some(child => nodes.some(n => n.id === child.id))) throw new Error('Duplicate graph expansion')
  for (const node of nodes) if (node.dependsOn.includes(planner.id)) {
    node.dependsOn = unique(node.dependsOn.flatMap(dep => dep === planner.id ? children.map(child => child.id) : [dep]))
  }
  return children
}

/** A checkout writer owns the entire project until its commit has been integrated. */
export function stageConflict(a: StageNode, b: StageNode, override: StageNode['environment'] = 'auto') {
  const inPlace = (node: StageNode) => node.contract === 'code.v1' &&
    (override === 'auto' ? node.environment : override) === 'in-place'
  return inPlace(a) || inPlace(b) || overlaps(a.writes, b.writes)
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
      if (batch.length && node.contract === 'approval') continue
      if (!batch.some(other => stageConflict(node, other))) batch.push(node)
      if (batch.length >= plan.parallelism || node.contract === 'approval') break
    }
    if (!batch.length) throw new Error('Unreachable tasks')
    for (const node of batch) done.add(node.id)
    batches.push(batch.map(node => node.id))
  }
  return { batches, pendingGraphs, approvals: nodes.filter(n => n.type === 'approval').map(n => n.id),
    steps: nodes.map(node => ({ ...node, example: stageExample(node),
      inputs: Object.fromEntries(Object.entries(node.input ?? {}).map(([key, id]) => [key,
        samples[id] ?? stageExample(nodes.find(n => n.id === id)!)])) })) }
}
