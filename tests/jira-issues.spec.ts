import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { LocalIssues, bindLocalStore } from '../src/app/issues.ts'
import { JiraClient, scopeJql, tenant, type JiraProject } from '../src/app/jira-client.ts'
import { IssueSyncScheduler } from '../src/app/github-sync.ts'
import { Commands } from '../src/infra/commands.ts'
import { waitUntil } from './fixtures/async.ts'

const site = 'https://team.atlassian.net'
const project = { id: '20', key: 'ME', name: 'Editor' }
const binding: JiraProject = { site, accountId: 'account', projectId: project.id, projectName: project.name,
  key: 'ME', statuses: [], jql: 'component = "Main" OR labels = ready' }
const row = (id = 456, key = 'ME-4') => ({ id: String(id), key, fields: {
  summary: 'Editor task', project, updated: '2026-01-01T03:00:00+0300', status: { name: 'Working', statusCategory: { key: 'indeterminate' } },
  issuetype: { name: 'Task' }, labels: ['ready'], priority: { name: 'High' }, assignee: { displayName: 'Test User' },
  description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' },
    { type: 'hardBreak' }, { type: 'mention', attrs: { text: '@team' } }] }] },
} })
const fetchMock = vi.fn<typeof fetch>()
const respond = (value: unknown, status = 200) => fetchMock.mockResolvedValueOnce(Response.json(value, { status }))
const body = () => JSON.parse(String(fetchMock.mock.calls.at(-1)![1]!.body))
let directory: string, db: Store, issues: LocalIssues, now: number
const client = (signal: AbortSignal) => new JiraClient({ deployment: 'cloud', site, email: 'me@example.org' }, 'dummy', signal)
const open = (target = binding) => {
  issues?.remote?.stop()
  const commands = new Commands(() => { throw new Error('Unexpected GitHub access') }, {}, new AbortController().signal)
  issues = new LocalIssues(db, commands, { jira: { binding: target, accounts: { client: async (_, signal) => client(signal) },
    busy: () => false, scheduler: new IssueSyncScheduler() }, engine: { receive: vi.fn() }, enabled: () => true, requestPass() {} })
}
const remote = () => issues.remote!
const done = () => waitUntil(() => !remote().status().refreshing)
const list = (query = '') => issues.list(query, '', 0)
async function seed(nextPageToken?: string) {
  respond({ issues: [row()], nextPageToken })
  expect(await issues.browse('', '', 0)).toMatchObject({ items: [], sync: { refreshing: true } })
  await done()
}
beforeEach(() => {
  now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.stubGlobal('fetch', fetchMock.mockReset())
  directory = mkdtempSync(join(tmpdir(), 'jira-test-'))
  db = new Store(join(directory, 'store.sqlite'))
  bindLocalStore(db, process.cwd())
  db.db.exec('CREATE TABLE workflow_run(issue INTEGER,active INTEGER,value TEXT)')
  open()
})
afterEach(() => { issues?.remote?.stop(); db?.close(); rmSync(directory, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('uses enhanced Cloud JQL, resumes cursor history and reconciles by numeric external ID before dispatch', async () => {
  await seed('next')
  expect(list('me-4').items).toMatchObject([{ id: 1, revision: 1, updated: '2026-01-01T00:00:00.000Z',
    jira: { externalId: '456', type: 'Task', status: 'Working', assignee: 'Test User', key: 'ME-4' } }])
  expect((await issues.read(1, 0)).issue.body).toBe('Hello\n@team')
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0]!
  expect(url).toBe(site + '/rest/api/3/search/jql')
  expect(init).toMatchObject({ redirect: 'error', method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('me@example.org:dummy').toString('base64') } })
  expect(body().jql).toContain('project = 20 AND (component = "Main" OR labels = ready)')
  open()
  expect(list().sync!.historyComplete).toBe(false)
  now += 3000
  respond({ issues: [row(457, 'ME-5')] })
  remote().request({ kind: 'history' })
  await waitUntil(() => remote().status().historyComplete)
  expect(body().nextPageToken).toBe('next')
  expect(list('editor').items).toHaveLength(2)
  now += 61000
  respond({ issues: [row(456, 'ME-61')] })
  remote().request({ kind: 'refresh' }); await done()
  expect(body().jql).toContain('updated >= "-')
  expect(list('ME-4').items).toHaveLength(0)
  expect(list('ME-61').items[0]).toMatchObject({ id: 1, revision: 2 })
  respond(row(456, 'ME-61'))
  respond({ issues: [row(456, 'ME-61')] })
  await remote().refresh(1, true)
  expect(fetchMock.mock.calls.at(-2)![0]).toContain('/issue/456?')
  expect(body().reconcileIssues).toEqual([456])
  expect(body().jql).toContain('AND (id = 456)')
  respond(row())
  respond({ issues: [] })
  await expect(remote().refresh(1, true)).rejects.toThrow(/JQL/)
  expect(list().items.map(i => i.id)).toEqual([2])
})

it('keeps snapshots offline, blocks on access loss and hides old rows after scope or identity changes', async () => {
  await seed()
  fetchMock.mockRejectedValueOnce(Error('private details'))
  remote().request({ kind: 'refresh' }); await done()
  expect(list()).toMatchObject({ items: [{ id: 1 }], sync: { error: 'network' } })
  respond({ message: 'secret' }, 403)
  await expect(remote().refresh(1, true)).rejects.toThrow(/permissions/)
  expect(list()).toMatchObject({ items: [], sync: { blocked: true } })
  respond({ issues: [row()] })
  remote().request({ kind: 'refresh' }); await done()
  expect(list().items[0]?.id).toBe(1)
  open({ ...binding, jql: 'labels = other' })
  expect(list().items).toEqual([])
  respond({ issues: [row()] })
  remote().request({ kind: 'refresh' }); await done()
  expect(list().items[0]?.id).toBe(1)
  open({ ...binding, accountId: 'other' })
  expect(list().items).toEqual([])
  expect(JSON.stringify(list())).not.toMatch(/secret|private details/)
})

it('validates JQL boundaries and rejects a foreign project even if returned by Jira search', async () => {
  for (const jql of ['x = 1) OR (foo = 2', 'x = 1 ORDER by created', 'status = "a', 'x = y /*', 'x = y //'])
    expect(() => scopeJql({ ...binding, jql })).toThrow()
  expect(scopeJql({ ...binding, jql: 'status in ("a)", "b")' })).toContain('status in')
  const foreign = row(123, 'FOREIGN-12')
  foreign.fields.project = { ...project, id: '21' }
  respond({ issues: [row(), foreign] })
  await issues.browse('', '', 0); await done()
  expect(list().items).toHaveLength(0)
  expect(db.db.prepare('SELECT id FROM local_issue').all()).toHaveLength(0)
})

it('looks up exact keys without downloading all history and periodically removes missing membership', async () => {
  await seed()
  respond({ issues: [row(789, 'ME-8')] })
  await issues.browse('me-8', '', 0)
  await waitUntil(() => !remote().status().pendingSearch)
  expect(body().jql).toContain('(key = ME-8)')
  expect(list('me-8').items).toHaveLength(1)
  now += 1801000
  respond({ issues: [row()] })
  remote().request({ kind: 'refresh' }); await done()
  expect(list('me-8').items).toHaveLength(0)
  expect(list().items).toHaveLength(1)
})

it('uses the Cloud gateway for scoped tokens, and respects DC offsets and server page limits', async () => {
  const signal = new AbortController().signal
  const cloudId = crypto.randomUUID()
  respond({ cloudId })
  expect(await tenant(site, signal)).toBe(cloudId)
  expect(fetchMock.mock.calls[0]![1]!.headers).not.toHaveProperty('Authorization')
  respond({ accountId: 'abc', displayName: 'Me' })
  const api = new JiraClient({ site, cloudId, email: 'me@example.org', deployment: 'cloud' }, 'token', signal)
  expect((await api.identity()).userId).toBe('abc')
  expect(fetchMock.mock.calls[1]![0]).toBe('https://api.atlassian.com/ex/jira/' + cloudId + '/rest/api/3/myself')
  const dc = new JiraClient({ site: 'https://example.org/jira', deployment: 'dc', email: '' }, 'pat', signal)
  respond({ startAt: 0, total: 3, issues: [row()] })
  const { next } = await dc.search(binding)
  expect(next).toBe('1')
  respond({ startAt: 1, total: 2, issues: [row(888, 'ME-8')] })
  expect((await dc.search(binding, '', next)).next).toBe('')
  expect(body().startAt).toBe(1)
})

it('maps Done independently of its label, rejects older mandatory reads and shares rate cooldown', async () => {
  const closed = row()
  closed.fields.status = { name: 'Released', statusCategory: { key: 'done' } }
  respond({ issues: [closed] })
  await issues.browse('', '', 0); await done()
  expect(issues.issue(1)).toMatchObject({ state: 'closed', jira: { dispatchable: false, status: 'Released' } })
  const stale = row()
  stale.fields.updated = '2025-01-01T03:00:00+0300'
  respond(stale)
  respond({ issues: [stale] })
  await expect(remote().refresh(1, true)).rejects.toThrow(/older revision/)
  expect(issues.issue(1).state).toBe('closed')
  respond({}, 429)
  await expect(remote().refresh(1, true)).rejects.toThrow(/rate limit/)
  expect(remote().status()).toMatchObject({ error: 'rate', retryAt: now + 120000 })
  const calls = fetchMock.mock.calls.length
  await expect(remote().refresh(1, true)).rejects.toThrow(/rate limit/)
  expect(fetchMock.mock.calls.length).toBe(calls)
})
