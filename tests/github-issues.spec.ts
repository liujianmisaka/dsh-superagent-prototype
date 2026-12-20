import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { bindLocalStore, LocalIssues } from '../src/app/issues.ts'
import { GithubSyncScheduler } from '../src/app/github-sync.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import type { Deployment } from '../src/deployment.ts'
import { deferred, waitUntil } from './fixtures/async.ts'

const repository = 'org/cache'
const row = (number: number, title = 'Issue ' + number) => ({
  number, title, body: 'Body', state: 'open', updated_at: '2026-01-01T01:00:00Z',
  html_url: 'https://github.com/' + repository + '/issues/' + number,
})
let directory: string
let store: Store
let issues: LocalIssues
let scheduler: GithubSyncScheduler
let now: number
const send = vi.fn<(args: string[], signal: AbortSignal) => Promise<string>>()
const remote = () => issues.remote!
function open(account = 'account') {
  store = new Store(join(directory, 'store.sqlite'))
  bindLocalStore(store, directory)
  store.db.exec('CREATE TABLE IF NOT EXISTS workflow_run(issue INTEGER,active INTEGER,value TEXT)')
  const commands = new Commands(() => ({ repository }) as Deployment, {}, new AbortController().signal, send)
  issues = new LocalIssues(store, commands, {
    github: { repository, repoId: 123, account, scheduler }, engine: { receive: vi.fn() }, enabled: () => true, requestPass() {},
  })
}
function close() { remote().stop(); store.close() }
beforeEach(() => {
  now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  send.mockReset()
  scheduler = new GithubSyncScheduler()
  directory = mkdtempSync(join(tmpdir(), 'issue-sync-'))
  open()
})
afterEach(() => { close(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) })
const list = (q = '') => issues.browse(q, '', 0)
const done = () => waitUntil(() => !remote().status().refreshing)
async function seed(rows = [row(1)]) {
  send.mockResolvedValueOnce(JSON.stringify(rows))
  expect((await list()).sync?.refreshing).toBe(true)
  await done()
}

it('serves SQLite immediately on cold and warm polls, coalesces readers and retains snapshots across restart and offline retries', async () => {
  const first = deferred<string>()
  send.mockReturnValueOnce(first.promise)
  expect(await list()).toMatchObject({ items: [], sync: { refreshing: true } })
  await list()
  expect(send).toHaveBeenCalledTimes(1)
  first.resolve(JSON.stringify([row(1), { ...row(2), pull_request: {} }]))
  await done()
  const initial = await list()
  expect(initial.items.map(i => i.id)).toEqual([1])
  close(); open()
  expect(await list()).toEqual(initial)
  expect(send).toHaveBeenCalledTimes(1)
  now += 61000
  const slow = deferred<string>()
  send.mockReturnValueOnce(slow.promise)
  expect((await list()).items).toEqual(initial.items)
  await list()
  expect(send).toHaveBeenCalledTimes(2)
  slow.reject(new Error('private details'))
  await done()
  const offline = await list()
  expect(offline.sync).toMatchObject({ error: 'network', retryAt: now + 10000, generation: 1 })
  expect(JSON.stringify(offline)).not.toContain('private details')
  expect(offline.items).toEqual(initial.items)
  expect(send).toHaveBeenCalledTimes(2)
  send.mockResolvedValueOnce(JSON.stringify([row(1)]))
  remote().request({ kind: 'refresh' })
  await done()
  expect(remote().status().error).toBeUndefined()
  expect(issues.issue(1).revision).toBe(1)
})

it('keeps the old watermark on failed incremental pagination and overlaps timestamps on retry', async () => {
  await seed()
  now += 61000
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...row(i + 2), updated_at: '2026-01-02T02:00:00Z' }))
  send.mockResolvedValueOnce(JSON.stringify(rows)).mockRejectedValueOnce(Error('page two'))
  await list(); await done()
  const firstPath = send.mock.calls[1]![0][1]!
  expect(decodeURIComponent(firstPath)).toContain('since=2026-01-01T00:59:58Z')
  expect(send.mock.calls[2]![0][1]).toContain('page=2')
  expect(remote().status().error).toBe('network')
  send.mockResolvedValueOnce(JSON.stringify(rows)).mockResolvedValueOnce(JSON.stringify([{ ...row(1), state: 'closed' }]))
  remote().request({ kind: 'refresh' }); await done()
  expect(send.mock.calls[3]![0][1]).toBe(firstPath)
  expect(issues.issue(1)).toMatchObject({ revision: 2, state: 'closed' })
  expect(issues.issue(2).revision).toBe(1)
  send.mockResolvedValueOnce('[]')
  remote().request({ kind: 'refresh' }); await done()
  expect(decodeURIComponent(send.mock.calls.at(-1)![0][1]!)).toContain('since=2026-01-02T01:59:58Z')
})

it('resumes separate historical pagination, indexes title searches locally and rejects foreign search hits atomically', async () => {
  await seed(Array.from({ length: 100 }, (_, i) => row(i + 101)))
  expect(remote().status().historyComplete).toBe(false)
  const query = 'legacy'
  send.mockResolvedValueOnce(JSON.stringify({ items: [row(4, query), { ...row(6), html_url: 'https://github.com/other/r/issues/6' }] }))
  remote().request({ kind: 'search', query })
  await waitUntil(() => !remote().status().pendingSearch)
  expect((await list(query)).items).toEqual([])
  send.mockResolvedValueOnce(JSON.stringify({ items: [row(4, query)] }))
  remote().request({ kind: 'search', query })
  await waitUntil(() => !remote().status().pendingSearch)
  expect(decodeURIComponent(send.mock.calls.at(-1)![0][1]!)).toContain('repo:org/cache is:issue in:title "legacy"')
  expect((await list(query)).items.map(item => item.id)).toEqual([4])
  close(); open()
  now += 3000
  send.mockResolvedValueOnce(JSON.stringify([row(1)]))
  remote().request({ kind: 'history' })
  await waitUntil(() => remote().status().historyComplete)
  expect(send.mock.calls.at(-1)![0][1]).toMatch(/&page=2$/)
  expect((await list('#1')).items.map(v => v.id)).toEqual([1])
  expect((await list('1')).items.map(v => v.id)).toEqual([1])
  expect(send).toHaveBeenCalledTimes(4)
})

it('pins conditional reads to the exact endpoint and never reuses a validator for dispatch', async () => {
  send.mockResolvedValueOnce('HTTP/2 200 OK\r\nETag: "v1"\r\n\r\n' + JSON.stringify(row(5)))
  expect((await issues.read(5, 0)).issue.revision).toBe(1)
  now += 31000
  send.mockRejectedValueOnce(new CliError('Not Modified', 304))
  await remote().refresh(5)
  expect(send.mock.calls[1]![0]).toContain('If-None-Match: "v1"')
  expect(remote().status(5).lastSuccess).toBe(now)
  send.mockRejectedValueOnce(new CliError('offline'))
  await expect(issues.change(5, { requestId: 'a', action: { kind: 'send', text: '', revision: 1 } })).rejects.toThrow('offline')
  expect(send.mock.calls[2]![0]).toEqual(['api', 'repos/org/cache/issues/5'])
  expect(issues.dispatchState(5)).toBe('idle')
})

it('allows a forced check to overtake a slow read and ignores stale same-second replies and unmounted projects', async () => {
  await seed()
  const stale = deferred<string>()
  send.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(JSON.stringify(row(1, 'Current')))
  remote().request({ kind: 'refresh' })
  await remote().refresh(1, true)
  stale.resolve(JSON.stringify([row(1, 'Stale')]))
  await done()
  expect(issues.issue(1)).toMatchObject({ title: 'Current', revision: 2 })
  const late = deferred<string>()
  send.mockReturnValueOnce(late.promise)
  const request = remote().refresh(1, false, true)
  remote().suspend(true)
  late.resolve(JSON.stringify(row(1, 'After removal')))
  await expect(request).rejects.toThrow()
  expect((await list()).items).toEqual([])
  expect(issues.issue(1).title).toBe('Current')
})

it('backs off rate limits per account, locks snapshots on access loss and verifies a changed binding before reuse', async () => {
  await seed()
  send.mockRejectedValueOnce(new CliError('rate limit exceeded', 403))
  remote().request({ kind: 'refresh' }); await done()
  expect(remote().status().error).toBe('rate')
  expect(scheduler.retryAt('account')).toBeGreaterThan(now)
  expect(scheduler.retryAt('another')).toBe(0)
  remote().request({ kind: 'refresh' })
  expect(send).toHaveBeenCalledTimes(2)
  now += 61000
  send.mockRejectedValueOnce(new CliError('Forbidden', 403))
  await list(); await done()
  expect(await list()).toMatchObject({ items: [], sync: { blocked: true, error: 'access' } })
  close(); open('second')
  const check = deferred<string>()
  send.mockReturnValueOnce(check.promise)
  expect((await list()).items).toEqual([])
  check.resolve('[]')
  await done()
  expect((await list()).items[0]?.id).toBe(1)
})

it('bounds profile and account concurrency, prioritizes interactive work, cancels queued jobs and reserves validation capacity', async () => {
  const gate = deferred()
  const started: string[] = []
  const controller = new AbortController()
  const submit = (name: string, priority: number, signal = new AbortController().signal) =>
    scheduler.schedule(name[0]!, priority, signal, async () => { started.push(name); await gate.promise })
  const jobs = [submit('a1', 4), submit('a2', 4), submit('a3', 4), submit('b1', 3), submit('c1', 1), submit('a4', 0)]
  const cancelled = submit('d1', 1, controller.signal)
  expect(started).toEqual(['a1', 'a2', 'b1', 'a4'])
  controller.abort()
  await expect(cancelled).rejects.toThrow()
  gate.resolve()
  await Promise.all(jobs)
  expect(started).toEqual(['a1', 'a2', 'b1', 'a4', 'c1', 'a3'])
})

it('checks the same incremental URL conditionally and never carries its validator over to a changed checkpoint', async () => {
  await seed()
  send.mockResolvedValueOnce('HTTP/2 200 OK\r\nETag: "list"\r\n\r\n[]')
  remote().request({ kind: 'refresh' }); await done()
  send.mockRejectedValueOnce(new CliError('Not Modified', 304))
  remote().request({ kind: 'refresh' }); await done()
  expect(send.mock.calls.at(-1)![0]).toContain('If-None-Match: "list"')
  expect(remote().status()).toMatchObject({ generation: 1, stale: false, hasCache: true })
  send.mockResolvedValueOnce('HTTP/2 200 OK\r\nETag: "new"\r\n\r\n' +
    JSON.stringify([{ ...row(1, 'Updated'), updated_at: '2026-02-01T01:00:00Z' }]))
  remote().request({ kind: 'refresh' }); await done()
  send.mockResolvedValueOnce('[]')
  remote().request({ kind: 'refresh' }); await done()
  expect(send.mock.calls.at(-1)![0]).not.toContain('-H')
  expect(issues.issue(1)).toMatchObject({ title: 'Updated', revision: 2 })
})

it('loads older pages while visited, checks recently visited projects at lower frequency and stops idle polling', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    await seed(Array.from({ length: 100 }, (_, i) => row(i + 2)))
    send.mockResolvedValueOnce(JSON.stringify([row(1)])).mockResolvedValue('[]')
    const advance = async (ms: number) => { now += ms; await vi.advanceTimersByTimeAsync(3000) }
    await advance(3000)
    expect(remote().status().historyComplete).toBe(true)
    expect(send.mock.calls[1]![0][1]).toMatch(/&page=2$/)
    await advance(90000)
    expect(send).toHaveBeenCalledTimes(2)
    await advance(600000)
    expect(send).toHaveBeenCalledTimes(3)
    await advance(1800001)
    await advance(600000)
    expect(send).toHaveBeenCalledTimes(3)
  } finally { remote().stop(); vi.useRealTimers() }
})
