/** Project guidance belongs to SuperAgent. Skill Manager has no workflow-specific stages. */
export const STAGES = ['analysis', 'planning', 'design', 'implementation', 'testing', 'review', 'refactor', 'documentation', 'delivery'] as const
export type Stage = typeof STAGES[number]
export type Mode = 'inherit' | 'extend' | 'replace'
export type StageOverrides = Partial<Record<Stage, { mode: Exclude<Mode, 'inherit'>; content: string }>>

/** Shared by the editor preview and the runtime. Avoid collisions with team skill names. */
export function resolveSkills(defaults: Record<Stage, string>, overrides: StageOverrides, teamNames: string[]) {
  return STAGES.map(stage => {
    const override = overrides[stage]
    const sources = override?.mode === 'replace' ? ['project'] : override ? ['builtin', 'project'] : ['builtin']
    const content = !override ? defaults[stage] : override.mode === 'replace' ? override.content
      : defaults[stage] + '\n\n' + override.content
    let name = 'stage-' + stage
    while (teamNames.includes(name)) name = 'stage-' + name
    return { stage, name, sources, content }
  })
}
