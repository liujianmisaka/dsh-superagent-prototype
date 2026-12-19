/** Local Git operations use immutable commit IDs and argument vectors, including on Windows. */
import { lstat } from 'node:fs/promises'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory } from './environment.ts'
import type { Commands } from './commands.ts'

function commit(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw new Error('Expected a Git commit ID')
  return value
}

export async function localBase(commands: Commands): Promise<string> {
  const { repository, localRef } = commands.deployment
  return commit((await commands.git(['rev-parse', '--verify', '--end-of-options', `${localRef || 'HEAD'}^{commit}`], repository)).trim())
}

export async function readLocalPath(commands: Commands, base: unknown, path: string, directory: boolean): Promise<string> {
  const root = commands.deployment.repository
  const name = directory && (path === '.' || path === '/') ? '' : path
  if (/[:\\\0]/.test(name) || (name || !directory) && name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Expected a repository-relative path')
  const object = `${commit(base ?? await localBase(commands))}:${name}`
  if (directory) return commands.git(['ls-tree', '--name-only', object], root)
  if ((await commands.git(['cat-file', '-t', object], root)).trim() !== 'blob') throw new Error('Expected a file')
  if (Number(await commands.git(['cat-file', '-s', object], root)) > 1024 * 1024) throw new Error('File exceeds 1 MiB')
  return commands.git(['cat-file', 'blob', object], root)
}

/** Never adopt a directory left by another ticket or a failed checkout on a different branch. */
export async function prepareLocalWorktree(subprocess: SubprocessRuntime, root: string, execution: { name: string; directory: string },
  base: unknown, ref: string | undefined, signal: AbortSignal): Promise<void> {
  const { name, directory } = execution
  const branch = 'agent/' + name
  const git = async (cwd: string, ...args: string[]) => (await runAsWorker(subprocess, ['git', ...args], cwd, signal)).trim()
  const existing = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!existing) {
    const sha = commit(base ?? await git(root, 'rev-parse', '--verify', '--end-of-options', `${ref || 'HEAD'}^{commit}`))
    await git(root, 'worktree', 'add', '-b', branch, directory, sha)
  } else if (!existing.isDirectory()) throw new Error('Expected a worktree directory')
  const common = (cwd: string) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  if (!sameDirectory(await git(directory, 'rev-parse', '--show-toplevel'), directory)
    || !sameDirectory(await common(root), await common(directory))
    || await git(directory, 'symbolic-ref', '--short', 'HEAD') !== branch) throw new Error('Worktree does not belong to this ticket')
}
