/** Shared dispatch preview and runtime rules. Only an explicit selection enables in-place writes. */
import type { ExecutionMode } from './core/model.ts'

export const environments = ['auto', 'read-only', 'isolated', 'in-place'] as const

export function directMode(mode: ExecutionMode | undefined, issue: { title: string; body: string }, instruction: string) {
  if (mode && mode !== 'auto') return mode
  const request = instruction.trim() || (issue.title + '\n' + issue.body).trim()
  const analysis = /^(?:请(?:你)?\s*)?(?:只读|仅?分析|评估|调研|审查|解释|对比|analy[sz]e\b|review\b|explain\b)|(?:只|仅)(?:做)?(?:分析|评估|调研|审查)|不要(?:修改|实现|改动)|\bread[ -]only\b/i
  const mixed = /(?:并|然后|随后|同时|再)(?:进行)?(?:修改|实现|修复|开发|更新|重构)|\band\s+(?:fix|implement|modify|update)\b/i
  return analysis.test(request) && !mixed.test(request) ? 'read-only' : 'isolated'
}

/** Old runs had no setting and must keep using worktrees. Integrated revisions need a private checkout for review. */
export function stageMode(run: { environment?: ExecutionMode; integrated: string; checkoutBase?: string },
  node: { environment?: ExecutionMode; contract: string }) {
  const choice = run.environment === 'auto' ? node.environment ?? 'auto' : run.environment ?? 'isolated'
  if (node.contract !== 'code.v1') return choice === 'isolated' || run.integrated !== run.checkoutBase ? 'isolated' : 'read-only'
  return choice === 'auto' ? 'isolated' : choice
}
