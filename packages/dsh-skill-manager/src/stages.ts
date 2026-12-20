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

export type PluginList = { plugin: Plugin; enabled: boolean }[]
export type PluginScan = { base: string; items: { path: string; plugin?: Plugin; error?: string }[] }
export interface ActivePlugins { revision: number; plugins: PluginList }
export interface PluginView extends ActivePlugins {
  history: { revision: number; savedAt: string }[]
  local: boolean
}
export interface PluginProject {
  title: string
  stateDir: string
  workspacePath?: string
  scan?(): Promise<PluginScan>
}
