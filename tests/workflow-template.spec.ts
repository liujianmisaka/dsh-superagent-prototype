import { afterEach, beforeEach, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSource } from '../src/client/workflow-draft.ts'
import { TemplateLibrary } from '../src/app/template-library.ts'
import { isSequential, makeStep, sequential } from '../src/workflow-steps.ts'
import { builtins, compile, expandGraph, parseResources, simulate } from '../src/workflow-template.ts'
import { SkillLibrary } from '../packages/dsh-skill-manager/src/library.ts'
import { provider } from '../packages/dsh-skill-manager/src/index.ts'
import type { LockedSkill } from '../packages/dsh-skill-manager/src/types.ts'

let db: DatabaseSync, lib: TemplateLibrary
beforeEach(() => {
  db = new DatabaseSync(':memory:')
  lib = new TemplateLibrary(db, db, '.', () => undefined)
})
afterEach(() => db.close())
const request = (source: string, kind = 'publish') => ({ source, kind, scope: 'project', generation: lib.generation() })
it('accepts only version 2 workflow resources in the form and publisher', async () => {
  const flow = { kind: 'Workflow', id: 'inspect', extends: 'analysis' }
  for (const apiVersion of [undefined, 1]) {
    const source = JSON.stringify({ ...flow, apiVersion })
    expect(readSource(source)).toEqual([])
    await expect(lib.process(request(source))).rejects.toThrow()
  }
  const source = JSON.stringify({ ...flow, apiVersion: 2 })
  expect(readSource(source)).toHaveLength(1)
  await lib.process(request(source))
})

const bundle = `apiVersion: 2
kind: Workflow
id: pipeline
roles: {auditor: builtin:reviewer@1}
steps:
  - {type: agent, id: design, role: architect, output: analysis.v1, fields: {risk: number, tested: boolean}, instructions: Design}
  - {type: agent, id: audit, role: auditor, input: {design: {from: design, contract: analysis.v1}}, output: review.v1, instructions: Audit design}
patches:
  - op: after
    target: design
    step: {type: approval, id: inspect}
`

it('routes typed data through inline fields and rejects invalid samples without publishing', async () => {
  const sample = { summary: 'Design', recommendations: [], data: { risk: 2, tested: true } }
  const action = request(bundle, 'simulate')
  const { simulations: [sim] } = await lib.process({ ...action, samples: { design: sample } })
  expect(sim!.batches).toEqual([['design'], ['inspect'], ['audit']])
  expect(sim!.steps[2]!.inputs.design).toEqual(sample)
  await expect(lib.process({ ...action, samples: { design: { ...sample, data: { risk: 'bad' } } } })).rejects.toThrow()
  await expect(lib.process(request(bundle.replace('contract: analysis.v1', 'contract: review.v1')))).rejects.toThrow(/mismatch/)
  expect(lib.generation()).toEqual(action.generation)
  const published = await lib.process(request(bundle))
  expect(published.resources).toHaveLength(1)
  await expect(lib.process(action)).rejects.toThrow(/changed/)
  const json = JSON.stringify(published.resources.map(v => v.resource))
  await lib.process(request(json))
  const pinned = await lib.prepare('project:pipeline@1', lib.generation())
  expect(pinned.sources).toContain('Workflow project:pipeline@1')
})

it('rejects malformed, cyclic, unknown and privilege-incompatible resources atomically', async () => {
  const original = lib.generation()
  const workflow = 'apiVersion: 2\nkind: Workflow\nid: x\n'
  for (const source of [
    workflow + 'id: dup', workflow + 'extends: x', workflow + 'extends: missing',
    workflow + 'extends: analysis\nroles: {architect: developer}',
    workflow + 'extends: standard-feature\npatches: [{op: disable, target: delivery}]',
    workflow + 'steps: [{type: approval, id: gate, dependsOn: [gate]}]',
    'apiVersion: 2\nkind: Module\nid: recursive\nsteps: [{type: module, id: child, uses: recursive}]',
    bundle.replace('output: review.v1', 'output: missing'),
    bundle.replace('role: architect', 'role: developer'),
    bundle.replace('kind: Workflow', 'kind: Workflow\nscript: unsafe'),
  ]) await expect(lib.process(request(source))).rejects.toThrow()
  expect(lib.generation()).toBe(original)
  expect(() => parseResources('a: &x [1]\nb: *x')).toThrow()
})

it('supports replacement, insertion, removal and inherited role overrides', async () => {
  const { plans } = await lib.process(request(`apiVersion: 2
kind: Workflow
id: restricted
extends: standard-feature
roles: {architect: reviewer}
patches:
  - {op: disable, target: review}
  - op: replace
    target: build
    step: {id: build, type: agent, role: developer, output: code.v1, writes: [src], instructions: Build}
  - op: before
    target: build
    step: {id: gate, type: approval}`))
  expect(plans[0]!.roles.find(r => r.id === 'architect')!.skills).toEqual(['review'])
  expect(simulate(plans[0]!).batches).toEqual([['spec'], ['gate'], ['build'], ['delivery']])
})

it('simulates fork/join, path collisions and blocking review without changing the source graph', () => {
  const plan = compile(builtins, 'standard-feature')
  const task = (id: string, path: string) => ({ id, role: 'developer', title: id, writes: [path],
    contract: 'code.v1', acceptance: ['Test'], dependsOn: [] })
  const build = { tasks: [task('a', 'src'), task('b', 'src/lib'), task('c', 'docs')] }
  const sim = simulate(plan, { build })
  expect(sim.batches).toEqual([['spec'], ['build'], ['build--a', 'build--c'], ['build--b'], ['review'], ['delivery']])
  expect(simulate(plan).pendingGraphs).toEqual(['build'])
  expect(() => simulate(plan, { build, review: { verdict: 'changes_requested', summary: 'fix', findings: [] } })).toThrow(/block/)
  expect(() => simulate(plan, { build: { tasks: [task('bad', '../private')] } })).toThrow()
  expect(() => simulate(plan, { build: { tasks: [task('bad--id', 'src')] } })).toThrow()
  expect(() => simulate(plan, { unknown: {} })).toThrow()
})

it('locks enabled managed skills to worker sessions across disablement and reports optional gaps', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-skill-'))
  const repo = join(root, 'repo')
  const dir = join(repo, '.agents/skills/audit')
  mkdirSync(dir, { recursive: true })
  const manager = new SkillLibrary(join(root, 'managed'), () => [], root)
  try {
    let locked: LockedSkill[] | undefined
    manager.registerWorkspace({ title: 'Test', path: repo, ownsSession: id => id === 'worker', lockedSkills: () => locked })
    const workspace = manager.spaces()[0]!.id
    lib = new TemplateLibrary(db, db, repo, () => manager)
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: audit\ndescription: Test\n---\nOriginal instructions')
    const token = (await manager.discover(workspace)).items[0]!.token
    const id = (await manager.change(manager.list().generation, { kind: 'adopt', token, global: false })).entries[0]!.id
    const set = (mode: 'on' | 'off') => manager.change(manager.list().generation, { kind: 'configure', workspace, id, mode, pin: null })
    const role = `apiVersion: 2
kind: Role
id: auditor
access: read
instructions: Inspect risks
managed: [{skill: audit, revision: 1}, {skill: missing, optional: true}]`
    await expect(lib.process(request(role))).rejects.toThrow(/disabled/)
    await set('on')
    await lib.process(request(role + '\n---\napiVersion: 2\nkind: Workflow\nid: inspect\nextends: analysis\nroles: {architect: auditor}'))
    const plan = await lib.prepare('project:inspect@1', lib.generation())
    locked = plan.roles[0]!.locked
    expect(locked).toMatchObject([{ id, revision: 1, workspace }])
    expect(plan.warnings).toHaveLength(1)
    const access = 'apiVersion: 2\nkind: Workflow\nid: bound\nsteps: [{id: scan, type: agent, role: architect, instructions: Scan, output: analysis.v1, skillNames: [audit], mcp: []}]'
    await lib.process(request(access))
    const bound = await lib.prepare('project:bound@1', lib.generation())
    expect(bound.nodes[0]).toMatchObject({ mcp: [], stepLocked: [{ id, revision: 1, workspace }] })
    await set('off')
    await expect(lib.prepare('project:bound@1', lib.generation())).rejects.toThrow(/disabled/)
    await expect(lib.prepare('project:inspect@1', lib.generation())).rejects.toThrow(/disabled/)
    const p = provider(manager, 'worker')
    const opts = { cwd: repo }
    const listed = await p.list(opts)
    const [item] = 'candidates' in listed ? listed.candidates : listed
    expect((await p.get(item!, opts))?.content).toContain('Original instructions')
    locked = []
    expect(await p.get(item!, opts)).toBeUndefined()
  } finally {
    manager.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('runs the documented YAML, JSON fixtures and derived release template', async () => {
  const guide = readFileSync(new URL('../docs/workflow-templates.md', import.meta.url), 'utf8')
  const [source, input, child] = [...guide.matchAll(/```(?:yaml|json)\r?\n([\s\S]*?)```/g)].map(m => m[1]!)
  await lib.process(request(source!))
  const { simulations: [sim] } = await lib.process({ ...request(child!, 'simulate'), samples: JSON.parse(input!) })
  expect(sim!.batches.at(-1)).toEqual(['delivery'])
  expect(sim!.steps.find(n => n.id === 'build--tests')!.inputs.assessment).toMatchObject({ data: { level: 'low' } })
})

it('validates collection scope, pin conflicts and availability for standalone resources and possible graph roles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'collection-check-'))
  const path = join(root, '.agents/skills/audit')
  mkdirSync(path, { recursive: true })
  const manager = new SkillLibrary(join(root, 'manager'), () => [], root)
  try {
    manager.registerWorkspace({ title: 'App', path: root })
    const workspace = manager.spaces()[0]!.id
    lib = new TemplateLibrary(db, db, root, () => manager)
    const adopt = async (body: string) => {
      writeFileSync(join(path, 'SKILL.md'), '---\nname: audit\ndescription: Tests\n---\n' + body)
      const token = (await manager.discover(workspace)).items[0]!.token
      return (await manager.change(manager.list().generation, { kind: 'adopt', token, global: true })).entries[0]!.id
    }
    const id = await adopt('First')
    await adopt('Second')
    for (const scope of ['', workspace]) await manager.change(manager.list().generation, { kind: 'save-collection', workspace: scope,
      name: 'checks', title: 'Checks', members: [{ id, revision: scope ? 1 : 2 }] })
    const role = `apiVersion: 2
kind: Role
id: coder
instructions: Write code
access: write
collections: [project:checks]`
    const mod = `apiVersion: 2
kind: Workflow
id: build-set
steps:
  - {id: split, type: task-graph, role: architect, allowRoles: [developer], writes: [src], instructions: Assign tasks, skillGroups: [global:checks]}`
    await expect(lib.process(request(role))).rejects.toThrow(/disabled/)
    await manager.change(manager.list().generation, { kind: 'configure', workspace, id, mode: 'on', pin: null })
    await expect(lib.process({ ...request(role), scope: 'global' })).rejects.toThrow(/scope/)
    await expect(lib.process(request(mod.replace('global:checks', 'project:missing')))).rejects.toThrow(/missing/)
    await expect(lib.process(request(mod.replace('global:checks', 'global:checks, global:checks')))).rejects.toThrow(/Duplicate/)
    const source = role + '\n---\n' + mod.replace('steps:', 'roles: {developer: coder}\nsteps:')
    await expect(lib.process(request(source))).rejects.toThrow(/Conflicting skill revisions/)
    const result = await lib.process(request(source.replace('global:checks', 'project:checks'), 'simulate'))
    expect(result.plans[0]!.nodes[0]!.stepLocked).toMatchObject([{ id, revision: 1 }])
    expect(result.plans[0]!.roles.find(r => r.id === 'developer')!.locked).toMatchObject([{ id, revision: 1 }])
    expect(result.simulations[0]!.pendingGraphs).toEqual(['split'])
    expect(() => parseResources(role.replace('project:checks', 'checks'))).toThrow()
    expect(() => parseResources(mod.replace('type: task-graph','type: approval'))).toThrow()
    for (const [scope, name] of [['', 'code-quality'], [workspace, 'api-review']] as const)
      await manager.change(manager.list().generation, { kind: 'save-collection', workspace: scope, name, title: name, members: [{ id }] })
    const guide = readFileSync(new URL('../docs/project-skills.md', import.meta.url), 'utf8')
    const example = guide.split('```yaml')[1]!.split('```')[0]!
    const report = await lib.process(request(example, 'simulate'))
    expect(report.simulations[0]!.steps[0]!.stepLocked).toMatchObject([{ id, revision: 2 }])
    expect(report.plans[0]!.roles[0]!.locked).toMatchObject([{ id, revision: 2 }])
  } finally { manager.close(); rmSync(root, { recursive: true, force: true }) }
})

it('stores a project-only default, rejects stale choices and resolves the latest published revision', async () => {
  const other = new DatabaseSync(':memory:')
  try {
    const alt = new TemplateLibrary(other, db, '.', () => undefined)
    const source = 'apiVersion: 2\nkind: Workflow\nid: local-flow\nextends: analysis'
    await lib.process(request(source))
    expect(lib.options().defaultReference).toBe('')
    lib.setDefault('project:local-flow@1', '', lib.generation())
    expect(alt.options().defaultReference).toBe('')
    expect(() => lib.setDefault('', '', lib.generation())).toThrow(/default changed/)
    const old = lib.generation()
    await lib.process(request(source))
    const latest = 'project:local-flow@2'
    expect(new TemplateLibrary(db,db,'.',()=>undefined).options().defaultReference).toBe(latest)
    expect(() => lib.setDefault('', latest, old)).toThrow(/changed/)
    expect(() => lib.setDefault('project:local-flow@1', latest, lib.generation())).toThrow(/published/)
    expect(lib.setDefault('', latest, lib.generation()).defaultReference).toBe('')
  } finally { other.close() }
})

it('compiles all defaults, passes the previous output across approvals and joins expanded tasks', () => {
  for (const ref of ['quick-fix','code-review','analysis','standard-feature','full-feature']) {
    const plan = compile(builtins,'builtin:'+ref+'@1')
    expect(simulate(plan).batches.length).toBeGreaterThan(0)
  }
  const plan = compile(builtins,'builtin:full-feature@1')
  expect(simulate(plan).approvals).toEqual(['consent','delivery'])
  const graph = plan.nodes.find(n=>n.id==='build')!
  expect(graph.input).toEqual({previous:'design'})
  expect(graph.dependsOn).toEqual(expect.arrayContaining(['consent','design']))
  graph.mcp = []
  const [child] = expandGraph(plan.nodes,graph,[{id:'part',title:'Implement',role:'developer',contract:'code.v1',
    writes:['src'],acceptance:['Test'],dependsOn:[]}])
  expect(child).toMatchObject({mcp:[], input:{previous:'design'}})
  expect(plan.nodes.find(n=>n.id==='test')!.dependsOn).toEqual(['build--part'])
  expect(plan.nodes.find(n=>n.id==='review')!.input).toEqual({previous:'test'})
})

it('leaves custom dependencies alone and retains explicit step tool grants', async () => {
  const a = makeStep('design','design',false), b = makeStep('review','review',false)
  const gated = sequential([makeStep('build','work',true),makeStep('approval','gate',true),b])
  expect(gated[2]!.dependsOn).toEqual(['gate','work'])
  expect(isSequential(gated)).toBe(true)
  expect(isSequential([a,b])).toBe(false)
  expect(isSequential(sequential([a,b]))).toBe(true)
  expect(isSequential([a,{...b,dependsOn:['design']}])).toBe(false)
  const apiVersion = 2
  const {plans} = await lib.process(request(JSON.stringify([
    {apiVersion,kind:'Workflow',id:'check',steps:[{...a,mcp:['demo/b']}]},
  ])))
  expect(plans[0]!.nodes[0]!.mcp).toEqual(['demo/b'])
  expect(plans[0]!.warnings.join(' ')).toContain('demo/b')
})

it('rejects step elevation, verification writes and missing test evidence', async () => {
  const verify = makeStep('verify','verify',true)
  const source = (patch:object)=>JSON.stringify({apiVersion:2,kind:'Workflow',id:'test',steps:[{...verify,...patch}]})
  for (const patch of [{role:'architect'}, {access:'read'}, {environment:'in-place'}, {writes:['*']}, {access:'write'},
    {access:'read',output:'code.v1',writes:['*']}])
    await expect(lib.process(request(source(patch),'validate'))).rejects.toThrow()
  const result = await lib.process(request(source({}),'simulate'))
  expect(result.plans[0]?.nodes[0]).toMatchObject({contract:'verify.v1',environment:'isolated',writes:[]})
  await expect(lib.process({...request(source({}),'simulate'),samples:{verify:{summary:'Done',checks:[],passed:true}}})).rejects.toThrow()
})
