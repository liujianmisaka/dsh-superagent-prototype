/** Workflow stage defaults and independent per-project override revisions. */
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { content, mode, readDefaults, scanManifests } from '../../packages/dsh-skill-manager/src/manifests.ts'
import type { ActivePlugins } from '../../packages/dsh-skill-manager/src/stages.ts'
import { STAGES, resolveSkills, type StageOverrides } from '../stages.ts'
import { KV } from '../kv.ts'
import { packagePath } from '../infra/paths.ts'
import { localBase } from '../infra/local-git.ts'
import type { Commands } from '../infra/commands.ts'
import type { Store } from './store.ts'
import { Versions } from './versions.ts'

/** Invalid stage revision or project size limit. */
export class StageError extends Error {}
/** An editor attempted to replace newer stage guidance. */
export class StageConflict extends Error {}

const request = z.strictObject({
  baseRevision: z.number().int().nonnegative(),
  overrides: z.partialRecord(z.enum(STAGES), z.strictObject({ mode, content })),
})
export const defaults = readDefaults(readFileSync(packagePath('skills', 'defaults.yaml'), 'utf8'))
if (defaults.contributes.skills.length !== STAGES.length) throw new Error('Incomplete default skill set')

export interface StageVersion { revision: number; savedAt: string; overrides: StageOverrides }
const initial: StageVersion = { revision: 0, savedAt: '', overrides: {} }

/** Versioned project guidance composed with currently enabled Skill Manager contributions. */
export class WorkflowStages {
  private readonly versions: Versions<StageVersion>
  constructor(store: Store, private readonly limit: () => number, private readonly active?: () => ActivePlugins | undefined) {
    this.versions = new Versions(store, KV.stages.revision, KV.stages.version)
  }
  current() {
    const { revision, overrides } = this.versions.current() ?? initial
    const plugins = this.active?.()
    return { revision, overrides, plugins: plugins?.plugins ?? [], pluginRevision: plugins?.revision ?? null }
  }
  view(teamNames: string[], version?: number) {
    const state = this.current()
    const shown = version === undefined ? state : version === 0 ? initial : this.versions.get(version)
    if (!shown) throw new StageError('Unknown stage revision')
    const history = [...this.versions.list(), initial].map(({ revision, savedAt }) => ({ revision, savedAt }))
    return { ...state, overrides: shown.overrides, history, defaults, teamNames }
  }
  resolve(state: ReturnType<WorkflowStages['current']>, teamNames: string[]) {
    return resolveSkills(defaults, state, teamNames)
  }
  save(raw: unknown) {
    const { baseRevision, overrides } = request.parse(raw)
    if (JSON.stringify(overrides).length > this.limit()) throw new StageError('Stage guidance exceeds the project character limit')
    return this.versions.save(revision => {
      if (revision !== baseRevision + 1) throw new StageConflict('Stage guidance changed. Reload before saving.')
      return { revision, savedAt: new Date().toISOString(), overrides }
    })
  }
}

export async function discoverPlugins(commands: Commands) {
  return scanManifests(await localBase(commands), (...args) => commands.git(args, commands.deployment.repository))
}
