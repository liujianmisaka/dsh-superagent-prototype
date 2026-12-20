/** Verified GitLab accounts and durable checkout-to-project identity reservations. */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { CliError } from '../infra/commands.ts'
import { ProjectError } from './http.ts'
import { CredentialStore } from './credential-store.ts'
import { GitlabClient, gitlabSite, type gitlabTarget, type GitlabProject } from './gitlab-client.ts'

const id = z.string().uuid()
const token = z.string().trim().min(1).max(4096).regex(/^[!-~]+$/)
const action = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), name: z.string().trim().min(1).max(80), site: z.string().trim().max(1024), token }),
  z.strictObject({ kind: z.literal('rotate'), id, token }),
  z.strictObject({ kind: z.enum(['check','remove']), id }),
])
export type GitlabChange = z.input<typeof action>
export interface Account { id: string; name: string; site: string; userId: number; login: string }
async function checked<T>(work: () => Promise<T>) {
  try { return await work() }
  catch (error) {
    if (error instanceof ProjectError) throw error
    throw new ProjectError(error instanceof CliError ? error.message : 'Cannot verify GitLab. Check site URL, account and API v4 access.')
  }
}

/** All mutations run under the project manager's profile-wide serialization lock. */
export class GitlabAccounts {
  private readonly secrets: CredentialStore
  constructor(private readonly db: DatabaseSync, root: string, private readonly signal: AbortSignal,
    private readonly invalidate: (id: string, refresh: boolean) => void) {
    this.secrets = new CredentialStore(root, 'gitlab')
    db.exec('CREATE TABLE IF NOT EXISTS gitlab_account(id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE UNIQUE,' +
      'site TEXT NOT NULL,userId INTEGER NOT NULL,login TEXT NOT NULL, UNIQUE(site,userId));' +
      'CREATE TABLE IF NOT EXISTS project_gitlab(project TEXT PRIMARY KEY REFERENCES project(id), accountId TEXT REFERENCES gitlab_account(id),' +
      'site TEXT NOT NULL, projectId INTEGER NOT NULL, binding TEXT)')
  }
  list() {
    return this.db.prepare('SELECT id,name,site,userId,login FROM gitlab_account ORDER BY name').all() as unknown as Account[]
  }
  private account(id: string) {
    const account = this.list().find(a => a.id === id)
    if (!account) throw new ProjectError('Unknown GitLab account')
    return account
  }
  change(raw: unknown, mounted: (id: string) => boolean) {
    const input = action.parse(raw)
    return checked(async () => {
      if (input.kind === 'add') {
        const site = gitlabSite(input.site)
        const me = await new GitlabClient(site, input.token, this.signal).identity()
        if (this.db.prepare('SELECT 1 FROM gitlab_account WHERE name=? OR (site=? AND userId=?)').get(input.name, site, me.userId))
          throw new ProjectError('GitLab account label or identity already registered')
        const id = randomUUID()
        await this.secrets.put(id, input.token)
        try { this.db.prepare('INSERT INTO gitlab_account VALUES(?,?,?,?,?)').run(id, input.name, site, me.userId, me.login) }
        catch (error) { await this.secrets.remove(id); throw error }
        return { id, login: me.login }
      }
      const a = this.account(input.id)
      if (input.kind === 'remove') {
        if (mounted(a.id) || this.db.prepare('SELECT 1 FROM project_gitlab WHERE accountId=?').get(a.id))
          throw new ProjectError('Unbind the GitLab account and restart before removing it')
        await this.secrets.remove(a.id)
        this.db.prepare('DELETE FROM gitlab_account WHERE id=?').run(a.id)
      } else {
        const me = input.kind === 'rotate'
          ? await new GitlabClient(a.site, input.token, this.signal).identity(a.userId)
          : (await this.verified(a, this.signal)).me
        if (input.kind === 'rotate') {
          await this.secrets.put(a.id, input.token)
          this.invalidate(a.id, true)
        }
        this.db.prepare('UPDATE gitlab_account SET login=? WHERE id=?').run(me.login, a.id)
        a.login = me.login
      }
      return { id: a.id, login: a.login }
    })
  }
  private async verified(a: Account, signal: AbortSignal) {
    try {
      const api = new GitlabClient(a.site, await this.secrets.get(a.id), signal)
      const me = await api.identity(a.userId)
      return { api, me }
    } catch (error) {
      // Only an authoritative failure of the stored credential revokes sibling snapshots.
      if (!signal.aborted && (error instanceof ProjectError || error instanceof CliError && [401,403,404].includes(error.code ?? 0)))
        this.invalidate(a.id, false)
      throw error
    }
  }
  async client(id: string, signal: AbortSignal) {
    return (await this.verified(this.account(id), signal)).api
  }
  projects(raw: unknown) {
    const { accountId, query, page } = z.strictObject({ accountId: id, query: z.string().trim().max(200), page: z.number().int().positive() }).parse(raw)
    return checked(async () => (await this.client(accountId, this.signal)).projects(query, page))
  }
  bind(target: z.output<typeof gitlabTarget>, project: string) {
    return checked(async () => {
      const { site, login, userId } = this.account(target.accountId)
      const api = await this.client(target.accountId, this.signal)
      const remote = await api.project(target.project)
      const previous = this.db.prepare('SELECT site,projectId FROM project_gitlab WHERE project=?').get(project)
      if (previous && (previous.site !== site || previous.projectId !== remote.id))
        throw new ProjectError('This checkout has history for another GitLab project. Use a separate checkout.')
      const binding: GitlabProject = { accountId: target.accountId, site, userId, login, projectId: remote.id,
        path: remote.path_with_namespace, filters: target.filters }
      await api.page(binding, '', {}, 1)
      return binding
    })
  }
  load(project: string): GitlabProject | undefined {
    const row = this.db.prepare('SELECT binding FROM project_gitlab WHERE project=?').get(project)
    return row?.binding ? JSON.parse(String(row.binding)) : undefined
  }
  save(project: string, binding?: GitlabProject) {
    if (!binding) {
      this.db.prepare('UPDATE project_gitlab SET accountId=NULL,binding=NULL WHERE project=?').run(project)
      return
    }
    this.db.prepare('INSERT INTO project_gitlab VALUES(?,?,?,?,?) ON CONFLICT(project) DO UPDATE SET accountId=excluded.accountId,binding=excluded.binding')
      .run(project, binding.accountId, binding.site, binding.projectId, JSON.stringify(binding))
  }
}
