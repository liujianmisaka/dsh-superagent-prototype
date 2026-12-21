/** Read a bounded UTF-8 source file only inside the selected project's trusted checkout or ticket workspace. */
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { executionRoot } from './execution-environment.ts'
import type { HttpHost } from './http.ts'

export const previewRequest = z.object({
  path: z.string().min(1).max(4096),
  ticket: z.string().min(1).max(200).optional(),
  issue: z.number().int().positive().optional(),
}).strict()
export type PreviewRequest = z.infer<typeof previewRequest>
export interface SourcePreview { path: string; text: string; workspace: boolean }

const maxBytes = 512 * 1024
const sourceName = /^(?:Dockerfile|Makefile|CMakeLists\.txt|LICENSE|README|[\s\S]+\.(?:md|mdx|txt|rst|adoc|[cm]?[jt]sx?|vue|svelte|css|s[ca]ss|less|html?|xml|svg|xaml|axaml|jsonc?|ya?ml|toml|sql|graphql|sh|bash|ps1|bat|cmd|pyi?|rb|go|rs|swift|java|kt|scala|php|lua|dart|c|cc|cpp|cxx|ixx|cppm|h|hh|hpp|hxx|cs|fs|csproj|sln|props|targets|cmake|diff|patch))$/i
function allowed(part: string) {
  return part && !part.startsWith('.') && !/[. ]$|[:*?"<>|\x00-\x1f]/.test(part)
    && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)
    && !/(?:^|[-_.])(?:credentials?|secrets?|passwords?|tokens?|private[-_]?key|id_rsa)(?:[-_.]|$)/i.test(part)
}

async function readInside(root: string, path: string, workspace: boolean): Promise<SourcePreview | undefined> {
  const local = relative(root, resolve(root, path))
  const parts = local.split(sep)
  if (isAbsolute(local) || !parts.every(allowed) || !sourceName.test(basename(local))) return
  // Refuse links, junctions and aliases, including a replaced worktree root.
  let file = resolve(root)
  if (relative(file, await realpath(file)) !== '' || (await lstat(file)).isSymbolicLink()) return
  for (const part of parts) {
    file = join(file, part)
    if ((await lstat(file)).isSymbolicLink()) return
  }
  const before = await lstat(file, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.size > maxBytes || relative(file, await realpath(file)) !== '') return
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1n || stat.size > maxBytes) return
    const bytes = Buffer.alloc(Number(stat.size))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== bytes.length || bytes.includes(0)) return
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (/-----BEGIN [^-\n]*PRIVATE KEY-----/.test(text) || text.split('\n').length > 12000) return
    return { path: parts.join('/'), workspace, text }
  } finally { await handle.close() }
}

export async function sourcePreview(host: Pick<HttpHost, 'machine' | 'store' | 'issues' | 'configured'>, request: PreviewRequest) {
  const { ticket, issue } = request
  const path = request.path.replaceAll('\\', '/')
  if (!host.configured() || path.startsWith('//') || /[\x00-\x1f]|(?:^|\/)\.\.(?:\/|$)/.test(path)
    || /:/.test(path.replace(/^[a-z]:\//i, '')) || (process.platform === 'win32' && path.startsWith('/'))) return
  const roots = new Set<string>()
  const repo = host.machine.localRepository
  // An agent reply can refer to an absolute path in any of this issue's linked worktrees.
  const linked = issue ? host.issues?.detail(issue).tickets : undefined
  if (issue && (!linked || (ticket && !linked.some(t => t.id === ticket)))) return
  const ids = ticket ? [ticket] : isAbsolute(path) ? linked?.map(t => t.id) ?? [] : []
  const work = executionRoot(host.store.settings(), host.machine.stateDir)
  for (const id of ids) {
    const record = host.store.tickets.get(id)
    if (!record) return
    const execution = record.execution
    if (execution && allowed(execution.name) && basename(execution.name) === execution.name
      && relative(join(work, execution.name), execution.directory) === '') roots.add(execution.directory)
  }
  if (repo) roots.add(repo)
  for (const root of roots) {
    try {
      const result = await readInside(root, path, root !== repo)
      if (result) return result
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
  }
}
