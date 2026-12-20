import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry, isModelInvocable, isUserInvocable } from '@deepseek-ai/dsh-skill'
import { SkillLibrary } from '../packages/dsh-skill-manager/src/library.ts'
import { provider } from '../packages/dsh-skill-manager/src/index.ts'
import type { Candidate, Mutation } from '../packages/dsh-skill-manager/src/types.ts'

let root: string, path: string, a: string, b: string, library: SkillLibrary
function skill(dir: string, name: string, text = 'First', extra = '') {
  const target = join(dir, name)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Test skill\nmetadata:\n  version: "1.2"\n' + extra + '---\n' + text)
  return target
}
function open() {
  library = new SkillLibrary(join(root, 'managed'), () => [], root)
  library.registerWorkspace({ path, title: 'A', ownsSession: id => id === 'worker' })
  library.registerWorkspace({ path: join(root, 'other'), title: 'B' })
  const spaces = library.spaces()
  a = spaces[0]!.id
  b = spaces[1]!.id
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), '技能 manager '))
  path = join(root, 'project')
  mkdirSync(path)
  mkdirSync(join(root, 'other'))
  open()
})
afterEach(() => {
  library.close()
  rmSync(root, { recursive: true, force: true })
})
const change = (action: Mutation) => library.change(library.list().generation, action)
const adopt = (item: Candidate, global = false) => change({ kind: 'adopt', token: item.token, global })
const set = (id: string, workspace: string, mode: 'on' | 'off' | 'inherit', pin: number | null = null) =>
  change({ kind: 'configure', id, workspace, mode, pin })

it('discovers shared, legacy, plugin and project roots without requiring Git or running scripts', async () => {
  skill(join(root, '.agents/skills'), 'codex')
  skill(join(root, '.gemini/config/skills'), 'antigravity')
  skill(join(root, '.gemini/antigravity/skills'), 'legacy')
  skill(join(root, '.claude/plugins/cache/team/tool/1.0.0/skills'), 'from-plugin')
  skill(join(path, '.claude/skills'), 'claude', 'Do work', 'disable-model-invocation: true\nallowed-tools: Bash\n')
  const fromB = skill(join(root, 'other/.agent/skills'), 'b-only')
  writeFileSync(join(fromB, 'script.js'), 'throw Error("Never run")')
  const scan = await library.discover('*')
  expect(scan.errors).toEqual([])
  expect(scan.items.map(i => i.name).sort()).toEqual(['antigravity', 'b-only', 'claude', 'codex', 'from-plugin', 'legacy'])
  expect(scan.items.find(i => i.name === 'claude')).toMatchObject({ workspace: a, modelInvocable: false, version: '1.2' })
  expect(scan.items.find(i => i.name === 'b-only')).toMatchObject({ workspace: b, executable: true })
  expect(library.list().entries).toEqual([])
  await expect(library.discover('../')).rejects.toThrow()
  await expect(change({ kind: 'adopt', token: fromB, global: true })).rejects.toThrow()
})

it('copies entire packages, detects resource-only updates, pins, rolls back and reopens immutable snapshots', async () => {
  const dir = skill(join(root, '.agents/skills'), 'code-review')
  mkdirSync(join(dir, 'references'))
  mkdirSync(join(dir, 'empty'))
  const binary = join(dir, 'references/data.bin')
  writeFileSync(binary, Buffer.from([0, 255]))
  const first = (await library.discover('')).items[0]!
  const id = (await adopt(first)).entries[0]!.id
  await expect(library.resolve(a, [{ id }])).rejects.toThrow(/disabled/)
  await set(id, '', 'on')
  const old = await library.snapshot(a, [{ id }])
  const original = (await library.resolve(a, [{ id }]))[0]!
  expect(existsSync(join(original.directory, 'empty'))).toBe(true)
  expect(readFileSync(join(original.directory, 'references/data.bin'))).toEqual(Buffer.from([0, 255]))
  await set(id, a, 'inherit', 1)
  writeFileSync(binary, 'new')
  const next = (await library.discover('')).items[0]!
  expect(next.status).toBe('changed')
  expect((await adopt(next)).entries[0]!.current).toBe(2)
  expect((await library.inspect(id, 2)).files).toHaveLength(2)
  expect((await library.resolve(a, [{ id }]))[0]!.revision).toBe(1)
  expect((await library.resolve(b, [{ id }]))[0]!.revision).toBe(2)
  await set(id, '', 'on', 1)
  expect((await library.resolve(b, [{ id }]))[0]!.revision).toBe(1)
  await set(id, b, 'off')
  await expect(library.resolve(b, [{ id }])).rejects.toThrow()
  await change({ kind: 'delete', id })
  library.close()
  open()
  await expect(library.resolve(a, [{ id }])).rejects.toThrow()
  expect((await library.loadSnapshot(a, old))[0]!.directory).toBe(original.directory)
  await expect(library.loadSnapshot(b, old)).rejects.toThrow()
  expect((await change({ kind: 'restore', id })).entries[0]!.enabled).toBe(false)
  expect(readFileSync(binary, 'utf8')).toBe('new')
  writeFileSync(join(original.directory, 'references/data.bin'), 'changed')
  await expect(library.loadSnapshot(a, old)).rejects.toThrow(/changed/)
})

it('isolates private skills, prevents stale mutations and rejects same-name conflicts', async () => {
  const dir = join(path, '.claude/skills')
  skill(dir, 'build')
  const item = (await library.discover(a)).items[0]!
  skill(dir, 'build', 'Changed after scan')
  await expect(adopt(item)).rejects.toThrow(/changed/)
  const id = (await adopt((await library.discover(a)).items[0]!)).entries[0]!.id
  await expect(library.change(0, { kind: 'delete', id })).rejects.toThrow(/changed/)
  await expect(set(id, b, 'on')).rejects.toThrow(/another project/)
  await set(id, a, 'on')
  expect((await library.resolve(a, [{ id }]))[0]!.content).toContain('Changed')
  expect(library.selection(b)).toEqual([])
  skill(join(path, '.agents/skills'), 'build', 'Different')
  const conflict = (await library.discover(a)).items.find(i => i.status === 'conflict')!
  await expect(adopt(conflict)).rejects.toThrow(/conflict/)
  expect(library.workspaceFor(join(path, 'src'))).toBe(a)
  expect(library.workspaceFor(join(root, 'agent/worktree'), 'worker')).toBe(a)
})

it('rejects invalid manifests, private files and escaping links while keeping valid siblings', async () => {
  const dir = join(root, '.codex/skills')
  skill(dir, 'valid')
  skill(dir, 'invalid', 'Body', 'description: duplicate\n')
  writeFileSync(join(skill(dir, 'private'), '.env'), 'forbidden')
  symlinkSync(path, join(skill(dir, 'unsafe'), 'references'), process.platform === 'win32' ? 'junction' : 'dir')
  const scan = await library.discover('')
  expect(scan.items.map(s => s.name)).toEqual(['valid'])
  expect(scan.errors).toHaveLength(3)
})

it('refreshes shared catalogs without losing another profile’s writes and rejects invalid version pins', async () => {
  skill(join(root, '.agents/skills'), 'shared-skill')
  const peer = new SkillLibrary(join(root, 'managed'), () => [], root)
  const generation = peer.list().generation
  let changed = false
  const release = peer.subscribe(() => { changed = true })
  try {
    const id = (await adopt((await library.discover('')).items[0]!)).entries[0]!.id
    await expect(peer.change(generation, { kind: 'delete', id })).rejects.toThrow(/changed/)
    await expect(set(id, a, 'on', 42)).rejects.toThrow(/revision/)
    await expect.poll(() => changed, { timeout: 5000 }).toBe(true)
    expect(peer.list().entries.map(e => e.id)).toEqual([id])
  } finally { release(); peer.close() }
}, 10000)

it('uses the real Harness registry to mask native skills, invalidate the cache and load the correct workspace', async () => {
  const dir = skill(join(path, '.agents/skills'), 'test-skill')
  const item = (await library.discover(a)).items[0]!
  const id = (await adopt(item)).entries[0]!.id
  const ctx = new Context()
  const registry = new SkillRegistry(ctx)
  const key = {}
  const scope = createScope(ctx, key)
  try {
    const binding = scope.ctx.inject(['skills'], child => {
      child.skills.register({ name: item.name, description: 'Original', content: 'Native', source: 'runtime' })
      child.skills.registerProvider(control => {
        const dispose = library.subscribe(control.invalidate)
        control.signal.addEventListener('abort', dispose)
        return provider(library, 'worker')
      })
    })
    await binding
    const opts = { scope: key, cwd: join(root, 'worktree') }
    const list = () => registry.list(opts)
    const get = () => registry.get(item.name, opts)
    expect((await list()).filter(isModelInvocable)).toHaveLength(0)
    expect((await list()).filter(isUserInvocable)).toHaveLength(0)
    expect(await get()).toBeUndefined()
    await set(id, a, 'on')
    expect((await list()).filter(isModelInvocable)).toHaveLength(1)
    const selected = await get()
    expect(selected?.content).toBe('First')
    expect(selected?.resourceBase).toEqual({ kind: 'directory', path: expect.stringContaining('packages') })
    expect(selected?.resourceBase).not.toEqual({ kind: 'directory', path: dir })
    await set(id, a, 'off')
    expect(await get()).toBeUndefined()
    await binding.dispose()
  } finally {
    await scope.dispose()
  }
})

it('keeps collection membership by skill identity, scope and revision across updates and restarts', async () => {
  skill(join(root, '.agents/skills'), 'shared')
  skill(join(path, '.agents/skills'), 'local')
  const shared = (await adopt((await library.discover('')).items[0]!)).entries[0]!
  const local = (await adopt((await library.discover(a)).items[0]!)).entries[1]!
  const group = { kind: 'save-collection', workspace: '', name: 'checks', title: 'Checks', members: [{ id: shared.id }] } as const
  const save = (workspace: string, ...ids: string[]) => change({ ...group, workspace, members: ids.map(id => ({ id })) })
  await expect(save('', local.id)).rejects.toThrow(/visible/)
  await expect(save(b, local.id)).rejects.toThrow(/visible/)
  await expect(save(a, shared.id, shared.id)).rejects.toThrow(/Duplicate/)
  await expect(save(a)).rejects.toThrow()
  await expect(change({ ...group, members: [{ id: shared.id, revision: 9 }] })).rejects.toThrow(/revision/)
  await save('', shared.id)
  const state = await save(a, shared.id, local.id)
  expect(library.queryCollections(b).map(c => c.reference)).toEqual(['global:checks'])
  expect(library.queryCollections(a).map(c => c.reference)).toEqual(['global:checks', 'project:checks'])
  expect(library.querySkills(a).some(s => s.enabled)).toBe(false)
  await change({ ...group, workspace: a, title: 'Updated', members: [{ id: local.id, revision: 1 }] })
  const remove = { kind: 'delete-collection', workspace: a, name: 'checks' } as const
  await expect(library.change(state.generation, remove)).rejects.toThrow(/changed/)
  library.close()
  open()
  expect(library.queryCollections(a)[1]).toEqual({ reference: 'project:checks', title: 'Updated', revision: 2,
    members: [{ id: local.id, revision: 1 }] })
  await change(remove)
  expect(library.queryCollections(a)).toEqual(library.queryCollections(''))
  const current = library.list()
  expect(current.entries).toHaveLength(2)
  await expect(change(remove)).rejects.toThrow(/Unknown/)
  expect(library.list().generation).toBe(current.generation)
})
