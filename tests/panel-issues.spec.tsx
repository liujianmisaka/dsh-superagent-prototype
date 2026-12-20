// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { defaultTemplate } from '../src/workflow.ts'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, click, type, text, field, find, settle, at } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('keeps the local issue editor out of GitHub profiles', async () => {
  await mount()
  expect(text()).not.toContain(zh['tab.issues'])
  expect(text()).not.toContain(zh['projects.add'])
})
it('shows pending, success and failure beside the checked GitHub account, including retries', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [
    { id: 'first', name: 'Main', login: 'test-agent' }, { id: 'second', name: 'Backup', login: 'other-agent' },
  ], limit: 3, running: 0, queued: 0, items: [
    { id: 'default', name: 'Default', github: undefined, restartRequired: false, path: '/home/Default', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
  ] }
  await mount()
  await click('项目与账号')
  await click('GitHub 账号')
  const row = find('Main · @test-agent', 'strong').parentElement!
  const other = find('Backup · @other-agent', 'strong').parentElement!
  let finish!: (response: Response) => void
  vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
  await click('验证登录')
  expect(row.textContent).toContain('正在验证')
  expect(row.querySelector('button')?.disabled).toBe(true)
  await act(async () => finish(Response.json({ id: 'first', login: 'test-agent' })))
  await settle()
  expect(row.querySelector('[role="status"]')?.textContent).toContain('登录验证成功')
  expect(other.textContent).not.toContain('登录验证成功')
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'Login expired' }, { status: 400 }))
  await click('验证登录')
  expect(row.querySelector('[role="alert"]')?.textContent).toContain('Login expired')
  expect(row.textContent).not.toContain('登录验证成功')
  await click('验证登录')
  expect(row.querySelector('[role="alert"]')).toBeNull()
  expect(row.textContent).toContain('登录验证成功')
  expect(server.requests.findLast(r => r.path === 'projects/accounts')?.body).toEqual({ kind: 'check', id: 'first' })
})

it('derives the project name and GitHub repository, clearing the previous result when the path changes', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [{ id: 'bot', name: 'Main', login: 'test-agent' }],
    limit: 3, running: 0, queued: 0, items: [
      { id: 'default', name: 'Default', github: undefined, restartRequired: false, path: '/home/Default', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
    ] }
  await mount()
  await click('项目与账号')
  await click(zh['projects.add'])
  const path = field<HTMLInputElement>(zh['projects.path'])
  const submit = () => find(zh['projects.open']) as HTMLButtonElement
  await type(path, '/home/Default')
  expect(text()).toContain('该目录已添加')
  await type(path, '/repo')
  expect(document.querySelector('details.dt-project-options')?.hasAttribute('open')).toBe(false)
  expect(submit().disabled).toBe(false)
  await type(field<HTMLSelectElement>('Issue 来源'), 'github')
  expect(submit().disabled).toBe(true)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)) })
  expect(text()).toContain('org/demo')
  expect(submit().disabled).toBe(false)
  await type(path, 'D:\\dev\\MyApp')
  expect(text()).not.toContain('org/demo')
  expect(submit().disabled).toBe(true)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)) })
  expect(text()).toContain('未设置 origin')
  await type(field<HTMLInputElement>('GitHub 仓库'), 'org/other')
  await click(submit())
  expect(server.requests.find(r => r.path === 'projects')?.body).toEqual({
    name: 'MyApp', path: 'D:\\dev\\MyApp', ref: 'HEAD', github: { repository: 'org/other', accountId: 'bot' },
  })
})

it('allows manual entry and retry on an older server and confirms project removal', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [{ id: 'bot', name: 'Main', login: 'test-agent' }],
    limit: 3, running: 0, queued: 0, items: [
      { id: 'default', name: 'Default', github: undefined, restartRequired: false, path: '/home/Default', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
    ] }
  await mount()
  await click('项目与账号')
  expect(text()).not.toContain('移除项目')
  await click(zh['projects.add'])
  await type(field<HTMLInputElement>(zh['projects.path']), '/repo')
  await click(zh['projects.open'])
  await click('项目与账号')
  await click('配置来源')
  const missing = () => vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: 'Unknown operation' }, { status: 404 }))
  missing()
  await type(field<HTMLSelectElement>('Issue 来源'), 'github')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)) })
  expect(text()).toContain('请重启 SuperAgent')
  expect(text()).not.toContain('Unknown operation')
  await type(field<HTMLInputElement>('GitHub 仓库'), 'org/manual')
  expect((find(zh.save) as HTMLButtonElement).disabled).toBe(false)
  missing()
  await click('重新识别')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)) })
  expect(field<HTMLInputElement>('GitHub 仓库').value).toBe('org/manual')
  await click(zh.save)
  expect(server.requests.find(r => r.path === 'projects/source')?.body).toEqual({
    github: { repository: 'org/manual', accountId: 'bot' },
  })
  await click('移除项目')
  expect(server.requests.some(r => r.path === 'projects/remove')).toBe(false)
  await click('确认移除项目')
  expect(server.requests.find(r => r.path === 'projects/remove')).toMatchObject({ project: 'second', body: { id: 'second' } })
  expect(field<HTMLSelectElement>(zh['projects.current']).title).toBe('/home/Default')
  expect(text()).not.toContain('移除项目')
})

it('configures an existing project from its detected origin without re-entering the checkout', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [{ id: 'bot', name: 'Main', login: 'test-agent' }],
    limit: 3, running: 0, queued: 0, items: [
      { id: 'default', name: 'Default', github: undefined, restartRequired: false, path: '/repo', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
    ] }
  await mount()
  await click('项目与账号')
  await click('配置来源')
  await type(field<HTMLSelectElement>('Issue 来源'), 'github')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)) })
  expect(text()).toContain('org/demo')
  await click(zh.save)
  expect(server.requests.find(r => r.path === 'projects/source')?.body).toEqual({
    github: { repository: 'org/demo', accountId: 'bot' },
  })
})

it('adds a project, scopes panel requests to it and switches back to Default', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [], limit: 3, running: 0, queued: 0, items: [
    { id: 'default', name: 'Default', github: undefined, restartRequired: false, path: '/home/Default', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
  ] }
  await mount()
  await click('项目与账号')
  await type(field<HTMLInputElement>(zh['projects.limit']), '2')
  await click(zh.save)
  expect(server.requests.find(r => r.path === 'projects/limit')?.body).toEqual({ limit: 2 })
  await click(zh['projects.add'])
  await type(field<HTMLInputElement>(zh['projects.name']), 'Server')
  await type(field<HTMLInputElement>(zh['projects.path']), '/repo')
  await click(zh['projects.open'])
  expect(field<HTMLSelectElement>(zh['projects.current']).title).toBe('/repo')
  expect(server.requests.findLast(r => r.path.startsWith('issues?'))?.project).toBe('second')
  await type(field<HTMLSelectElement>(zh['projects.current']), 'default')
  expect(field<HTMLSelectElement>(zh['projects.current']).title).toBe('/home/Default')
  expect(server.requests.findLast(r => r.path.startsWith('issues?'))?.project).toBe('default')
})
it('edits project workflow templates and requests planning only on explicit action', async () => {
  server.setup.local = true
  server.workflow = { library: { generation: '0.0.-1', templates: [] }, templates: [{ template: defaultTemplate, revision: 0 }], history: [], run: undefined }
  await mount()
  await click(zh['tab.issues'])
  await click(zh['issues.create'])
  await type(field<HTMLInputElement>(zh['issues.title']), 'Add audit')
  await click(zh.save)
  const instruction = () => field<HTMLTextAreaElement>(zh['dispatch.instruction'])
  await type(instruction(), 'Do not modify the schema')
  await click(zh['dispatch.workflow'])
  expect(instruction().value).toBe('Do not modify the schema')
  expect(text()).not.toContain(zh['issues.send'])
  await click(zh['dispatch.direct'])
  expect(instruction().value).toBe('Do not modify the schema')
  await click(zh['dispatch.workflow'])
  await click(zh['workflow.edit'])
  expect(text()).toContain(zh['workflow.hint'])
  await click(zh.save)
  await click(zh['workflow.auto'])
  expect(server.requests.filter(r => r.path === 'issues/1/workflow' && r.body).map(r => r.body)).toMatchObject([
    { kind: 'save', template: { id: 'feature' } }, { kind: 'start', auto: true, issueRevision: 1, instruction: 'Do not modify the schema' },
  ])
})
it('saves a draft separately from commenting and dispatching', async () => {
  server.setup.local = true
  await mount()
  await click(zh['tab.issues'])
  await click(zh['issues.create'])
  await type(field<HTMLInputElement>(zh['issues.title']), 'Fix startup')
  await type(field<HTMLTextAreaElement>(zh['issues.body']), 'Check Windows')
  await click(zh.save)
  expect(text()).toContain('Fix startup')
  const changes = () => server.requests.filter(r => r.path === 'issues/1' && r.body)
  expect(changes()).toHaveLength(0)
  await type(field<HTMLTextAreaElement>(zh['dispatch.instruction']), 'Note')
  await click(zh['issues.comment'])
  await click(zh['issues.assign'])
  expect(changes().map(r => r.body)).toMatchObject([{ action: { kind: 'comment', text: 'Note' } }, { action: { kind: 'send', text: '', revision: 1 } }])
})

it('renders GitHub tables, tasks, code and expandable content safely alongside a single dispatch panel', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [], limit: 3, running: 0, queued: 0, items: [
    { id: 'default', name: 'Demo', github: { repository: 'team/demo', login: 'agent', accountId: 'bot' }, restartRequired: false,
      path: '/demo', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
  ] }
  const body = ['## Checklist', '', '<details open><summary>Details</summary>', '| Target | Result |', '| --- | ---: |',
    '| Windows | **passed** |', '| Linux | `pending` |', '</details>', '', '- [x] covered', '- [ ] next', '',
    '```ts', 'const foo = 1', '```', '', '> Note', '', '[Safe](https://github.com/team/demo) [Bad](javascript:alert(1))',
    '<img src="https://example.org/x" onerror="alert(1)">', '', '<script>bad()</script>'].join('\n')
  server.issue = { dispatch: 'pending', thread: 'local', issue: { id: 1, title: 'Test', state: 'open', body, revision: 1, updated: '2026-01-01' },
    tickets: [], more: false, messages: [], pending: true }
  at({ page: 'issues', id: '1' })
  await mount()
  const content = document.querySelector('.dt-gh-body')!
  expect(content.querySelector('details[open] summary')?.textContent).toBe('Details')
  expect(content.querySelector('details .dt-gh-table tbody strong')?.textContent).toBe('passed')
  expect(content.querySelectorAll('input[type=checkbox]:disabled')).toHaveLength(2)
  expect(content.querySelector('pre code')?.textContent).toContain('const foo = 1')
  expect(content.querySelector('blockquote')?.textContent).toContain('Note')
  expect(content.querySelectorAll('a[href]')).toHaveLength(1)
  expect(content.querySelectorAll('script,img,[onerror]')).toHaveLength(0)
  expect(document.querySelectorAll('.dt-dispatch textarea')).toHaveLength(1)
  expect((find(zh['issues.assign']) as HTMLButtonElement).disabled).toBe(true)
  expect(text()).not.toContain(zh['issues.comment'])
})

it('simulates a template from the local workflow library without creating an issue or ticket', async () => {
  server.setup.local = true
  await mount()
  await click(zh['tab.workflows'])
  expect(text()).toContain(zh['workflow.library'])
  await click('模拟执行')
  expect(server.requests.filter(r => r.body).map(r => r.body)).toMatchObject([
    { kind: 'simulate', scope: 'project', generation: '0.0.-1', source: expect.stringContaining('standard-feature') },
  ])
})
it('preserves the active issue filter while navigating between split, expanded and list views', async () => {
  server.setup.local = true
  const issue = { id: 18, title: 'Check binding', state: 'open' as const, revision: 1, updated: '2026-06-01' }
  server.issueList = { items: [{ ...issue, agent: 'approval' }], more: false }
  server.issue = { issue: { ...issue, body: 'Inspect this' }, thread: 'local', pending: false, dispatch: 'idle', messages: [], tickets: [], more: false }
  at({ page: 'issues' })
  await mount()
  await click(zh['issues.open'])
  expect(text()).toContain('待审批')
  await click(document.querySelector<HTMLElement>('button.dt-issue-line')!)
  expect(text()).toContain('Inspect this')
  await click('全宽阅读')
  expect(document.querySelector('.dt-issues')?.getAttribute('data-full')).toBe('true')
  await click('恢复分栏')
  await click('← ' + zh['tab.issues'])
  expect(find(zh['issues.open']).getAttribute('aria-pressed')).toBe('true')
  expect(server.requests.some(r => r.body)).toBe(false)
})

it('edits a single workflow resource without dropping the JSON format or dependency contracts', async () => {
  server.setup.local = true
  at({ page: 'workflows' })
  await mount()
  const editor = field<HTMLTextAreaElement>('YAML / JSON')
  const plan = { kind: 'Workflow', roles: { owner: 'project:dev', qa: 'project:reviewer' }, steps: [
    { id: 'code', type: 'agent', role: 'owner', output: 'code.v1' },
    { id: 'verify', type: 'agent', role: 'owner', dependsOn: ['code'] },
  ] }
  await type(editor, JSON.stringify(plan))
  await type(field<HTMLSelectElement>('verify 角色'), 'qa')
  await click('verify 上移')
  expect(JSON.parse(editor.value)).toEqual({ ...plan, steps: [{ ...plan.steps[1], role: 'qa' }, plan.steps[0]] })
  expect(server.requests.some(r => r.body)).toBe(false)
})
