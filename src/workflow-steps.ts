/** The simple editor emits ordinary v2 steps. The compiler and runner need no special execution mode. */
import type { Step } from './workflow-template.ts'

export const presets = {
  analysis: ['需求分析', 'Requirements', '明确需求、约束和验收标准。', 'Clarify requirements, constraints and acceptance criteria.'],
  design: ['方案设计', 'Design', '列出修改方案、影响范围和验证方法。', 'Propose changes, affected files and verification.'],
  build: ['自动拆解与实现', 'Plan and implement', '将方案拆解为可独立验证的开发和测试任务。', 'Plan independently verifiable changes and tests.'],
  implement: ['开发实现', 'Implementation', '实现要求并补充回归测试。', 'Implement the requirements and add regression tests.'],
  fix: ['修复问题', 'Fix', '复现问题，最小化修改并补充回归测试。', 'Reproduce the defect, make a minimal fix and add a regression test.'],
  review: ['代码审查', 'Review', '核对变更和验证结果，报告具体风险。', 'Review changes and test evidence. Report actionable risks.'],
  verify: ['仅运行测试', 'Run tests', '在独立工作区运行已有测试，记录命令、结果和失败原因，不提交改动。', 'Run existing tests in an isolated checkout. Report commands and failures without committing.'],
  test: ['编写并运行测试', 'Testing', '补充并运行回归测试，报告验证结果。', 'Add and run regression tests and report evidence.'],
  docs: ['文档编写', 'Documentation', '更新相关文档并验证示例。', 'Update documentation and verify examples.'],
  approval: ['人工确认', 'Approval', '', ''],
  agent: ['自定义步骤', 'Custom step', '分析问题并提出建议。', 'Analyze the issue and recommend next steps.'],
} as const
export type Preset = keyof typeof presets

export function makeStep(type: Preset, id: string, zh: boolean): Step {
  const item = presets[type]
  const common = { id, title: item[zh ? 0 : 1], dependsOn: [] }
  const instruction = item[zh ? 2 : 3]
  if (type === 'approval') return { ...common, type }
  if (type === 'build') return { ...common, type: 'task-graph', role: 'architect', input: {}, instructions: instruction,
    allowRoles: ['developer'], maxTasks: 8, writes: ['*'] }
  if (type === 'verify') return { ...common, type: 'agent', role:'developer', environment:'isolated',
    instructions:instruction, input:{}, output:'verify.v1', writes:[] }
  const write = ['implement', 'fix', 'test', 'docs'].includes(type)
  return { ...common, type: 'agent', input: {}, instructions: instruction, writes: write ? ['*'] : [],
    role: write ? 'developer' : type === 'review' ? 'reviewer' : 'architect',
    output: write ? 'code.v1' : type === 'review' ? 'review.v1' : 'analysis.v1' }
}

// Approval has no typed output. A graph passes its expanded child results through upstream.
export function sequential(steps: Step[]): Step[] {
  let previous: { id: string; output: Extract<Step,{type:'agent'}>['output']; key: string } | undefined
  let graph: string | undefined
  return steps.map((step,index) => {
    const dependsOn = index ? [steps[index - 1]!.id] : []
    if (step.type === 'approval') return { ...step, dependsOn }
    // Gates have no result. Keep the graph dependency so expansion can attach all child outputs.
    if (graph && graph !== dependsOn[0]) dependsOn.push(graph)
    graph = step.type === 'task-graph' ? step.id : undefined
    const input: typeof step.input = {}
    if (previous) input[previous.key] = { from: previous.id, contract: previous.output }
    previous = step.type === 'agent' ? { id:step.id, output:step.output, key:step.id==='spec'?'design':'previous' } : undefined
    return { ...step, dependsOn, input }
  })
}

export function isSequential(steps: Step[]) {
  if (steps.some(s => !s.id || s.type === 'agent' && (!s.output || !s.role))) return false
  const canonical = sequential(steps)
  return steps.every((s,i) => {
    const other = canonical[i]!
    const deps = s.dependsOn ?? []
    const implicit = other.dependsOn.length === 1 && !deps.length && 'input' in s && Object.values(s.input ?? {}).some(input => input.from === other.dependsOn[0])
    if (!implicit && JSON.stringify(deps) !== JSON.stringify(other.dependsOn)) return false
    if (s.type === 'approval' || other.type === 'approval') return s.type === other.type
    const input = s.input ?? {}
    return Object.keys(input).length === Object.keys(other.input).length &&
      Object.entries(other.input).every(([key,v]) => input[key]?.from === v.from && input[key]?.contract === v.contract)
  })
}
