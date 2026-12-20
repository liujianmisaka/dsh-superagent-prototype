import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { defaults, discoverPlugins, ExtensionConflict, Extensions, parsePlugin } from '../src/app/extensions.ts'
import { Store } from '../src/app/store.ts'
import { Prompts } from '../src/app/prompts.ts'
import { emptyExtensions, resolveSkills, STAGES, type ExtensionConfig } from '../src/extensions.ts'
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
  const config: ExtensionConfig = { plugins: [entry, { enabled: true, plugin: parsePlugin(markdown) }], overrides: {} }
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
  const config: ExtensionConfig = { plugins: [{ plugin: replacement, enabled: true }, { plugin: parsePlugin(markdown), enabled: true }],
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

it('keeps per-project versions across restart and restores without rewriting previous prompts or accepting stale edits', () => {
  const path = join(root, 'db')
  const store = new Store(path)
  try {
    const prompts = new Prompts(store, () => 100000, () => undefined, () => false, true)
    prompts.save({ ...prompts.current().config, skills: { legacy: 'Existing' } }, 0, 'panel')
    const registry = prompts.extensions
    registry.save({ baseRevision: 0, config: { plugins: [entry], overrides: {} } })
    expect(() => registry.save({ baseRevision: 0, config: emptyExtensions() })).toThrow(ExtensionConflict)
    for (const config of [{ plugins: [entry, entry], overrides: {} }, { plugins: [], overrides: { other: {} } },
      { plugins: [{ ...entry, plugin: { ...plugin, command: 'test' } }], overrides: {} }]) {
      expect(() => registry.save({ baseRevision: 1, config })).toThrow()
    }
    expect(() => new Extensions(store, () => 100).save({ baseRevision: 1, config: registry.current().config })).toThrow('limit')
    expect(registry.current().revision).toBe(1)
  } finally { store.close() }
  const reopened = new Store(path), second = new Store(join(root, 'other'))
  try {
    const prompts = new Prompts(reopened, () => 100000, () => undefined, () => false, true)
    const registry = prompts.extensions
    expect(registry.current().config.plugins).toEqual([entry])
    registry.save({ baseRevision: 1, config: registry.view([], true, 0).shown.config })
    expect(registry.view([], true, 1).shown.config.plugins).toEqual([entry])
    expect(registry.current()).toMatchObject({ revision: 2, config: emptyExtensions() })
    expect(prompts.current()).toMatchObject({ revision: 1, config: { skills: { legacy: 'Existing' } } })
    expect(new Extensions(second, () => 100000).current()).toMatchObject({ revision: 0, config: emptyExtensions() })
  } finally { second.close(); reopened.close() }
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
