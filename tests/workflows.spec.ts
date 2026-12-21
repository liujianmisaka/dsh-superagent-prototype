import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { it, expect, afterEach, beforeEach, vi } from 'vitest'
import { defaultRoles, overlaps, planSchema, workflowAction, type Task } from '../src/workflow.ts'
import { SkillLibrary } from '../packages/dsh-skill-manager/src/library.ts'
import { KV } from '../src/kv.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { gitEnv } from './fixtures/git.ts'

let root: string, host: Host
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim()
function commit(directory: string, path: string) {
  writeFileSync(join(directory, path), path)
  git(directory, 'add', '.')
  git(directory, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', path)
}
const view = () => host.runtime.workflows!.view(1).run!
const ticket = (id: string) => view().nodes.find(n => n.id === id)!.attempts.at(-1)!.ticket
const directory = (id: string) => host.runtime.store.tickets.get(ticket(id))!.execution!.directory
const report = async (id: string, output: object, state = 'ready') => {
  await host.runTool('worker-' + ticket(id), 'orchestrator_report', { state, summary: JSON.stringify(output) })
  await host.runtime.idle()
}
const post = (body: object) => host.api('POST', 'issues/1/workflow', body)
async function change(body: object) {
  const result = await post(body)
  expect(result.body).toMatchObject({ ok: true })
  await host.runtime.idle()
}
const control = (kind: string, props = {}) => change({ kind, runId: view().id, revision: view().revision, ...props })
const start = (reference = 'builtin:standard-feature@1') => ({ kind:'launch', requestId:randomUUID(), reference,
  generation:host.runtime.workflows!.library.generation(), issueRevision:1 })
const code = (id: string, file: string): Task => ({ id, title:id, role:'developer', contract:'code.v1', writes:[file],
  dependsOn:[], acceptance:['Implement and test'] })
const review: Task = { id:'review', title:'Review', role:'reviewer', contract:'review.v1', writes:[], dependsOn:[], acceptance:['Check changes'] }
async function publish(tasks: Task[], parallelism=3) {
  const library = host.runtime.workflows!.library
  const source = JSON.stringify({apiVersion:2,kind:'Workflow',id:'project',parallelism,
    steps: tasks.map(({contract,acceptance,...task})=>({...task,instructions:acceptance.join("\n"),type:'agent',output:contract}))})
  await library.process({kind:'publish',generation:library.generation(),scope:'project',source})
  return start('project:project@1')
}
const output = { summary: 'implemented', checks: ['passed'] }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'workflow repo '))
  git(root, 'init', '-q')
  commit(root, 'base')
  host = await startRuntime(undefined, root)
  await host.api('POST', 'issues', { requestId: 'test', action: { kind: 'create', title: 'Feature', body: 'Add two files' } })
}, 30000)
afterEach(async () => {
  await host?.stop()
  rmSync(root, { recursive: true, force: true })
})

it('serializes competing dispatch modes and preserves comments and request retries', async () => {
  const send = (requestId: string, text = '') => host.api('POST', 'issues/1', { requestId, action: { kind: 'send', text, revision: 1 } })
  const request = { ...start(), instruction: 'only test' }
  await change(request)
  expect((await host.api('GET', 'issues')).body.items).toMatchObject([{ agent: 'approval' }])
  expect((await host.api('GET', 'workflow-runs?active=yes')).body.items).toMatchObject([{ issue: 1, state: 'approval' }])
  expect((await post({ ...request, instruction: 'different' })).status).toBe(409)
  expect((await send('conflict')).status).toBe(409)
  expect((await host.api('POST', 'issues/1', { requestId: 'comment', action: { kind: 'comment', text: 'local note' } })).status).toBe(200)
  expect(host.runtime.issues!.issue(1).body).toBe('Add two files')
  expect(host.runtime.issues!.detail(1).dispatch).toBe('workflow')
  await control('cancel')
  expect((await host.api('GET', 'workflow-runs?active=yes')).body.items).toEqual([])
  expect((await host.api('GET', 'issues')).body.items).toMatchObject([{ agent: 'cancelled' }])
  const attempts = await Promise.all([send('a'), send('b')])
  expect(attempts.map(r => r.status).sort()).toEqual([200, 409])
  const key = attempts[0]!.status === 200 ? 'a' : 'b'
  expect((await send(key)).status).toBe(200)
  expect(host.runtime.issues!.detail(1).dispatch).toBe('pending')
  expect((await post(start())).status).toBe(409)
  await host.runtime.idle()
  await host.route({ kind: 'accept', trigger_id: host.candidates()[0], title: 'Implement', worktree_name: 'task', acknowledgement: 'On it' })
  await host.runtime.idle()
  expect(host.runtime.issues!.detail(1).dispatch).toBe('direct')
  expect((await post(start())).status).toBe(409)
  expect((await send('empty')).status).toBe(409)
  expect((await send('follow', 'Check Windows')).status).toBe(200)
  expect((await send('duplicate', 'Check Windows')).status).toBe(409)
}, 30000)

it('validates graph, permissions, paths, uniqueness and conservative overlapping scopes', () => {
  const task = code('a', 'src')
  for (const invalid of [{ id: 'planner' }, { role: 'architect' }, { role: 'unknown' }, { dependsOn: ['a'] }, { dependsOn: ['b'] },
    { writes: ['../src'] }, { writes: ['C:/abc'] }, { writes: ['.GIT/config'] }, { writes: [] }, { contract: 'review.v1' }])
    expect(planSchema(defaultRoles).safeParse({ tasks: [{ ...task, ...invalid }] }).success).toBe(false)
  expect(workflowAction.safeParse({kind:'start',requestId:randomUUID(),auto:true,templateId:'feature',issueRevision:1,revision:0}).success).toBe(false)
  expect(workflowAction.safeParse({kind:'save',revision:0,template:{apiVersion:1}}).success).toBe(false)
  expect(planSchema(defaultRoles).safeParse({ tasks: [task, task] }).success).toBe(false)
  expect(overlaps(['src'], ['SRC/a'])).toBe(true)
  expect(overlaps(['src'], ['src2'])).toBe(false)
  expect(overlaps(['*'], ['src'])).toBe(true)
})

it('plans, fans out, integrates both commits for review and leaves the operator checkout untouched', async () => {
  const library = host.runtime.workflows!.library
  const source = JSON.stringify({apiVersion:2,kind:'Workflow',id:'plan',parallelism:3,steps:[
    {type:'task-graph',id:'plan',role:'architect',allowRoles:['developer','reviewer'],writes:['*'],instructions:'Propose tasks'}]})
  await library.process({kind:'publish',generation:library.generation(),scope:'project',source})
  const action = { ...start('project:plan@1'), instruction: 'Preserve the old file' }
  await change(action)
  await change(action)
  expect(view().state).toBe('approval')
  await control('confirm')
  expect(view().nodes).toMatchObject([{state:'running',id:'plan'}])
  expect(host.candidates()).toHaveLength(0)
  const planner = ticket('plan')
  expect(host.runtime.store.get(KV.workflows.binding(planner))?.input.instruction).toBe(action.instruction)
  await expect(report('plan', { tasks: [code('a', '../bad')] })).rejects.toThrow()
  expect(host.runtime.store.tickets.get(planner)?.ended).toBeUndefined()
  const tasks = [code('a', 'a.txt'), code('b', 'b.txt'), { ...review, dependsOn: ['a', 'b'] }]
  await report('plan', { tasks })
  expect(view().state).toBe('running')
  expect(view().nodes.map(n => n.state)).toEqual(['done', 'running', 'running', 'queued'])
  expect(host.runtime.store.get(KV.workflows.binding(ticket('plan--a')))?.input.instruction).toBe(action.instruction)
  expect(host.runtime.store.get(KV.workflows.binding(ticket('plan--a')))?.skills.map(s => s.id)).toEqual(['implementation', 'testing'])
  writeFileSync(join(root, 'base'), 'staged operator change')
  git(root, 'add', 'base')
  const index = git(root, 'write-tree')
  commit(directory('plan--a'), 'a.txt')
  commit(directory('plan--b'), 'b.txt')
  await expect(report('plan--a', { summary: 'missing checks' })).rejects.toThrow()
  await report('plan--a', output)
  expect(view().nodes.at(-1)?.state).toBe('queued')
  await report('plan--b', output)
  expect(view().nodes.at(-1)?.state).toBe('running')
  expect(git(directory('plan--review'), 'ls-files')).toBe('a.txt\nb.txt\nbase')
  const read = (name: string) => host.runTool('worker-' + ticket('plan--review'), 'orchestrator_read', { resource: 'ticket/' + ticket('plan--review') + '/' + name })
  expect(JSON.stringify(await read('workflow'))).toContain('implemented')
  expect(JSON.stringify(await read('changes'))).toContain('+a.txt')
  await report('plan--review', { summary: 'ok', verdict: 'approve', findings: [] })
  expect(view().state).toBe('completed')
  expect(git(root, 'rev-parse', 'HEAD')).toBe(view().base)
  expect(git(root, 'rev-parse', 'refs/superagent/runs/' + view().id + '/plan--b-1')).toBe(view().integrated)
  expect(git(root, 'write-tree')).toBe(index)
  expect(git(root, 'status', '--porcelain')).toBe('M  base')
}, 60000)

it('resumes a durable run, serializes overlaps, retains attempts and rejects stale controls', async () => {
  await change(await publish([code('a','src'),code('b','src/b')]))
  const stale = { runId: view().id, revision: view().revision, kind: 'cancel' }
  await control('confirm')
  expect(view().nodes.map(n => n.state)).toEqual(['running', 'queued'])
  expect((await post(stale)).status).toBe(409)
  const { runtime } = host
  await runtime.pump()
  expect(view().nodes[0]!.attempts).toHaveLength(1)
  await control('pause')
  commit(directory('a'), 'outside.txt')
  await report('a', output)
  expect(view().nodes[0]!.state).toBe('delivered')
  await control('resume')
  expect(view().nodes[0]!.error).toContain('Outside approved')
  expect(view().integrated).toBe(view().base)
  await control('retry', { node: 'a' })
  await control('cancel')
  expect(view().state).toBe('cancelled')
  expect(runtime.store.tickets.get(ticket('b'))?.ended).toBeDefined()
  await change(start())
  expect(runtime.workflows!.view(1).history).toHaveLength(2)
}, 60000)

it('reopens SQLite and recovers a pending delivery exactly once across a runtime restart', async () => {
  await change(await publish([code('first','file')]))
  await control('confirm')
  const original = ticket('first')
  await control('pause')
  commit(directory('first'), 'file')
  await report('first', output)
  const stateDir = host.directory
  await host.runtime.stop()
  vi.restoreAllMocks()
  host = await startRuntime(undefined, root, undefined, stateDir)
  await host.runtime.pump()
  expect(view()).toMatchObject({ paused: true, nodes: [{ state: 'delivered' }] })
  await control('resume')
  await host.runtime.pump()
  expect(view().state).toBe('completed')
  expect(view().nodes[0]!.attempts).toHaveLength(1)
  expect(ticket('first')).toBe(original)
  expect(git(root, 'show', view().integrated + ':file')).toBe('file')
}, 60000)

it('freezes project templates and role skills, gates dispatch and blocks rejected reviews', async () => {
  const { prompts, store } = host.runtime
  const tasks = [review, {...review,id:'other'}]
  const request = await publish(tasks,1)
  await change(request)
  const original = prompts.current().config
  prompts.save({...original,skills:{'workflow-review':'Unrelated team skill'}},0,'panel')
  await publish(tasks,4)
  store.saveSettings({ ...store.settings(), paused: true })
  await control('confirm')
  expect(view().nodes.map(n => n.state)).toEqual(['queued', 'queued'])
  store.saveSettings({ ...store.settings(), paused: false })
  await host.runtime.pump()
  await host.runtime.idle()
  expect(view().nodes.map(n => n.state)).toEqual(['running', 'queued'])
  const worker = 'worker-' + ticket('review')
  const { ctx } = host.agents.get(worker)! as unknown as { ctx: { skills: { register: (value: unknown) => void }
    systemPrompt: { section: (value: { text(context: object): string }) => void }
    tools: { guard: (guard: (execution: { name: string }) => string | undefined) => void } } }
  expect(ctx.skills.register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({name:'dsh-superagent-workflow-review',content:expect.stringContaining('Review the actual diff')}))
  const guard = vi.mocked(ctx.tools.guard).mock.calls[0]![0]
  expect(guard({ name: 'bash' })).toMatch(/Read-only/)
  expect(guard({ name: 'write' })).toMatch(/Read-only/)
  expect(guard({ name: 'orchestrator_report' })).toBeUndefined()
  expect(vi.mocked(ctx.systemPrompt.section).mock.calls[0]![0].text({})).toContain('ticket/' + ticket('review') + '/workflow')
  await report('review', { summary: 'changes needed', findings: ['missing tests'], verdict: 'changes_requested' })
  expect(view().nodes[0]).toMatchObject({ state: 'blocked', error: 'changes needed' })
  await report('other', { summary: 'bad' }, 'failed')
  await host.runtime.pump()
  expect(view().nodes[1]!.state).toBe('blocked')
  await control('retry', { node: 'other' })
  expect(view().nodes[1]!.attempts).toHaveLength(2)
  await control('cancel')
}, 60000)

it('serializes independent in-place tasks and pins each launch to the latest approved commit', async () => {
  await change({ ...await publish([code('a','a.txt'),code('b','b.txt')]), environment: 'in-place' })
  await control('confirm')
  expect(view().nodes.map(n => n.state)).toEqual(['running', 'queued'])
  commit(root, 'a.txt')
  await report('a', output)
  expect(view().nodes[1]?.attempts[0]).toMatchObject({ base: git(root, 'rev-parse', 'HEAD'), environment: 'in-place' })
  commit(root, 'b.txt')
  await report('b', output)
  expect(view().state).toBe('completed')
}, 30000)

it('requires approval for template-bound in-place work and rejects a read-only override of a code step', async () => {
  const library = host.runtime.workflows!.library
  const source = `apiVersion: 2
kind: Workflow
id: checkout
roles: {developer: builtin:developer@1}
steps:
  - {id: implement, type: agent, role: developer, environment: in-place, output: code.v1, writes: [new.txt], instructions: Create}
`
  const publish = (source: string) => library.process({ kind: 'publish', generation: library.generation(), scope: 'project', source })
  await expect(publish(source.replace('in-place', 'read-only'))).rejects.toThrow(/Read-only/)
  await publish(source)
  const request = { kind: 'launch', issueRevision: 1, reference: 'project:checkout@1', generation: library.generation(), requestId: randomUUID() }
  expect((await post({ ...request, environment: 'read-only' })).status).toBe(409)
  await change(request)
  expect(view().state).toBe('approval')
  expect(view().nodes[0]!.attempts).toHaveLength(0)
  await control('confirm')
  expect(directory('implement')).toBe(root)
  commit(root, 'new.txt')
  await report('implement', output)
  expect(view().state).toBe('completed')
  expect(view().integrated).toBe(git(root, 'rev-parse', 'HEAD'))
}, 30000)

it('runs static design, a validated restricted runtime DAG and a static review and gate with the original v2 definition', async () => {
  const library = host.runtime.workflows!.library
  const source = `apiVersion: 2
kind: Workflow
id: restricted
extends: builtin:standard-feature@1
patches:
  - op: replace
    target: build
    step:
      id: build
      type: task-graph
      role: architect
      allowRoles: [developer]
      maxTasks: 2
      writes: [a.txt, b.txt]
      input: {design: {from: spec, contract: analysis.v1}}
      instructions: Implement both files
`
  const publish = (source: string) => library.process({ kind: 'publish', generation: library.generation(), scope: 'project', source })
  await publish(source)
  const launch = { kind: 'launch', instruction: 'Keep both files separate', reference: 'project:restricted@1', generation: library.generation(), requestId: randomUUID(), issueRevision: 1 }
  await change(launch)
  expect(view().state).toBe('approval')
  expect(host.runtime.store.threads.list()).toHaveLength(0)
  await publish(source.replace('a.txt, b.txt', 'different'))
  await control('confirm')
  await report('spec', { summary: 'two files', recommendations: [] })
  const input = (id: string) => host.runtime.store.get(KV.workflows.binding(ticket(id)))!.input
  expect(input('build').instruction).toBe(launch.instruction)
  expect(input('build').inputs).toMatchObject({ design: { summary: 'two files' } })
  await expect(report('build', { tasks: [code('outside', 'other')] })).rejects.toThrow(/scope/)
  const tasks = [code('a', 'a.txt'), code('b', 'b.txt')]
  await report('build', { tasks })
  expect(view().state).toBe('running')
  expect((await post({ kind: 'approve', tasks: [code('outside', 'other')], runId: view().id, revision: view().revision })).status).toBe(400)
  expect(input('build--a').inputs).toMatchObject({ design: { summary: 'two files' } })
  commit(directory('build--a'), 'a.txt')
  commit(directory('build--b'), 'b.txt')
  await report('build--a', output)
  expect(view().nodes.find(n => n.id === 'review')!.state).toBe('queued')
  await report('build--b', output)
  expect(input('review').upstream.map(item => item.id)).toEqual(['build--a', 'build--b'])
  await report('review', { summary: 'ok', verdict: 'approve', findings: [] })
  expect(view().checkpoint).toBe('delivery')
  await control('confirm')
  expect(view().state).toBe('completed')
  expect(view().definition.sources).toContain('Workflow project:restricted@1')
}, 60000)

it('combines step and role skills once and freezes the guidance for dynamic workers', async () => {
  const { workflows, prompts, store } = host.runtime
  const library = workflows!.library
  const source = `apiVersion: 2
kind: Workflow
id: scoped
steps:
  - id: split
    type: task-graph
    role: architect
    allowRoles: [developer]
    writes: [src]
    instructions: Plan a small change
    skills: [review, documentation, testing]
  - {type: agent, id: independent, role: architect, instructions: Design, output: analysis.v1, dependsOn: [split]}`
  await library.process({ kind: 'publish', generation: library.generation(), scope: 'project', source })
  const launch = { kind: 'launch', reference: 'project:scoped@1', generation: library.generation(), requestId: randomUUID(), issueRevision: 1 }
  const original = prompts.current().config
  prompts.save({...original,skills:{'workflow-documentation':'Prepare release notes'}},0,'panel')
  expect((await post(launch)).status).toBe(409)
  await change({ ...launch, generation: library.generation() })
  prompts.save(original,1,'panel')
  await control('confirm')
  const planner = 'split'
  const tasks = [code('one', 'src/main.ts')]
  await report(planner, { tasks })
  const bound = store.get(KV.workflows.binding(ticket(planner + '--one')))!
  expect(bound.skills.map(s => s.id)).toEqual(['implementation', 'testing', 'review', 'documentation'])
  expect(bound.skills.find(s=>s.id==='documentation')).toMatchObject({name:'builtin-workflow-documentation'})
  expect(bound.skills.find(s=>s.id==='documentation')!.content).not.toBe('Prepare release notes')
  expect(view().nodes.find(n => n.id === 'independent')!.stepSkills).toEqual([])
}, 60000)

const main = async (name: string, args: object = {}) => {
  const result = await host.runTool(host.runtime.masterId, name, args)
  // SQLite rows have null prototypes. Normalize those while preserving undefined keys for the lossless JSON check.
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(structuredClone(result))
  return result
}
const draftSource = (parallelism: number) => `apiVersion: 2
kind: Workflow
id: ai-feature
extends: builtin:standard-feature@1
parallelism: ${parallelism}`

it('lets the main agent revise, validate and publish a durable working draft without dispatch', async () => {
  const { generation } = await main('workflow_list', { kind: 'Workflow' })
  const draft = await main('workflow_save', { scope: 'project', generation, source: draftSource(3) })
  expect(draft).toMatchObject({ revision: 1, published: false })
  const draftId = draft.draftId
  expect(await main('workflow_list', { query: 'ai-feature' })).toMatchObject({ total: 0 })
  const dir = host.directory
  await host.runtime.stop()
  vi.restoreAllMocks()
  host = await startRuntime(undefined, root, undefined, dir)
  expect(await main('workflow_list', { drafts: true })).toMatchObject({ items: [{ draftId, revision: 1 }] })
  const read = await main('workflow_read', { draftId, limit: 12 })
  expect(read.next_offset).toBe(12)
  expect(String(read.text) + (await main('workflow_read', { draftId, offset: 12 })).text).toBe(draftSource(3))
  const update = { scope: 'project', generation, source: draftSource(2), draftId, revision: 1 }
  const changed = await main('workflow_save', update)
  expect(changed.revision).toBe(2)
  await expect(main('workflow_save', update)).rejects.toThrow(/Draft/)
  const publish = { draftId, generation, scope: 'project', revision: 2 }
  await expect(main('workflow_publish', { ...publish, revision: 1 })).rejects.toThrow(/Draft/)
  await expect(main('workflow_publish', { ...publish, scope: 'global' })).rejects.toThrow(/scope/)
  expect(await main('workflow_validate', { draftId, revision: 2 })).toMatchObject({ valid: true, dispatched: false })
  await expect(main('workflow_validate', { source: draftSource(0) })).rejects.toThrow()
  await expect(main('workflow_validate', { reference: 'analysis', source: draftSource(2) })).rejects.toThrow()
  const sim = await main('workflow_simulate', { draftId, revision: 2, limit: 8000,
    samples: JSON.stringify({ build: { tasks: [code('a', 'a.txt')] } }) })
  expect(sim.text).toContain('build--a')
  expect(await main('workflow_status', { issueId: 1 })).toMatchObject({ runId: null })
  expect(host.runtime.store.threads.list()).toHaveLength(0)
  const published = await main('workflow_publish', publish)
  expect(published.resources).toMatchObject([{ reference: 'project:ai-feature@1' }])
  await expect(main('workflow_publish', publish)).rejects.toThrow(/changed/i)
  const resource = await main('workflow_read', { reference: 'project:ai-feature@1' })
  expect(JSON.parse(String(resource.text))).toMatchObject({ parallelism: 2 })
  const next = await main('workflow_save', { scope: 'project', generation: published.generation, source: draftSource(1) })
  await main('workflow_publish', { draftId: next.draftId, revision: 1, generation: next.generation, scope: 'project' })
  expect(await main('workflow_list', { kind: 'Workflow', query: 'ai-feature', history: true, limit: 1 }))
    .toMatchObject({ items: [{ reference: 'project:ai-feature@2' }], total: 2, next_offset: 1 })
  expect(await main('workflow_list', { kind: 'Workflow', query: 'ai-feature' })).toMatchObject({ total: 1 })
  expect(await main('workflow_read', { kind: 'Role', reference: 'developer' })).toMatchObject({ reference: 'builtin:developer@1' })
  expect(host.runtime.store.threads.list()).toHaveLength(0)
}, 60000)

it('allows only a pending launch, protects launch authorization and denies worker or spoofed tool calls', async () => {
  const { generation } = await main('workflow_list')
  const tools = host.tools.get(host.runtime.masterId)!
  const names = ['workflow_list', 'workflow_read', 'workflow_save', 'workflow_validate', 'workflow_simulate',
    'workflow_publish', 'workflow_run', 'workflow_control', 'workflow_status', 'issue_list', 'issue_read', 'issue_search', 'issue_status', 'skill_list', 'skill_read']
  expect(names.every(name => tools.has(name))).toBe(true)
  expect(tools.has('workflow_approve')).toBe(false)
  expect(await main('workflow_status')).toMatchObject({ items: [{ id: 1, revision: 1 }] })
  const args = { issueId: 1, issueRevision: 1, reference: 'builtin:standard-feature@1', generation }
  await expect(main('workflow_run', { ...args, kind: 'confirm' })).rejects.toThrow()
  await expect(main('workflow_run', { ...args, issueRevision: 2 })).rejects.toThrow(/changed/)
  const result = await main('workflow_run', args)
  expect(result).toMatchObject({ approvalRequired: true, dispatched: false, state: 'approval' })
  expect(await main('workflow_status', { issueId: 1 })).toMatchObject({ checkpoint: null, state: 'approval', completed: 0 })
  expect(host.runtime.store.threads.list()).toHaveLength(0)
  await expect(main('workflow_run', args)).rejects.toThrow()
  await control('confirm')
  const worker = 'worker-' + ticket('spec')
  for (const name of names) {
    await expect(host.runTool(worker, name, {})).rejects.toThrow(/not registered/)
    await expect(tools.get(name)!.execute({}, { signal: new AbortController().signal, agent: { id: worker } })).rejects.toThrow(/main agent/)
  }
  await report('spec', { summary: 'approved design', recommendations: [] })
  await report('build', { tasks: [code('file', 'a.txt')] })
  expect(await main('workflow_status', { issueId: 1, runId: result.runId }))
    .toMatchObject({ state: 'running', checkpoint: null, approvalRequired: false })
  expect((await main('workflow_status', { issueId: 1, node: 'spec' })).text).toContain('approved design')
  await expect(main('workflow_run', { ...args, tasks: [] })).rejects.toThrow()
  expect(view().nodes.find(n => n.id === 'build--file')?.state).toBe('running')
  await control('cancel')
  expect(await main('workflow_status', { issueId: 1 })).toMatchObject({ state: 'cancelled' })
}, 60000)

it('locks step and role collections before approval and propagates only to matching dynamic children', async () => {
  const manager = new SkillLibrary(join(root, 'catalog'), () => [], root)
  try {
    host.ctx.provide('skillManager', manager)
    await vi.waitFor(() => expect(manager.spaces()).toHaveLength(1))
    const workspace = manager.spaces()[0]!.id
    for (const name of ['base-skill', 'code-skill']) {
      const dir = join(root, '.agents/skills', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Test\n---\nReview this')
    }
    for (const { token } of (await manager.discover(workspace)).items) {
      const state = await manager.change(manager.list().generation, { kind: 'adopt', token, global: false })
      const id = state.entries.at(-1)!.id
      await manager.change(state.generation, { kind: 'configure', workspace, id, mode: 'on', pin: null })
    }
    const [base, extra] = manager.list().entries.sort((a, b) => a.name.localeCompare(b.name))
    const save = (name: string, members: { id: string }[]) => manager.change(manager.list().generation,
      { kind: 'save-collection', workspace, name, title: name, members })
    await save('common', [{ id: base!.id }])
    await save('coding', [{ id: base!.id }, { id: extra!.id }])
    expect(await main('skill_list', { kind: 'collection' })).toMatchObject({ total: 2 })
    const info = await main('skill_read', { kind: 'collection', id: 'project:common' })
    expect(JSON.parse(String(info.text))).toMatchObject([{ name: 'base-skill', enabled: true }])
    const source = `apiVersion: 2
kind: Role
id: coder
access: write
instructions: Implement the change
managed: [{skill: code-skill}]
collections: [project:coding]
---
apiVersion: 2
kind: Workflow
id: grouped
roles: {developer: coder}
steps:
  - {type: task-graph, id: split, role: architect, allowRoles: [developer], writes: [src], instructions: Plan work, skillGroups: [project:common]}
  - {type: agent, id: independent, role: architect, instructions: Design, output: analysis.v1, dependsOn: [split]}`
    const library = host.runtime.workflows!.library
    const { generation } = await library.process({ kind: 'publish', scope: 'project', generation: library.generation(), source })
    const refs = manager.panelView().references!
    expect(refs.find(r => r.template === 'project:grouped@1')?.collections.sort()).toEqual(['project:coding', 'project:common'])
    const launch = { kind: 'launch', reference: 'project:grouped@1', generation, requestId: randomUUID(), issueRevision: 1 }
    await save('common', [{ id: base!.id }])
    expect((await post(launch)).status).toBe(409)
    await change({ ...launch, generation: library.generation() })
    await save('common', [{ id: extra!.id }])
    await manager.change(manager.list().generation, { kind: 'delete-collection', workspace, name: 'coding' })
    await control('confirm')
    const planner = 'split'
    const bound = (id: string) => host.runtime.store.get(KV.workflows.binding(ticket(id)))!.locked!
    expect(bound(planner).map(s => s.name)).toEqual(['base-skill'])
    const tasks = [code('one', 'src/main.ts')]
    await report(planner, { tasks })
    expect(bound(planner + '--one').map(s => s.name).sort()).toEqual(['base-skill', 'code-skill'])
    expect(view().nodes.find(n => n.id === 'independent')!.stepLocked).toEqual([])
    await expect(library.prepare(launch.reference, library.generation())).rejects.toThrow(/coding/)
  } finally { await host.runtime.stop(); manager.close() }
}, 60000)

it('runs the full feature preset from the project default through design and final approvals', async () => {
  const generation = host.runtime.workflows!.library.generation()
  const reference = 'builtin:full-feature@1'
  const result = await host.api('PUT','workflows/default',{reference,expected:'',generation})
  expect(result.body).toMatchObject({defaultReference:reference})
  expect(host.runtime.workflows!.view(1).run).toBeUndefined()
  await change({kind:'launch',issueRevision:1,reference,generation,requestId:randomUUID()})
  expect(view().state).toBe('approval')
  expect(view().nodes.every(n=>!n.attempts.length)).toBe(true)
  await control('confirm')
  const input = (id:string)=>host.runtime.store.get(KV.workflows.binding(ticket(id)))!.input
  await report('analysis',{summary:'requirement',recommendations:[]})
  expect(input('design').inputs).toMatchObject({previous:{summary:'requirement'}})
  await report('design',{summary:'design notes',recommendations:[]})
  expect(view().checkpoint).toBe('consent')
  await control('confirm')
  expect(input('build').inputs).toMatchObject({previous:{summary:'design notes'}})
  const tasks = [code('impl','file.txt')]
  await report('build',{tasks})
  expect(view().checkpoint).toBeUndefined()
  expect(view().nodes.find(n=>n.id==='build--impl')?.state).toBe('running')
  commit(directory('build--impl'),'file.txt')
  await report('build--impl',output)
  expect(input('test').upstream).toMatchObject([{id:'build--impl',output}])
  commit(directory('test'),'tests.txt')
  await report('test',{...output,summary:'tested'})
  expect(input('review').inputs).toMatchObject({previous:{summary:'tested'}})
  await report('review',{summary:'Reviewed',verdict:'approve',findings:[]})
  expect(view().checkpoint).toBe('delivery')
  await control('confirm')
  expect(view().state).toBe('completed')
},60000)

it('runs verification in isolation, blocks failures and hands off results without commits', async () => {
  const {store,workflows} = host.runtime
  const library = workflows!.library
  const source = JSON.stringify({kind:'Workflow',id:'checks',apiVersion:2,steps:[
    {id:'verify',type:'agent',role:'developer',output:'verify.v1',instructions:'Run checks'},
    {id:'inspect',type:'agent',role:'developer',access:'read',skills:['review','testing'],output:'analysis.v1',
      input:{previous:{from:'verify',contract:'verify.v1'}},instructions:'Read results'},
  ]})
  await library.process({kind:'publish',scope:'project',generation:library.generation(),source})
  const launch = {kind:'launch',issueRevision:1,reference:'project:checks@1',generation:library.generation(),requestId:randomUUID()}
  expect((await post({...launch,environment:'read-only'})).status).toBe(409)
  await change(launch)
  expect(view().state).toBe('approval')
  await control('confirm')
  expect(directory('verify')).not.toBe(root)
  const guard = (id:string) => {
    const {ctx} = host.agents.get('worker-'+ticket(id))! as unknown as {ctx:{tools:{guard:(g:(e:{name:string})=>string|undefined)=>void}}}
    return vi.mocked(ctx.tools.guard).mock.calls[0]![0]
  }
  expect(guard('verify')({name:'edit'})).toBeTruthy()
  expect(guard('verify')({name:'pwsh'})).toBeUndefined()
  await report('verify',{summary:'Failed',checks:['node --test failed'],passed:false})
  expect(view().nodes.map(n=>n.state)).toEqual(['blocked','queued'])
  await control('retry',{node:'verify'})
  const result = {summary:'Passed',checks:['node --test passed'],passed:true}
  await report('verify',result)
  const inspect = store.get(KV.workflows.binding(ticket('inspect')))!
  expect(inspect.role.access).toBe('read')
  expect(inspect.skills.map(s=>s.id)).toEqual(['implementation','testing','review'])
  expect(guard('inspect')({name:'pwsh'})).toBeTruthy()
  expect(inspect.input.inputs).toMatchObject({previous:result})
  await report('inspect',{summary:'Reviewed',recommendations:[]})
  expect(view().state).toBe('completed')
  expect(view().integrated).toBe(git(root,'rev-parse','HEAD'))
},60000)

const repeat = { mode:'loop', strategy:'continuous', idleMinutes:1, goal:'', criteria:'', writes:[],
  dailyTokens:10000, dailyMinutes:10, dailyRounds:5, stallLimit:2 }
const analysis = {summary:'Inspected',recommendations:['Check evidence']}
const evaluation = {summary:'Verified',recommendations:[],data:{more:false,blocked:false,met:false,progress:true,evidence:'file:10',next:'Review'}}
const launchRounds = (policy = repeat) => change({...start('builtin:analysis@1'),policy})
it('sleeps without tickets, wakes on Git changes, reuses the launch grant and carries verified progress', async () => {
  await launchRounds()
  await control('confirm')
  const first = view().id, worker = ticket('spec')
  await report('spec',analysis)
  await report('round--evaluate',evaluation)
  expect(view().schedule?.wait).toBe('git')
  const time = vi.spyOn(Date,'now')
  try {
    time.mockReturnValue(view().schedule!.due! + 1)
    await host.runtime.workflows!.advance()
    expect(view().id).toBe(first)
    expect(ticket('spec')).toBe(worker)
    commit(root,'event')
    time.mockReturnValue(view().schedule!.due! + 1)
    await Promise.all([host.runtime.workflows!.advance(),host.runtime.workflows!.advance()])
    expect(view()).toMatchObject({state:'running',schedule:{round:2,rounds:2,root:first}})
    expect(host.runtime.workflows!.view(1).history).toHaveLength(2)
    expect(view().nodes[0]!.attempts).toHaveLength(1)
    expect(view().approved).toBe(host.runtime.workflows!.view(1,first).run!.approved)
    expect(ticket('spec')).not.toBe(worker)
    expect(host.runtime.store.get(KV.workflows.binding(ticket('spec')))!.input.round?.previous?.evidence).toBe('file:10')
  } finally { time.mockRestore() }
},30000)
it.each(['goal','loop-goal'])('plans and independently evaluates %s before ending',async mode=>{
  await launchRounds({...repeat,mode,goal:'Finish',criteria:'Check file:10'})
  await control('confirm')
  await report('round--plan',analysis)
  expect(host.runtime.store.get(KV.workflows.binding(ticket('spec')))!.input.round?.plan).toMatchObject(analysis)
  await report('spec',analysis)
  const approved = view().approved
  const first = ticket('round--plan')
  await report('round--evaluate',{...evaluation,data:{...evaluation.data,more:true}})
  await host.runtime.workflows!.advance()
  expect(view()).toMatchObject({state:'running',approved,schedule:{round:2,rounds:2}})
  expect(ticket('round--plan')).not.toBe(first)
  await host.runtime.idle()
  await report('round--plan',analysis)
  await report('spec',analysis)
  await report('round--evaluate',{...evaluation,data:{...evaluation.data,met:true}})
  expect(view()).toMatchObject({state:'completed',schedule:{progress:{met:true}}})
},30000)
it('pauses stalled work and only wakes a manually held loop once',async()=>{
  await launchRounds({...repeat,strategy:'manual',stallLimit:1})
  await control('confirm')
  await report('spec',analysis)
  await report('round--evaluate',{...evaluation,data:{...evaluation.data,progress:false}})
  expect(view()).toMatchObject({paused:true,schedule:{wait:'manual',reason:'stalled'}})
  await control('resume')
  const action = {kind:'wake',runId:view().id,revision:view().revision}
  await change(action)
  expect((await post(action)).status).toBe(409)
  expect(view()).toMatchObject({state:'running',schedule:{round:2,rounds:2},nodes:[{state:'running'},{state:'queued'}]})
},30000)
it('deduplicates usage, pauses on token exhaustion and rejects widened or in-place plans',async()=>{
  expect((await post({...start(),policy:repeat})).status).toBe(409)
  expect((await post({...start(),policy:{...repeat,writes:['*']},environment:'in-place'})).status).toBe(409)
  await launchRounds()
  await control('confirm')
  const id = view().id
  const w = host.runtime.workflows!
  w.usage(id,'a',5000)
  w.usage(id,'a',5000)
  expect(view().schedule?.tokens).toBe(5000)
  expect(w.usage(id,'b',5000)).toBe(false)
  expect(view()).toMatchObject({paused:true,schedule:{reason:'budget'}})
  expect((await post({kind:'resume',runId:id,revision:view().revision})).status).toBe(409)
},30000)

it('narrows writes in simulation and commits scoped files only from the current worker', async ()=>{
  const request = {...start('builtin:quick-fix@1'),policy:{...repeat,writes:['docs']}}
  const preview = await host.runtime.workflows!.library.process({kind:'simulate',source:'',scope:'project',
    reference:request.reference,policy:request.policy,generation:request.generation})
  expect(preview.simulations[0]!.steps[0]!.writes).toEqual(['docs'])
  await change(request)
  await control('confirm')
  const worker = 'worker-'+ticket('fix')
  const write = (file:string)=>host.runTool(worker,'orchestrator_write',{file,content:'one'})
  await expect(write('src/file')).rejects.toThrow()
  await expect(write('docs/../base')).rejects.toThrow()
  await write('docs/one.md')
  expect(git(directory('fix'),'show','HEAD:docs/one.md')).toBe('one')
  await report('fix',output)
  expect(view().nodes.find(n=>n.id==='review')?.state).toBe('running')
},30000)
it('keeps timer state across restart and rolls daily accounting over before automatic dispatch',async()=>{
  await launchRounds({...repeat,strategy:'timer',dailyRounds:1})
  await control('confirm')
  await report('spec',analysis)
  await report('round--evaluate',{...evaluation,data:{...evaluation.data,more:true}})
  const {id,schedule} = view()
  expect(schedule).toMatchObject({reason:'budget',wait:'timer',rounds:1})
  const stateDir = host.directory
  await host.runtime.stop()
  vi.restoreAllMocks()
  host = await startRuntime(undefined,root,undefined,stateDir)
  expect(view().id).toBe(id)
  const time = vi.spyOn(Date,'now').mockReturnValue(schedule!.due!+86400000)
  try {
    await control('resume')
    await host.runtime.workflows!.advance()
    expect(view()).toMatchObject({state:'running',schedule:{round:2,rounds:1,tokens:0}})
  } finally { time.mockRestore() }
},30000)

it('runs two Loop + Goal rounds with task graphs and no manual steps on a single authorization',async()=>{
  const library = host.runtime.workflows!.library
  const source = JSON.stringify({apiVersion:2,kind:'Workflow',id:'automatic',steps:[
    {type:'task-graph',id:'split',role:'architect',allowRoles:['reviewer'],writes:[],instructions:'Plan inspection'}]})
  await library.process({kind:'publish',scope:'project',generation:library.generation(),source})
  await change({...start('project:automatic@1'),policy:{...repeat,mode:'loop-goal',goal:'Review',criteria:'Evidence'}})
  await control('confirm')
  const approved = view().approved
  for (const round of [1,2]) {
    expect(view()).toMatchObject({state:'running',approved,schedule:{round}})
    await report('round--plan',analysis)
    await report('split',{tasks:[review]})
    expect(view().nodes.find(n=>n.id==='split--review')?.state).toBe('running')
    await report('split--review',{summary:'ok',verdict:'approve',findings:[]})
    await report('round--evaluate',{...evaluation,data:{...evaluation.data,more:round===1,met:round===2}})
    await host.runtime.workflows!.advance()
    await host.runtime.idle()
  }
  expect(view()).toMatchObject({state:'completed',schedule:{progress:{met:true}}})
},30000)

it('authorizes one loop and waits only at explicit manual acceptance on each round',async()=>{
  await change({...start(),policy:{...repeat,writes:['src'],dailyRounds:2}})
  await host.runtime.workflows!.advance()
  expect(view().state).toBe('approval')
  expect(view().approved).toBeUndefined()
  expect(view().nodes.every(n=>!n.attempts.length)).toBe(true)
  await control('confirm')
  const approved = view().approved
  expect(approved).toBeTruthy()
  for (const round of [1,2]) {
    expect(view()).toMatchObject({state:'running',approved,schedule:{round,rounds:round}})
    await report('spec',analysis)
    const tasks = [code('part','src/file.ts')]
    await expect(report('build',{tasks:[code('part','outside')]})).rejects.toThrow(/scope/)
    expect(view().nodes.some(n=>n.id==='build--part')).toBe(false)
    await report('build',{tasks})
    expect(view().checkpoint).toBeUndefined()
    expect(view().nodes.find(n=>n.id==='build--part')?.state).toBe('running')
    expect((await post({kind:'confirm',runId:view().id,revision:view().revision})).status).toBe(409)
    await host.runTool('worker-'+ticket('build--part'),'orchestrator_write',{file:'src/file.ts',content:'round '+round})
    await report('build--part',output)
    await report('review',{summary:'OK',verdict:'approve',findings:[]})
    expect(view()).toMatchObject({state:'approval',checkpoint:'delivery'})
    expect(view().nodes.find(n=>n.id==='round--evaluate')!.attempts).toHaveLength(0)
    await control('confirm')
    expect(view().schedule!.rounds).toBe(round)
    await report('round--evaluate',{...evaluation,data:{...evaluation.data,more:true}})
    await host.runtime.workflows!.advance()
    await host.runtime.idle()
  }
  expect(view()).toMatchObject({paused:true,schedule:{round:2,reason:'budget'}})
  expect(host.runtime.workflows!.view(1).history).toHaveLength(2)
},60000)

it('never extends a launch approval across an Issue or authority change',async()=>{
  await launchRounds({...repeat,strategy:'manual'})
  await control('confirm')
  await report('spec',analysis)
  await report('round--evaluate',evaluation)
  const {id,revision} = view()
  const {prompts,workflows} = host.runtime
  prompts.save({...prompts.current().config,skills:{'workflow-analysis':'New guidance'}},0,'panel')
  expect((await post({kind:'wake',runId:id,revision})).status).toBe(409)
  await workflows!.advance()
  expect(view()).toMatchObject({id,paused:true,schedule:{reason:'changed'}})
  expect(workflows!.view(1).history).toHaveLength(1)
},30000)
