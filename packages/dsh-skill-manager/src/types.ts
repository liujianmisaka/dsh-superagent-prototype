/** Public v1 contracts. Paths are supplied by the host, never by browser mutation requests. */
export interface Workspace { id: string; title: string; path: string }
export interface WorkflowReference { template: string; skills: string[]; collections: string[]; unresolved?: boolean }
export interface Registration {
  workflowReferences?(): WorkflowReference[]
  title: string; path: string; stateDir?: string
  ownsSession?(id: string): boolean
  lockedSkills?(id: string): LockedSkill[] | undefined
}
export interface Metadata {
  name: string; description: string; version?: string; files: number; bytes: number; hash: string
  executable: boolean; modelInvocable: boolean; userInvocable: boolean
}
export interface Candidate extends Metadata {
  token: string; workspace: string; source: string; path: string
  status: 'new' | 'same' | 'changed' | 'conflict' | 'deleted'
}
export interface Scan { items: Candidate[]; errors: { path: string; message: string }[] }
export interface Revision extends Metadata { folder: string; revision: number; created: string; source: string; path: string }
export type Mode = 'inherit' | 'on' | 'off'
export interface Policy { mode: Mode; pin: number | null }
export interface Entry {
  id: string; name: string; workspace: string; deleted: boolean; enabled: boolean; current: number; history: Revision[]
  policies: Record<string, Policy>
}
export interface Collection {
  workspace: string; name: string; title: string; revision: number; members: SkillRef[]
}
export interface CollectionSummary {
  reference: string; title: string; revision: number; members: SkillRef[]
}
export interface Library { references?: (WorkflowReference & { workspace: string })[]; collections: Collection[]; generation: number; workspaces: Workspace[]; entries: Entry[] }
export type CollectionChange =
  | ({ kind: 'save-collection' } & Omit<Collection, 'revision'>)
  | { kind: 'delete-collection'; workspace: string; name: string }
export type Mutation =
  | CollectionChange
  | { kind: 'adopt'; token: string; global: boolean }
  | { kind: 'configure'; id: string; workspace: string; mode: Mode; pin: number | null }
  | { kind: 'delete' | 'restore'; id: string }
/** Model-facing summaries deliberately omit host paths and other workspaces' policies. */
export interface SkillSummary {
  id: string; name: string; scope: 'global' | 'project'; description: string; enabled: boolean
  modelInvocable: boolean; revision: number; versions: number[]
}
export interface SkillRef { id: string; revision?: number }
export interface LockedSkill { id: string; revision: number; name: string; hash: string; workspace: string }
export interface ManagedSkill extends LockedSkill { directory: string; content: string; metadata: Revision }
export interface SkillManagerService {
  queryCollections(workspace: string): CollectionSummary[]
  registerWorkspace(workspace: Registration): () => void
  discover(scope: string): Promise<Scan>
  list(): Library
  querySkills(workspace: string): SkillSummary[]
  readSkill(workspace: string, binding: SkillRef): Promise<Pick<ManagedSkill, 'id' | 'name' | 'revision' | 'content'>>
  resolve(workspace: string, bindings: SkillRef[]): Promise<ManagedSkill[]>
  snapshot(workspace: string, bindings: SkillRef[]): Promise<LockedSkill[]>
  loadSnapshot(workspace: string, locked: LockedSkill[]): Promise<ManagedSkill[]>
}

export function effective(entry: Entry, workspace: string) {
  const policy = entry.policies[workspace]
  const enabled = policy && policy.mode !== 'inherit' ? policy.mode === 'on' : entry.enabled
  const revision = policy?.pin ?? entry.current
  return { enabled: !entry.deleted && enabled, revision }
}

/** Project entries mask same-name globals even when disabled. */
export function selectedEntries(entries: Entry[], workspace: string) {
  const winners = new Map(entries.filter(entry => !entry.workspace).map(entry => [entry.name, entry]))
  if (workspace) for (const entry of entries) if (entry.workspace === workspace && (!entry.deleted || !winners.has(entry.name)))
    winners.set(entry.name, entry)
  return [...winners.values()]
}
