/** Global identity registry for a multi-project profile. Credentials remain in the GitHub CLI. */
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { executable, type Probe } from '../deployment.ts'
import { runCommand } from '../infra/commands.ts'
import { agentVariables, withoutDirectory, workerBin } from '../infra/environment.ts'
import { ProjectError } from './http.ts'

const name = z.string().trim().min(1).max(80)
const account = z.object({ name, cli: z.string().trim().min(1).max(4096).default('gh'),
  configDir: z.string().trim().max(4096).refine(isAbsolute) }).strict()
const user = z.object({ login: z.string().regex(/^[a-z0-9-]+$/i), id: z.number().int().positive() })
const slug = z.string().trim().regex(/^[a-z0-9-]+\/[a-z0-9_.-]+$/i).max(160).refine(v => !/\/\.{1,2}$/.test(v))
const repo = z.object({ full_name: slug, id: z.number().int().positive(), permissions: z.object({ push: z.boolean() }) })
export const githubTarget = z.strictObject({ accountId: z.string().uuid(), repository: slug })
export type GithubTarget = z.infer<typeof githubTarget>
const change = z.discriminatedUnion('kind', [
  account.extend({ kind: z.literal('add') }),
  z.strictObject({ kind: z.enum(['check', 'remove']), id: z.string().uuid() }),
])
export type AccountChange = z.input<typeof change>
interface Account extends z.output<typeof account> { id: string; login: string; userId: number }
export interface GithubProject extends GithubTarget { repoId: number; account: Account }

/** Return only the repository name. A remote URL may contain credentials. */
export async function githubOrigin(probe: Probe, root: string): Promise<string | null> {
  const git = (...args: string[]) => probe(['git', '-C', root, 'remote', ...args])
  if (!(await git()).split(/\s+/).includes('origin')) return null
  const url = (await git('get-url', 'origin')).trim()
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i.exec(url)?.[1]
  const result = slug.safeParse(match?.replace(/\.git$/i, ''))
  if (!result.success) throw new ProjectError('Use a GitHub.com HTTPS or SSH URL for origin')
  return result.data
}

/** Accept local-only checkouts, but reject an origin pointing at another project. */
export async function verifyOrigin(probe: Probe, root: string, repository: string) {
  const origin = await githubOrigin(probe, root)
  if (origin && origin.toLowerCase() !== repository.toLowerCase())
    throw new ProjectError('Git origin does not match the selected GitHub repository')
}

/** Account metadata only. Pass the configuration directory solely to the selected CLI process. */
export class GithubAccounts {
  constructor(private readonly db: DatabaseSync, private readonly root: string, private readonly signal: AbortSignal) {
    db.exec(`CREATE TABLE IF NOT EXISTS github_account (
      id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, cli TEXT NOT NULL, configDir TEXT NOT NULL,
      login TEXT NOT NULL, userId INTEGER NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS project_github (
      project TEXT PRIMARY KEY REFERENCES project(id), accountId TEXT REFERENCES github_account(id),
      repository TEXT NOT NULL COLLATE NOCASE UNIQUE, repoId INTEGER NOT NULL UNIQUE, active INTEGER NOT NULL)`)
  }
  list() {
    return this.db.prepare('SELECT id,name,login FROM github_account ORDER BY name').all()
      .map(row => ({ id: String(row.id), name: String(row.name), login: String(row.login) }))
  }
  private get(id: string) {
    const a = this.db.prepare('SELECT * FROM github_account WHERE id=?').get(id) as unknown as Account | undefined
    if (!a) throw new ProjectError('Unknown GitHub account')
    return a
  }
  private get path() { return withoutDirectory(process.env.PATH ?? '', workerBin(this.root)) }
  private client(a: Pick<Account, 'cli' | 'configDir'>, signal: AbortSignal) {
    return (args: string[]) => runCommand(a.cli, args, { ...agentVariables(this.root),
      PATH: this.path, GH_HOST: 'github.com', GH_REPO: undefined, GH_CONFIG_DIR: a.configDir, GH_NO_UPDATE_NOTIFIER: '1' }, signal)
  }
  private async verify(a: Pick<Account, 'cli' | 'configDir'>, signal: AbortSignal) {
    const client = this.client(a, signal)
    try {
      const info = user.parse(JSON.parse(await client(['api', 'user'])))
      return { client, info }
    } catch (cause) { throw new ProjectError('GitHub identity check failed. Check the CLI, config directory and login.', { cause }) }
  }
  private async checked(a: Account, signal: AbortSignal) {
    const { client, info } = await this.verify(a, signal)
    if (info.id !== a.userId || info.login.toLowerCase() !== a.login.toLowerCase())
      throw new ProjectError('GitHub login changed in the selected configuration. Restore the registered identity.')
    return client
  }
  async change(raw: unknown) {
    const action = change.parse(raw)
    if (action.kind === 'add') {
      const configDir = await realpath(action.configDir).catch(() => '')
      if (!configDir || !(await stat(configDir)).isDirectory()) throw new ProjectError('Select an existing GitHub CLI configuration directory')
      let cli: string
      try { cli = executable(action.cli, this.path, workerBin(this.root)) }
      catch { throw new ProjectError('GitHub CLI executable not found') }
      const { info } = await this.verify({ cli, configDir }, this.signal)
      if (this.db.prepare('SELECT 1 FROM github_account WHERE name=? OR userId=?').get(action.name, info.id))
        throw new ProjectError('Account name or GitHub identity already registered')
      const id = randomUUID()
      this.db.prepare('INSERT INTO github_account VALUES(?,?,?,?,?,?)').run(id, action.name, cli, configDir, info.login, info.id)
      return { id, login: info.login }
    }
    const a = this.get(action.id)
    if (action.kind === 'check') await this.checked(a, this.signal)
    else {
      if (this.db.prepare('SELECT 1 FROM project_github WHERE accountId=? AND active=1').get(a.id))
        throw new ProjectError('Rebind the projects using this GitHub account before removing it')
      this.db.prepare('DELETE FROM github_account WHERE id=?').run(a.id)
    }
    return { id: a.id, login: a.login }
  }
  private async repository(client: (args: string[]) => Promise<string>, name: string) {
    const info = await client(['api', 'repos/' + name])
      .then(text => repo.parse(JSON.parse(text))).catch(cause => { throw new ProjectError('Cannot read the GitHub repository or its permissions', { cause }) })
    if (!info.permissions.push) throw new ProjectError('GitHub account needs push permission on this repository')
    return info
  }
  async bind(target: GithubTarget, project?: string): Promise<GithubProject> {
    const account = this.get(target.accountId)
    const client = await this.checked(account, this.signal)
    const info = await this.repository(client, target.repository)
    if (this.db.prepare('SELECT 1 FROM project_github WHERE (repoId=? OR repository=?) AND project<>?').get(info.id, info.full_name, project ?? ''))
      throw new ProjectError('GitHub repository already bound to a project')
    const previous = project && this.db.prepare('SELECT repoId FROM project_github WHERE project=?').get(project)
    if (previous && previous.repoId !== info.id) throw new ProjectError('A project cannot reuse issue history for a different GitHub repository')
    return { repository: info.full_name, repoId: info.id, accountId: account.id, account }
  }
  load(project: string): GithubProject | undefined {
    const row = this.db.prepare('SELECT accountId,repository,repoId FROM project_github WHERE project=? AND active=1').get(project)
    if (row) return { repository: String(row.repository), repoId: Number(row.repoId), accountId: String(row.accountId), account: this.get(String(row.accountId)) }
  }
  save(project: string, value?: GithubProject) {
    if (!value) {
      this.db.prepare('UPDATE project_github SET active=0, accountId=NULL WHERE project=?').run(project)
      return
    }
    this.db.prepare(`INSERT INTO project_github VALUES(?,?,?,?,1)
      ON CONFLICT(project) DO UPDATE SET accountId=excluded.accountId,repository=excluded.repository,active=1`)
      .run(project, value.accountId, value.repository, value.repoId)
  }
  private verified = new WeakMap<GithubProject, number>()
  async run(binding: GithubProject, args: string[], signal: AbortSignal) {
    const client = await this.checked(binding.account, signal)
    // Never deliver a queued reply to a new repository that reused the old name.
    const write = args.some(flag => ['--method', '-X', '-f', '-F', '--field', '--raw-field'].includes(flag))
    if (write || (this.verified.get(binding) ?? 0) <= Date.now()) {
      const repo = await this.repository(client, binding.repository)
      if (repo.id !== binding.repoId || repo.full_name.toLowerCase() !== binding.repository.toLowerCase())
        throw new ProjectError('GitHub repository identity changed. Check the project binding.')
      this.verified.set(binding, Date.now() + 60000)
    }
    return client(args)
  }
}
