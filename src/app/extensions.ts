/** Project-scoped, data-only extension registry. No module loading, shell hooks or filesystem paths from HTTP. */
import { readFileSync } from 'node:fs'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { STAGES, emptyExtensions, resolveSkills, type ExtensionConfig, type Plugin, type Stage } from '../extensions.ts'
import { KV } from '../kv.ts'
import { packagePath } from '../infra/paths.ts'
import { localBase } from '../infra/local-git.ts'
import type { Commands } from '../infra/commands.ts'
import type { Store } from './store.ts'
import { Versions } from './versions.ts'

/** Refused manifest or configuration. */
export class ExtensionError extends Error {}
/** Concurrent project edit detected before commit. */
export class ExtensionConflict extends Error {}

const id = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).refine(value => value !== 'project' && value !== 'constructor')
const content = z.string().trim().min(1).max(32000).refine(text => !text.includes('\0'))
const mode = z.enum(['extend', 'replace'])
const skill = z.strictObject({ stage: z.enum(STAGES), content, mode: mode.optional() })
const metadata = {
  apiVersion: z.literal(1), id, name: z.string().trim().min(1).max(100),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).max(40)
}
const manifest = z.strictObject({
  ...metadata, contributes: z.strictObject({ skills: z.array(skill).min(1).max(STAGES.length) })
}).refine(plugin => new Set(plugin.contributes.skills.map(item => item.stage)).size === plugin.contributes.skills.length,
  'One contribution per stage per plugin')
const external = manifest.refine(plugin => !plugin.id.startsWith('builtin-'), 'Reserved plugin ID')
const settings = z.strictObject({
  plugins: z.array(z.strictObject({ enabled: z.boolean(), plugin: external })).max(32),
  overrides: z.partialRecord(z.enum(STAGES), z.strictObject({ mode, content }))
}).refine(config => new Set(config.plugins.map(entry => entry.plugin.id)).size === config.plugins.length, 'Duplicate plugin ID')

function yaml(text: string): unknown {
  if (text.length > 100000) throw new ExtensionError('Manifest exceeds 100000 characters')
  try {
    const doc = parseDocument(text, { schema: 'core', prettyErrors: false })
    if (doc.errors.length || doc.warnings.length) throw new Error()
    return doc.toJS({ maxAliasCount: 0 })
  } catch { throw new ExtensionError('Invalid YAML. Use a single document without aliases, duplicate keys or custom tags.') }
}

export const defaults: Plugin = manifest.parse(yaml(readFileSync(packagePath('skills', 'defaults.yaml'), 'utf8')))
if (defaults.contributes.skills.length !== STAGES.length) throw new Error('Incomplete default skill set')

/** Import a standalone SKILL.md or an inline YAML/JSON plugin. */
export function parsePlugin(text: string, stage?: Stage): Plugin {
  const md = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/.exec(text.trim())
  if (!md) return external.parse(yaml(text))
  const header = z.strictObject({ name: id, description: z.string().max(1000).optional(),
    version: z.string().optional(), mode: mode.optional(), stage: z.enum(STAGES).optional() }).parse(yaml(md[1]!))
  return external.parse({ apiVersion: 1, id: header.name, name: header.name, version: header.version ?? '1.0.0',
    contributes: { skills: [{ stage: header.stage ?? stage, content: md[2], mode: header.mode }] } })
}

export interface ExtensionVersion { revision: number; savedAt: string; config: ExtensionConfig }

/** Stores validated snapshots independently of legacy team prompts. */
export class Extensions {
  private readonly versions: Versions<ExtensionVersion>
  constructor(store: Store, private readonly limit: () => number) {
    this.versions = new Versions(store, KV.extensions.revision, KV.extensions.version)
  }
  current(): ExtensionVersion {
    return this.versions.current() ?? { revision: 0, savedAt: '', config: emptyExtensions() }
  }
  view(teamNames: string[], local: boolean, revision?: number) {
    const current = this.current()
    const shown = revision === undefined ? current : revision === 0 ? { revision, savedAt: '', config: emptyExtensions() } : this.versions.get(revision)
    if (!shown) throw new ExtensionError('Unknown extension version')
    return { current, shown, defaults, teamNames, local, limit: this.limit() }
  }
  resolve(config: ExtensionConfig, teamNames: string[]) { return resolveSkills(defaults, config, teamNames) }
  save(body: unknown): ExtensionVersion {
    const { baseRevision, config } = z.strictObject({ baseRevision: z.number().int().nonnegative(), config: settings }).parse(body)
    if (JSON.stringify(config).length > this.limit()) throw new ExtensionError('Extension configuration exceeds the project character limit')
    return this.versions.save(revision => {
      if (revision !== baseRevision + 1) throw new ExtensionConflict('Extension version changed. Reload before saving.')
      return { revision, savedAt: new Date().toISOString(), config }
    })
  }
}

/** Inspect only tracked regular blobs in the configured revision. Scanning never changes the active registry. */
export async function discoverPlugins(commands: Commands) {
  const base = await localBase(commands)
  const git = (...args: string[]) => commands.git(args, commands.deployment.repository)
  const listing = await git('ls-tree', '-rlz', base, '--', '.superagent/plugins', '.superagent/skills')
  const files = new Map<string, { oid: string; size: number }>()
  const resources = new Map<string, { oid: string; size: number }>()
  for (const row of listing.split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\s+(\d+)\t(\.superagent\/(?:plugins\/[a-z][a-z0-9-]*\/(?:plugin\.ya?ml|skills\/[a-z][a-z0-9-]*\/SKILL\.md)|skills\/[a-z][a-z0-9-]*\/SKILL\.md))$/.exec(row)
    if (!match) continue
    const path = match[3]!
    const target = path.startsWith('.superagent/plugins/') && path.endsWith('/SKILL.md') ? resources : files
    target.set(path, { oid: match[1]!, size: Number(match[2]) })
  }
  if (files.size > 32) throw new ExtensionError('Scan limit exceeded (32 files)')
  const items: { path: string; plugin?: Plugin; error?: string }[] = []
  let total = 0
  const read = (file: { oid: string; size: number }) => {
    if (file.size > 100000 || (total += file.size) > 512000) throw new ExtensionError('File or scan size exceeded')
    return git('cat-file', 'blob', file.oid)
  }
  for (const [path, file] of files) {
    try {
      const text = await read(file)
      if (path.endsWith('/SKILL.md')) {
        items.push({ path, plugin: parsePlugin(text) })
        continue
      }
      // Resolve only literal skills/<id> directories from this plugin's tracked tree.
      const parsed = z.strictObject({ ...metadata,
        contributes: z.strictObject({ skills: z.array(z.union([skill, z.string().regex(/^skills\/[a-z][a-z0-9-]*$/)])).max(STAGES.length) })
      }).parse(yaml(text))
      const skills = []
      for (const source of parsed.contributes.skills) {
        if (typeof source !== 'string') { skills.push(source); continue }
        const resource = resources.get(path.slice(0, path.lastIndexOf('/') + 1) + source + '/SKILL.md')
        if (!resource) throw new ExtensionError('Missing skill directory: ' + source)
        const child = await read(resource)
        if (!child.startsWith('---')) throw new ExtensionError('Expected SKILL.md front matter')
        skills.push(...parsePlugin(child).contributes.skills)
      }
      items.push({ path, plugin: external.parse({ ...parsed, contributes: { skills } }) })
    } catch (error) {
      items.push({ path, error: error instanceof ExtensionError ? error.message : 'Invalid plugin or missing skill stage' })
    }
  }
  return { base, items }
}
