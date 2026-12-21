// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { parseResources } from '../src/workflow-template.ts'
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
  await click('账号管理')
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
  await type(field<HTMLSelectElement>('执行环境'), 'isolated')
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
    { kind: 'save', template: { id: 'feature' } }, { kind: 'start', auto: true, issueRevision: 1, environment: 'isolated', instruction: 'Do not modify the schema' },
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
  expect(field<HTMLSelectElement>('执行环境').value).toBe('auto')
  expect(text()).toContain('本次将使用 · 隔离开发')
  await type(field<HTMLTextAreaElement>(zh['dispatch.instruction']), '只评估，不要实现')
  expect(text()).toContain('本次将使用 · 只读分析')
  await type(field<HTMLTextAreaElement>(zh['dispatch.instruction']), '')
  await type(field<HTMLSelectElement>('执行环境'), 'read-only')
  await click(zh['issues.assign'])
  expect(changes().map(r => r.body)).toMatchObject([{ action: { kind: 'comment', text: 'Note' } }, { action: { kind: 'send', environment: 'read-only', text: '', revision: 1 } }])
})

it('renders reports, messages and deliveries with section navigation, copying and a nested source viewer', async () => {
  server.setup.local = true
  const table = '| 维度 | Qt | MFC |\n|---|---|---|\n| 平台 | Linux | Windows |'
  const body = ['# 分析', '', table, '', '## 示例', '', '```ts', 'const x = "<b>"', '```', '',
    '[查看实现](src/a.ts#L2)', '', '# 结论', '已完成'].join('\n')
  server.issue = { dispatch: 'idle', thread: 'local', issue: { id: 1, title: 'Test', state: 'open', body, revision: 1, updated: '2026-01-01' },
    tickets: [{ id: 'ticket', title: 'Execution', summary: table, status: 'ready', environment: 'isolated', directory: '/work',
      branch: 'test', base: undefined, deliveries: [{ head: 'delivery', summary: table }] }],
    more: false, messages: [{ text: table, author: 'agent', id: 'reply', kind: 'reply', at: '2026-01-01', triggerId: null }], pending: false }
  const writeText = vi.fn(async (_text: string) => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  try {
    at({ page: 'issues', id: '1' })
    await mount()
    expect(document.querySelectorAll('.dt-reader table')).toHaveLength(4)
    expect(document.querySelector('.dt-code-group .hljs-keyword')?.textContent).toBe('const')
    await click('复制代码')
    expect(writeText).toHaveBeenCalledWith('const x = "<b>"\n')
    await click('折叠 分析')
    const section = document.querySelector<HTMLElement>('.dt-section-content')!
    expect(section.hidden).toBe(true)
    expect(section.textContent).not.toContain('已完成')
    await click('示例')
    expect(section.hidden).toBe(false)
    expect(document.activeElement?.tagName).toBe('H2')
    await click('全文阅读')
    const reader = document.querySelector('.dt-reading-dialog')!
    expect(reader.querySelectorAll('table')).toHaveLength(1)
    expect(server.requests.some(r => r.path === 'source-preview')).toBe(false)
    await click(reader.querySelector<HTMLElement>('.dt-source-link')!)
    expect(server.requests.find(r => r.path === 'source-preview')?.body).toEqual({ issue: 1, path: 'src/a.ts' })
    expect(document.querySelector('.dt-source-code code')?.textContent).toContain('return value')
    expect(document.querySelector<HTMLElement>('.dt-line-mark')?.style.top).toBe('22px')
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(document.querySelector('.dt-source-dialog')).toBeNull()
    expect(reader.isConnected).toBe(true)
    await click(reader.querySelector<HTMLElement>('.dt-modal-close')!)
    expect(reader.isConnected).toBe(false)
    expect(server.requests.some(r => r.path === 'issues/1' && r.method === 'POST')).toBe(false)
  } finally { Reflect.deleteProperty(navigator, 'clipboard') }
})

it('renders Markdown in the ticket execution report and passes its ticket to the source viewer', async () => {
  server.ticketDetails.t1!.summary = '## 执行结果\n\n[实现](src/app.ts:2)\n\n- [x] **验证**'
  server.ticketDetails.t1!.assignments[0]!.report!.state = 'ready'
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-reader li strong')?.textContent).toBe('验证')
  await click('实现')
  expect(server.requests.find(r => r.path === 'source-preview')?.body).toEqual({ ticket: 't1', path: 'src/app.ts' })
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
  expect(text()).toContain('标准开发')
  expect(document.querySelector('[aria-label="YAML / JSON"]')).toBeNull()
  expect(text()).not.toContain('dsh-superagent-stage-review')
  await click('预演流程')
  expect(text()).toContain('待运行时拆解')
  expect(text()).toContain('人工验收')
  expect(server.requests.filter(r => r.body).map(r => r.body)).toMatchObject([
    { kind: 'simulate', scope: 'project', generation: '0.0.-1.0', source: '', reference: 'builtin:standard-feature@1' },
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
  await click('高级配置')
  const editor = field<HTMLTextAreaElement>('YAML / JSON')
  const plan = { kind: 'Workflow', roles: { owner: 'project:dev', qa: 'project:reviewer' }, steps: [
    { id: 'code', type: 'agent', role: 'owner', output: 'code.v1' },
    { id: 'verify', type: 'agent', role: 'owner', dependsOn: ['code'] },
  ] }
  await type(editor, JSON.stringify(plan))
  await click(document.querySelectorAll<HTMLElement>('.dt-step-list button')[1]!)
  await type(field<HTMLSelectElement>('verify 角色'), 'qa')
  await click('verify 上移')
  expect(JSON.parse(editor.value)).toEqual({ ...plan, steps: [{ ...plan.steps[1], role: 'qa' }, plan.steps[0]] })
  expect(server.requests.some(r => r.body)).toBe(false)
})

it('isolates step skills, saves a draft and requires a separate publish confirmation before handing off the exact version', async () => {
  server.setup.local = true
  at({ page: 'workflows' })
  await mount()
  await click(document.querySelectorAll<HTMLElement>('.dt-step-list button')[2]!)
  await click('定制这一步')
  await type(field<HTMLSelectElement>('执行环境'), 'isolated')
  await click('定制技能与指令')
  await click(document.querySelector<HTMLElement>('.dt-step-detail .dt-card input[type="checkbox"]')!)
  await click('保存草稿')
  expect(text()).toContain('草稿已保存')
  await click('退出编辑')
  await click('切换模板')
  await click(document.querySelector<HTMLElement>('.dt-library .dt-row')!)
  const publication = () => server.requests.map(r => r.body as { kind?: string; source?: string } | undefined).find(body => body?.kind === 'publish')
  await click('发布新版本')
  expect(text()).toContain('确认发布')
  expect(publication()).toBeUndefined()
  await click(zh.cancel)
  expect(publication()).toBeUndefined()
  await click('发布新版本')
  await click('确认发布')
  expect(text()).toContain('已发布 project:my-standard-feature@1')
  const source = String(publication()?.source)
  expect(source).toContain('environment: isolated')
  expect(source).toContain('project:my-standard-feature-review-role@1')
  expect(parseResources(source)).toMatchObject([
    { kind: 'Workflow', roles: { 'my-standard-feature-review-role': 'project:my-standard-feature-review-role@1' } },
    { kind: 'Role', skills: ['review', 'analysis'], access: 'read' },
  ])
  expect(source).not.toContain('id: reviewer')
  const issue = { id: 23, title: 'Launch', state: 'open' as const, revision: 1, updated: '2026-06-01' }
  server.issueList = { items: [{ ...issue, agent: 'approval' }], more: false }
  server.issue = { issue: { ...issue, body: '' }, thread: 'local', pending: false, dispatch: 'idle', messages: [], tickets: [], more: false }
  server.workflow = { library: { generation: '2', templates: [{ reference: 'project:my-standard-feature@1', scope: 'project', name: 'Feature' }] },
    templates: [{ template: defaultTemplate, revision: 0 }], history: [], run: undefined }
  await click('用于 Issue →')
  await click(document.querySelector<HTMLElement>('button.dt-issue-line')!)
  expect(field<HTMLSelectElement>(zh['workflow.template']).value).toBe('project:my-standard-feature@1')
  expect(server.requests.some(r => r.path.startsWith('issues') && r.body)).toBe(false)
  await click(zh['workflow.launch'])
  expect(server.requests.filter(r => r.path.startsWith('issues') && r.body).map(r => r.body)).toMatchObject([
    { kind: 'launch', reference: 'project:my-standard-feature@1', generation: '2' },
  ])
})

it('never falls back to legacy dispatch for a withdrawn workflow version', async () => {
  server.setup.local = true
  server.issue = { issue: { id: 5, title: 'Test', body: '', state: 'open', revision: 1, updated: '2026-06-01' },
    thread: 'local', pending: false, dispatch: 'idle', messages: [], tickets: [], more: false }
  server.workflow = { library: { generation: '1', templates: [] }, templates: [{ template: defaultTemplate, revision: 0 }], history: [], run: undefined }
  at({ page: 'issues', id: '5', query: { template: 'project:gone@1' } })
  await mount()
  expect(text()).toContain('预选版本已不可用')
  expect(text()).not.toContain(zh['workflow.auto'])
  expect(server.requests.some(r => r.body)).toBe(false)
})

it('retains the form draft across defaults and shared resources and blocks invalid permissions before publishing', async () => {
  server.setup.local = true
  at({ page: 'workflows' })
  await mount()
  await click('新建流程模板')
  await click('+ 添加步骤')
  await type(field<HTMLInputElement>('步骤名称'), '检查改动')
  await type(field<HTMLSelectElement>('agent 角色'), 'developer')
  expect(text()).toContain('读写角色需要代码变更格式')
  await click('共享资源')
  await click(zh['stageSkill.stages'])
  await click('流程模板')
  expect(field<HTMLInputElement>('步骤名称').value).toBe('检查改动')
  await click('发布新版本')
  expect(text()).toContain('Incompatible role')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await type(field<HTMLSelectElement>('agent 角色'), 'architect')
  await type(field<HTMLSelectElement>('新增类型'), 'approval')
  await click('+ 添加步骤')
  await click('预演流程')
  expect(text()).toContain('流程预演')
  expect(server.requests.filter(r => r.body).map(r => r.body)).toMatchObject([{ kind: 'validate' }, { kind: 'simulate' }])
})

it('previews inherited patches, keeps approvals when detaching and recovers from partial advanced YAML', async () => {
  server.setup.local = true
  at({ page: 'workflows' })
  await mount()
  await click('高级配置')
  await click('JSON')
  expect(text()).not.toContain('保存草稿')
  await click('继承示例')
  expect(document.querySelectorAll('.dt-step-list button')).toHaveLength(5)
  await click('展开为独立步骤')
  const editor = field<HTMLTextAreaElement>('YAML / JSON')
  const detached = editor.value
  expect(detached).not.toContain('extends:')
  expect(detached).toContain('design-check')
  await type(editor, 'kind: Workflow\nsteps: [')
  expect(text()).toContain('暂时无法显示表单')
  await type(editor, detached)
  await click('预演流程')
  expect(text()).toContain('Approve design')
  expect(text()).toContain('人工验收')
  expect(server.requests.filter(r => r.body)).toHaveLength(1)
})

it('binds a module copy to one step and drops its companion when returning to the shared design', async () => {
  server.setup.local = true
  at({ page: 'workflows' })
  await mount()
  await click('定制这一步')
  await click('定制技能与指令')
  await click(document.querySelector<HTMLElement>('.dt-step-detail .dt-card input[type="checkbox"]')!)
  await click('高级配置')
  const editor = field<HTMLTextAreaElement>('YAML / JSON')
  expect(parseResources(editor.value)).toMatchObject([
    { kind: 'Workflow' }, { kind: 'Module', id: 'my-standard-feature-spec-module', skills: ['analysis'] },
  ])
  await type(field<HTMLSelectElement>('复用步骤组'), 'design')
  expect(parseResources(editor.value)).toHaveLength(1)
  await click('验证配置')
  expect(text()).toContain('验证通过')
})

it('keeps cached rows and draft instructions visible until a reader accepts list updates and supports explicit GitHub searches', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [], limit: 3, running: 0, queued: 0, items: [
    { id: 'default', name: 'Demo', github: { repository: 'team/demo', login: 'agent', accountId: 'bot' }, restartRequired: false,
      path: '/demo', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
  ] }
  const sync = { hasCache: true, stale: false, blocked: false, refreshing: false, lastSuccess: 1000, historyComplete: false, syncingHistory: false, generation: 1, retryAt: 0 }
  const row = { id: 1, title: 'Cached', state: 'open' as const, revision: 1, updated: '2026-01-01', agent: 'none' as const }
  server.issueList = { sync, items: [row], more: false }
  server.issue = { sync, dispatch: 'idle', thread: 'local', issue: { ...row, body: 'From disk' },
    tickets: [], more: false, messages: [], pending: false }
  at({ page: 'issues', id: '1' })
  await mount()
  await type(field<HTMLTextAreaElement>(zh['dispatch.instruction']), 'Do not deploy')
  const list = document.querySelector<HTMLElement>('.dt-issue-list')!
  list.scrollTop = 200
  server.issueList = { sync: { ...sync, generation: 2 }, items: [{ ...row, title: 'New title', revision: 2 }], more: false }
  await click('刷新')
  expect(list.textContent).toContain('Cached')
  await click('↑ Issue 列表有更新，点击查看')
  expect(list.textContent).toContain('New title')
  server.issue.sync = { ...sync, error: 'network' }
  await click('刷新详情')
  expect(text()).toContain('显示缓存')
  expect(text()).toContain('From disk')
  expect(field<HTMLTextAreaElement>(zh['dispatch.instruction']).value).toBe('Do not deploy')
  await type(field<HTMLInputElement>(zh['issues.search']), 'legacy')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
  await settle()
  await click('继续搜索 GitHub')
  await click('补齐历史')
  expect(server.requests.filter(r => r.method === 'POST').map(r => [r.path, r.body])).toEqual([
    ['issues/sync', { kind: 'refresh' }], ['issues/1/sync', undefined],
    ['issues/sync', { kind: 'search', query: 'legacy' }], ['issues/sync', { kind: 'history' }],
  ])
})

it('selects Jira with a project key and JQL without trying to identify a GitHub origin', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [], limit: 3, running: 0, queued: 0,
    jiraAccounts: [{ id: 'jira', site: 'https://example.atlassian.net', deployment: 'cloud', name: 'Team', login: 'A' }],
    items: [{ id: 'default', name: 'Default', github: undefined, restartRequired: false, path: '/repo', ref: 'HEAD',
      limit: 3, running: 0, queued: 0, paused: false, configured: true }] }
  await mount()
  await click('项目与账号')
  await click('账号管理')
  await click('Jira 账号')
  await click('验证登录')
  expect(text()).toContain('登录验证成功')
  await click('项目管理')
  await click('配置来源')
  await type(field<HTMLSelectElement>('Issue 来源'), 'jira')
  await click('读取项目')
  await type(field<HTMLSelectElement>('可用项目'), 'APP')
  await type(document.querySelector<HTMLInputElement>('input[placeholder^="component"]')!, 'labels = bug')
  await click(zh.save)
  expect(server.requests.find(r => r.path === 'projects/source')?.body).toMatchObject({
    jira: { accountId: 'jira', key: 'APP', jql: 'labels = bug' },
  })
  expect(server.requests.some(r => r.path === 'projects/detect')).toBe(false)
})

it('shows Jira metadata and inert text with one local dispatch panel and no remote edits', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [], limit: 3, running: 0, queued: 0, items: [
    { id: 'default', name: 'Demo', github: undefined, jira: { accountId: 'a', site: 'https://example.org', projectId: '13',
      key: 'APP', projectName: 'Application', jql: '', statuses: [] }, restartRequired: false, path: '/demo', ref: 'HEAD',
      limit: 3, running: 0, queued: 0, paused: false, configured: true },
  ] }
  const issue = { id: 1, title: 'Jira check', state: 'open' as const, revision: 1, updated: '2026-01-01',
    jira: { externalId: '31', key: 'APP-3', url: 'https://example.org/browse/APP-3', status: 'Ready', type: 'Story', category: 'new',
      labels: ['a'], components: [], versions: [], subtasks: [], dispatchable: true } }
  server.issue = { dispatch: 'idle', thread: 'local', issue: { ...issue, body: '<img src=x onerror=alert(1)>' },
    tickets: [], more: false, messages: [], pending: false }
  server.issueList = { items: [{ ...issue, agent: 'none' }], more: false }
  at({ page: 'issues', id: '1' })
  await mount()
  expect(text()).toContain('APP-3')
  expect(text()).toContain('Ready')
  expect(document.querySelector('a[href="https://example.org/browse/APP-3"]')).toBeTruthy()
  expect(document.querySelector('article img')).toBeNull()
  expect(document.querySelectorAll('.dt-dispatch textarea')).toHaveLength(1)
  expect(text()).not.toContain(zh['issues.comment'])
  expect(text()).not.toContain(zh['issues.create'])
})

it('selects a detected GitLab project from the account center and saves the dispatch rules', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [], limit: 3, running: 0, queued: 0,
    gitlabAccounts: [{ id: 'gl', site: 'https://gitlab.com', name: 'Team', login: 'bot', userId: 1 }],
    items: [{ id: 'default', name: 'Default', github: undefined, restartRequired: false, path: '/repo', ref: 'HEAD',
      limit: 3, running: 0, queued: 0, paused: false, configured: true }] }
  await mount()
  await click('项目与账号')
  await click('账号管理')
  await click('GitLab 账号')
  await click('验证登录')
  expect(text()).toContain('登录验证成功')
  await click('项目管理')
  await click('配置来源')
  await type(field<HTMLSelectElement>('Issue 来源'), 'gitlab')
  await act(async () => { await new Promise(r => setTimeout(r, 420)) })
  expect(text()).toContain('已从 origin 识别项目')
  await click('查找项目')
  expect(field<HTMLSelectElement>('可用项目').value).toBe('group/sub/app')
  await type(document.querySelectorAll<HTMLInputElement>('input[placeholder="Backend, Bug"]')[2]!, 'ready, 审核')
  await click(zh.save)
  expect(server.requests.find(r => r.path === 'projects/source')?.body).toMatchObject({
    gitlab: { accountId: 'gl', project: 'group/sub/app', filters: { dispatchLabels: ['ready','审核'] } },
  })
  expect(server.requests.some(r => r.path === 'projects/detect')).toBe(false)
})

it('renders safe GitLab references and filters without offering remote writes', async () => {
  server.setup.local = true
  server.projects = { current: 'default', accounts: [], limit: 3, running: 0, queued: 0, items: [
    { id: 'default', name: 'Demo', github: undefined, gitlab: { accountId: 'gl', site: 'https://gitlab.com', projectId: 42,
      path: 'group/sub/app', userId: 1, login: 'bot', filters: { types: [], labels: [], exclude: [], dispatchLabels: [],
        confidential: false, assignedToMe: false } }, restartRequired: false, path: '/demo', ref: 'HEAD',
      limit: 3, running: 0, queued: 0, paused: false, configured: true },
  ] }
  const issue = { id: 37, title: 'GitLab check', state: 'open' as const, revision: 1, updated: '2026-01-01',
    gitlab: { externalId: '703', key: '#37', url: 'https://gitlab.com/group/sub/app/-/issues/37', status: 'opened', type: 'issue',
      confidential: false, labels: ['ready'], assignees: ['bot'], assigned: true, dispatchable: true } }
  server.issue = { dispatch: 'idle', thread: 'local', issue: { ...issue, body: '#39 !23 @bot `#40` [link](javascript:alert) <img src=x onerror=alert(1)>' },
    tickets: [], more: false, messages: [], pending: false }
  server.issueList = { items: [{ ...issue, agent: 'none' }], more: false }
  at({ page: 'issues', id: '37' })
  await mount()
  expect(text()).toContain('GitLab 只读')
  for (const path of ['group/sub/app/-/issues/39','group/sub/app/-/merge_requests/23','bot'])
    expect(document.querySelector('a[href="https://gitlab.com/' + path + '"]')).toBeTruthy()
  expect(document.querySelector('article img, article a[href^="javascript:"], article a[href$="/40"]')).toBeNull()
  expect(document.querySelectorAll('.dt-dispatch textarea')).toHaveLength(1)
  expect(text()).not.toContain(zh['issues.comment'])
  expect(text()).not.toContain(zh['issues.create'])
  await type(document.querySelector<HTMLInputElement>('input[placeholder="Release 1"]')!, 'Release 1')
  expect(field<HTMLInputElement>(zh['issues.search']).value).toBe('milestone:"Release 1"')
})
