import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { LocalIssues, bindLocalStore } from '../src/app/issues.ts'
import { GitlabClient, gitlabSite, gitlabOrigin, type GitlabProject } from '../src/app/gitlab-client.ts'
import { IssueSyncScheduler } from '../src/app/github-sync.ts'
import { Commands } from '../src/infra/commands.ts'
import { waitUntil } from './fixtures/async.ts'

const site = 'https://team.example.org:8443/gl'
const project = { id: 42, path_with_namespace: 'group/sub/app' }
const binding: GitlabProject = { site, projectId: 42, path: project.path_with_namespace, accountId: 'a', userId: 8, login: 'bot',
  filters: { labels: [], exclude: ['ignore'], types: [], dispatchLabels: ['ready'], assignedToMe: true, confidential: false } }
const row = (iid = 37) => ({ id: 9000 + iid, iid, project_id: 42, title: 'Fix editor', description: 'Text',
  updated_at: '2026-01-01T04:00:00+04:00', state: 'opened', labels: ['ready','some bug'], confidential: false,
  milestone: { title: 'Release 1' }, assignees: [{ id: 8, username: 'bot' }] })
const fetchMock = vi.fn<typeof fetch>()
const respond = (value: unknown, status = 200, headers?: HeadersInit) => fetchMock.mockResolvedValueOnce(Response.json(value, { status, headers }))
const url = () => new URL(String(fetchMock.mock.calls.at(-1)![0]))
const client = (signal: AbortSignal) => new GitlabClient(site, 'dummy', signal)
let directory: string, db: Store, issues: LocalIssues, now: number
const open = (target = binding) => {
  issues?.remote?.stop()
  const commands = new Commands(() => { throw new Error('Unexpected GitHub access') }, {}, new AbortController().signal)
  issues = new LocalIssues(db, commands, { gitlab: { binding: target, accounts: { client: async (_, signal) => client(signal) },
    busy: () => false, scheduler: new IssueSyncScheduler() }, engine: { receive: vi.fn() }, enabled: () => true, requestPass() {} })
}
const remote = () => issues.remote!
const done = () => waitUntil(() => !remote().status().refreshing)
const list = (query = '') => issues.list(query, '', 0)
async function seed(headers?: HeadersInit) {
  respond(project)
  respond([row(), { ...row(38), confidential: true }, { ...row(39), labels: ['ignore'] }], 200, headers)
  expect(await issues.browse('', '', 0)).toMatchObject({ items: [], sync: { refreshing: true } })
  await done()
}
beforeEach(() => {
  now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.stubGlobal('fetch', fetchMock.mockReset())
  directory = mkdtempSync(join(tmpdir(), 'gitlab-test-'))
  db = new Store(join(directory, 'store.sqlite'))
  bindLocalStore(db, process.cwd())
  db.db.exec('CREATE TABLE workflow_run(issue INTEGER,active INTEGER,value TEXT)')
  open()
})
afterEach(() => { issues?.remote?.stop(); db?.close(); rmSync(directory, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllGlobals() })


it('detects nested namespaces only for the configured server and base path', () => {
  expect(gitlabSite(site + '/')).toBe(site)
  for (const bad of ['http://example.org','https://token@example.org','https://example.org/?token=x',site+'/api/v4'])
    expect(() => gitlabSite(bad)).toThrow()
  for (const origin of [site + '/group/sub/app.git','git@team.example.org:group/sub/app.git','ssh://git@team.example.org:22/group/sub/app.git'])
    expect(gitlabOrigin(origin, site)).toBe(binding.path)
  expect(gitlabOrigin('https://team.example.org:8443/group/sub/app.git', site)).toBeUndefined()
  expect(gitlabOrigin('git@team.example.org.other:group/sub/app.git', site)).toBeUndefined()
})
it('resumes safe cursor history, filters locally and refreshes incrementally across restarts', async () => {
  await seed({ Link: '<https://other.invalid/?cursor=AA%3D&private_token=bad>; rel="next"' })
  expect(list().items).toMatchObject([{ id: 37, revision: 1, gitlab: { externalId: '9037', key: '#37', dispatchable: true },
    external: { instance: site, projectId: '42', provider: 'gitlab' } }])
  expect(db.db.prepare('SELECT id FROM local_issue').all()).toHaveLength(1)
  expect(url().searchParams.get('confidential')).toBe('false')
  for (const q of ['#37', 'group/sub/app#37', site+'/group/sub/app/-/issues/37#note_1','label:"some bug" assignee:me milestone:"Release 1" state:opened editor','Text'])
    expect(list(q).items).toHaveLength(1)
  for (const q of ['assignee:other','state:closed','label:unready']) expect(list(q).items).toHaveLength(0)
  open()
  expect(list().sync!.historyComplete).toBe(false)
  now += 3000
  respond(project); respond([row(36)])
  remote().request({ kind: 'history' })
  await waitUntil(() => remote().status().historyComplete)
  expect(url().searchParams.get('cursor')).toBe('AA=')
  expect(url().searchParams.has('private_token')).toBe(false)
  expect(list().items).toHaveLength(2)
  now += 61000
  respond(project); respond([{ ...row(), state: 'closed' }])
  remote().request({ kind: 'refresh' }); await done()
  expect(url().searchParams.has('updated_after')).toBe(true)
  expect(list('#37').items[0]).toMatchObject({ revision: 2, gitlab: { dispatchable: false } })
  for (const [url, init] of fetchMock.mock.calls) {
    expect(String(url)).toMatch(/^https:\/\/team\.example\.org:8443\/gl\/api\/v4\/projects\/42/)
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', headers: { 'PRIVATE-TOKEN': 'dummy' } })
  }
})
it('falls back to offset pagination and rejects foreign or mismatched data', async () => {
  const api = client(new AbortController().signal)
  respond({},400); respond([row()],200,{ 'x-next-page': '2' })
  expect((await api.page(binding)).next).toBe('page=2')
  expect(url().searchParams.has('pagination')).toBe(false)
  respond([{ ...row(), project_id: 99 }])
  await expect(api.page(binding,'page=2')).rejects.toThrow(/outside/)
  expect(url().searchParams.get('page')).toBe('2')
  for (const changed of [{ confidential: true }, { project_id: 99 }, { iid: 21 }, { moved_to_id: 42 }, { labels: ['ignore'] }]) {
    respond({ ...row(), ...changed })
    await expect(api.detail(binding,37)).rejects.toThrow(/outside/)
  }
  respond({ ...row(), confidential: true })
  expect((await api.detail({ ...binding, filters: { ...binding.filters, confidential: true } },37)).confidential).toBe(true)
})
it('blocks stale dispatch and hides snapshots after visibility changes or token loss', async () => {
  await seed()
  const check = () => remote().refresh(37,true)
  respond(project); respond({ ...row(), labels: [] })
  await check()
  expect(remote().dispatchable(37)).toBe(false)
  respond({ ...project, archived: true }); respond(row())
  await check()
  expect(remote().dispatchable(37)).toBe(false)
  respond(project); respond({ ...row(), id: 999 })
  await expect(check()).rejects.toThrow(/identity/)
  expect(list().items).toEqual([])
  respond(project); respond(row())
  await check()
  fetchMock.mockRejectedValueOnce(Error('private token'))
  await expect(check()).rejects.toThrow(/Cannot reach/)
  expect(list().items).toHaveLength(1)
  respond({ message: 'private token' },403)
  await expect(check()).rejects.toThrow(/permissions/)
  expect(list()).toMatchObject({ items: [], sync: { blocked: true } })
  respond(project); respond([row()])
  remote().request({ kind: 'refresh' }); await done()
  expect(list().items).toHaveLength(1)
  open({ ...binding, filters: { ...binding.filters, milestone: 'Next' } })
  expect(list().items).toHaveLength(0)
})
it('honors the server cooldown even on a manual refresh', async () => {
  respond({},429,{ 'retry-after': '180' })
  await issues.browse('', '', 0); await done()
  expect(list().sync).toMatchObject({ error: 'rate', retryAt: now + 180000 })
  remote().request({ kind: 'refresh' }); await done()
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('drops a cached issue on label loss and never persists unrelated incremental data', async () => {
  open({ ...binding, filters: { ...binding.filters, labels: ['ready'] } })
  await seed()
  expect(url().searchParams.get('labels')).toBe('ready')
  expect(list().items).toHaveLength(1)
  now += 65000
  respond(project); respond([{ ...row(), labels: [] }, { ...row(50), labels: ['unrelated'], description: 'outside' }])
  remote().request({ kind: 'refresh' }); await done()
  expect(url().searchParams.has('labels')).toBe(false)
  expect(url().searchParams.get('confidential')).toBe('false')
  expect(list().items).toHaveLength(0)
  expect(db.db.prepare('SELECT id FROM local_issue').all()).toEqual([{ id: 37 }])
})

it('uses GitLab.com project paths as a single encoded segment and checks the returned identity', async () => {
  const api = new GitlabClient('https://gitlab.com', 'dummy', new AbortController().signal)
  respond(project)
  expect((await api.project(binding.path)).id).toBe(42)
  expect(url().href).toBe('https://gitlab.com/api/v4/projects/group%2Fsub%2Fapp')
  respond({ ...project, id: 47 })
  await expect(api.project(42)).rejects.toThrow(/different project/)
  respond({ ...project, issues_enabled: false })
  await expect(api.project(42)).rejects.toThrow(/disabled/)
  respond({ id: 8, username: 'bot', state: 'blocked' })
  await expect(api.identity(8)).rejects.toThrow(/inactive/)
})
