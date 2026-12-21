import { Broker } from '../packages/dsh-mcp-manager/src/broker.ts'
import { Service } from '../packages/dsh-mcp-manager/src/catalog.ts'
import { defaults } from '../packages/dsh-mcp-manager/src/config.ts'
import type { ToolDefinition,ToolExecution } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { execFileSync } from 'node:child_process'
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { it, expect, afterEach, beforeEach, vi } from 'vitest'
import { Config, machineOf } from '../src/deployment.ts'
import { localBase, prepareLocalWorktree, readLocalPath } from '../src/infra/local-git.ts'
import { startRuntime } from './fixtures/host.ts'
import { gitEnv } from './fixtures/git.ts'

let root: string
let host: Awaited<ReturnType<typeof startRuntime>>
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim()
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), '本地 repo '))
  git(root, 'init', '-q')
  writeFileSync(join(root, 'one.txt'), 'original')
  git(root, 'add', '.')
  git(root, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base')
  host = await startRuntime(undefined, root)
}, 30000)
afterEach(async () => {
  await host?.stop()
  rmSync(root, { recursive: true, force: true })
})

it('starts without remote accounts and checks out the exact revision in a separate worktree', async () => {
  const { runtime, directory, ctx } = host
  expect(machineOf(Config({ stateDir: directory, localRepository: root })).localRepository).toBe(root)
  expect(runtime.setupProblem).toBeUndefined()
  expect(runtime.deployment.github).toBeUndefined()
  const commands = runtime.context({ kind: 'local', health: [] }).commands
  await expect(commands.api('issues')).rejects.toThrow('disabled')
  const base = await localBase(commands)
  writeFileSync(join(root, 'one.txt'), 'uncommitted')
  expect(await readLocalPath(commands, base, 'one.txt', false)).toBe('original')
  await expect(readLocalPath(commands, base, '../file', false)).rejects.toThrow()
  const target = { name: 'fix-test', directory: join(directory, 'work test') }
  const prepare = () => prepareLocalWorktree(ctx.subprocess, root, target, base, undefined, runtime.lifetime)
  await prepare()
  await prepare()
  expect(git(target.directory, 'branch', '--show-current')).toBe('agent/fix-test')
  expect(git(target.directory, 'rev-parse', 'HEAD')).toBe(base)
  expect(git(root, 'status', '--porcelain')).toContain('M one.txt')
  git(target.directory, 'switch', '-qc', 'foreign')
  await expect(prepare()).rejects.toThrow('does not belong')
}, 30000)

async function assigned(environment: string, title = 'Fix typo') {
  const { api, runtime, route, candidates } = host
  await api('POST', 'issues', { requestId: 'new', action: { kind: 'create', title, body: '' } })
  expect((await api('POST', 'issues/1', { requestId: 'run', action: { kind: 'send', environment, revision: 1, text: '' } })).status).toBe(200)
  await runtime.idle()
  const result = await route({ kind: 'accept', trigger_id: candidates()[0], title, worktree_name: 'example', acknowledgement: 'On it' })
  await runtime.idle()
  return runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
}

it('previews only plain source in this checkout and the referenced ticket workspace', async () => {
  const preview = (path: string, options = {}) => host.api('POST', 'source-preview', { path, ...options })
  const ticket = await assigned('isolated')
  const directory = ticket.execution!.directory
  const file = join(directory, '代码 test.ts')
  writeFileSync(file, 'let test = true')
  expect(await preview('one.txt')).toMatchObject({ status: 200, body: { path: 'one.txt', text: 'original', workspace: false } })
  expect(await preview(file.replaceAll('\\', '/'), { issue: 1 })).toMatchObject({ status: 200, body: { text: 'let test = true', workspace: true } })
  expect(await preview('./代码 test.ts', { ticket: ticket.id })).toMatchObject({ status: 200, body: { path: '代码 test.ts', workspace: true } })
  expect((await preview(file)).status).toBe(404)
  expect((await preview(file, { ticket: 'other' })).status).toBe(404)
  expect((await preview('one.txt', { root })).status).toBe(400)
  const outside = join(host.directory, 'outside.txt')
  writeFileSync(outside, 'private')
  symlinkSync(host.directory, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  linkSync(outside, join(root, 'hardlink.txt'))
  writeFileSync(join(root, 'credentials.json'), '{}')
  writeFileSync(join(root, '.env.ts'), 'secret')
  writeFileSync(join(root, 'binary.ts'), Buffer.from([0, 1]))
  writeFileSync(join(root, 'huge.md'), 'a'.repeat(512 * 1024 + 1))
  for (const path of [outside, '../one.txt', 'sub/../one.txt', '.git/config', 'escape/outside.txt', 'hardlink.txt',
    'credentials.json', '.env.ts', 'binary.ts', 'huge.md', '//server/share/file.ts', 'one.txt:stream.txt']) {
    expect(await preview(path), path).toEqual({ status: 404, body: { error: 'Source preview unavailable' } })
  }
}, 30000)

it('groups router and isolated worker by project while keeping tool cwd private', async () => {
  const ticket = await assigned('isolated', '分析现状')
  const worker = 'worker-' + ticket.id
  expect(host.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: host.runtime.masterId, workspaceId: root }))
  expect(host.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: worker, workspaceId: root }))
  expect(host.directories.get(worker)).toBe(ticket.execution!.directory)
  expect(host.directories.get(worker)).not.toBe(root)
}, 30000)

it('analyzes uncommitted files with read-only tools and no worktree or commit', async () => {
  writeFileSync(join(root, 'one.txt'), 'in progress')
  const ticket = await assigned('auto', '分析现状')
  const worker = 'worker-' + ticket.id
  expect(ticket.execution).toMatchObject({ mode: 'read-only', directory: root })
  const agent = host.agents.get(worker)! as unknown as { session: object; ctx: { tools: { guard(fn: (e: { name: string }) => unknown): void } } }
  const guard = vi.mocked(agent.ctx.tools.guard).mock.calls[0]![0]
  for (const name of ['write', 'edit', 'bash', 'pwsh', 'subagent']) expect(guard({ name })).toMatch(/Read-only/)
  expect(guard({ name: 'read' })).toBeUndefined()
  expect(host.ctx.permissionPresets.set).toHaveBeenCalledWith(agent.session, 'read-only')
  await host.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'No changes' })
  expect(git(root, 'status', '--porcelain')).toContain('M one.txt')
  expect(git(root, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
}, 30000)

it('pins in-place work to the checked-out branch and reports its commit', async () => {
  const ticket = await assigned('in-place')
  expect(ticket.execution).toMatchObject({ directory: root, mode: 'in-place', branch: git(root, 'branch', '--show-current') })
  writeFileSync(join(root, 'one.txt'), 'updated')
  const ready = () => host.runTool('worker-' + ticket.id, 'orchestrator_report', { state: 'ready', summary: 'Updated' })
  await expect(ready()).rejects.toThrow(/Commit/)
  git(root, 'commit', '-qam', 'update')
  await ready()
  expect((await host.api('GET', 'issues/1')).body.tickets).toMatchObject([{ deliveries: [{ head: git(root, 'rev-parse', 'HEAD') }] }])
  await host.runtime.idle()
  const previous = host.candidates().length
  const next = { kind: 'send', text: 'Review result', revision: 1, environment: 'read-only' }
  expect((await host.api('POST', 'issues/1', { requestId: 'review', action: next })).status).toBe(200)
  await host.runtime.idle()
  expect(host.candidates()).toHaveLength(previous + 1)
  expect(host.runtime.store.tickets.get(ticket.id)?.ended).toBeDefined()
}, 30000)

it('blocks in-place development on dirty checkouts before creating the worker', async () => {
  writeFileSync(join(root, 'mine.txt'), 'pending')
  const ticket = await assigned('in-place')
  expect(host.agents.has('worker-' + ticket.id)).toBe(false)
  expect(ticket.assignments.at(-1)?.report?.summary).toContain('clean checkout')
  expect(git(root, 'status', '--porcelain')).toContain('mine.txt')
}, 30000)

it('records drafts, dispatches once, sends acknowledgements and returns local commits through the panel', async () => {
  const { api, runtime, route, candidates, runTool } = host
  const mutate = (requestId: string, action: object) => api('POST', 'issues/1', { requestId, action })
  const create = { requestId: 'create', action: { kind: 'create', title: 'Fix typo', body: 'Edit one.txt' } }
  expect(await api('POST', 'issues', create)).toMatchObject({ status: 200, body: { id: 1 } })
  expect(await api('POST', 'issues', create)).toMatchObject({ status: 200, body: { id: 1 } })
  expect((await api('GET', 'issues?q=typo')).body.items).toHaveLength(1)
  expect((await mutate('note', { kind: 'comment', text: 'Private note' })).status).toBe(200)
  expect(runtime.store.threads.list()).toHaveLength(0)
  const send = { kind: 'send', revision: 1, text: '' }
  expect(await mutate('send', send)).toMatchObject({ status: 200 })
  expect(await mutate('send', send)).toMatchObject({ status: 200 })
  await runtime.idle()
  expect(candidates()).toHaveLength(1)
  const result = await route({ kind: 'accept', trigger_id: candidates()[0], title: 'Fix typo', worktree_name: 'fix-typo', acknowledgement: 'I will fix it.' })
  await runtime.idle()
  const id = (result.ticket as { ticket_id: string }).ticket_id
  const directory = runtime.store.tickets.get(id)!.execution!.directory
  expect(git(directory, 'branch', '--show-current')).toMatch(/^agent\/fix-typo-/)
  writeFileSync(join(directory, 'one.txt'), 'fixed')
  git(directory, 'commit', '-qam', 'fix typo')
  const summary = 'Fixed one.txt'
  await runTool('worker-' + id, 'orchestrator_report', { state: 'ready', summary })
  await runtime.idle()
  const detail = await api('GET', 'issues/1')
  expect(detail.body.tickets).toMatchObject([{ status: 'completed', deliveries: [{ head: git(directory, 'rev-parse', 'HEAD'), summary }] }])
  const diff = await api('GET', 'issues/1/diff/' + id + '/' + git(directory, 'rev-parse', 'HEAD'))
  expect(diff.body.text).toContain('+fixed')
  expect((await api('GET', 'issues/2/diff/' + id + '/' + git(directory, 'rev-parse', 'HEAD'))).status).toBe(409)
  expect(detail.body.messages).toMatchObject([{ kind: 'comment' }, { kind: 'send' }, { author: 'agent' }])
  expect(git(root, 'show', 'HEAD:one.txt')).toBe('original')
  expect((await mutate('close', { kind: 'close', revision: 1 })).status).toBe(200)
  expect((await mutate('stale', send)).status).toBe(409)
  expect((await mutate('closed', { ...send, revision: 2 })).status).toBe(409)
  expect((await mutate('open', { kind: 'reopen', revision: 2 })).status).toBe(200)
  expect((await mutate('edit', { kind: 'edit', revision: 3, title: 'Updated', body: 'Test' })).status).toBe(200)
  expect((await mutate('record', { kind: 'comment', text: 'No action' })).status).toBe(200)
  expect(runtime.store.tickets.get(id)?.ended).toBeDefined()
  const settings = runtime.store.settings()
  settings.policy.sources.local!.allowed = []
  runtime.store.saveSettings(settings)
  expect((await mutate('denied', { ...send, revision: 4 })).status).toBe(409)
}, 30000)

it('binds optional MCP to the actual project and read-only Worker, with live directory and ticket checks',async()=>{
  const broker = new Broker(':memory:')
  const service = new Service('native:test','test','')
  const read = 'mcp__test__read'
  const write = 'mcp__test__write'
  for (const name of [read,write]) service.native.set(name,{name} as ToolDefinition)
  service.policies.set('',{...defaults,enabled:true,mode:'shared',tools:{[read]:'read',[write]:'write'}})
  broker.save(service)
  host.ctx.provide('superagentMcp',broker)
  try {
    const ticket = await assigned('auto','分析现状')
    const worker = 'worker-'+ticket.id
    const agent = host.agents.get(worker)! as unknown as Agent
    const guard = vi.mocked(agent.ctx.tools.guard).mock.calls[0]![0]
    const check = (name:string)=>guard({name,agent} as ToolExecution)
    expect(broker.workspaces.get(host.runtime.masterId)?.root).toBe(root)
    expect(check(read)).toBeUndefined()
    expect(check(write)).toMatch(/MCP/)
    host.directories.set(worker,join(root,'foreign'))
    expect(check(read)).toBeTruthy()
    host.directories.set(worker,root)
    await host.runTool(worker, 'orchestrator_report',{state:'ready',summary:'No changes'})
    await host.runtime.idle()
    expect(check(read)).toBeTruthy()
  } finally { await broker.shutdown() }
},30000)
