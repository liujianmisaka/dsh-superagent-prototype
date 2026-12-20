import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { defaults, discoverPlugins, StageConflict, WorkflowStages } from '../src/app/stages.ts'
import { parsePlugin } from '../packages/dsh-skill-manager/src/manifests.ts'
import { SkillLibrary, PluginConflict } from '../packages/dsh-skill-manager/src/library.ts'
import { Store } from '../src/app/store.ts'
import { Prompts } from '../src/app/prompts.ts'
import { resolveSkills, STAGES, type StageLayers } from '../src/stages.ts'
import { Commands } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'

const yaml = `apiVersion: 1
id: team
name: Team
version: 1.2.0
contributes:
  skills:
    - stage: review
      content: Look for lost updates.`
const markdown = '---\nname: database\ndescription: Database review\nstage: review\n---\nCheck migrations.'
const plugin = parsePlugin(yaml)
const entry = { enabled: true, plugin }
let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'extension test ')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('resolves all built-ins, then enabled plugins in order, then project policy without shadowing team skills', () => {
  const config: StageLayers = { plugins: [{ ...entry }, { enabled: true, plugin: parsePlugin(markdown) }], overrides: {} }
  const review = () => resolveSkills(defaults, config, ['stage-review']).find(item => item.stage === 'review')!
  expect(resolveSkills(defaults, config, []).map(row => row.stage)).toEqual(STAGES)
  expect(review()).toMatchObject({ name: 'stage-stage-review', sources: ['builtin-development', 'team', 'database'] })
  config.plugins[0]!.enabled = false
  expect(review().content).not.toContain('lost updates')
  config.overrides.review = { mode: 'extend', content: 'Test v2' }
  expect(review().content.endsWith('Check migrations.\n\nTest v2')).toBe(true)
  config.overrides.review.mode = 'replace'
  expect(review()).toMatchObject({ content: 'Test v2', sources: ['project'] })
  delete config.overrides.review
  expect(review().content).toContain('Check migrations.')
})

it('permits manifest replacement before later extensions and the final project layer', () => {
  const replacement = parsePlugin(yaml.replace('stage: review', 'stage: review\n      mode: replace'))
  const config: StageLayers = { plugins: [{ plugin: replacement, enabled: true }, { plugin: parsePlugin(markdown), enabled: true }],
    overrides: { review: { mode: 'extend', content: 'Additional' } } }
  expect(resolveSkills(defaults, config, []).find(row => row.stage === 'review')).toMatchObject({
    sources: ['team', 'database', 'project'], content: 'Look for lost updates.\n\nCheck migrations.\n\nAdditional'
  })
})

it('accepts standalone Markdown with a chosen slot and rejects executable or malformed input', () => {
  const md = markdown.replace('stage: review\n', '').replaceAll('\n', '\r\n')
  expect(parsePlugin(md, 'design').contributes.skills[0]).toEqual({ stage: 'design', content: 'Check migrations.' })
  expect(parsePlugin(JSON.stringify(plugin))).toEqual(plugin)
  for (const invalid of [md, yaml + '\nactivate: script.js', yaml + '\nid: other', yaml.replace('team', 'builtin-x'),
    yaml.replace('stage: review', 'stage: merge'), yaml.replace('apiVersion: 1', 'apiVersion: 2'), yaml.replace('Team', '!!js code'),
    yaml.replace('Team', '&a Team') + '\nextra: *a', yaml + '\n    - stage: review\n      content: Duplicate',
    yaml.replace('Look for lost updates.', '"   "'), 'x'.repeat(100001)]) expect(() => parsePlugin(invalid)).toThrow()
})

it('stores stage and plugin versions independently, including reopen, stale edits and resets', () => {
  const path = join(root, 'db')
  const catalog = join(root, 'manager')
  const open = () => {
    const store = new Store(path)
    const manager = new SkillLibrary(catalog, () => [], root)
    manager.registerPluginProject({ stateDir: root, title: 'App' })
    const id = manager.list().pluginProjects[0]!.id
    const prompts = new Prompts(store, () => 100000, () => undefined, () => false, true, () => manager.activePlugins(root))
    return { store, manager, id, prompts, stages: prompts.stages }
  }
  const first = open()
  const overrides = { review: { mode: 'extend', content: 'Check Windows.' } }
  try {
    const { stages, prompts, manager, id } = first
    prompts.save({ ...prompts.current().config, skills: { legacy: 'Existing' } }, 0, 'panel')
    stages.save({ baseRevision: 0, overrides })
    expect(() => stages.save({ baseRevision: 0, overrides: {} })).toThrow(StageConflict)
    expect(() => stages.save({ baseRevision: 1, overrides: { invalid: {} } })).toThrow()
    expect(() => stages.save({ baseRevision: 1, overrides, plugins: [] })).toThrow()
    expect(() => new WorkflowStages(first.store, () => 10).save({ baseRevision: 1, overrides })).toThrow('limit')
    for (const rows of [[entry, entry], [{ ...entry, plugin: { ...plugin, command: 'test' } }]])
      expect(() => manager.savePlugins(id, 0, rows)).toThrow()
    manager.savePlugins(id, 0, [entry])
    expect(() => manager.savePlugins(id, 0, [])).toThrow(PluginConflict)
    expect(stages.view([]).history).toHaveLength(2)
    expect(stages.resolve(stages.current(), []).find(row => row.stage === 'review')!.content)
      .toContain('Look for lost updates.\n\nCheck Windows.')
    expect(manager.list().generation).toBe(0)
  } finally { first.store.close(); first.manager.close() }
  const second = open()
  try {
    const { stages, prompts, manager, id } = second
    expect(stages.current()).toMatchObject({ revision: 1, overrides, plugins: [entry], pluginRevision: 1 })
    stages.save({ baseRevision: 1, overrides: stages.view([], 0).overrides })
    expect(manager.plugins(id).plugins).toEqual([entry])
    expect(manager.plugins(id).history).toHaveLength(2)
    manager.savePlugins(id, 1, manager.plugins(id, 0).plugins)
    expect(stages.view([])).toMatchObject({ revision: 2, overrides: {}, plugins: [], pluginRevision: 2 })
    expect(stages.view([], 1).overrides).toEqual(overrides)
    expect(manager.plugins(id, 1).plugins).toEqual([entry])
    expect(prompts.current()).toMatchObject({ revision: 1, config: { skills: { legacy: 'Existing' } } })
    expect(() => manager.plugins('invalid')).toThrow()
    expect(() => manager.plugins(id, 99)).toThrow()
    expect(manager.activePlugins(join(root, 'other')).plugins).toEqual([])
    manager.savePlugins(id, 2, [{ ...entry, enabled: false }])
    expect(manager.activePlugins(root).plugins).toEqual([])
    expect(manager.plugins(id).plugins).toHaveLength(1)
  } finally { second.store.close(); second.manager.close() }
})

it('discovers only committed plugin files and resolves skill directories in the same Git snapshot', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  const dir = join(root, '.superagent/plugins/team')
  mkdirSync(join(dir, 'skills/database'), { recursive: true })
  mkdirSync(join(root, '.superagent/skills/database'), { recursive: true })
  mkdirSync(join(root, '.superagent/plugins/invalid'), { recursive: true })
  const reference = yaml.split('  skills:')[0] + '  skills: [skills/database]'
  writeFileSync(join(dir, 'plugin.yaml'), reference)
  writeFileSync(join(dir, 'skills/database/SKILL.md'), markdown)
  writeFileSync(join(root, '.superagent/skills/database/SKILL.md'), markdown)
  writeFileSync(join(root, '.superagent/plugins/invalid/plugin.yaml'), reference.replace('skills/database', '../secrets'))
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  writeFileSync(join(dir, 'skills/database/SKILL.md'), 'uncommitted')
  const commands = new Commands(() => testDeployment({ repository: root }), {}, new AbortController().signal)
  const { items } = await discoverPlugins(commands)
  expect(items).toHaveLength(3)
  expect(items[0]?.error).toBeTruthy()
  expect(items[1]?.plugin?.contributes.skills).toEqual([{ stage: 'review', content: 'Check migrations.' }])
  expect(items[2]?.plugin?.id).toBe('database')
})
