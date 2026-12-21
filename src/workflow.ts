/** Versioned workflow contracts. The planner can propose tasks, never new roles or permissions. */
import { z } from 'zod'
import { STAGES } from './stages.ts'
import { RoleModelSchema } from './policy.ts'
import { environments } from './execution-mode.ts'
export type { ExecutionMode } from './core/model.ts'

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)
export const executionMode = z.enum(environments)
const title = z.string().trim().min(1).max(240)
const description = z.string().trim().min(1).max(4000)
const role = z.strictObject({
  id, instructions: description, access: z.enum(['read', 'write']),
  skills: z.array(z.enum(STAGES)).min(1).max(STAGES.length), model: RoleModelSchema.optional(),
})
export const writePath = z.string().min(1).max(240).refine(value => value === '*' ||
  value.split('/').every(p => !!p && !/[. ]$|^ |^\.git$|[\\:*?"<>|\x00-\x1f]/i.test(p)), 'Use a repository-relative path or *')
const task = z.strictObject({
  id, role: id, title, contract: z.enum(['analysis.v1', 'code.v1', 'review.v1']),
  dependsOn: z.array(id).max(16), writes: z.array(writePath).max(24), acceptance: z.array(description).min(1).max(8),
})
export type Task = z.infer<typeof task>
export type Role = z.infer<typeof role>
export type Contract = Task['contract'] | 'plan.v1'
const tasks = z.array(task).min(1).max(16)

function checkGraph(roles: Role[], nodes: Task[]): string | undefined {
  const ids = new Set(nodes.map(node => node.id))
  if (ids.size !== nodes.length || ids.has('planner')) return 'Duplicate task ID or reserved ID planner'
  for (const node of nodes) {
    const role = roles.find(role => role.id === node.role)
    if (!role) return 'Unknown role ' + node.role
    if ((role.access === 'write') !== (node.contract === 'code.v1') || !!node.writes.length !== (role.access === 'write'))
      return 'Only code tasks use a write role and require write paths: ' + node.id
    if (new Set(node.dependsOn).size !== node.dependsOn.length || node.dependsOn.some(dep => !ids.has(dep)))
      return 'Duplicate or missing dependency for ' + node.id
  }
  while (ids.size) {
    const next = nodes.find(node => ids.has(node.id) && node.dependsOn.every(dep => !ids.has(dep)))
    if (!next) return 'Dependency cycle: ' + [...ids].join(', ')
    ids.delete(next.id)
  }
}
export const templateSchema = z.strictObject({
  apiVersion: z.literal(1), id, name: title, planner: id, parallelism: z.number().int().min(1).max(16),
  roles: z.array(role).min(1).max(16), tasks,
}).superRefine((template, ctx) => {
  const { roles, planner } = template
  const message = new Set(roles.map(role => role.id)).size !== roles.length ? 'Duplicate roles'
    : roles.some(role => new Set(role.skills).size !== role.skills.length) ? 'Duplicate skill'
    : !roles.some(role => role.id === planner && role.access === 'read') ? 'Planner requires a read role'
    : checkGraph(roles, template.tasks)
  if (message) ctx.addIssue({ code: 'custom', message })
})
export type Template = z.infer<typeof templateSchema>
export function planSchema(template: Pick<Template, 'roles'>) {
  return z.strictObject({ tasks }).superRefine((plan, ctx) => {
    const message = checkGraph(template.roles, plan.tasks)
    if (message) ctx.addIssue({ code: 'custom', message })
  })
}

const items = z.array(z.string().trim().min(1).max(1000)).max(20)
const outputs = {
  'analysis.v1': z.strictObject({ summary: description, recommendations: items }),
  'code.v1': z.strictObject({ summary: description, checks: items.min(1) }),
  'review.v1': z.strictObject({ summary: description, verdict: z.enum(['approve', 'changes_requested']), findings: items }),
}
export type Output = z.infer<typeof outputs[keyof typeof outputs]>
export const examples: Record<Exclude<Contract, 'plan.v1'>, Output> = {
  'analysis.v1': { summary: 'Design and risks', recommendations: ['Implementation guidance'] },
  'code.v1': { summary: 'Committed changes', checks: ['Command and result'] },
  'review.v1': { summary: 'Review rationale', verdict: 'approve', findings: [] },
}
export function parseOutput(contract: Task['contract'], value: unknown): Output {
  return outputs[contract].parse(value)
}
export function covers(scope: string, file: string) {
  return scope === '*' || scope === file || file.startsWith(scope + '/')
}
export function overlaps(a: string[], b: string[]) {
  return a.some(x => b.some(y => covers(x.toLowerCase(), y.toLowerCase()) || covers(y.toLowerCase(), x.toLowerCase())))
}

export const defaultTemplate: Template = {
  apiVersion: 1, id: 'feature', name: 'Feature', parallelism: 3, planner: 'architect',
  roles: [
    { id: 'architect', instructions: 'Inspect the repository. Define independent changes and acceptance criteria.', access: 'read', skills: ['analysis', 'planning', 'design'] },
    { id: 'developer', instructions: 'Implement the approved scope, add tests and verify changes.', access: 'write', skills: ['implementation', 'testing'] },
    { id: 'reviewer', instructions: 'Review the integrated changes against the issue and acceptance criteria.', access: 'read', skills: ['review'] },
  ],
  tasks: [
    { id: 'design', role: 'architect', title: 'Design', contract: 'analysis.v1', dependsOn: [], writes: [], acceptance: ['Identify affected files, risks and tests'] },
    { id: 'implement', role: 'developer', title: 'Implement and test', contract: 'code.v1', dependsOn: ['design'], writes: ['*'], acceptance: ['Commit the solution and report verification results'] },
    { id: 'review', role: 'reviewer', title: 'Review', contract: 'review.v1', dependsOn: ['implement'], writes: [], acceptance: ['Check the implementation against the issue and identify regressions'] },
  ],
}

const revision = z.number().int().nonnegative()
const run = { runId: z.string().uuid(), revision }
const instruction = z.string().trim().max(24000).optional()
export const workflowAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('launch'), instruction, environment: executionMode.optional(), requestId: z.string().uuid(), reference: z.string().regex(/^(?:builtin|global|project):[a-z][a-z0-9-]{0,39}@[1-9][0-9]{0,8}$/), generation: z.string().max(80), issueRevision: revision }),
  z.strictObject({ kind: z.literal('confirm'), ...run }),
  z.strictObject({ kind: z.literal('save'), revision, template: templateSchema }),
  z.strictObject({ kind: z.literal('start'), instruction, environment: executionMode.optional(), requestId: z.string().uuid(), templateId: id, revision, issueRevision: revision, auto: z.boolean() }),
  z.strictObject({ kind: z.literal('approve'), ...run, tasks }),
  z.strictObject({ kind: z.enum(['pause', 'resume', 'cancel']), ...run }),
  z.strictObject({ kind: z.literal('retry'), ...run, node: z.string().max(180) }),
])
export type WorkflowAction = z.infer<typeof workflowAction>
