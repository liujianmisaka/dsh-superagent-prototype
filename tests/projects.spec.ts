import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SkillLibrary } from '../packages/dsh-skill-manager/src/library.ts'
import * as subprocess from '../src/infra/commands.ts'
import { Config, machineOf } from '../src/deployment.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { gitEnv } from './fixtures/git.ts'
import { KV } from '../src/kv.ts'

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

it('detects a checkout’s GitHub repository without registering it or disclosing origin credentials', async () => {
  const detect = (path = repo) => host.api('POST', 'projects/detect', { path })
  expect((await detect(root)).status).toBe(400)
  expect((await detect()).body).toEqual({ repository: null })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, 'remote', ...args], { env: gitEnv() })
  git('add', 'origin', 'https://github.com/Team/Demo.git')
  expect((await detect()).body).toEqual({ repository: 'Team/Demo' })
  git('set-url', 'origin', 'git@github.com:Team/Demo.git')
  expect((await detect()).body).toEqual({ repository: 'Team/Demo' })
  git('set-url', 'origin', 'https://private-value@github.com/Team/Demo.git')
  const denied = await detect()
  expect(denied.status).toBe(400)
  expect(JSON.stringify(denied.body)).not.toContain('private-value')
  expect(host.projects!.view('default').items).toHaveLength(1)
}, 30000)

it('removes an idle project without losing its checkout or data, including across restarts', async () => {
  const id = String((await add()).body.id)
  await create('Keep this issue', id)
  const remove = (project: string, target = project) => host.api('POST', 'projects/remove', { id: target }, project)
  expect((await remove('default')).status).toBe(400)
  expect((await remove(id, 'default')).status).toBe(400)
  expect((await remove(id)).status).toBe(200)
  expect(host.projects!.runtime(id)).toBeUndefined()
  expect(existsSync(join(repo, '.git'))).toBe(true)
  expect(await add()).toMatchObject({ status: 200, body: { id } })
  expect((await host.api('GET', 'issues/1', undefined, id)).body.issue).toMatchObject({ title: 'Keep this issue' })
  expect((await remove(id)).status).toBe(200)
  await host.stop()
  host = await startRuntime(undefined, repo, state)
  expect(host.projects!.view('default').items).toHaveLength(1)
  expect((await host.api('POST', 'projects', { path: repo, name: 'Restored' })).body.id).toBe(id)
  expect((await host.api('GET', 'issues/1', undefined, id)).body.issue).toMatchObject({ title: 'Keep this issue' })
}, 60000)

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

it('moves an old project router once and keeps the event namespace and saved issues across restarts', async () => {
  const id = String((await add()).body.id)
  await create('Legacy issue', id)
  const previous = host.projects!.runtime(id)!
  previous.store.delete(KV.runtime.sourceNamespace)
  const legacy = previous.masterId
  await host.stop()
  host = await startRuntime(undefined, repo, state)
  const current = host.projects!.runtime(id)!
  expect(current.masterId).not.toBe(legacy)
  expect(current.store.get(KV.runtime.sourceNamespace)).toBe(legacy)
  expect(current.store.get(KV.runtime.masterId)).toBe(current.masterId)
  expect(host.controller.create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: repo, sessionId: current.masterId }))
  await host.stop()
  host = await startRuntime(undefined, repo, state)
  expect(host.projects!.runtime(id)!.masterId).toBe(current.masterId)
  expect((await host.api('GET', 'issues/1', undefined, id)).body.issue).toMatchObject({ title: 'Legacy issue' })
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
  const draft = { generation: initial.generation, scope: 'project', source }
  const { draftId, revision } = (await host.api('POST', 'workflows/drafts', draft)).body
  expect(revision).toBe(1)
  expect((await host.api('GET', 'workflows/drafts/' + draftId)).body.source).toBe(source)
  expect((await host.api('GET', 'workflows/drafts', undefined, other)).body).toEqual([])
  expect((await host.api('POST', 'workflows/drafts', { ...draft, draftId, revision })).body.revision).toBe(2)
  expect((await host.api('POST', 'workflows/drafts', { ...draft, draftId, revision })).status).toBe(409)
  expect((await get('default')).templates).toEqual(initial.templates)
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
  expect(await a('skill_read', { kind: 'bundled', id: 'review' })).toMatchObject({ text: expect.stringContaining('Review the actual diff') })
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

function githubFixture() {
  const issue = { number: 1, title: 'Remote work', body: 'Review source', updated_at: '2026-01-01T00:00:00Z',
    html_url: 'https://github.com/org/demo/issues/1', state: 'open' }
  const identity = { login: 'agent-one', id: 101 }
  const remote = { id: 42, full_name: 'org/demo', permissions: { push: true } }
  const calls: string[][] = []
  const original = subprocess.runCommand
  vi.spyOn(subprocess, 'runCommand').mockImplementation(async (program, args, environment, signal, cwd) => {
    if (program !== process.execPath) return original(program, args, environment, signal, cwd)
    const [api, path] = args
    if (api !== 'api' || !path || !environment.GH_CONFIG_DIR || environment.GH_TOKEN || environment.GITHUB_TOKEN) throw Error('Unexpected command')
    calls.push([environment.GH_CONFIG_DIR, ...args])
    if (path === 'user') return JSON.stringify(environment.GH_CONFIG_DIR === state ? { id: 102, login: 'second' } : identity)
    if (path === 'repos/org/demo') return JSON.stringify(remote)
    if (path.startsWith('repos/org/demo/notifications?')) return 'HTTP/2 200 OK\r\n\r\n[]'
    if (path.startsWith('repos/org/demo/issues?')) return JSON.stringify([issue, { ...issue, number: 2, pull_request: {} }])
    if (path === 'repos/org/demo/issues/1') return JSON.stringify(issue)
    if (path === 'repos/org/demo/issues/2') return JSON.stringify({ ...issue, number: 2, pull_request: {} })
    throw Error('Unexpected path ' + path)
  })
  return { issue, identity, remote, calls }
}
const register = (name = 'first', configDir = root) => host.api('POST', 'projects/accounts',
  { kind: 'add', name, cli: process.execPath, configDir })
const target = (id: unknown) => ({ accountId: String(id), repository: 'org/demo' })
const addRemote = (id: unknown) => host.api('POST', 'projects', { name: 'Remote', path: repo, github: target(id) })

it('isolates CLI identities and issue snapshots, rejects invalid bindings and preserves source histories across restarts', async () => {
  const { identity, remote, calls } = githubFixture()
  const account = await register()
  expect(account).toMatchObject({ status: 200, body: { login: 'agent-one' } })
  const { id } = account.body
  expect(await host.api('POST', 'projects/accounts', { kind: 'check', id }))
    .toMatchObject({ status: 200, body: { id, login: 'agent-one' } })
  expect((await register('duplicate')).status).toBe(400)
  expect((await register('other', state)).body.login).toBe('second')
  remote.permissions.push = false
  expect((await addRemote(id)).status).toBe(400)
  remote.permissions.push = true
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, 'remote', ...args], { env: gitEnv() })
  git('add', 'origin', 'https://github.com/org/other.git')
  expect((await addRemote(id)).status).toBe(400)
  git('set-url', 'origin', 'git@github.com:org/demo.git')
  const created = await addRemote(id)
  expect(created.status).toBe(200)
  const key = String(created.body.id)
  const api = (path: string) => host.api('GET', path, undefined, key)
  expect((await host.api('POST', 'projects/accounts', { kind: 'remove', id })).status).toBe(400)
  expect((await create('Local')).status).toBe(200)
  expect((await create('wrong', key)).status).toBe(409)
  expect((await api('issues')).body).toMatchObject({ items: [], sync: { refreshing: true } })
  await vi.waitFor(async () => expect((await api('issues')).body.items).toEqual([expect.objectContaining({ id: 1, title: 'Remote work' })]))
  expect((await api('issues/sync/status')).body).toMatchObject({ hasCache: true, stale: false, historyComplete: true })
  expect((await host.api('POST', 'issues/sync', { kind: 'refresh' }, key)).body.refreshing).toBe(true)
  expect((await host.api('POST', 'issues/1/sync', undefined, key)).body.refreshing).toBe(true)
  expect((await host.api('POST', 'issues/sync', { kind: 'refresh' })).status).toBe(404)
  await vi.waitFor(async () => expect((await api('issues/sync/status')).body.refreshing).toBe(false))
  expect((await api('issues/2')).status).toBe(409)
  expect((await api('issues/1')).body.issue).toMatchObject({ revision: 1, title: 'Remote work' })
  expect((await host.api('GET', 'issues/1')).body.issue).toMatchObject({ title: 'Local' })
  const catalog = (await api('state')).body.projects
  expect(JSON.stringify(catalog)).not.toContain('configDir')
  expect(catalog).toMatchObject({ items: [{ name: 'Default' }, { github: { accountId: id, repository: 'org/demo' } }] })
  expect(calls.some(([dir, , path]) => dir === root && path?.startsWith('repos/org/demo/notifications'))).toBe(true)
  const project = host.projects!.runtime(key)!
  expect(project.sources.instance('github')?.enabled).toBe(true)
  expect(host.runtime.sources.instance('github')).toBeUndefined()
  expect((await host.api('PUT', 'settings/source:github', { value: { enabled: true, config: { cli: 'wrong' } }, revision: 0 }, key)).status).toBe(400)
  remote.id++
  const binding = host.projects!.accounts.load(key)!
  await expect(host.projects!.accounts.run(binding, ['api', 'repos/org/demo/issues/1/comments', '--method', 'POST'],
    new AbortController().signal)).rejects.toThrow(/repository identity changed/)
  remote.id--
  identity.id++
  expect((await host.api('POST', 'projects/accounts', { kind: 'check', id })).status).toBe(400)
  expect((await host.api('POST', 'issues/1/workflow', { kind: 'launch', requestId: crypto.randomUUID(),
    issueRevision: 1, reference: 'builtin:analysis@1', generation: project.workflows!.library.generation() }, key)).body.error).toMatch(/login changed/)
  identity.id--
  expect((await host.api('PUT', 'projects/source', { github: null }, key)).body.restartRequired).toBe(true)
  expect(project.issues!.enabled()).toBe(false)
  expect(host.runtime.issues!.enabled()).toBe(true)
  await host.stop()
  host = await startRuntime(undefined, repo, state)
  githubFixture()
  expect((await api('issues')).body.items).toEqual([])
  await create('Separate local', key)
  const second = host.projects!.accounts.list().find(a => a.login === 'second')!
  expect((await host.api('PUT', 'projects/source', { github: target(second.id) }, key)).status).toBe(200)
  await host.stop()
  const after = githubFixture()
  host = await startRuntime(undefined, repo, state)
  expect((await api('issues/1')).body.issue).toMatchObject({ title: 'Remote work', revision: 1 })
  expect(after.calls.every(([dir]) => dir === state)).toBe(true)
  expect((await host.api('POST', 'projects/accounts', { kind: 'remove', id })).status).toBe(200)
}, 60000)

it('uses one scheduler for approved GitHub and local plans, revalidates remote state and requires human approval', async () => {
  const { issue } = githubFixture()
  const key = String((await addRemote((await register()).body.id)).body.id)
  const remote = host.projects!.runtime(key)!
  await create('Local')
  await host.api('PUT', 'projects/limit', { limit: 1 })
  const launch = (project: string, issueRevision = 1) => host.api('POST', 'issues/1/workflow', {
    kind: 'launch', reference: 'builtin:analysis@1', requestId: crypto.randomUUID(), issueRevision,
    generation: host.projects!.runtime(project)!.workflows!.library.generation(),
  }, project)
  const control = (project: string, kind: string) => {
    const run = host.projects!.runtime(project)!.workflows!.view(1).run!
    return host.api('POST', 'issues/1/workflow', { kind, revision: run.revision, runId: run.id }, project)
  }
  const status = () => host.runTool(remote.masterId, 'workflow_status', { issueId: 1 })
  expect(await status()).toMatchObject({ title: issue.title, runId: null })
  expect((await launch(key)).status).toBe(200)
  expect(await status()).toMatchObject({ state: 'approval', completed: 0 })
  expect((await host.api('PUT', 'projects/source', { github: null }, key)).status).toBe(400)
  expect((await host.api('POST', 'projects/remove', { id: key }, key)).status).toBe(400)
  issue.body = 'Changed after planning'
  expect((await control(key, 'confirm')).status).toBe(409)
  await control(key, 'cancel')
  expect((await launch(key)).status).toBe(409)
  expect((await launch(key, 2)).status).toBe(200)
  expect((await launch('default')).status).toBe(200)
  expect(host.projects!.view(key).running).toBe(0)
  await control('default', 'confirm')
  await host.runtime.idle()
  await control(key, 'confirm')
  await remote.idle()
  expect(host.projects!.view(key)).toMatchObject({ running: 1, queued: 1, items: [{ running: 1 }, { running: 0 }] })
  const complete = async (id: string) => {
    const runtime = host.projects!.runtime(id)!
    const ticket = runtime.workflows!.view(1).run!.nodes[0]!.attempts[0]!.ticket
    await vi.waitFor(() => expect(host.agents.has('worker-' + ticket)).toBe(true), { timeout: 10000 })
    await host.runTool('worker-' + ticket, 'orchestrator_report', { state: 'ready',
      summary: JSON.stringify({ summary: 'Reviewed', recommendations: [] }) })
    await runtime.idle()
  }
  await complete('default')
  await complete(key)
  expect(await status()).toMatchObject({ state: 'completed', completed: 1 })
  expect(host.projects!.view(key).running).toBe(0)
}, 60000)

it('binds read-only Jira to two checkouts, checks identity and JQL on every launch, and preserves local approvals', async () => {
  let login = 'test-user', status = 'Ready', description = 'Original', inScope = true, offline = false, failRead = 0
  const project = { id: '456', key: 'APP', name: 'Editor' }
  const row = () => ({ id: '789', key: 'APP-12', fields: {
    project, summary: 'Test Jira', description, updated: '2026-05-01T12:00:00.000+0000',
    status: { name: status, statusCategory: { key: 'new' } }, issuetype: { name: 'Task' },
  } })
  const paths: string[] = []
  const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname
    paths.push(path)
    if (offline) throw new Error('sensitive')
    if (init?.method === 'POST' && path === '/jira/rest/api/2/search') {
      const items = inScope ? [row()] : []
      return Response.json({ startAt: 0, total: items.length, issues: items })
    }
    if (init?.method !== 'GET') throw new Error('No Jira writes')
    if (path.endsWith('/myself')) return Response.json({ key: login, displayName: 'Tester' })
    if (path.endsWith('/project')) return Response.json([project])
    if (path.endsWith('/project/APP')) return Response.json(project)
    if (path.endsWith('/issue/789')) {
      if (failRead > 0 && --failRead === 0) return Response.json({}, { status: 503 })
      return Response.json(row())
    }
    return Response.json({}, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  try {
    const account = (body: object) => host.api('POST', 'projects/jira/accounts', body)
    const token = 'test-only-jira-secret'
    const addAccount = { kind: 'add', site: 'https://example.org/jira/', deployment: 'dc', name: 'Team', token }
    expect((await account({ ...addAccount, site: 'http://example.org' })).status).toBe(400)
    expect(paths).toEqual([])
    const added = await account(addAccount)
    expect(added).toMatchObject({ status: 200, body: { login: 'Tester' } })
    const id = String(added.body.id)
    expect((await account({ kind: 'check', id })).status).toBe(200)
    expect((await account({ kind: 'rotate', id, token })).status).toBe(200)
    expect((await host.api('POST', 'projects/jira/discover', { accountId: id, offset: 0 })).body).toEqual({ items: [project], more: false })
    const jira = { key: 'APP', accountId: id, jql: 'component = Editor', statuses: ['Ready'] }
    const bind = await host.api('POST', 'projects', { name: 'App', path: repo, jira })
    expect(bind.status).toBe(200)
    const first = String(bind.body.id)
    expect((await account({ kind: 'remove', id })).status).toBe(400)
    expect((await create('Keep local')).body.id).toBe(1)
    expect((await host.api('PUT', 'projects/source', { github: null, jira })).body.restartRequired).toBe(true)
    await host.stop()
    host = await startRuntime(undefined, repo, state)
    const catalog = (await host.api('GET', 'state')).body.projects
    expect(JSON.stringify(catalog)).not.toContain(token)
    expect(catalog).toMatchObject({ jiraAccounts: [{ login: 'Tester' }], items: [{ jira }, { jira }] })
    const runtime = host.projects!.runtime(first)!
    for (const project of ['default', first]) {
      const response = await host.api('GET', 'issues', undefined, project)
      expect(response.body.sync).toMatchObject({ refreshing: true })
      await vi.waitFor(() => expect(host.projects!.runtime(project)!.issues!.list('', '', 0).items)
        .toMatchObject([{ id: 1, jira: { key: 'APP-12' } }]), { timeout: 10000 })
    }
    expect(await host.runTool(runtime.masterId, 'workflow_status', { issueId: 1 })).toMatchObject({ jira: { externalId: '789' } })
    expect((await create('invalid', first)).status).toBe(409)
    const launch = () => host.api('POST', 'issues/1/workflow', { kind: 'launch', reference: 'builtin:analysis@1',
      requestId: crypto.randomUUID(), issueRevision: runtime.issues!.issue(1).revision, generation: runtime.workflows!.library.generation() }, first)
    const change = (kind: string) => {
      const run = runtime.workflows!.view(1).run!
      return host.api('POST', 'issues/1/workflow', { kind, revision: run.revision, runId: run.id }, first)
    }
    const send = () => host.api('POST', 'issues/1', { action: { kind: 'send', revision: 1, text: '' }, requestId: crypto.randomUUID() }, 'default')
    expect((await launch()).status).toBe(200)
    expect(runtime.workflows!.view(1).run!.state).toBe('approval')
    expect((await send()).body.error).toMatch(/another project/)
    description = 'Changed'
    expect((await change('confirm')).status).toBe(409)
    expect(runtime.store.tickets.open()).toHaveLength(0)
    offline = true
    expect((await change('pause')).status).toBe(200)
    expect((await change('cancel')).status).toBe(200)
    expect((await launch()).status).not.toBe(200)
    offline = false
    status = 'Not Ready'
    expect((await launch()).status).toBe(409)
    expect((await launch()).status).toBe(409)
    inScope = false
    expect((await launch()).status).not.toBe(200)
    expect(runtime.issues!.list('', '', 0).items).toHaveLength(0)
    status = 'Ready'; description = 'Original'; inScope = true
    expect((await launch()).status).toBe(409)
    expect((await launch()).status).toBe(200)
    failRead = 2 // The confirmation succeeds but the next batch cannot verify Jira.
    expect((await change('confirm')).status).toBe(200)
    await runtime.idle()
    expect(runtime.workflows!.view(1).run).toMatchObject({ paused: true, remoteHold: true })
    expect(runtime.store.tickets.open()).toHaveLength(0)
    expect((await change('resume')).status).toBe(200)
    await runtime.idle()
    const ticket = runtime.workflows!.view(1).run!.nodes[0]!.attempts[0]!.ticket
    await vi.waitFor(() => expect(host.agents.has('worker-' + ticket)).toBe(true), { timeout: 10000 })
    await host.runTool('worker-' + ticket, 'orchestrator_report', { state: 'ready',
      summary: JSON.stringify({ summary: 'Reviewed', recommendations: [] }) })
    await runtime.idle()
    expect(runtime.workflows!.view(1).run!.state).toBe('completed')
    expect((await send()).status).toBe(200)
    expect((await launch()).status).toBe(409)
    login = 'another-user'
    expect((await account({ kind: 'check', id })).status).toBe(400)
    expect(fetchMock.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === 'Bearer ' + token)).toBe(true)
    expect(paths.filter(p => p.endsWith('/issue/789')).length).toBeGreaterThan(5)
    expect(paths.every(path => /^\/jira\/rest\/api\/2\/(myself|project(\/APP)?|search|issue\/789)$/.test(path))).toBe(true)
  } finally { vi.unstubAllGlobals() }
}, 90000)

it('binds two GitLab checkouts, scopes main agent reads and rechecks before dispatch and approval', async () => {
  const site = 'https://git.example.org/gl', token = 'private-token-example'
  const project = { id: 42, path_with_namespace: 'group/sub/app' }
  const row = { id: 703, iid: 37, project_id: 42, title: 'Editor', description: 'Original', state: 'opened',
    updated_at: '2026-01-01T00:00:00Z', confidential: false, labels: ['ready'] }
  let user = 1, offline = false
  const fetchMock = vi.fn<typeof fetch>(async url => {
    if (offline) throw Error('offline')
    const path = decodeURIComponent(new URL(String(url)).pathname)
    if (path.endsWith('/user')) return Response.json({ id: user, username: 'bot' })
    if (path.endsWith('/projects')) return Response.json([project])
    if (path.endsWith('/projects/42') || path.endsWith('/projects/group/sub/app')) return Response.json(project)
    if (path.endsWith('/projects/42/issues/37')) return Response.json(row)
    if (path.endsWith('/projects/42/issues')) return Response.json([row])
    return Response.json({}, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  try {
    const account = (body: object) => host.api('POST','projects/gitlab/accounts',body)
    const result = await account({ kind: 'add', name: 'Team', site, token })
    expect(result.status).toBe(200)
    const id = String(result.body.id)
    expect((await account({ kind: 'check', id })).status).toBe(200)
    user = 2
    expect((await account({ kind: 'rotate', id, token: 'incorrect' })).status).toBe(400)
    user = 1
    expect((await account({ kind: 'rotate', id, token })).status).toBe(200)
    execFileSync('git', ['remote','add','origin','git@git.example.org:group/sub/app.git'], { cwd: repo, env: gitEnv() })
    expect((await host.api('POST','projects/gitlab/detect',{ path: repo })).body).toEqual({
      matches: [{ accountId: id, path: project.path_with_namespace }] })
    expect((await host.api('POST','projects/gitlab/discover',{ accountId: id, query: 'app', page: 1 })).body)
      .toEqual({ items: [{ id: 42, path: project.path_with_namespace }], more: false })
    const gitlab = { accountId: id, project: project.path_with_namespace, filters: { dispatchLabels: ['ready'] } }
    const added = await host.api('POST','projects',{ name: 'App', path: repo, gitlab })
    expect(added.status).toBe(200)
    const key = String(added.body.id)
    expect((await account({ kind: 'remove', id })).status).toBe(400)
    expect((await create('Keep local')).body.id).toBe(1)
    expect((await host.api('PUT','projects/source',{ gitlab: { ...gitlab, project: 42 } })).body.restartRequired).toBe(true)
    await host.stop()
    host = await startRuntime(undefined,repo,state)
    const catalog = (await host.api('GET','state')).body.projects
    expect(JSON.stringify(catalog)).not.toContain(token)
    expect(catalog).toMatchObject({ gitlabAccounts: [{ login: 'bot' }], items: [{ gitlab: { projectId: 42 } }, { gitlab: { projectId: 42 } }] })
    const runtime = host.projects!.runtime(key)!
    const issue = { issueId: 37 }
    const tool = (name: string, data: object) => host.runTool(runtime.masterId, name, data)
    expect(await tool('issue_read', issue)).toMatchObject({ issue: { title: 'Editor', external: { externalId: '703', key: '#37' } } })
    expect(await tool('issue_list', {})).toMatchObject({ provider: 'GitLab', capabilities: { edit: false }, items: [{ id: 37 }] })
    expect(await tool('issue_search', { query: 'label:ready' })).toMatchObject({ items: [{ id: 37 }] })
    expect((await create('invalid',key)).status).toBe(409)
    expect((await host.api('GET','issues/37',undefined,'default')).status).toBe(200)
    expect(await tool('workflow_run', { ...issue, issueRevision: 1, reference: 'builtin:analysis@1',
      generation: runtime.workflows!.library.generation() })).toMatchObject({ state: 'approval', dispatched: false })
    expect(await tool('issue_status', issue)).toMatchObject({ approvalRequired: true })
    expect(await tool('workflow_status', issue)).toMatchObject({ gitlab: { externalId: '703' } })
    const change = (kind: string) => {
      const run = runtime.workflows!.view(37).run!
      return host.api('POST','issues/37/workflow',{ kind, revision: run.revision, runId: run.id },key)
    }
    const send = () => host.api('POST','issues/37',{ requestId: crypto.randomUUID(),
      action: { kind: 'send', revision: host.projects!.runtime('default')!.issues!.issue(37).revision, text: '' } },'default')
    expect((await send()).body.error).toMatch(/another project/)
    row.description = 'Updated'
    expect((await change('confirm')).status).toBe(409)
    expect(runtime.store.tickets.open()).toHaveLength(0)
    offline = true
    expect((await change('cancel')).status).toBe(200)
    expect((await send()).status).not.toBe(200)
    offline = false
    const launch = () => tool('workflow_run', { ...issue, issueRevision: runtime.issues!.issue(37).revision,
      reference: 'builtin:analysis@1', generation: runtime.workflows!.library.generation() })
    expect(await launch()).toMatchObject({ state: 'approval', dispatched: false })
    expect((await change('confirm')).status).toBe(200)
    await runtime.idle()
    const ticket = runtime.workflows!.view(37).run!.nodes[0]!.attempts[0]!.ticket
    await vi.waitFor(() => expect(host.agents.has('worker-' + ticket)).toBe(true), { timeout: 10000 })
    await host.runTool('worker-' + ticket, 'orchestrator_report', { state: 'ready',
      summary: JSON.stringify({ summary: 'Reviewed', recommendations: [] }) })
    await runtime.idle()
    expect(runtime.workflows!.view(37).run!.state).toBe('completed')
    row.labels = []
    expect((await send()).status).toBe(409)
    expect((await send()).status).toBe(409)
    row.labels = ['ready']
    expect((await send()).status).toBe(409)
    expect((await send()).status).toBe(200)
    user = 2
    expect((await account({ kind: 'check', id })).status).toBe(400)
    for (const name of ['default',key])
      expect(host.projects!.runtime(name)!.issues!.list('','',0)).toMatchObject({ items: [], sync: { blocked: true } })
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url).startsWith(site + '/api/v4/')).toBe(true)
      expect(String(url)).not.toContain(token)
      expect(init?.method).toBe('GET')
    }
  } finally { vi.unstubAllGlobals() }
}, 90000)
