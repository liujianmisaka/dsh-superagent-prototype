/** The project catalog stores verified Jira identities and bindings only. */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { CliError } from '../infra/commands.ts'
import { ProjectError } from './http.ts'
import { JiraClient, tenant, type JiraProject, type JiraSite, jiraTarget } from './jira-client.ts'
import { CredentialStore } from './credential-store.ts'

const token = z.string().trim().min(1).max(4096).regex(/^[!-~]+$/)
const id = z.string().uuid()
const action = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), name: z.string().trim().min(1).max(80), deployment: z.enum(['cloud', 'dc']),
    site: z.string().trim().max(1024), email: z.string().trim().max(320).default(''), scoped: z.boolean().default(false), token }),
  z.strictObject({ kind: z.literal('rotate'), id, token }),
  z.strictObject({ kind: z.enum(['remove', 'check']), id }),
])
export type JiraChange = z.input<typeof action>
interface Account extends JiraSite { id: string; name: string; login: string; userId: string }
function siteUrl(input: string, cloud: boolean) {
  let url: URL
  try { url = new URL(input) } catch { throw new ProjectError('Enter the Jira site HTTPS URL') }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      cloud && (!/^[a-z0-9-]+\.atlassian\.net$/.test(url.hostname) || url.port || url.pathname !== '/'))
    throw new ProjectError('Use https://your-site.atlassian.net or the Data Center HTTPS base URL without credentials, query or fragment')
  return url.href.replace(/\/+$/, '')
}
async function checked<T>(work: () => Promise<T>) {
  try { return await work() }
  catch (error) {
    if (error instanceof ProjectError) throw error
    throw new ProjectError(error instanceof CliError ? error.message : 'Could not verify Jira. Check site, deployment and account.', { cause: error })
  }
}

/** One per profile. An account cannot change its site or principal during credential rotation. */
export class JiraAccounts {
  private readonly secrets: CredentialStore
  constructor(private readonly db: DatabaseSync, root: string, private readonly signal: AbortSignal) {
    this.secrets = new CredentialStore(root, 'jira')
    db.exec('CREATE TABLE IF NOT EXISTS jira_account(id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, site TEXT NOT NULL, ' +
      'userId TEXT NOT NULL, metadata TEXT NOT NULL, UNIQUE(site,userId)); ' +
      'CREATE TABLE IF NOT EXISTS project_jira(project TEXT PRIMARY KEY REFERENCES project(id), accountId TEXT REFERENCES jira_account(id), ' +
      'site TEXT NOT NULL, projectId TEXT NOT NULL, binding TEXT)')
  }
  private account(id: string): Account {
    const row = this.db.prepare('SELECT metadata FROM jira_account WHERE id=?').get(id)
    if (!row) throw new ProjectError('Unknown Jira account')
    return JSON.parse(String(row.metadata))
  }
  list() {
    return this.db.prepare('SELECT metadata FROM jira_account ORDER BY name').all().map(row => {
      const { id, name, login, site, deployment } = JSON.parse(String(row.metadata)) as Account
      return { id, name, login, site, deployment }
    })
  }
  async client(id: string, signal: AbortSignal) {
    const a = this.account(id)
    const client = new JiraClient(a, await this.secrets.get(id), signal)
    await client.identity(a.userId)
    return client
  }
  change(raw: unknown, mounted: (id: string) => boolean) {
    const value = action.parse(raw)
    return checked(async () => {
      if (value.kind === 'add') {
        const cloud = value.deployment === 'cloud'
        const site = siteUrl(value.site, cloud)
        if (cloud && !z.email().safeParse(value.email).success) throw new ProjectError('Enter your Atlassian account email')
        const account: JiraSite = { site, deployment: value.deployment, email: cloud ? value.email : '',
          cloudId: cloud && value.scoped ? await tenant(site, this.signal) : undefined }
        const info = await new JiraClient(account, value.token, this.signal).identity()
        if (this.db.prepare('SELECT 1 FROM jira_account WHERE name=? OR (site=? AND userId=?)').get(value.name, site, info.userId))
          throw new ProjectError('Jira account name or identity already registered')
        const a: Account = { ...account, ...info, id: randomUUID(), name: value.name }
        await this.secrets.put(a.id, value.token)
        try { this.db.prepare('INSERT INTO jira_account VALUES(?,?,?,?,?)').run(a.id, a.name, site, a.userId, JSON.stringify(a)) }
        catch (error) { await this.secrets.remove(a.id); throw error }
        return { id: a.id, login: a.login }
      }
      const a = this.account(value.id)
      if (value.kind === 'remove') {
        if (mounted(a.id) || this.db.prepare('SELECT 1 FROM project_jira WHERE accountId=?').get(a.id))
          throw new ProjectError('Unbind the Jira account and restart before removing it')
        await this.secrets.remove(a.id)
        this.db.prepare('DELETE FROM jira_account WHERE id=?').run(a.id)
      } else if (value.kind === 'rotate') {
        await new JiraClient(a, value.token, this.signal).identity(a.userId)
        await this.secrets.put(a.id, value.token)
      } else await this.client(a.id, this.signal)
      return { id: a.id, login: a.login }
    })
  }
  async projects(raw: unknown) {
    const { accountId, offset } = z.strictObject({ accountId: id, offset: z.number().int().nonnegative() }).parse(raw)
    return checked(async () => (await this.client(accountId, this.signal)).projects(offset))
  }
  bind(target: z.output<typeof jiraTarget>, project: string) {
    return checked(async () => {
      const { site } = this.account(target.accountId)
      const client = await this.client(target.accountId, this.signal)
      const remote = await client.project(target.key)
      const previous = this.db.prepare('SELECT site,projectId FROM project_jira WHERE project=?').get(project)
      if (previous && (previous.site !== site || previous.projectId !== remote.id))
        throw new ProjectError('This checkout has Jira history for a different site or project. Use a separate checkout.')
      const binding = { ...target, key: remote.key, site, projectId: remote.id, projectName: remote.name }
      await client.search(binding, '', '', undefined, 1)
      return binding
    })
  }
  load(project: string): JiraProject | undefined {
    const row = this.db.prepare('SELECT binding FROM project_jira WHERE project=?').get(project)
    return row?.binding ? JSON.parse(String(row.binding)) : undefined
  }
  save(project: string, binding?: JiraProject) {
    if (!binding) {
      this.db.prepare('UPDATE project_jira SET accountId=NULL, binding=NULL WHERE project=?').run(project)
      return
    }
    this.db.prepare('INSERT INTO project_jira VALUES(?,?,?,?,?) ON CONFLICT(project) DO UPDATE SET accountId=excluded.accountId,binding=excluded.binding')
      .run(project, binding.accountId, binding.site, binding.projectId, JSON.stringify(binding))
  }
}
