import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { connection, policy, scan, serverName, type Connection } from './config.ts'
import { Broker } from './broker.ts'
import { publicName, Service } from './catalog.ts'
import { headerError, publicHeaders, type Header } from './headers.ts'
import { resources } from './instance.ts'

const http = z.strictObject({
  op:z.literal('http'), id:z.string().uuid().optional(), name:serverName, url:z.string(),
  headers:z.array(z.strictObject({ name:z.string(),source:z.enum(['literal','env','secret','keep']),
    value:z.string().max(8192),bearer:z.boolean().optional() })).max(64),
})
const action = z.discriminatedUnion('op',[
  http,
  z.object({op:z.literal('list')}),
  z.object({op:z.literal('scan')}),
  z.object({op:z.literal('import'),hash:z.string()}),
  z.object({op:z.literal('add'),name:serverName,config:connection}),
  z.object({op:z.literal('policy'),id:z.string(),value:policy}),
  z.object({op:z.enum(['inherit','delete','probe','restart']),id:z.string()}),
])
const request = z.object({scope:z.string().max(300),revision:z.string().optional(),action})
function digest(data: unknown) { return createHash('sha256').update(JSON.stringify(data)).digest('hex') }
function preview(config: Connection, secured:Header[]=[]) {
  return config.transport === 'stdio'
    ? { command:config.command,args:config.args,cwd:config.cwd,envKeys:Object.keys(config.env) }
    : { url:config.url,headerKeys:[...Object.keys(config.headers),...secured.map(h=>h.name)] }
}
export class Control {
  native?: Context
  private busy = false
  constructor(readonly broker: Broker) {}
  refresh() {
    this.broker.refresh(this.native)
    this.broker.sync()
  }
  view(scope: string) {
    const {broker} = this
    const services = [...broker.services.values()].filter(s=>!s.owner || s.owner === scope).map(s=>{
      const instances = [...broker.instances].filter(([key])=>JSON.parse(key)[0] === s.id).map(([,instance])=>instance)
      const policy = s.policy(scope)
      const tools = new Set([...s.native.keys(),...s.offered,...s.raw.keys(),...Object.keys(policy.tools)])
      for (const instance of instances) for (const key of instance.tools.keys()) tools.add(key)
      if (s.loader) tools.delete(s.loader.name)
      const sessions = [...broker.bindings.values()].filter(b=>(!scope || b.job.project === scope) && b.sources.get(s.name)?.server === s)
      const http = scope === s.owner && s.config?.transport==='streamable-http' ?
        {url:s.config.url,headers:[...publicHeaders(s.config.headers),...s.sealed?.fields ?? []]} : undefined
      return {http,id:s.id,name:s.name,owner:s.owner,native:!s.config,configuration:s.config && preview(s.config,s.sealed?.fields),
        inherited:scope !== s.owner && !s.policies.has(scope), policy, active:s.gate.active, pending:s.pending,
        state:s.config && broker.services.has('native:'+s.name) && broker.services.get('native:'+s.name)?.state !== 'offline'
          ? 'conflict' : instances.length ? instances.map(i=>i.state).join(', ') : s.state,
        diagnostics:instances.flatMap(i=>i.diagnostic ? [i.diagnostic] : []),
        sessions:sessions.map(b=>({agent:b.agent.id,ticket:b.job.ticket,readOnly:b.job.readOnly,
          tools:[...b.tools().keys()].filter(t=>s.matches(t) && (!resources.includes(t) || !!b.sources.get(s.name)?.policy.tools[t]))})),
        tools:[...tools].sort(), limit:s.limit, instances:instances.length, lazy:!!s.loader }
    })
    return {scope,revision:broker.revision,workspaces:[...broker.workspaces.values()],services,calls:broker.recent(scope)}
  }
  private unique(name:string,scope:string) {
    if ([...this.broker.services.values()].some(s=>s.name===name && (!s.owner || !scope || s.owner===scope)))
      throw Error('同名服务已存在，请使用唯一名称')
  }
  private async saveHttp(a:z.infer<typeof http>,scope:string) {
    const b = this.broker
    const previous = a.id ? b.services.get(a.id) : undefined
    if (a.id && (!previous || previous.owner!==scope || previous.name!==a.name || previous.config?.transport!=='streamable-http'))
      throw Error('请在服务来源范围编辑 HTTP 服务')
    const error = headerError(a.headers)
    if (error) throw Error(error)
    const headers = Object.fromEntries(a.headers.filter(h=>h.source==='literal' || h.source==='env').map(h=>[h.name,
      h.source==='env' ? (h.bearer?'Bearer ':'')+'${env:'+h.value+'}' : h.value]))
    const config = connection.parse({transport:'streamable-http',url:a.url,headers})
    const dest = {id:previous?.id ?? randomUUID(),owner:scope,url:a.url}
    const same = previous?.config?.transport==='streamable-http' && previous.config.url===a.url
    let saved:Header[] = []
    if (a.headers.some(h=>h.source==='keep')) {
      if (!same || !previous?.sealed) throw Error('更改服务地址后需要重新填写凭据')
      saved = await b.vault.open(dest,previous.sealed)
    }
    const secrets = a.headers.filter(h=>h.source==='secret' || h.source==='keep').map(h=>{
      if (h.source==='secret') return h
      const field = saved.find(f=>f.name===h.name && !!f.bearer===!!h.bearer)
      if (!field) throw Error('更改请求头后需要重新填写凭据')
      return field
    })
    const box = secrets.length ? await b.vault.seal(dest,secrets) : undefined
    try {
      if (previous && (previous.gate.active || previous.pending)) throw Error('服务正在使用中')
      if (!previous) this.unique(a.name,scope)
      const server = new Service(dest.id,a.name,scope,config,box)
      // Credentials can change the account. Never activate a new connection on a prior grant.
      if (previous && same) {
        server.offered = previous.offered
        for (const [owner,p] of previous.policies) server.policies.set(owner,{...p,enabled:false})
      }
      b.save(server)
    } catch (e) {
      if (box) await b.vault.remove(box)
      throw e
    }
    b.sync()
    if (previous?.sealed) await b.vault.remove(previous.sealed)
  }
  async run(input: unknown) {
    const {scope,revision,action:a} = request.parse(input)
    const b = this.broker
    const project = b.workspaces.get(scope)
    if (scope && !project) throw Error('项目不可用，请刷新')
    this.refresh()
    if (a.op === 'list') return this.view(scope)
    if (this.busy) throw Error('操作进行中，请稍后重试')
    if (revision !== b.revision) throw Error('配置已更新，请刷新后重试')
    if (scope && !project?.root && (a.op === 'scan' || a.op === 'import')) throw Error('项目未绑定本地目录')
    if (a.op === 'scan') return scan(project?.root).map(c=>({source:c.source,name:c.name,error:c.error,
      preview:c.config && preview(c.config),hash:digest(c)}))
    this.busy = true
    try {
      if (a.op==='http') await this.saveHttp(a,scope)
      else if (a.op === 'add' || a.op === 'import') {
        const candidate = a.op === 'add' ? a : scan(project?.root).find(c=>digest(c) === a.hash)
        if (!candidate?.config) throw Error('源配置已变化，请重新扫描')
        const {name,config} = candidate
        this.unique(name,scope)
        b.save(new Service(randomUUID(),name,scope,config))
      } else {
        const s = b.services.get(a.id)
        if (!s || s.owner && s.owner !== scope) throw Error('服务不存在')
        if (a.op === 'delete') {
          if (!s.config || scope !== s.owner) throw Error('请在来源范围管理服务')
          b.remove(s)
          b.sync()
          if (s.sealed) await b.vault.remove(s.sealed)
        } else if (a.op === 'inherit') {
          if (!scope || s.owner) throw Error('无法继承')
          s.policies.delete(scope)
          b.save(s)
        } else if (a.op === 'policy') {
          const p = a.value
          if (Object.keys(p.tools).some(t=>!s.matches(t) || t === s.loader?.name ||
              !s.offered.has(t) && !s.raw.has(t) && !s.native.has(t) && !s.policy(scope).tools[t] &&
              ![...b.instances.values()].some(i=>i.name===s.name && i.tools.has(t)))) throw Error('未知工具，请重新检测')
          if (!s.config && p.mode !== 'shared' || s.owner !== scope && p.mode !== s.policy(s.owner).mode)
            throw Error('请在服务来源范围设置实例模式')
          if (s.owner !== scope && p.limit > s.limit) throw Error('并发不能超过服务上限')
          if (scope === s.owner && p.mode !== s.policy(scope).mode && s.policies.size > Number(s.policies.has(scope)))
            throw Error('请先让项目恢复继承，再更改实例模式')
          if (p.mode === 'exclusive') p.limit = 1
          s.policies.set(scope,p)
          b.save(s)
        } else if (a.op === 'restart') {
          if (scope !== s.owner) throw Error('请在服务来源范围重启')
          if (!s.config) {
            if (!this.native) throw Error('Harness MCP 不可用')
            await this.native.mcpManager.restart(s.name)
          } else await b.restart(s)
        } else {
          if (s.gate.active || s.pending) throw Error('服务正在使用中')
          if (s.config && s.policy(scope).mode === 'exclusive' && [...b.instances.keys()].some(key=>JSON.parse(key)[0]===s.id))
            throw Error('独占实例已启动，请先停用再检测连接')
          const workspace = project ?? {id:'preview',title:'preview',root:process.cwd()}
          if (s.config) {
            const mode = s.policy(scope).mode
            const probe = b.instance(s,mode,{workspace,cwd:workspace.root,ticket:'preview'},true)
            try {
              await probe.ready
              s.state = probe.state === 'connected' ? 'tested' : 'failed'
              if (s.state === 'failed') throw Error(s.config.transport==='streamable-http' ?
                '连接失败，请核对服务地址、令牌、请求头和 Harness 环境变量' : '连接失败，请检查命令、工作目录和环境变量')
              s.offered = new Set(probe.tools.keys())
            } finally { await probe.dispose() }
          } else {
            const result = await this.native?.mcpManager.probe(s.name)
            if (!result?.ok) throw Error('检测失败，请检查 Harness MCP 设置及认证')
            s.raw = new Map(result.toolNames.map(raw=>[publicName(s.name,raw),raw]))
            if (result.truncated) s.state = 'truncated'
          }
          b.save(s)
        }
      }
      this.refresh()
      return this.view(scope)
    } finally { this.busy = false }
  }
}
export type View = ReturnType<Control['view']>
export type ScanRow = {name:string;source:string;error?:string;preview?:ReturnType<typeof preview>;hash:string}
