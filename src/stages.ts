import { STAGES, type Stage, type Mode, type Plugin, type StageSkill, type PluginList } from '../packages/dsh-skill-manager/src/stages.ts'
export { STAGES, type Stage, type Mode, type Plugin, type StageSkill }

export type StageOverrides = Partial<Record<Stage, { mode: Exclude<Mode, 'inherit'>; content: string }>>
export interface StageLayers {
  plugins: PluginList
  overrides: StageOverrides
}

/** Ordered layers shared by the panel preview and runtime. Keep legacy team names intact on collisions. */
export function resolveSkills(defaults: Plugin, config: StageLayers, teamNames: string[]) {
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
