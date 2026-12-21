/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { GitlabChange, GitlabAccounts } from './gitlab-accounts.ts'
import type { GitlabTarget } from './gitlab-client.ts'
import type { JiraChange, JiraAccounts } from './jira-accounts.ts'
import type { JiraTarget } from './jira-client.ts'
import type { GithubTarget, AccountChange } from './github-accounts.ts'
import type { WorkflowStages } from './stages.ts'
import type { StageOverrides } from '../stages.ts'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { LibraryRequest, TemplateLibrary } from './template-library.ts'
import type { Workflows } from './workflows.ts'
import type { WorkflowAction } from '../workflow.ts'
import type { SyncRequest, SyncStatus } from './issue-provider.ts'
import type { IssueRequest, LocalIssues } from './issues.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { PreviewRequest, SourcePreview } from './source-preview.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'POST projects/remove': { body: { id: string }; response: { id: string } }
  'POST projects/detect': { body: { path: string }; response: { repository: string | null } }
  'POST projects/accounts': { body: AccountChange; response: { id: string; login: string } }
  'POST projects/gitlab/accounts': { body: GitlabChange; response: { id: string; login: string } }
  'POST projects/gitlab/detect': { body: { path: string }; response: { matches: { accountId: string; path: string }[] } }
  'POST projects/gitlab/discover': { body: { accountId: string; query: string; page: number }; response: Awaited<ReturnType<GitlabAccounts['projects']>> }
  'POST projects/jira/accounts': { body: JiraChange; response: { id: string; login: string } }
  'POST projects/jira/discover': { body: { accountId: string; offset: number }; response: Awaited<ReturnType<JiraAccounts['projects']>> }
  'PUT projects/source': { body: { github: GithubTarget | null } | { gitlab: GitlabTarget } | { jira: JiraTarget; github?: null }; response: { restartRequired: boolean } }
  'POST projects': { body: { name: string; path: string; ref: string; github?: GithubTarget; jira?: JiraTarget; gitlab?: GitlabTarget }; response: { id: string } }
  'PUT projects/limit': { body: { limit: number }; response: { limit: number } }
  'GET workflow-runs': { query: { active: 'yes' | 'all'; offset: number }; response: ReturnType<Workflows['recent']> }
  'GET workflows': { response: ReturnType<TemplateLibrary['view']> }
  'GET workflows/drafts': { response: ReturnType<TemplateLibrary['drafts']> }
  'GET workflows/drafts/:id': { response: ReturnType<TemplateLibrary['draft']> }
  'POST workflows/drafts': { body: { scope: 'global' | 'project'; source: string; generation: string; draftId?: string; revision?: number }
    response: ReturnType<TemplateLibrary['saveDraft']> }
  'POST workflows': { body: LibraryRequest; response: Awaited<ReturnType<TemplateLibrary['process']>> }
  'GET issues/:id/workflow': { query: { run?: string }; response: ReturnType<Workflows['view']> }
  'POST issues/:id/workflow': { body: WorkflowAction; response: { ok: boolean } }
  'GET issues': { query: { q: string; state: string; offset: number }; response: ReturnType<LocalIssues['list']> }
  'POST issues/sync': { body: SyncRequest; response: SyncStatus }
  'POST issues/:id/sync': { response: SyncStatus }
  'GET issues/sync/status': { response: SyncStatus }
  'POST source-preview': { body: PreviewRequest; response: SourcePreview }
  'GET issues/:id/diff/:ticket/:head': { response: Awaited<ReturnType<LocalIssues['diff']>> }
  'GET issues/:id': { query: { offset: number }; response: ReturnType<LocalIssues['detail']> }
  'POST issues': { body: IssueRequest; response: { id: number } }
  'POST issues/:id': { body: IssueRequest; response: { id: number } }
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET workflows/stages': { query?: { revision?: number }; response: ReturnType<WorkflowStages['view']> }
  'PUT workflows/stages': { body: { baseRevision: number; overrides: StageOverrides }; response: ReturnType<WorkflowStages['view']> }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
