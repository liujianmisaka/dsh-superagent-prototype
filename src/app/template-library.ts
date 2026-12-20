/** Versioned resource catalogs shared within a deployment, with per-project shadowing. */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { builtins, compile, lookup, parseResources, referenceOf, simulate, type Compiled, type ResourceVersion } from '../workflow-template.ts'
import type { SkillManagerService } from '../../packages/dsh-skill-manager/src/types.ts'
import { sameDirectory } from '../infra/environment.ts'
import { IssueConflict } from './issues.ts'

const operation = z.strictObject({
  kind: z.enum(['validate', 'simulate', 'publish']), generation: z.string().max(80),
  scope: z.enum(['global', 'project']), source: z.string().max(240000),
  reference: z.string().max(100).optional(), samples: z.record(z.string(), z.unknown()).optional(),
})
export type LibraryRequest = z.infer<typeof operation>
type Space = 'global' | 'project'

/** Validation errors are safe for the editor to display. */
export class TemplateError extends Error {}

function history(db: DatabaseSync, scope: Space) {
  return db.prepare('SELECT revision,value FROM workflow_resource WHERE scope=? ORDER BY rowid DESC').all(scope)
    .map(row => ({ scope, revision: Number(row.revision), resource: JSON.parse(String(row.value)) } as ResourceVersion))
}
const latest = (resources: ResourceVersion[]) => {
  const seen = new Set<string>()
  return resources.filter(v => {
    const key = v.scope + ':' + v.resource.kind + ':' + v.resource.id
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Project-specific view over two append-only SQLite catalogs. */
export class TemplateLibrary {
  constructor(private readonly project: DatabaseSync, private readonly global: DatabaseSync,
    private readonly repository: string, private readonly manager: () => SkillManagerService | undefined,
    private readonly stageGeneration: () => string = () => '0.-1') {
    for (const db of new Set([project, global])) db.exec(`CREATE TABLE IF NOT EXISTS workflow_resource(
      scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scope,kind,id,revision))`)
  }
  private skills() {
    const service = this.manager()
    const catalog = service?.list()
    const workspace = catalog?.workspaces.find(w => sameDirectory(w.path, this.repository))?.id
    const entries = catalog?.entries.filter(e => !e.deleted && (!e.workspace || e.workspace === workspace)) ?? []
    const skills = entries.filter(e => e.workspace || !entries.some(other => other.name === e.name && other.workspace))
      .map(e => {
        const policy = workspace && e.policies[workspace] || undefined
        return { id: e.id, name: e.name, enabled: policy && policy.mode !== 'inherit' ? policy.mode === 'on' : e.enabled,
          revision: policy?.pin ?? e.current, versions: e.history.map(h => h.revision) }
      })
    return { service, workspace, skills, generation: catalog?.generation ?? -1 }
  }
  generation() {
    const count = (db: DatabaseSync, scope: Space) => db.prepare('SELECT max(rowid) AS n FROM workflow_resource WHERE scope=?').get(scope)!.n ?? 0
    return [count(this.global, 'global'), count(this.project, 'project'), this.manager()?.list().generation ?? -1, this.stageGeneration()].join('.')
  }
  private rows() { return [...history(this.project, 'project'), ...history(this.global, 'global'), ...builtins] }
  options() {
    return { generation: this.generation(), templates: latest(this.rows()).flatMap(v => v.resource.kind === 'Workflow'
      ? [{ reference: referenceOf(v), name: v.resource.name ?? v.resource.id, scope: v.scope }] : []) }
  }
  view() {
    const { workspace, skills } = this.skills()
    return { ...this.options(), resources: this.rows(), connected: !!workspace, skills }
  }
  check(generation: string) {
    if (this.generation() !== generation) throw new IssueConflict('Templates or skills changed. Refresh before continuing.')
  }
  private async resolveRoles(roles: Compiled['roles'], warnings: string[]) {
    const { service, workspace, skills } = this.skills()
    for (const role of roles) {
      role.locked = []
      for (const binding of role.managed) {
        const entry = skills.find(s => s.name === binding.skill || s.id === binding.skill)
        if (!entry?.enabled || !service || !workspace || binding.revision && !entry.versions.includes(binding.revision)) {
          const reason = 'Missing or disabled skill: ' + role.id + ' / ' + binding.skill
          if (!binding.optional) throw new TemplateError(reason)
          warnings.push(reason)
          continue
        }
        const [skill] = await service.resolve(workspace, [{ id: entry.id, revision: binding.revision }])
        if (!skill?.metadata.modelInvocable) throw new TemplateError('Skill forbids model invocation: ' + binding.skill)
        const { id, revision, name, hash } = skill
        if (role.locked.some(s => s.id === id)) throw new TemplateError('Duplicate managed skill: ' + name)
        role.locked.push({ id, revision, name, hash, workspace })
      }
    }
  }
  private async resolve(plan: Compiled) {
    await this.resolveRoles(plan.roles, plan.warnings)
    return plan
  }
  async prepare(reference: string, generation: string) {
    this.check(generation)
    try {
      const plan = await this.resolve(compile(this.rows(), reference))
      this.check(generation)
      return plan
    } catch (error) { throw rejection(error) }
  }
  async process(raw: unknown) {
    try { return await this.apply(operation.parse(raw)) } catch (error) { throw rejection(error) }
  }
  private async apply({ kind, source, scope, generation, reference, samples }: LibraryRequest) {
    this.check(generation)
    const rows = this.rows().filter(v => scope === 'project' || v.scope !== 'project')
    const additions = source.trim() ? parseResources(source).map(resource => {
      const previous = rows.find(r => r.scope === scope && r.resource.kind === resource.kind && r.resource.id === resource.id)
      return { resource, scope, revision: (previous?.revision ?? 0) + 1 }
    }) : []
    if (!additions.length && (!reference || kind === 'publish')) throw new TemplateError('Supply resources or select a template')
    const pending = [...additions, ...rows]
    const targets = additions.filter(r => r.resource.kind === 'Workflow').map(referenceOf)
    if (reference && !targets.length) targets.push(reference)
    const plans: Compiled[] = []
    for (const target of targets) plans.push(await this.resolve(compile(pending, target)))
    const warnings: string[] = []
    const standalone = additions.filter(v => !plans.some(plan => plan.sources.includes(v.resource.kind + ' ' + referenceOf(v))))
    for (const { resource } of standalone) if (resource.kind === 'Role') await this.resolveRoles([resource], warnings)
    // Validate module references, cycles and typed imports even when publishing a standalone module.
    for (const { resource, ...version } of standalone) if (resource.kind === 'Module') {
      const params = Object.entries(resource.inputs)
      const fixtures = params.map(([key, output], i) => {
        const contract = output.endsWith('.v1') ? undefined : lookup(pending, 'Contract', output).resource
        const write = (contract?.kind === 'Contract' ? contract.base : output) === 'code.v1'
        return { id: 'input-' + i, title: key, type: 'agent', output, role: write ? 'developer' : 'architect',
          writes: write ? ['*'] : [], acceptance: ['Validate module input'] }
      })
      const [probe] = parseResources(JSON.stringify({ kind: 'Workflow', apiVersion: 2, id: 'validate-module',
        steps: [...fixtures, { type: 'module', id: 'probe', uses: referenceOf({ ...version, resource }),
          input: Object.fromEntries(params.map(([key, contract], i) => [key, { from: 'input-' + i, contract }])) }] }))
      const compiled = compile([{ resource: probe!, scope: 'project', revision: 1 }, ...pending], 'project:validate-module@1')
      await this.resolveRoles(compiled.roles, warnings)
    }
    if (kind === 'simulate' && !plans.length) throw new TemplateError('Simulation requires a workflow')
    this.check(generation)
    if (kind === 'publish') {
      const db = scope === 'global' ? this.global : this.project
      db.exec('SAVEPOINT publish_resources')
      try {
        const insert = db.prepare('INSERT INTO workflow_resource VALUES(?,?,?,?,?)')
        for (const { resource, revision } of additions) insert.run(scope, resource.kind, resource.id, revision, JSON.stringify(resource))
        db.exec('RELEASE publish_resources')
      } catch (error) {
        db.exec('ROLLBACK TO publish_resources; RELEASE publish_resources')
        throw error
      }
    }
    return { generation: this.generation(), resources: additions, plans, warnings, simulations: kind === 'simulate' ? plans.map(plan => simulate(plan, samples)) : [] }
  }
}
function rejection(error: unknown) {
  if (error instanceof IssueConflict) return error
  return new TemplateError(error instanceof Error ? error.message.slice(0, 1600) : 'Invalid template')
}
