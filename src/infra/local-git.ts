/** Local Git operations use immutable commit IDs and argument vectors, including on Windows. */
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { covers } from '../workflow.ts'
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

/** Integrate validated deliveries without checking out a branch or changing the operator's index. */
export async function integrateWorkflow(commands: Commands, runId: string, node: string, attempt: number,
  base: string, head: string, current: string, writes: string[]): Promise<string> {
  const git = (...args: string[]) => commands.git(args, commands.deployment.repository)
  commit(base)
  commit(head)
  commit(current)
  if (!writes.length) {
    if (head !== base) throw new Error('Read-only stage changed HEAD')
    return current
  }
  await git('merge-base', '--is-ancestor', base, head)
  if ((await git('rev-list', '--merges', '--max-count=1', base + '..' + head)).trim())
    throw new Error('Deliver linear commits based on the supplied snapshot')
  const verify = async (from: string, to: string) => {
    const files = (await git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', from, to, '--')).split('\0').filter(Boolean)
    if (!files.length) throw new Error('Expected committed changes')
    const outside = files.find(file => !writes.some(scope => covers(scope, file)))
    if (outside) throw new Error('Outside approved write paths: ' + outside)
  }
  await verify(base, head)
  let result = head
  if (current !== base) {
    // Disjoint scopes only require a trivial three-way merge. A private index also works on Git 2.34.
    const temp = await mkdtemp(join(tmpdir(), 'superagent-index-'))
    let tree: string
    try {
      const index = commands.withGitIndex(join(temp, 'index'))
      await index.git(['read-tree', '-i', '-m', base, current, head], commands.repository)
      if (await index.git(['ls-files', '--unmerged'], commands.repository))
        throw new Error('Conflicting workflow deliveries. Retry from the latest integrated commit.')
      tree = commit((await index.git(['write-tree'], commands.repository)).trim())
    } finally { await rm(temp, { recursive: true, force: true }) }
    result = commit((await git('-c', 'user.name=SuperAgent', '-c', 'user.email=workflow@localhost',
      'commit-tree', tree, '-p', current, '-p', head, '-m', 'Workflow ' + runId + ' / ' + node)).trim())
    await verify(current, result)
  }
  await git('update-ref', 'refs/superagent/runs/' + runId + '/' + node + '-' + attempt, result)
  return result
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
