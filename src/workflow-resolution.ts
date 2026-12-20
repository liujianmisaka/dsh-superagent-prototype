/** Browser and compiler share version selection, inheritance and patch semantics. */
import type { Resource, ResourceVersion, Spec, Step } from './workflow-template.ts'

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
export const unique = <T>(items: T[]) => [...new Set(items)]
export const connections = (s: Step) => unique([...s.dependsOn, ...('input' in s ? Object.values(s.input)
  .filter(i => !i.from.startsWith('$input.')).map(i => i.from) : [])])

export function resolveSpec(reference: string, get: (reference: string) => Spec) {
  function inherit(key: string, stack: Spec[]): Spec {
    const current = get(key)
    if (stack.includes(current) || stack.length >= 12) throw new Error('Workflow inheritance cycle or depth exceeded')
    const parent = current.extends ? inherit(current.extends, [...stack, current]) : undefined
    const steps = (current.steps ?? parent?.steps ?? []).map(s => ({ ...s, dependsOn: connections(s) }))
    return { ...current, parallelism: current.parallelism ?? parent?.parallelism ?? 2,
      roles: { ...parent?.roles, ...current.roles }, modules: { ...parent?.modules, ...current.modules },
      steps: applyPatches(steps, current.patches) }
  }
  return inherit(reference, [])
}
