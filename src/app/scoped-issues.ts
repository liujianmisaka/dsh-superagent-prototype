/** Scope membership and execution identity for project-filtered issue sources. */
import { IssueConflict } from './issues.ts'
import type { Store } from './store.ts'
import type { IssueSyncScheduler, SyncError } from './github-sync.ts'
import { RemoteIssues, type ExternalReference } from './issue-provider.ts'

interface Reference { externalId: string; key: string; url: string; status: string; dispatchable: boolean }
interface Binding { site: string; projectId: string | number; accountId: string }
interface Options { binding: Binding; scheduler: IssueSyncScheduler; busy(externalId: string): boolean }

/** Keep local execution history separate from membership in a changing remote query. */
export abstract class ScopedIssues<R extends Reference> extends RemoteIssues {
  readonly recheckBatches = true
  constructor(store: Store, private readonly scope: Options, private readonly source: 'jira' | 'gitlab', signature: string) {
    const { binding, scheduler } = scope
    super(store, { scheduler, repoId: binding.site + '/' + binding.projectId,
      account: source === 'gitlab' ? 'gitlab:' + binding.site : 'jira:' + binding.accountId }, source)
    store.atomic(() => {
      store.db.exec('CREATE TABLE IF NOT EXISTS issue_external_ref(issue INTEGER PRIMARY KEY REFERENCES local_issue(id), ' +
        'externalId TEXT UNIQUE NOT NULL, key TEXT NOT NULL COLLATE NOCASE, metadata TEXT NOT NULL, seen INTEGER NOT NULL, visible INTEGER NOT NULL);' +
        `CREATE INDEX IF NOT EXISTS ${this.source}_key ON issue_external_ref(key,visible);` +
        `CREATE TABLE IF NOT EXISTS ${this.source}_scope(signature TEXT PRIMARY KEY, reconciled INTEGER NOT NULL)`)
      if (store.db.prepare(`SELECT signature FROM ${this.source}_scope`).get()?.signature !== signature) {
        store.db.exec(`DELETE FROM ${this.source}_scope`)
        store.db.prepare(`INSERT INTO ${this.source}_scope VALUES(?,0)`).run(signature)
        this.clearMembership()
      }
    })
  }
  private clearMembership() {
    this.store.db.exec(`UPDATE issue_external_ref SET visible=0; DELETE FROM ${this.source}_sync_meta; ` +
      `UPDATE ${this.source}_sync_state SET checkpoint='',nextPage=1,generation=generation+1`)
  }
  protected invalidate(id: number, reason: SyncError) {
    if (reason === 'access') this.clearMembership()
    if (id > 0 && reason === 'missing') {
      this.applied.set(id, ++this.sequence)
      this.store.db.prepare('UPDATE issue_external_ref SET visible=0 WHERE issue=?').run(id)
      this.store.db.exec(`UPDATE ${this.source}_sync_state SET generation=generation+1`)
    }
  }
  visible(id: number) {
    return !!this.store.db.prepare('SELECT 1 FROM issue_external_ref WHERE issue=? AND visible=1').get(id)
  }
  reference(id: number): R | undefined {
    const row = this.store.db.prepare('SELECT metadata FROM issue_external_ref WHERE issue=?').get(id)
    return row && JSON.parse(String(row.metadata))
  }
  protected external(ref: R): ExternalReference {
    return { provider: this.source, instance: this.scope.binding.site, projectId: String(this.scope.binding.projectId),
      externalId: ref.externalId, key: ref.key, url: ref.url, status: ref.status, dispatchable: ref.dispatchable }
  }
  label(id: number) { return this.reference(id)?.key ?? '#' + id }
  url(id: number) { return this.reference(id)?.url ?? '' }
  dispatchable(id: number) {
    return this.visible(id) && !this.state().blocked && !!this.reference(id)?.dispatchable
  }
  assertFree(id: number) {
    const ref = this.reference(id)
    if (!ref || this.scope.busy(ref.externalId)) throw new IssueConflict(this.name + ' Issue already active in another project')
  }
  protected completeScan(began: number, finished: number) {
    const gone = this.store.db.prepare('UPDATE issue_external_ref SET visible=0 WHERE visible=1 AND seen<?').run(began)
    if (gone.changes) this.store.db.exec(`UPDATE ${this.source}_sync_state SET generation=generation+1`)
    this.store.db.prepare(`UPDATE ${this.source}_scope SET reconciled=?`).run(finished)
  }
}
