// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { Panel } from '../packages/dsh-skill-manager/src/client.tsx'
import type { Candidate, Library } from '../packages/dsh-skill-manager/src/types.ts'

let root: Root
const candidate = (name: string, source: string): Candidate => ({
  name, source, token: name, description: 'Demo ' + name, workspace: '', status: 'new', path: '/home/' + name,
  modelInvocable: true, userInvocable: true, executable: true, bytes: 100, files: 1, hash: 'abc',
})
const click = async (name: string) => {
  const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name)
  expect(button, name).toBeDefined()
  await act(async () => { button!.click() })
}
const container = document.createElement('div')
const messages: unknown[] = []
async function mount(extra: Candidate[] = []) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const db: Library = {
    generation: 4, workspaces: [{ title: 'Project', id: 'p', path: '/project' }],
    collections: [{ name: 'review', title: '审查组', workspace: '', revision: 1, members: [{ id: 'a' }] }],
    references: [{ template: 'project:feature@2', workspace: 'p', skills: [], collections: ['global:review'] }],
    entries: [{ id: 'a', name: 'alpha', deleted: false, workspace: '', current: 1, enabled: true, policies: {},
      history: [{ ...candidate('alpha', 'Codex'), folder: '1', revision: 1, created: '2026-05-01' }] }],
  }
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    expect(url).toBe('/skill-manager/api')
    const payload = init.body && JSON.parse(init.body)
    if (payload) messages.push(payload)
    if (payload?.kind === 'scan') return Response.json({
      items: [...extra, candidate('beta','Codex'), candidate('gamma','Claude'), { ...candidate('alpha','Codex'), status: 'same' }],
      errors: ['path1','path2'].map(path => ({ path, message: 'Skipped link or junction' })),
    })
    return Response.json(db)
  }))
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root.render(<Panel t={zh => zh} />) })
}
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  messages.length = 0
  vi.unstubAllGlobals()
})
it('groups scan diagnostics and imports only the explicitly filtered new entries', async () => {
  await mount()
  await click('扫描技能')
  expect(container.querySelectorAll('.sm-diagnostics details')).toHaveLength(1)
  expect(container.querySelector('.sm-diagnostics')?.textContent).toContain('目录联接')
  const provider = container.querySelector<HTMLSelectElement>('[aria-label="来源筛选"]')!
  await act(async () => { provider.value = 'Claude'; provider.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(container.querySelectorAll('.sm-name')).toHaveLength(1)
  await act(async () => { container.querySelector<HTMLInputElement>('.sm-legend input')!.click() })
  expect(messages).toHaveLength(1)
  await click('确认接管 (1)')
  expect(messages[1]).toMatchObject({ generation: 4, action: { kind: 'adopt', token: 'gamma', global: false } })
})
it('shows collection and template impact before disabling, clearing confirmation across scopes', async () => {
  await mount()
  await click('详情')
  await click('禁用')
  const warning = () => container.querySelector('[role=alert]')
  expect(warning()?.textContent).toContain('审查组')
  expect(warning()?.textContent).toContain('project:feature@2')
  const scope = container.querySelector<HTMLSelectElement>('[aria-label="管理范围"]')!
  await act(async () => { scope.value = 'p'; scope.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(warning()).toBeNull()
  expect(messages).toEqual([])
  await click('详情')
  expect(container.querySelector<HTMLSelectElement>('[aria-label="alpha policy"]')?.value).toBe('inherit')
})

it('excludes duplicate candidates in a scope from batch imports even when one source is filtered out', async () => {
  await mount([{ ...candidate('beta', 'Claude'), token: 'other-beta' }])
  await click('扫描技能')
  expect(container.querySelectorAll('.sm-line input[type=checkbox]')).toHaveLength(2)
  const provider = container.querySelector<HTMLSelectElement>('[aria-label="来源筛选"]')!
  await act(async () => { provider.value = 'Codex'; provider.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(container.querySelectorAll('.sm-line input[type=checkbox]')).toHaveLength(0)
  expect(container.querySelector('.sm-results')?.textContent).toContain('同名冲突')
  expect(messages).toHaveLength(1)
})
