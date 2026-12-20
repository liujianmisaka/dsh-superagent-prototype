/** GitLab REST v4. Identifiers, query parameters and pagination are constrained to the verified instance. */
import { z } from 'zod'
import { CliError } from '../infra/commands.ts'
import { ProjectError } from './http.ts'
import { issueJson } from './issue-http.ts'

const id = z.number().int().positive()
const path = z.string().max(1024).regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/)
const project = z.object({ id, path_with_namespace: path, archived: z.boolean().optional(),
  issues_enabled: z.boolean().optional(), issues_access_level: z.string().optional() })
const user = z.object({ id, username: z.string().min(1) })
const principal = user.extend({ state: z.string().optional() })
const issue = z.object({
  id, iid: id, project_id: id, title: z.string(), description: z.string().nullish(), state: z.enum(['opened', 'closed']),
  updated_at: z.string().refine(v => Number.isFinite(Date.parse(v))), created_at: z.string().optional(),
  confidential: z.boolean(), labels: z.array(z.string()).default([]), issue_type: z.string().nullish(),
  assignees: z.array(user).nullish(), assignee: user.nullish(), author: user.nullish(),
  milestone: z.object({ title: z.string() }).nullish(), due_date: z.string().nullish(),
  moved_to_id: id.nullish(), user_notes_count: z.number().optional(),
})
export type GitlabSnapshot = z.output<typeof issue>
const term = z.string().trim().min(1).max(255)
const labels = z.array(term.refine(v => !v.includes(','))).max(40).default([])
export const gitlabTarget = z.strictObject({
  accountId: z.string().uuid(), project: z.union([path, z.string().regex(/^[1-9]\d*$/).max(16), id]).transform(String),
  filters: z.strictObject({
    labels, exclude: labels, types: z.array(z.enum(['issue','task','incident','test_case'])).max(4).default([]),
    assignee: term.optional(), milestone: term.optional(), confidential: z.boolean().default(false),
    dispatchLabels: labels, assignedToMe: z.boolean().default(false),
  }).prefault({}),
})
export type GitlabTarget = z.input<typeof gitlabTarget>
export interface GitlabProject {
  accountId: string; site: string; projectId: number; path: string; userId: number; login: string
  filters: z.output<typeof gitlabTarget>['filters']
}

export function gitlabSite(value: string) {
  let url: URL
  try { url = new URL(value) } catch { throw new ProjectError('Enter a valid GitLab HTTPS base URL') }
  if (url.protocol !== 'https:' || url.username || url.password || /[?#\\]/.test(value) || /\/api\/v4\/?$/i.test(url.pathname))
    throw new ProjectError('Use a GitLab HTTPS site URL without credentials, query, fragment or /api/v4')
  return url.href.replace(/\/+$/, '')
}

/** Parse only the host and namespace. Do not return credentials or call a host learned from a checkout. */
export function gitlabOrigin(value: string, site: string) {
  try {
    const base = new URL(site)
    const url = new URL(value.replace(/^git@([^/:]+):/, 'ssh://git@$1/'))
    const ssh = url.protocol === 'ssh:'
    if (ssh ? url.hostname !== base.hostname : url.origin !== base.origin) return
    const prefix = base.pathname.replace(/\/$/, '') + '/'
    const raw = decodeURIComponent(url.pathname)
    if (!ssh && !raw.startsWith(prefix)) return
    const parsed = path.safeParse(raw.slice(raw.startsWith(prefix) ? prefix.length : 1).replace(/\.git\/?$/i, '').replace(/\/$/, ''))
    if (parsed.success) return parsed.data
  } catch { /* Unsupported remote. Manual selection remains available. */ }
}
export function gitlabPeople(row: GitlabSnapshot) { return row.assignees ?? (row.assignee ? [row.assignee] : []) }
export function inScope(binding: GitlabProject, row: GitlabSnapshot) {
  const f = binding.filters
  return row.project_id === binding.projectId && !row.moved_to_id && (!row.confidential || f.confidential) &&
    f.labels.every(v => row.labels.includes(v)) && !f.exclude.some(v => row.labels.includes(v)) &&
    (!f.types.length || f.types.some(t => t === (row.issue_type ?? 'issue'))) &&
    (!f.milestone || f.milestone === row.milestone?.title) && (!f.assignee || gitlabPeople(row).some(a =>
      f.assignee === 'me' ? a.id === binding.userId : a.username.toLowerCase() === f.assignee!.replace(/^@/, '').toLowerCase()))
}

type Params = Record<string, string>
/** Follow only pagination fields. Never replay a server-supplied URL with the token. */
function nextPage(headers: Headers, params: Params, count: number) {
  const link = /<([^>]+)>;\s*rel="?next"?/i.exec(headers.get('link') ?? '')?.[1]
  if (link) {
    const fields = new URL(link, 'https://pagination.invalid').searchParams
    for (const key of ['cursor', 'id_after', 'id_before']) {
      const cursor = fields.get(key)
      if (cursor) return key + '=' + cursor
    }
    if (fields.get('page')) return 'page=' + fields.get('page')
    throw new CliError('Unsupported GitLab page cursor', 422)
  }
  const page = headers.get('x-next-page')
  if (page !== null) return page ? 'page=' + page : ''
  if (params.cursor || params.id_before || params.id_after || headers.has('link') || count < Number(params.per_page)) return ''
  return 'page=' + (Number(params.page ?? 1) + 1)
}

/** A fixed-site client whose only transport is GET. */
export class GitlabClient {
  constructor(private readonly site: string, private readonly token: string, private readonly signal: AbortSignal) {}
  private get(resource: string, params?: Params) {
    const url = this.site + '/api/v4/' + resource + (params ? '?' + new URLSearchParams(params) : '')
    return issueJson('GitLab', url, this.signal, { 'PRIVATE-TOKEN': this.token })
  }
  async identity(expected?: number) {
    const me = principal.parse((await this.get('user')).value)
    if (expected && me.id !== expected || me.state && me.state !== 'active') throw new ProjectError('GitLab identity changed or inactive')
    return { userId: me.id, login: me.username }
  }
  async projects(query: string, page: number) {
    const params = { membership: 'true', search: query, page: String(page), per_page: '50' }
    const result = await this.get('projects', params)
    const items = z.array(project).parse(result.value).map(p => ({ id: p.id, path: p.path_with_namespace }))
    return { items, more: !!nextPage(result.headers, params, items.length) && !!items.length }
  }
  async project(key: string | number) {
    const result = project.parse((await this.get('projects/' + encodeURIComponent(String(key)))).value)
    if (/^\d+$/.test(String(key)) && String(result.id) !== String(key) ||
        !/^\d+$/.test(String(key)) && result.path_with_namespace.toLowerCase() !== String(key).toLowerCase())
      throw new ProjectError('GitLab returned a different project')
    if (result.issues_enabled === false || result.issues_access_level === 'disabled')
      throw new ProjectError('GitLab Issues are disabled for this project')
    return result
  }
  async detail(binding: GitlabProject, iid: number) {
    const row = issue.parse((await this.get('projects/' + binding.projectId + '/issues/' + id.parse(iid))).value)
    if (row.iid !== iid || !inScope(binding, row)) throw new CliError('GitLab Issue moved, inaccessible or outside filters', 404)
    return row
  }
  async page(binding: GitlabProject, cursor = '', extra: Params = {}, size = 50) {
    const f = binding.filters
    const params: Params = { scope: 'all', state: 'all', order_by: 'updated_at', sort: 'desc', per_page: String(size), ...extra }
    if (!f.confidential) params.confidential = 'false'
    // Include changed items that lost a required label, milestone or assignee in the delta.
    // The projection checks scope locally before any content can enter the database.
    if (!extra.updated_after) {
      if (f.labels.length && !f.labels.some(v => /^(any|none)$/i.test(v))) params.labels = f.labels.join(',')
      if (f.milestone) params.milestone = f.milestone
      if (f.assignee === 'me') params.assignee_id = String(binding.userId)
      if (f.types.length === 1) params.issue_type = f.types[0]!
    }
    if (!cursor || !cursor.startsWith('page=')) params.pagination = 'keyset'
    if (cursor) {
      const match = /^(page|cursor|id_after|id_before)=(.+)$/.exec(cursor)
      if (!match || match[1] === 'page' && !/^[1-9]\d*$/.test(match[2]!)) throw new CliError('Invalid GitLab cursor', 422)
      params[match[1]!] = match[2]!
    }
    const path = 'projects/' + binding.projectId + '/issues'
    const response = await this.get(path, params).catch(error => {
      if (cursor || !(error instanceof CliError) || ![400, 422].includes(error.code ?? 0)) throw error
      delete params.pagination
      params.page = '1'
      return this.get(path, params)
    })
    const rows = z.array(issue).parse(response.value)
    if (rows.some(row => row.project_id !== binding.projectId)) throw new ProjectError('GitLab returned an issue outside the bound project')
    const next = rows.length ? nextPage(response.headers, params, rows.length) : ''
    if (next && next === cursor) throw new CliError('Repeated GitLab page', 422)
    return { rows, next }
  }
}
