/** Read-only Jira transport. Only the two search endpoints accept a POST. */
import { z } from 'zod'
import { CliError } from '../infra/commands.ts'
import { ProjectError } from './http.ts'

const externalId = z.string().regex(/^[1-9]\d*$/)
const projectKey = z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{0,79}$/)
export const keyPattern = /^[A-Z][A-Z0-9_]{0,79}-[1-9]\d*$/i
export const jiraProject = z.object({ id: externalId, key: projectKey, name: z.string() })
export const jiraTarget = z.strictObject({
  accountId: z.string().uuid(), key: projectKey,
  jql: z.string().trim().max(2000).default(''),
  statuses: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
})
export type JiraTarget = z.input<typeof jiraTarget>
export interface JiraProject extends z.output<typeof jiraTarget> {
  site: string; projectId: string; projectName: string
}
export interface JiraSite { site: string; deployment: 'cloud' | 'dc'; email: string; cloudId?: string }
const named = z.object({ name: z.string() })
const person = z.object({ displayName: z.string() }).nullish()
const key = z.string().regex(keyPattern)
const issue = z.object({
  id: externalId, key,
  fields: z.object({
    summary: z.string(), description: z.unknown(), project: jiraProject,
    updated: z.string().refine(v => Number.isFinite(Date.parse(v))), created: z.string().optional(),
    status: z.object({ name: z.string(), statusCategory: z.object({ key: z.string().min(1) }) }),
    issuetype: named, priority: named.nullish(), assignee: person, reporter: person,
    labels: z.array(z.string()).nullish(), components: z.array(named).nullish(), fixVersions: z.array(named).nullish(),
    parent: z.object({ key }).nullish(), subtasks: z.array(z.object({ key })).nullish(),
  }),
})
export type JiraSnapshot = z.infer<typeof issue>
const fields = Object.keys(issue.shape.fields.shape)
const page = z.object({ issues: z.array(issue), startAt: z.number().int().optional(), total: z.number().int().optional(),
  nextPageToken: z.string().min(1).nullish(), isLast: z.boolean().optional() })

/** Keep the project and exact-ID predicates outside user-controlled parentheses. */
export function scopeJql(binding: JiraProject, extra = '') {
  const filter = binding.jql
  let depth = 0, quote = '', tokens = ''
  for (let i = 0; i < filter.length; i++) {
    const c = filter[i]!
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
    } else if (c === '"' || c === "'") { quote = c; tokens += ' ' }
    else {
      if (c === '(') depth++
      if (c === ')' && --depth < 0 || c === '\\') throw new ProjectError('Unbalanced or invalid JQL expression')
      tokens += c
    }
  }
  if (depth || quote || /\border\s+by\b|\/\*|\/\/|;|[\x00-\x1f]/i.test(tokens))
    throw new ProjectError('Enter a JQL condition without ORDER BY or comments')
  return 'project = ' + externalId.parse(binding.projectId) + (filter ? ' AND (' + filter + ')' : '') +
    (extra ? ' AND (' + extra + ')' : '') + ' ORDER BY updated DESC, key ASC'
}

async function json(url: string, signal: AbortSignal, authorization?: string, search?: object): Promise<unknown> {
  const request = AbortSignal.any([signal, AbortSignal.timeout(20000)])
  try {
    const result = await fetch(url, {
      signal: request, redirect: 'error', cache: 'no-store', method: search ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...authorization && { Authorization: authorization },
        ...search && { 'Content-Type': 'application/json' } },
      body: search ? JSON.stringify(search) : undefined,
    })
    if (!result.ok) {
      await result.body?.cancel()
      const message = result.status === 401 || result.status === 403 ? 'Check the Jira token and permissions' :
        result.status === 429 ? 'Jira rate limit' : result.status === 400 ? 'Invalid Jira query. Check JQL and field names' :
          result.status === 404 ? 'Jira resource not found or inaccessible' : 'Jira request failed'
      throw new CliError(message + ' (HTTP ' + result.status + ')', result.status)
    }
    if (!result.body) throw new SyntaxError()
    const reader = result.body.getReader(), chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      if ((bytes += chunk.value.byteLength) > 16 * 1024 * 1024) { await reader.cancel(); throw new SyntaxError() }
      chunks.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof CliError) throw error
    if (error instanceof SyntaxError) throw new CliError('Invalid Jira response. Check the site URL and SSO configuration.', 422)
    throw new CliError('Cannot reach Jira. Check the HTTPS address, TLS certificate and network.')
  }
}

export async function tenant(site: string, signal: AbortSignal) {
  return z.object({ cloudId: z.string().uuid() }).parse(await json(site + '/_edge/tenant_info', signal)).cloudId
}

/** Binds the credential to one fixed server, API version and identity. */
export class JiraClient {
  private readonly root: string
  private readonly auth: string
  private readonly cloud: boolean
  constructor(private readonly account: JiraSite, token: string, private readonly signal: AbortSignal) {
    this.cloud = account.deployment === 'cloud'
    this.root = (account.cloudId ? 'https://api.atlassian.com/ex/jira/' + account.cloudId : account.site) +
      '/rest/api/' + (this.cloud ? '3' : '2')
    this.auth = this.cloud ? 'Basic ' + Buffer.from(account.email + ':' + token).toString('base64') : 'Bearer ' + token
  }
  private get(path: string) { return json(this.root + path, this.signal, this.auth) }
  async identity(expected?: string) {
    const me = z.object({ accountId: z.string().optional(), key: z.string().optional(), name: z.string().optional(),
      displayName: z.string(), active: z.boolean().optional() }).parse(await this.get('/myself'))
    const id = this.cloud ? me.accountId : me.key ?? me.name
    if (!id || me.active === false || expected && id !== expected) throw new ProjectError('Jira login does not match the registered account')
    return { userId: id, login: me.displayName }
  }
  async projects(offset: number) {
    if (!this.cloud) {
      const items = z.array(jiraProject).parse(await this.get('/project'))
      return { items: items.slice(offset, offset + 50), more: offset + 50 < items.length }
    }
    const result = z.object({ values: z.array(jiraProject), isLast: z.boolean() })
      .parse(await this.get('/project/search?maxResults=50&startAt=' + offset))
    return { items: result.values, more: !result.isLast && !!result.values.length }
  }
  async project(key: string) {
    return jiraProject.parse(await this.get('/project/' + projectKey.parse(key)))
  }
  async detail(id: string) {
    return issue.parse(await this.get('/issue/' + externalId.parse(id) + '?fields=' + fields.join(',')))
  }
  async search(binding: JiraProject, extra = '', cursor = '', reconcile?: string, maxResults = 50) {
    const jql = scopeJql(binding, extra)
    const startAt = Number(cursor)
    const body = { jql, fields, maxResults, ...this.cloud ? {
      nextPageToken: cursor || undefined, reconcileIssues: reconcile ? [z.number().int().positive().parse(Number(reconcile))] : undefined,
    } : { startAt } }
    const result = page.parse(await json(this.root + (this.cloud ? '/search/jql' : '/search'), this.signal, this.auth, body))
    const rows = result.issues
    if (rows.some(row => row.fields.project.id !== binding.projectId))
      throw new ProjectError('Jira returned an issue from a different project')
    const offset = startAt + rows.length
    if (!this.cloud && (result.startAt !== startAt || result.total === undefined || !rows.length && offset < result.total))
      throw new CliError('Invalid Jira pagination', 422)
    const next = this.cloud ? result.nextPageToken ?? '' : offset < result.total! ? String(offset) : ''
    if (next && cursor === next || this.cloud && result.isLast === false && !next) throw new CliError('Invalid Jira cursor', 422)
    return { rows, next }
  }
}
