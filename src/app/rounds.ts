import { covers, type RunPolicy } from '../workflow.ts'
import type { Compiled, StageNode, StageResult } from '../workflow-template.ts'
import { IssueConflict } from './issues.ts'

export interface Schedule {
  authorization?: string
  root: string; round: number; policy: RunPolicy; generation: string
  git: string; startHead: string; stalled: number
  progress?: { summary: string; evidence: string; next: string; more: boolean; met: boolean }
  wait?: 'manual' | 'git' | 'timer' | 'ready'
  due?: number
  reason?: 'budget' | 'stalled' | 'blocked' | 'changed' | 'unverified' | 'usage'
  day: string; tokens: number; ms: number; rounds: number; since?: number
  roundTokens: number; roundMs: number
}
const day = (time: number) => new Date(time).toISOString().slice(0,10)
export function schedule(root: string, policy: RunPolicy, generation: string, git: string): Schedule {
  return { root, policy, generation, git, startHead:git, round:1, stalled:0, day:day(Date.now()),
    tokens:0, ms:0, rounds:0, roundTokens:0, roundMs:0 }
}

/** Charge wall time once for parallel workers. Idle and approval waits have no running clock. */
export function meter(s: Schedule, running: boolean, time = Date.now()) {
  const today = day(time)
  if (s.day !== today) {
    s.day = today
    s.rounds = s.ms = s.tokens = 0
  }
  if (s.since !== undefined) {
    s.roundMs += Math.max(0,time - s.since)
    s.ms += Math.max(0,time - Math.max(s.since, Date.parse(today)))
  }
  s.since = running ? time : undefined
}
export function exhausted(s: Schedule, starting = false) {
  return s.tokens >= s.policy.dailyTokens || s.ms >= s.policy.dailyMinutes * 60000 ||
    starting && s.rounds >= s.policy.dailyRounds
}

function narrow(paths: string[], allowed: string[]) {
  const result = [...new Set(paths.flatMap(path => allowed.some(base => covers(base,path)) ?
    [path] : allowed.filter(base => covers(path,base))))]
  if (paths.length && !result.length) throw new IssueConflict('No authorized write paths for this step')
  return result
}

// Reserve internal IDs outside the template ID grammar. The scheduler never changes the published template.
export const assess = 'round--evaluate'
export const plan = 'round--plan'
export function prepareRound(definition: Compiled, p: RunPolicy, tools: {key:string;access:'read'|'write'}[]) {
  const role = 'round--observer'
  const observer = (id: string, title: string, instructions: string, dependsOn: string[]): StageNode => ({
    type:'agent', id, title, role, access:'read', contract:'analysis.v1', writes:[], mcp:[],
    acceptance:[instructions], dependsOn,
  })
  definition.roles.push({ id:role, access:'read', skills:[], collections:[], managed:[],
    instructions:'Independently inspect the issue, round context and repository evidence. Follow task.acceptance. Never edit files.' })
  const nodes = definition.nodes
  for (const n of nodes) {
    if (n.contract === 'verify.v1' && !p.writes.includes('*'))
      throw new IssueConflict('命令验证需要整个隔离仓库的权限 / Verification commands require full isolated checkout access')
    n.writes = narrow(n.writes, p.writes)
    if (!p.writes.includes('*') || n.contract === 'code.v1' && !n.writes.includes('*')) n.mcp = []
    // Never inherit a new MCP grant silently on a later round.
    if (n.role) n.mcp = tools.filter(t => (!n.mcp || n.mcp.includes(t.key)) &&
      (t.access === 'read' || n.contract === 'code.v1' || !!n.graph)).map(t => t.key)
    if (n.graph) n.graph = {...n.graph, writes:narrow(n.graph.writes, p.writes)}
    if (p.mode !== 'loop' && !n.dependsOn.length) n.dependsOn.push(plan)
  }
  if (p.mode !== 'loop') nodes.unshift(observer(plan,'目标规划 / Goal plan',
    'Plan the next bounded increment for round.goal against round.criteria. Use prior evidence and pending work. Put concrete actions in recommendations.',[]))
  nodes.push({ ...observer(assess,'本轮评估 / Round evaluation',
    'Compare actual results to prior evidence and acceptance criteria. Report data.met only if every goal criterion is verified. Cite specific evidence. Set progress only for new verified outcomes. Set more for actionable work, blocked for required human intervention. Put remaining actions in next.',
    nodes.map(n => n.id)), fields:{met:'boolean',progress:'boolean',more:'boolean',blocked:'boolean',evidence:'string',next:'string'} })
}

export function finishRound(s: Schedule, integrated: string, result: StageResult, time = Date.now()) {
  const data = result.data!
  const met = s.policy.mode !== 'loop' && data.met === true && !data.blocked
  const progress = integrated !== s.startHead || data.progress && data.evidence !== s.progress?.evidence
  s.stalled = progress ? 0 : s.stalled + 1
  s.progress = { summary:result.summary, evidence:String(data.evidence), next:String(data.next), more:data.more === true, met }
  if (met) return
  const { strategy, idleMinutes, stallLimit } = s.policy
  s.wait = strategy === 'manual' ? 'manual' : strategy === 'timer' ? 'timer' :
    strategy === 'continuous' && data.more ? 'ready' : 'git'
  if (s.wait !== 'manual') s.due = time + (s.wait === 'ready' ? 0 : idleMinutes * 60000)
  if (data.blocked) s.reason = 'blocked'
  else if (s.stalled >= stallLimit) s.reason = 'stalled'
  else if (exhausted(s,true)) s.reason = 'budget'
}
