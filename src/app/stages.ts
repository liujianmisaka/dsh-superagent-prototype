/** Workflow stage defaults and independent per-project override revisions. */
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { parse } from 'yaml'
import { STAGES, resolveSkills, type StageOverrides } from '../stages.ts'
import { KV } from '../kv.ts'
import { packagePath } from '../infra/paths.ts'
import type { Store } from './store.ts'
import { Versions } from './versions.ts'

/** Invalid stage revision or project size limit. */
export class StageError extends Error {}
/** An editor attempted to replace newer stage guidance. */
export class StageConflict extends Error {}

const content = z.string().trim().min(1).max(32000).refine(text => !text.includes('\0'))
const mode = z.enum(['extend', 'replace'])
const request = z.strictObject({
  baseRevision: z.number().int().nonnegative(),
  overrides: z.partialRecord(z.enum(STAGES), z.strictObject({ mode, content })),
})
export const defaults = z.record(z.enum(STAGES), content).parse(parse(readFileSync(packagePath('skills', 'defaults.yaml'), 'utf8')))

export interface StageVersion { revision: number; savedAt: string; overrides: StageOverrides }
const initial: StageVersion = { revision: 0, savedAt: '', overrides: {} }

/** Versions project guidance and resolves the effective instructions for each workflow stage. */
export class WorkflowStages {
  private readonly versions: Versions<StageVersion>
  constructor(store: Store, private readonly limit: () => number) {
    this.versions = new Versions(store, KV.stages.revision, KV.stages.version)
  }
  current() {
    const { revision, overrides } = this.versions.current() ?? initial
    return { revision, overrides }
  }
  view(teamNames: string[], version?: number) {
    const state = this.current()
    const shown = version === undefined ? state : version === 0 ? initial : this.versions.get(version)
    if (!shown) throw new StageError('Unknown stage revision')
    const history = [...this.versions.list(), initial].map(({ revision, savedAt }) => ({ revision, savedAt }))
    return { ...state, overrides: shown.overrides, history, defaults, teamNames }
  }
  resolve(state: ReturnType<WorkflowStages['current']>, teamNames: string[]) {
    return resolveSkills(defaults, state.overrides, teamNames)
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
