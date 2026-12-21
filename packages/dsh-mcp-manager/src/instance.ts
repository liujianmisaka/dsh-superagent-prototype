import { Context } from '@deepseek-ai/cordis'
import { McpClientHost } from '@deepseek-ai/dsh-mcp-client'
import { McpResourceRuntime } from '@deepseek-ai/dsh-mcp-resources'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { expand, type Connection, type Policy, type Target } from './config.ts'

export const resources = ['list_mcp_resources','list_mcp_resource_templates','read_mcp_resource']

// Keep registrations (including resources) off the host registry. Only the
// selected agent's view is composed into Harness, with the original definitions.
export class Instance {
  private context = new Context()
  private handle?: ReturnType<McpClientHost['mount']>
  readonly tools = new Map<string,ToolDefinition>()
  state = 'connecting'
  diagnostic?: string
  readonly ready: Promise<void>
  constructor(readonly name: string, config: Connection, mode: Policy['mode'], target: Target, host?: Context) {
    this.ready = this.start(config, mode, target, host).catch(() => { this.state = 'failed'; this.diagnostic = '检查配置、环境变量及工作目录' })
  }
  private async start(config: Connection, mode: Policy['mode'], target: Target, host?: Context) {
    const ctx = this.context
    const tools = this.tools
    ctx.reflect.provide('tools', { register(def: ToolDefinition) {
      if (tools.has(def.name)) throw Error('Duplicate MCP tool')
      tools.set(def.name,def)
      return () => { if (tools.get(def.name) === def) tools.delete(def.name) }
    } })
    for (const key of ['attachments','llm'] as const) {
      const service = host?.get(key)
      if (service) ctx.reflect.provide(key,service)
    }
    new McpResourceRuntime(ctx)
    const client = new McpClientHost(ctx)
    const input = expand(config,mode,target)
    this.handle = client.mount(client.validate({ ...input, serverName: this.name, toolLoading: 'eager',
      startupTimeoutMs: 10000, toolCallTimeoutMs: 60000 }, ['mcp',this.name]))
    const status = await this.handle.ready
    const update = (value: ReturnType<typeof status.current>) => {
      this.state = value.state
      this.diagnostic = value.state === 'reconnecting' ? '重试 ' + value.attempt + '/' + value.maxAttempts +
        ' · ' + new Date(value.nextRetryAtMs).toISOString() : value.state === 'failed' ? value.reason : undefined
    }
    update(status.current())
    status.onChange(update)
  }
  async dispose() {
    try { await this.handle?.dispose() }
    finally { this.tools.clear(); this.state = 'closed' }
  }
}

// FIFO admission across all Workers of one server, independent of the native
// scheduler's per-agent parallelism. Cancellation removes a waiter immediately.
export class Gate {
  active = 0
  private queue: (() => void)[] = []
  get pending() { return this.queue.length }
  async run<T>(limit: number, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    await new Promise<void>((resolve,reject) => {
      const abort = () => {
        this.queue.splice(this.queue.indexOf(admit),1)
        reject(signal.reason)
        this.queue[0]?.()
      }
      const admit = () => {
        if (this.active >= limit) return
        signal.removeEventListener('abort',abort)
        this.queue.shift()
        this.active++
        resolve()
        this.queue[0]?.()
      }
      signal.addEventListener('abort',abort,{once:true})
      this.queue.push(admit)
      this.queue[0]?.()
    })
    try { signal.throwIfAborted(); return await fn() }
    finally { this.active--; this.queue[0]?.() }
  }
}
