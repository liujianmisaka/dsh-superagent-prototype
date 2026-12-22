import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { Catalog, Service, publicName } from './catalog.ts'
import type { Workspace, Target, Policy } from './config.ts'
import { Instance, resources } from './instance.ts'

export interface Job {
  project: string
  ticket?: string
  cwd?: string
  mcp?: string[]
  child: boolean
  readOnly: boolean
  active(): boolean
}
type Call = Pick<ToolExecution,'name'|'arguments'|'definition'>
type Source = { server: Service; policy: Policy; instance?: Instance }
function allowed(job: Job, policy: Policy, name: string, server: Service) {
  if (job.mcp && !job.mcp.includes(server.name + '/' + name)) return false
  const access = policy.tools[name]
  return access === 'read' || (access === 'write' && !!job.ticket && !job.readOnly)
}
function available(source: Source) {
  return source.instance ? source.instance.state === 'connected' ? source.instance.tools : undefined : source.server.native
}
export function mcpTool(name: string) { return name.startsWith('mcp__') || resources.includes(name) }

class Binding {
  sources = new Map<string,Source>()
  private aliases = new Map<string, ToolDefinition>()
  readonly release: () => void
  constructor(readonly agent: Agent, readonly job: Job) {
    this.release = agent.ctx.tools.include({
      get: (name,scope) => (!scope || scope === agent) && mcpTool(name) ? this.tools().get(name) : undefined,
      getAll: scope => !scope || scope === agent ? [...this.tools().values()] : [],
    })
  }
  // Resource operations share three Harness names. Route by the validated
  // server argument, never by whichever private instance was created first.
  tools() {
    const result = new Map<string,ToolDefinition>()
    if (!this.sources.size || !this.job.active()) return result
    for (const source of this.sources.values()) {
      const {server,policy} = source
      for (const [name,def] of available(source) ?? []) {
        if (def === server.loader) {
          const names = [...server.raw].filter(([key]) => allowed(this.job,policy,key,server)).map(([,raw])=>raw)
          if (!names.length) continue
          const description = 'Load authorized tools from ' + server.name + ': ' + JSON.stringify(names)
          const prev = this.aliases.get(name)
          if (prev?.execute !== def.execute || prev.description !== description)
            this.aliases.set(name,{...def,guidance:undefined,description})
          result.set(name,this.aliases.get(name)!)
        } else if (allowed(this.job,policy,name,server)) {
          if (!resources.includes(name)) result.set(name,def)
          else {
            if (result.has(name)) continue
            const servers = [...this.sources.values()].filter(s=>allowed(this.job,s.policy,name,s.server) &&
              available(s)?.has(name)).map(s=>s.server.name)
            const description = def.description + ' Authorized servers: ' + JSON.stringify(servers)
            if (this.aliases.get(name)?.description !== description) this.aliases.set(name,{...def,description,execute: async (args,exec) => {
              const target = this.resolve(exec)
              const original = target && available(target)?.get(name)
              if (!original) throw Error('MCP resource unavailable')
              return original.execute(args,exec)
            }})
            result.set(name,this.aliases.get(name)!)
          }
        }
      }
    }
    return result
  }
  resolve(call: Call): Source | undefined {
    if (!this.job.active()) return
    const args = call.arguments as { server?: string; tools?: unknown } | undefined
    const name = resources.includes(call.name) ? args?.server : call.name.split('__')[1]
    const source = name && this.sources.get(name)
    if (!source) return
    const {policy,server} = source
    const loader = server.loader
    const visible = this.tools().get(call.name)
    let origin = call.definition
    while (origin?.origin) origin = origin.origin
    if (visible && origin && visible !== origin) return
    if (loader && call.name === loader.name) {
      if (!visible || !Array.isArray(args?.tools) || !args.tools.length ||
        !args.tools.every(t=>typeof t === 'string' && server.raw.get(publicName(server.name,t)) === t &&
          allowed(this.job,policy,publicName(server.name,t),server))) return
    } else {
      if (!allowed(this.job,policy,call.name,server)) return
      // An on-demand server registers loaded tools in the Agent's own scope.
      if (!available(source)?.has(call.name) && !(loader && server.raw.has(call.name) && call.definition)) return
    }
    return source
  }
}

export class Broker extends Catalog {
  workspaces = new Map<string,Workspace>()
  bindings = new Map<Agent,Binding>()
  instances = new Map<string,Instance>()
  private retiring = new Set<Promise<void>>()
  constructor(file: string, private host?: Context) { super(file) }
  instance(server:Service,mode:Policy['mode'],target:Target,probe=false) {
    const {id,owner,config,sealed} = server
    if (!config) throw Error('原生服务由 Harness 管理')
    const unlock = sealed && config.transport==='streamable-http'
      ? ()=>this.vault.open({id,owner,url:config.url},sealed) : undefined
    return new Instance(server.name,config,mode,target,probe ? undefined : this.host,unlock)
  }
  workflowTools(project: string) {
    return [...this.services.values()].flatMap(s => {
      const p = s.policy(project)
      if (!p.enabled || s.owner && s.owner !== project) return []
      return Object.entries(p.tools).map(([name, access]) => ({ key: s.name + '/' + name, access }))
    })
  }
  registerWorkspace(workspace: Workspace) {
    this.workspaces.set(workspace.id,workspace)
    this.sync()
    return () => { if (this.workspaces.get(workspace.id) === workspace) { this.workspaces.delete(workspace.id); this.sync() } }
  }
  attach(agent: Agent, job: Job) {
    const binding = new Binding(agent,job)
    this.bindings.set(agent,binding)
    this.sync()
    return () => {
      binding.release()
      if (this.bindings.get(agent) === binding) this.bindings.delete(agent)
      this.sync()
    }
  }
  async prepare(agent: Agent) {
    this.sync()
    const binding = this.bindings.get(agent)
    if (binding) await Promise.all([...binding.sources.values()].map(s=>s.instance?.ready))
  }
  private retire(instance: Instance) {
    const pending = instance.dispose().catch(()=>{ instance.state = 'cleanup-failed' })
    this.retiring.add(pending)
    void pending.finally(()=>this.retiring.delete(pending))
  }
  private restarting = new Set<Service>()
  async restart(service: Service) {
    this.restarting.add(service)
    this.sync()
    await Promise.all(this.retiring)
    this.restarting.delete(service)
    this.sync()
  }
  sync() {
    if (this.closed) return
    const used = new Set<string>()
    const enabled = [...this.services.values()].filter(s=>[...s.policies.values()].some(p=>p.enabled))
    for (const binding of this.bindings.values()) {
      const {job,sources} = binding
      sources.clear()
      const workspace = this.workspaces.get(job.project)
      if (!workspace || !enabled.length || !job.active()) continue
      for (const server of enabled) {
        if (this.restarting.has(server) || server.owner && server.owner !== job.project) continue
        const policy = server.policy(job.project)
        if (!policy.enabled || !job.ticket && !policy.master || job.child && !policy.children ||
            !Object.keys(policy.tools).some(name=>allowed(job,policy,name,server))) continue
        const source: Source = {server,policy}
        if (server.config) {
          const native = this.services.get('native:'+server.name)
          if (native && native.state !== 'offline') continue
          const target: Target = {workspace,cwd:job.cwd,ticket:job.ticket}
          const {mode} = policy
          const key = JSON.stringify([server.id, mode, mode === 'project' || mode === 'worker' ? job.project : '',
            mode === 'worker' ? [job.ticket,job.cwd] : ''])
          if (!this.instances.has(key)) this.instances.set(key,this.instance(server,mode,target))
          source.instance = this.instances.get(key)
          used.add(key)
        }
        sources.set(server.name,source)
      }
    }
    for (const [key,instance] of this.instances) if (!used.has(key)) {
      this.instances.delete(key)
      this.retire(instance)
    }
  }
  private calls = new WeakMap<ToolExecution,{binding:Binding;at:number;server:Service;started:boolean}>()
  observe(ctx: Context) {
    ctx.on('tools/execute',(exec,next)=>this.execute(exec,next))
    ctx.on('tools/result',(exec,response)=>{
      if (!mcpTool(exec.name)) return
      const call = this.calls.get(exec)
      this.calls.delete(exec)
      const binding = call?.binding ?? (exec.agent && this.bindings.get(exec.agent))
      if (!binding) return
      const result = exec.signal.aborted ? 'cancelled' : !call?.started ? 'denied' : response.isError ? 'failed' : 'ok'
      this.log(binding,exec,result,call?.at ?? Date.now(),call?.server)
    })
  }
  private log(b: Binding, call: Call, result: string, at: number, server?: Service) {
    this.record({ at, agent:b.agent.id, workspace:b.job.project, ticket:b.job.ticket, server:server?.name ?? '—',
      tool:call.name.slice(0,64), result, elapsed:Date.now()-at })
  }
  check(agent: Agent, call: Call) {
    return !!this.bindings.get(agent)?.resolve(call)
  }
  async execute(exec: ToolExecution, next: () => Promise<ToolExecutionResult>) {
    const b = exec.agent && this.bindings.get(exec.agent)
    if (!b || !mcpTool(exec.name)) return next()
    const at = Date.now()
    const source = b.resolve(exec)
    const server = source?.server
    if (!source || !server) throw Error('MCP access denied')
    const call = {binding:b,at,server,started:false}
    this.calls.set(exec,call)
    return server.schedule(b.job.project,source.policy.limit,exec.signal,async()=>{
      const current = b.resolve(exec)
      if (this.bindings.get(b.agent) !== b || !current || current.server !== server || current.instance !== source.instance ||
          current.policy !== source.policy) throw Error('MCP authorization changed')
      call.started = true
      return next()
    })
  }
  async shutdown() {
    for (const b of this.bindings.values()) b.release()
    this.bindings.clear()
    this.sync()
    this.close()
    await Promise.all(this.retiring)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context { superagentMcp: Broker }
}
