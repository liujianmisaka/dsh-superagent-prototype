import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { parseDocument } from 'yaml'
import type { Metadata, Workspace } from './types.ts'

export const canonical = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
export function inside(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const names = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export function manifest(markdown: string) {
  const text = markdown.replace(/^\uFEFF/, '')
  const match = /^---\s*?\r?\n([\s\S]+?)\r?\n---[ \t]*\r?\n([\s\S]+)$/.exec(text)
  if (!match || match[1]!.length > 65536 || !match[2]!.trim()) throw new Error('Expected YAML frontmatter and a Markdown body')
  const yaml = parseDocument(match[1]!, { schema: 'core', prettyErrors: false })
  if (yaml.errors.length || yaml.warnings.length) throw new Error('Invalid SKILL.md metadata')
  const data = yaml.toJS({ maxAliasCount: 0 })
  if (typeof data?.name !== 'string' || data.name.length > 100 || !names.test(data.name))
    throw new Error('Expected a lowercase kebab-case skill name')
  const version = data.version ?? data.metadata?.version
  return {
    name: data.name as string,
    description: (typeof data.description === 'string' && data.description.trim() || data.name as string).slice(0, 2000),
    version: typeof version === 'string' || typeof version === 'number' ? String(version).slice(0, 100) : undefined,
    modelInvocable: data['disable-model-invocation'] !== true,
    userInvocable: data['user-invocable'] !== false,
    content: match[2]!,
  }
}
export interface File { path: string; data?: Buffer; mode: number }
export async function bundle(root: string) {
  const files: File[] = []
  const hash = createHash('sha256')
  let bytes = 0, executable = false
  const visit = async (path: string, depth: number) => {
    if (depth > 16 || files.length >= 1000) throw new Error('Skill exceeds depth or file limit')
    const full = join(root, path)
    const stat = await lstat(full)
    if (stat.isSymbolicLink() || canonical(await realpath(full)) !== canonical(full)) throw new Error('Symbolic links and junctions are not imported')
    if (/(^|\/)(\.git|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc)$/i.test(path)) throw new Error('Remove private metadata from the skill before importing')
    if (stat.isDirectory()) {
      if (path) {
        hash.update(JSON.stringify(['directory', path]))
        files.push({ path, mode: 0o700 })
      }
      for (const name of (await readdir(full)).sort()) await visit(path ? path + '/' + name : name, depth + 1)
      return
    }
    if (!stat.isFile() || !path || stat.nlink > 1) throw new Error('Only regular, unlinked files are supported')
    const limit = 32 * 1024 * 1024
    if (bytes + stat.size > limit || path === 'SKILL.md' && stat.size > 1024 * 1024) throw new Error('Skill exceeds size limit')
    const data = await readFile(full)
    bytes += data.length
    if (bytes > limit) throw new Error('Skill exceeds size limit')
    const mode = stat.mode & 0o111 ? 0o700 : 0o600
    if (mode === 0o700 || /(^|\/)scripts\/|\.(sh|ps1|bat|cmd|exe|dll|py|js|mjs|ts|so|jar|rb|com)$/i.test(path)) executable = true
    hash.update(JSON.stringify([path, data.length, mode])).update(data)
    files.push({ path, data, mode })
  }
  await visit('', 0)
  const markdown = files.find(f => f.path === 'SKILL.md')?.data
  if (!markdown) throw new Error('SKILL.md missing')
  const { content, ...meta } = manifest(new TextDecoder('utf-8', { fatal: true }).decode(markdown))
  const metadata: Metadata = { ...meta, files: files.filter(f => f.data).length, bytes, executable, hash: hash.digest('hex') }
  return { files, metadata, content }
}

const shared = [
  ['.agents/skills', 'Codex · Antigravity'],
  ['.codex/skills', 'Codex'],
  ['.claude/skills', 'Claude Code'],
  ['.agent/skills', 'Antigravity'],
  ['.gemini/skills', 'Gemini CLI'],
  ['.cursor/skills', 'Cursor'],
  ['.dsh/skills', 'Harness'],
  ['.superagent/skills', 'SuperAgent'],
] as const
const global = [
  ['.gemini/config/skills', 'Antigravity'],
  ['.gemini/antigravity/skills', 'Antigravity'],
  ['.codex/plugins/cache', 'Codex Plugin'],
  ['.claude/plugins/cache', 'Claude Plugin'],
  ['.gemini/config/plugins', 'Antigravity Plugin'],
] as const
export interface Location { workspace: string; source: string; path: string }

/** Only visit known skill roots. Plugin caches can contain unrelated files outside skills/. */
export async function locations(workspace: Workspace, error: (path: string, cause: unknown) => void) {
  const found: Location[] = []
  const seen = new Set<string>()
  const root = await realpath(workspace.path)
  let visited = 0
  for (const [dir, source] of [...shared, ...(workspace.id ? [] : global)]) {
    const visit = async (path: string, depth: number, skills: boolean) => {
      if (depth > 8 || visited >= 8000) return
      visited++
      try {
        const info = await lstat(path)
        if (info.isSymbolicLink() || canonical(await realpath(path)) !== canonical(path)) throw new Error('Skipped link or junction')
        if (!info.isDirectory() || seen.has(canonical(path))) return
        seen.add(canonical(path))
        const children = await readdir(path, { withFileTypes: true })
        if (skills && children.some(child => child.name === 'SKILL.md')) {
          found.push({ workspace: workspace.id, path, source })
          return
        }
        for (const child of children) {
          if (['.git', 'node_modules', '.venv', '__pycache__'].includes(child.name)) continue
          if (child.isSymbolicLink()) error(join(path, child.name), 'Skipped link or junction')
          else if (child.isDirectory()) await visit(join(path, child.name), depth + 1, skills || child.name === 'skills')
        }
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') error(path, cause)
      }
    }
    await visit(join(root, dir), 0, !source.endsWith(' Plugin'))
  }
  if (visited >= 8000) error(root, 'Discovery directory limit reached')
  return found
}
