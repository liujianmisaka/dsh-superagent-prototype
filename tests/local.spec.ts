import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { it, expect, afterEach, beforeEach } from 'vitest'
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
