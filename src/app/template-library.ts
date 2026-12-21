/** Versioned resource catalogs shared within a deployment, with per-project shadowing. */
import { prepareRound } from './rounds.ts'
import { runPolicy } from '../workflow.ts'
import { isSequential } from '../workflow-steps.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { builtins, compile, parseResources, referenceOf, simulate, type Compiled, type ResourceVersion } from '../workflow-template.ts'
import type { LockedSkill, SkillManagerService } from '../../packages/dsh-skill-manager/src/types.ts'
import { sameDirectory } from '../infra/environment.ts'
import { IssueConflict } from './issues.ts'

const operation = z.strictObject({
  kind: z.enum(['validate', 'simulate', 'publish']), generation: z.string().max(80),
  scope: z.enum(['global', 'project']), source: z.string().max(240000),
  reference: z.string().max(100).optional(), policy: runPolicy.optional(), samples: z.record(z.string(), z.unknown()).optional(),
})
export type LibraryRequest = z.infer<typeof operation>
type Space = 'global' | 'project'
export interface WorkflowDraft {
  id: string; revision: number; scope: Space; generation: string; source: string; updated: string
}

/** Validation errors are safe for the editor to display. */
export class TemplateError extends Error {}

/** A worker can load only one revision of a given skill name. */
export function mergeSkills(...groups: (LockedSkill[] | undefined)[]) {
  const unique = new Map<string, LockedSkill>()
  for (const group of groups) for (const skill of group ?? []) {
    const previous = unique.get(skill.name)
    if (previous && (previous.id !== skill.id || previous.revision !== skill.revision || previous.hash !== skill.hash))
      throw new TemplateError('Conflicting skill revisions: ' + skill.name)
    unique.set(skill.name, skill)
  }
  if (unique.size > 64) throw new TemplateError('More than 64 managed skills for one worker')
  return [...unique.values()]
}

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
    private readonly promptGeneration: () => number = () => 0,
    private readonly mcp: () => { key: string; access: 'read' | 'write' }[] = () => []) {
    for (const db of new Set([project, global])) db.exec(`CREATE TABLE IF NOT EXISTS workflow_resource(
      scope TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scope,kind,id,revision))`)
    project.exec('CREATE TABLE IF NOT EXISTS workflow_preference(id INTEGER PRIMARY KEY CHECK(id=1), reference TEXT NOT NULL)')
    project.exec(`CREATE TABLE IF NOT EXISTS workflow_draft(
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, scope TEXT NOT NULL, generation TEXT NOT NULL,
      source TEXT NOT NULL, updated TEXT NOT NULL, resources TEXT NOT NULL)`)
  }
  drafts() {
    return this.project.prepare('SELECT id,revision,scope,generation,updated,resources FROM workflow_draft ORDER BY updated DESC,id')
      .all().map(row => ({
        id: String(row.id), revision: Number(row.revision), scope: String(row.scope), generation: String(row.generation),
        updated: String(row.updated), resources: JSON.parse(String(row.resources)) as { kind: string; id: string }[],
      }))
  }
  draft(id: string, revision?: number) {
    const row = this.project.prepare('SELECT id,revision,scope,generation,source,updated FROM workflow_draft WHERE id=?').get(id) as unknown as WorkflowDraft | undefined
    if (!row) throw new TemplateError('Unknown draft')
    if (revision !== undefined && row.revision !== revision) throw new IssueConflict('Draft changed. Read the current revision.')
    return row
  }
  saveDraft(scope: Space, generation: string, source: string, draftId?: string, revision?: number) {
    this.check(generation)
    const resources = parseResources(source).map(({ kind, id }) => ({ kind, id }))
    const updated = new Date().toISOString()
    if (!draftId) {
      if (revision !== undefined) throw new TemplateError('New drafts have no revision')
      draftId = randomUUID()
      this.project.prepare('INSERT INTO workflow_draft VALUES(?,1,?,?,?,?,?)')
        .run(draftId, scope, generation, source, updated, JSON.stringify(resources))
    } else {
      if (revision === undefined) throw new TemplateError('Editing requires the current draft revision')
      const saved = this.project.prepare(`UPDATE workflow_draft SET revision=revision+1,generation=?,source=?,updated=?,resources=?
        WHERE id=? AND scope=? AND revision=?`).run(generation, source, updated, JSON.stringify(resources), draftId, scope, revision)
      if (!saved.changes) throw new IssueConflict('Draft changed, unknown or in another scope')
    }
    return { draftId, revision: (revision ?? 0) + 1, scope, generation, updated, resources, published: false }
  }
  async publishDraft(id: string, revision: number, scope: Space, generation: string) {
    const draft = this.draft(id, revision)
    if (draft.scope !== scope || draft.generation !== generation) throw new IssueConflict('Review the draft scope and generation before publishing')
    try {
      return await this.apply({ kind: 'publish', source: draft.source, generation, scope }, () => this.draft(id, revision))
    } catch (error) { throw rejection(error) }
  }
  skills() {
    const service = this.manager()
    const catalog = service?.list()
    const workspace = catalog?.workspaces.find(w => sameDirectory(w.path, this.repository))?.id
    const skills = service && workspace ? service.querySkills(workspace) : []
    const collections = service && workspace ? service.queryCollections(workspace) : []
    return { service, workspace, skills, collections }
  }
  workflowTools() { return this.mcp() }
  generation() {
    const count = (db: DatabaseSync, scope: Space) => db.prepare('SELECT max(rowid) AS n FROM workflow_resource WHERE scope=?').get(scope)!.n ?? 0
    return [count(this.global, 'global'), count(this.project, 'project'), this.manager()?.list().generation ?? -1, this.promptGeneration()].join('.')
  }
  private rows() { return [...history(this.project, 'project'), ...history(this.global, 'global'), ...builtins] }
  resources(includeHistory = false) {
    const rows = this.rows()
    return includeHistory ? rows : latest(rows)
  }
  /** Resolve published templates without invoking the skill service or loading skill contents. */
  references() {
    const rows = this.rows()
    return latest(rows).filter(v => v.resource.kind === 'Workflow').map(v => {
      const template = referenceOf(v)
      try {
        const plan = compile(rows, template)
        const skills = [...plan.roles.flatMap(role => role.managed.map(b => b.skill)), ...plan.nodes.flatMap(n => n.skillNames ?? [])]
        const collections = [...plan.roles.flatMap(role => role.collections), ...plan.nodes.flatMap(node => node.stepCollections ?? [])]
        return { template, skills: [...new Set(skills)], collections: [...new Set(collections)] }
      } catch { return { template, skills: [], collections: [], unresolved: true } }
    })
  }
  private preference() {
    return String(this.project.prepare('SELECT reference FROM workflow_preference WHERE id=1').get()?.reference ?? '')
  }
  setDefault(reference: string, expected: string, generation: string) {
    this.check(generation)
    const options = this.options()
    if (expected !== options.defaultReference) throw new IssueConflict('Project default changed. Refresh before continuing.')
    if (reference && !options.templates.some(t => t.reference === reference)) throw new TemplateError('Choose a published workflow')
    this.project.prepare('INSERT OR REPLACE INTO workflow_preference VALUES(1,?)').run(reference.split('@')[0]!)
    return this.options()
  }
  options() {
    const preferred = this.preference()
    const templates = this.resources().flatMap(v => v.resource.kind === 'Workflow'
      ? [{ reference: referenceOf(v), name: v.resource.name ?? v.resource.id, scope: v.scope,
          description:v.resource.description, steps: !v.resource.extends && !v.resource.patches.length && v.resource.steps && isSequential(v.resource.steps)
            ? v.resource.steps.map(s => ({ id:s.id, title:s.title, type:s.type, role:'role' in s?s.role:undefined, output:s.type==='agent'?s.output:undefined })) : undefined }] : [])
    const defaultReference = templates.find(t => t.reference.split('@')[0] === preferred)?.reference ?? preferred
    return { generation: this.generation(), templates, defaultReference }
  }
  view() {
    const { workspace, skills, collections } = this.skills()
    return { ...this.options(), resources: this.rows(), connected: !!workspace, skills, collections, mcp: this.mcp() }
  }
  check(generation: string) {
    if (this.generation() !== generation) throw new IssueConflict('Templates or skills changed. Refresh before continuing.')
  }
  /** Cache immutable package checks for this generation only. */
  private resolver(scope: Space) {
    const { service, workspace, skills, collections } = this.skills()
    const cache = new Map<string, LockedSkill>()
    async function lock(key: string, revision?: number, exact = false) {
      const entry = skills.find(s => s.id === key) ?? (!exact && skills.find(s => s.name === key))
      if (!entry || !entry.enabled || !service || !workspace || revision && !entry.versions.includes(revision)) return
      const version = revision ?? entry.revision
      const cacheKey = entry.id + '@' + version
      if (!cache.has(cacheKey)) {
        const [skill] = await service.resolve(workspace, [{ id: entry.id, revision: version }])
        if (!skill?.metadata.modelInvocable) throw new TemplateError('Skill forbids model invocation: ' + entry.name)
        cache.set(cacheKey, { id: skill.id, name: skill.name, revision: skill.revision, hash: skill.hash, workspace })
      }
      return cache.get(cacheKey)
    }
    async function expand(refs: string[]) {
      const locked: LockedSkill[] = []
      for (const ref of refs) {
        const collection = collections.find(c => c.reference === ref)
        if (!collection || (scope === 'global' && ref.startsWith('project:')))
          throw new TemplateError('Skill collection unavailable in this scope: ' + ref)
        for (const member of collection.members) {
          const skill = await lock(member.id, member.revision, true)
          if (!skill) throw new TemplateError('Missing or disabled skill in ' + ref + ': ' + member.id)
          locked.push(skill)
        }
      }
      return mergeSkills(locked)
    }
    async function roles(items: Compiled['roles'], warnings: string[]) {
      for (const role of items) {
        const direct: LockedSkill[] = []
        for (const binding of role.managed) {
          const skill = await lock(binding.skill, binding.revision)
          if (!skill) {
            const reason = 'Missing or disabled skill: ' + role.id + ' / ' + binding.skill
            if (!binding.optional) throw new TemplateError(reason)
            warnings.push(reason)
          } else {
            if (direct.some(s => s.id === skill.id)) throw new TemplateError('Duplicate managed skill: ' + skill.name)
            direct.push(skill)
          }
        }
        role.locked = mergeSkills(direct, await expand(role.collections))
      }
    }
    const resolve = async (plan: Compiled) => {
      await roles(plan.roles, plan.warnings)
      for (const node of plan.nodes) {
        if (node.mcp?.length) {
          const available = new Set(this.mcp().map(t => t.key))
          for (const key of node.mcp) if (!available.has(key)) plan.warnings.push(node.title + ' · MCP unavailable: ' + key)
        }
        if (!node.stepCollections && !node.skillNames) continue
        const direct: LockedSkill[] = []
        for (const name of node.skillNames ?? []) {
          const skill = await lock(name)
          if (!skill) throw new TemplateError('Missing or disabled skill: ' + node.id + ' / ' + name)
          direct.push(skill)
        }
        node.stepLocked = mergeSkills(direct, await expand(node.stepCollections ?? []))
        // Check every allowed dynamic role now, before a graph can enter the approval queue.
        for (const id of [node.role, ...node.graph?.allowRoles ?? []])
          mergeSkills(plan.roles.find(r => r.id === id)?.locked, node.stepLocked)
      }
      return plan
    }
    return { roles, resolve }
  }
  async prepare(reference: string, generation: string) {
    this.check(generation)
    try {
      const plan = await this.resolver('project').resolve(compile(this.rows(), reference))
      this.check(generation)
      return plan
    } catch (error) { throw rejection(error) }
  }
  async process(raw: unknown) {
    try { return await this.apply(operation.parse(raw)) } catch (error) { throw rejection(error) }
  }
  private async apply({ kind, source, scope, generation, reference, samples, policy }: LibraryRequest, beforePublish?: () => void) {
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
    const resolver = this.resolver(scope)
    const plans: Compiled[] = []
    for (const target of targets) plans.push(await resolver.resolve(compile(pending, target)))
    if (policy) {
      if (kind !== 'simulate') throw new TemplateError('Run policy belongs only to simulations and launches')
      for (const plan of plans) prepareRound(plan,policy,this.workflowTools())
    }
    const warnings: string[] = []
    const standalone = additions.filter(v => !plans.some(plan => plan.sources.includes(v.resource.kind + ' ' + referenceOf(v))))
    for (const { resource } of standalone) if (resource.kind === 'Role') await resolver.roles([resource], warnings)
    if (kind === 'simulate' && !plans.length) throw new TemplateError('Simulation requires a workflow')
    this.check(generation)
    if (kind === 'publish') {
      beforePublish?.()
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
