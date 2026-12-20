// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { defaultTemplate } from '../src/workflow.ts'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, click, type, text, field } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('keeps the local issue editor out of GitHub profiles', async () => {
  await mount()
  expect(text()).not.toContain(zh['tab.issues'])
  expect(text()).not.toContain(zh['projects.add'])
})
it('adds a project, scopes panel requests to it and switches back to Default', async () => {
  server.setup.local = true
  server.projects = { current: 'default', limit: 3, running: 0, queued: 0, items: [
    { id: 'default', name: 'Default', path: '/home/Default', ref: 'HEAD', limit: 3, running: 0, queued: 0, paused: false, configured: true },
  ] }
  await mount()
  await type(field<HTMLInputElement>(zh['projects.limit']), '2')
  await click(zh.save)
  expect(server.requests.find(r => r.path === 'projects/limit')?.body).toEqual({ limit: 2 })
  await click(zh['projects.add'])
  await type(field<HTMLInputElement>(zh['projects.name']), 'Server')
  await type(field<HTMLInputElement>(zh['projects.path']), '/repo')
  await click(zh['projects.open'])
  expect(text()).toContain('/repo')
  expect(server.requests.findLast(r => r.path.startsWith('issues?'))?.project).toBe('second')
  await type(field<HTMLSelectElement>(zh['projects.current']), 'default')
  expect(text()).toContain('/home/Default')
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
  await click(zh['workflow.title'])
  await click(zh['workflow.edit'])
  expect(text()).toContain(zh['workflow.hint'])
  await click(zh.save)
  await click(zh['workflow.auto'])
  expect(server.requests.filter(r => r.path === 'issues/1/workflow' && r.body).map(r => r.body)).toMatchObject([
    { kind: 'save', template: { id: 'feature' } }, { kind: 'start', auto: true, issueRevision: 1 },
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
  await type(field<HTMLTextAreaElement>(zh['issues.note']), 'Note')
  await click(zh['issues.comment'])
  await click(zh['issues.assign'])
  expect(changes().map(r => r.body)).toMatchObject([{ action: { kind: 'comment', text: 'Note' } }, { action: { kind: 'send', text: '', revision: 1 } }])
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
