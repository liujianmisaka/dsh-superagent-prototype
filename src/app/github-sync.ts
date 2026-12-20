/** Profile-wide budget for Issue reads. The worker scheduler and GitHub notification watcher are independent. */
import { CliError } from '../infra/commands.ts'

export type SyncError = 'network' | 'rate' | 'access' | 'missing' | 'invalid'
export function failureKind(error: unknown): SyncError {
  if (error instanceof CliError) {
    if (error.code === 429 || /rate limit|retry-after|abuse detection/i.test(error.message)) return 'rate'
    if (error.code === 401 || error.code === 403 || /gh auth login|not logged in|bad credentials/i.test(error.message)) return 'access'
    if (error.code === 404 || error.code === 410) return 'missing'
    if (error.code && error.code >= 400 && error.code < 500) return 'invalid'
  }
  return 'network'
}

interface Job {
  account: string
  priority: number
  queued: number
  start(): void
}

/** Three ordinary requests, at most two per account. One independent lane for uncached dispatch checks. */
export class IssueSyncScheduler {
  private pending: Job[] = []
  private running = new Set<Job>()
  private cooldown = new Map<string, number>()

  retryAt(account: string) { return this.cooldown.get(account) ?? 0 }
  defer(account: string, until: number) {
    this.cooldown.set(account, Math.max(until, this.retryAt(account)))
  }

  schedule(account: string, priority: number, signal: AbortSignal, task: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted()
      const cancel = () => {
        this.pending = this.pending.filter(item => item !== job)
        reject(signal.reason)
      }
      const job: Job = { account, priority, queued: Date.now(), start: () => {
        signal.removeEventListener('abort', cancel)
        this.running.add(job)
        const run = async () => {
          if (this.retryAt(account) > Date.now()) throw new CliError('Issue rate limit', 429)
          await task()
        }
        void run().then(resolve, reject).finally(() => {
          this.running.delete(job)
          this.pump()
        })
      } }
      signal.addEventListener('abort', cancel, { once: true })
      this.pending.push(job)
      this.pump()
    })
  }
  private pump() {
    // FIFO among equal priorities. Age background pages so a busy account cannot starve them.
    const now = Date.now()
    const score = (j: Job) => Math.max(1, j.priority - Math.floor((now - j.queued) / 30000))
    this.pending.sort((a, b) => score(a) - score(b))
    for (const job of [...this.pending]) {
      const active = [...this.running]
      const ordinary = active.filter(j => j.priority !== 0)
      if (job.priority === 0 ? active.length !== ordinary.length :
        ordinary.length >= 3 || ordinary.filter(j => j.account === job.account).length >= 2) continue
      this.pending.splice(this.pending.indexOf(job), 1)
      job.start()
    }
  }
}

export { IssueSyncScheduler as GithubSyncScheduler }
