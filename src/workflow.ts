/** Versioned workflow contracts. The planner can propose tasks, never new roles or permissions. */
import { z } from 'zod'
import type { WorkflowSkill } from './workflow-skills.ts'
import type { RoleModel } from './policy.ts'
import { environments } from './execution-mode.ts'
export type { ExecutionMode } from './core/model.ts'

const id = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)
export const executionMode = z.enum(environments)
const title = z.string().trim().min(1).max(240)
const description = z.string().trim().min(1).max(4000)
export const writePath = z.string().min(1).max(240).refine(value => value === '*' ||
  value.split('/').every(p => !!p && !/[. ]$|^ |^\.git$|[\\:*?"<>|\x00-\x1f]/i.test(p)), 'Use a repository-relative path or *')
const task = z.strictObject({
  id, role: id, title, contract: z.enum(['analysis.v1', 'code.v1', 'review.v1']),
  dependsOn: z.array(id).max(16), writes: z.array(writePath).max(24), acceptance: z.array(description).min(1).max(8),
})
export type Task = z.infer<typeof task>
export interface Role {
  id: string; instructions: string; access: 'read' | 'write'; skills: WorkflowSkill[]; model?: RoleModel
}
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
export function planSchema(roles: Role[]) {
  return z.strictObject({ tasks }).superRefine((plan, ctx) => {
    const message = checkGraph(roles, plan.tasks)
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
export const examples: Record<Task['contract'], Output> = {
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

export const defaultRoles: Role[] = [
  { id: 'architect', instructions: 'Inspect the repository. Define independent changes and acceptance criteria.', access: 'read', skills: ['analysis', 'planning', 'design'] },
  { id: 'developer', instructions: 'Implement the approved scope, add tests and verify changes.', access: 'write', skills: ['implementation', 'testing'] },
  { id: 'reviewer', instructions: 'Review the integrated changes against the issue and acceptance criteria.', access: 'read', skills: ['review'] },
]

const revision = z.number().int().nonnegative()
const run = { runId: z.string().uuid(), revision }
const instruction = z.string().trim().max(24000).optional()
export const runPolicy = z.strictObject({
  mode: z.enum(['loop','goal','loop-goal']),
  strategy: z.enum(['continuous','timer','git','manual']),
  goal: z.string().trim().max(4000), criteria: z.string().trim().max(4000),
  idleMinutes: z.int().min(1).max(10080),
  dailyTokens: z.int().min(1).max(1_000_000_000),
  dailyMinutes: z.int().min(1).max(1440),
  dailyRounds: z.int().min(1).max(1000),
  stallLimit: z.int().min(1).max(100),
  writes: z.array(writePath).max(24),
}).refine(p => p.mode === 'loop' || p.goal && p.criteria, 'Goal and acceptance criteria are required')
  .refine(p => p.mode !== 'goal' || p.strategy === 'continuous', 'Use Loop + Goal for scheduled checks')
export type RunPolicy = z.infer<typeof runPolicy>
export const workflowAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('launch'), policy: runPolicy.optional(), instruction, environment: executionMode.optional(), requestId: z.string().uuid(), reference: z.string().regex(/^(?:builtin|global|project):[a-z][a-z0-9-]{0,39}@[1-9][0-9]{0,8}$/), generation: z.string().max(80), issueRevision: revision }),
  z.strictObject({ kind: z.literal('confirm'), ...run }),
  z.strictObject({ kind: z.enum(['pause', 'resume', 'cancel', 'wake']), ...run }),
  z.strictObject({ kind: z.literal('retry'), ...run, node: z.string().max(180) }),
])
export type WorkflowAction = z.infer<typeof workflowAction>
