import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SkillLibrary } from '../packages/dsh-skill-manager/src/library.ts'
import { Config, machineOf } from '../src/deployment.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { gitEnv } from './fixtures/git.ts'

let host: Host
let repo: string, root: string, state: string
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'multi test '))
  repo = join(root, '本地 repo')
  state = join(root, 'state')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv() })
  git('init', '-q', repo)
  git('-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-qm', 'base')
  host = await startRuntime(undefined, repo, state)
}, 30000)
afterEach(async () => {
  await host?.stop()
  rmSync(root, { recursive: true, force: true })
})
const add = () => host.api('POST', 'projects', { name: 'App', path: repo })
const create = (title: string, id?: string) => host.api('POST', 'issues',
  { requestId: 'same', action: { kind: 'create', title, body: 'Draft' } }, id)

it('creates Default once, validates projects and keeps per-project issues, settings and limits across restarts', async () => {
  expect(machineOf(Config({ stateDir: state, multiProject: true })).multiProject).toBe(true)
  expect(() => machineOf(Config({ stateDir: state, multiProject: true, localRepository: repo }))).toThrow()
  expect(existsSync(join(state, 'Default', '.git'))).toBe(true)
  expect((await host.api('GET', 'state')).body.projects).toMatchObject({ limit: 3, current: 'default', items: [{ name: 'Default' }] })
  expect((await host.api('POST', 'projects', { path: repo, name: 'Bad', ref: 'unknown-ref' })).status).toBe(400)
  expect((await host.api('POST', 'projects', { path: '.', name: 'Bad' })).status).toBe(400)
  const [a, b] = await Promise.all([add(), add()])
  expect(a.status).toBe(200)
  expect(b.status).toBe(400)
  const id = String(a.body.id)
  expect((await host.api('POST', 'projects', { path: repo, name: 'Other' })).status).toBe(400)
  expect((await create('invalid', 'missing')).status).toBe(404)
  expect((await create('default issue')).body.id).toBe(1)
  expect((await create('second issue', id)).body.id).toBe(1)
  const configure = (project: string, maxWorkers: number, command: string) => {
    const { store } = host.projects!.runtime(project)!
    return host.api('PUT', 'settings/executor', { revision: store.blockRevision('executor'),
      value: { ...store.settings().executor, maxWorkers, blockedCommands: [command] } }, project)
  }
  const saved = await Promise.all([configure('default', 1, 'private-a'), configure(id, 4, 'private-b')])
  expect(saved.map(item => item.status)).toEqual([200, 200])
  expect((await host.api('POST', 'executor/pause', { paused: true }, id)).status).toBe(200)
  expect((await host.api('PUT', 'projects/limit', { limit: 0 })).status).toBe(400)
  expect((await host.api('PUT', 'projects/limit', { limit: 2 }, id)).status).toBe(200)
  await host.stop()
  host = await startRuntime(undefined, repo, state)
  expect((await host.api('GET', 'state')).body).toMatchObject({ paused: false, projects: { limit: 2, current: 'default' } })
  const second = (await host.api('GET', 'state', undefined, id)).body
  expect(second).toMatchObject({ paused: true, projects: { current: id } })
  expect(second.masterId).not.toBe(host.runtime.masterId)
  expect(host.runtime.store.settings().executor).toMatchObject({ maxWorkers: 1, blockedCommands: ['private-a'] })
  expect(host.projects!.runtime(id)!.store.settings().executor).toMatchObject({ maxWorkers: 4, blockedCommands: ['private-b'] })
  for (const name of ['private-a', 'private-b']) {
    expect(existsSync(join(state, 'worker-bin', process.platform === 'win32' ? name + '.ps1' : name))).toBe(true)
  }
  expect((await host.api('GET', 'issues/1')).body.issue).toMatchObject({ title: 'default issue' })
  expect((await host.api('GET', 'issues/1', undefined, id)).body.issue).toMatchObject({ title: 'second issue' })
}, 30000)

it('keeps other projects online when an existing repository is missing', async () => {
  const id = String((await add()).body.id)
  await create('recoverable', id)
  await host.stop()
  renameSync(repo, join(root, 'moved'))
  host = await startRuntime(undefined, repo, state)
  expect(host.projects!.view(id).items).toMatchObject([{ configured: true }, { configured: false }])
  expect((await create('working')).status).toBe(200)
  expect((await host.api('GET', 'issues/1', undefined, id)).body.issue).toMatchObject({ title: 'recoverable' })
  expect(existsSync(repo)).toBe(false)
}, 30000)

it('shares a hard worker limit across independent dispatch queues and drains the next project after a slot opens', async () => {
  const id = String((await add()).body.id)
  await host.api('PUT', 'projects/limit', { limit: 1 })
  const dispatch = async (project: string, number = 1) => {
    const runtime = host.projects!.runtime(project)!
    await host.api('POST', 'issues', { requestId: 'issue' + number, action: { kind: 'create', title: 'Work', body: 'Task' } }, project)
    await host.api('POST', 'issues/' + number, { requestId: 'dispatch' + number, action: { kind: 'send', revision: 1, text: '' } }, project)
    await runtime.idle()
    const trigger = host.relays(runtime.masterId).findLast(item => item.kind === 'candidate')!.trigger_id
    await host.runTool(runtime.masterId, 'orchestrator_route', { decisions: [
      { kind: 'accept', trigger_id: trigger, title: 'Fix typo', worktree_name: 'fix-typo', acknowledgement: 'Working' },
    ] })
    await runtime.idle()
    return runtime.store.tickets.open()[0]!
  }
  const first = await dispatch('default')
  await dispatch('default', 2)
  const second = await dispatch(id)
  expect(first.id).not.toBe(second.id)
  expect(host.projects!.view(id)).toMatchObject({ running: 1, queued: 2, items: [{ running: 1 }, { running: 0 }] })
  expect(host.agents.has('worker-' + second.id)).toBe(false)
  await host.runTool('worker-' + first.id, 'orchestrator_report', { state: 'failed', summary: 'Done' })
  const agent = host.agents.get('worker-' + first.id)!
  agent.status = 'idle'
  host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  await host.runtime.idle()
  await host.projects!.runtime(id)!.idle()
  // Even though Default enqueued its second launch first, App gets the next turn.
  expect(host.projects!.view(id)).toMatchObject({ running: 1, queued: 1, items: [{ running: 0 }, { running: 1 }] })
  await host.api('PUT', 'projects/limit', { limit: 2 })
  await host.runtime.idle()
  expect(host.projects!.view(id)).toMatchObject({ running: 2, queued: 0 })
  await host.api('PUT', 'projects/limit', { limit: 1 })
  expect(host.projects!.view(id)).toMatchObject({ running: 2, limit: 1 })
}, 30000)

it('shares global resources, isolates project overrides and simulates without creating issues or tickets', async () => {
  const other = String((await add()).body.id)
  const get = async (id: string) => (await host.api('GET', 'workflows', undefined, id)).body
  const initial = await get('default')
  const source = JSON.stringify({ kind: 'Workflow', apiVersion: 2, id: 'team', extends: 'builtin:analysis@1', parallelism: 4 })
  const publish = { kind: 'publish', generation: initial.generation, source, scope: 'global' }
  expect((await host.api('POST', 'workflows', publish)).status).toBe(200)
  expect((await host.api('POST', 'workflows', publish, other)).status).toBe(409)
  const shared = await get(other)
  expect(shared.templates).toContainEqual({ name: 'team', reference: 'global:team@1', scope: 'global' })
  const custom = { ...publish, generation: shared.generation, scope: 'project',
    source: 'apiVersion: 2\nkind: Workflow\nid: team\nextends: global:team@1\nparallelism: 1' }
  expect((await host.api('POST', 'workflows', custom, other)).status).toBe(200)
  const simulate = async (id: string) => host.api('POST', 'workflows', { kind: 'simulate', reference: 'team', source: '',
    scope: 'project', generation: (await get(id)).generation }, id)
  expect((await simulate('default')).body.plans).toMatchObject([{ parallelism: 4 }])
  expect((await simulate(other)).body.plans).toMatchObject([{ parallelism: 1 }])
  expect(host.projects!.runtime(other)!.store.threads.list()).toEqual([])
  expect((await host.api('GET', 'issues', undefined, other)).body.items).toEqual([])
}, 30000)

it('binds drafts and skill queries to the owning main agent and shares only published global templates', async () => {
  const id = String((await add()).body.id)
  const second = host.projects!.runtime(id)!
  const a = (name: string, args: object = {}) => host.runTool(host.runtime.masterId, name, args)
  const b = (name: string, args: object = {}) => host.runTool(second.masterId, name, args)
  expect(await a('skill_list')).toMatchObject({ connected: false, total: 9 })
  expect(await a('skill_read', { kind: 'stage', id: 'review' })).toMatchObject({ text: expect.stringContaining('Review the actual diff') })
  const manager = new SkillLibrary(join(root, 'catalog'), () => [], root)
  try {
    host.ctx.provide('skillManager', manager)
    await vi.waitFor(() => expect(manager.spaces()).toHaveLength(2))
    const workspace = manager.spaces().find(w => w.title === 'App')!.id
    const path = join(repo, '.agents/skills/team-test')
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'SKILL.md'), '---\nname: team-test\ndescription: Check tests\n---\nPrivate guidance')
    const token = (await manager.discover(workspace)).items[0]!.token
    const adopted = await manager.change(0, { kind: 'adopt', token, global: false })
    const skill = { id: adopted.entries[0]!.id, kind: 'managed' }
    await expect(b('skill_read', skill)).rejects.toThrow(/disabled/)
    await manager.change(adopted.generation, { kind: 'configure', id: skill.id, workspace, mode: 'on', pin: null })
    expect(await b('skill_list', { kind: 'managed' })).toMatchObject({ connected: true, total: 1, items: [{ name: 'team-test', enabled: true }] })
    const result = await b('skill_read', { ...skill, revision: 1 })
    expect(result.text).toContain('Private guidance')
    expect(JSON.stringify(result)).not.toContain('SKILL.md')
    expect(await a('skill_list', { kind: 'managed' })).toMatchObject({ total: 0 })
    await expect(a('skill_read', skill)).rejects.toThrow()
    await expect(a('skill_read', { ...skill, workspace })).rejects.toThrow()
    await expect(a('workflow_list', { project: id })).rejects.toThrow()
    const { generation } = await b('workflow_list')
    const source = JSON.stringify({ apiVersion: 2, kind: 'Workflow', id: 'shared', extends: 'analysis' })
    const draft = await b('workflow_save', { scope: 'global', source, generation })
    const publish = { draftId: draft.draftId, scope: 'global', revision: 1, generation }
    await expect(a('workflow_read', { draftId: draft.draftId })).rejects.toThrow(/Unknown draft/)
    await expect(a('workflow_publish', publish)).rejects.toThrow(/Unknown draft/)
    expect(await a('workflow_list', { query: 'shared' })).toMatchObject({ total: 0 })
    await b('workflow_publish', publish)
    expect(await a('workflow_list', { query: 'shared' })).toMatchObject({ items: [{ reference: 'global:shared@1' }] })
  } finally {
    await host.projects!.stop()
    manager.close()
  }
}, 60000)
