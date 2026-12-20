/** Stable v1 skill slots. Plugins supply guidance only. Tool permissions stay with the host. */
export const STAGES = ['analysis', 'planning', 'design', 'implementation', 'testing', 'review', 'refactor', 'documentation', 'delivery'] as const
export type Stage = typeof STAGES[number]
export type Mode = 'inherit' | 'extend' | 'replace'
export interface StageSkill { stage: Stage; content: string; mode?: Exclude<Mode, 'inherit'> }
export type Plugin = {
  apiVersion: 1
  id: string
  name: string
  version: string
  contributes: { skills: StageSkill[] }
}
export interface ExtensionConfig {
  plugins: { plugin: Plugin; enabled: boolean }[]
  overrides: Partial<Record<Stage, { mode: Exclude<Mode, 'inherit'>; content: string }>>
}

export const emptyExtensions = (): ExtensionConfig => ({ plugins: [], overrides: {} })

/** Ordered layers shared by the panel preview and runtime. Keep legacy team names intact on collisions. */
export function resolveSkills(defaults: Plugin, config: ExtensionConfig, teamNames: string[]) {
  const layers = [defaults, ...config.plugins.filter(entry => entry.enabled).map(entry => entry.plugin)]
  return STAGES.map(stage => {
    const parts: { source: string; content: string }[] = []
    const apply = (source: string, skill: Pick<StageSkill, 'mode' | 'content'>) => {
      if (skill.mode === 'replace') parts.length = 0
      parts.push({ source, content: skill.content })
    }
    for (const plugin of layers) {
      const skill = plugin.contributes.skills.find(skill => skill.stage === stage)
      if (skill) apply(plugin.id, skill)
    }
    const override = config.overrides[stage]
    if (override) apply('project', override)
    let name = 'stage-' + stage
    while (teamNames.includes(name)) name = 'stage-' + name
    return { stage, name, sources: parts.map(part => part.source), content: parts.map(part => part.content).join('\n\n') }
  })
}
