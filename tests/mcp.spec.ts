import { createServer } from 'node:http'
import { registerHttp } from '../packages/dsh-mcp-manager/src/index.ts'
import { McpClientHost } from '@deepseek-ai/dsh-mcp-client'
import { McpResourceRuntime } from '@deepseek-ai/dsh-mcp-resources'
import { mkdtempSync,writeFileSync,mkdirSync,rmSync,readdirSync,readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { scan,expand,connection } from '../packages/dsh-mcp-manager/src/config.ts'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { ToolsService, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Broker } from '../packages/dsh-mcp-manager/src/broker.ts'
import { Service } from '../packages/dsh-mcp-manager/src/catalog.ts'
import { Control } from '../packages/dsh-mcp-manager/src/control.ts'
import { defaults } from '../packages/dsh-mcp-manager/src/config.ts'
import { describe, expect, it, vi } from 'vitest'
import { Instance } from '../packages/dsh-mcp-manager/src/instance.ts'

const server = String.raw`
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line);
  if (id===undefined) return;
  const result=method==='initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{},resources:{}},serverInfo:{name:'fixture',version:'1'}} :
    method==='tools/list' ? {tools:[{name:'echo',description:'echo',inputSchema:{type:'object',properties:{}}}]} :
    method==='resources/list' ? {resources:[]} : {content:[{type:'text',text:String(process.pid)}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
})
`
const fixture = {transport:'stdio' as const,command:process.execPath,args:['-e',server.replaceAll('\n',' ')],env:{}}
const target = {workspace:{id:'demo',title:'demo',root:process.cwd()},ticket:'ticket-1',cwd:process.cwd()}
describe('MCP',()=>{
  it('connects through the real Harness client and releases the registration', async()=>{
    const instance = new Instance('demo',fixture,'worker',target)
    try {
      await instance.ready
      expect(instance.state).toBe('connected')
      expect([...instance.tools.keys()]).toContain('mcp__demo__echo')
      expect([...instance.tools.keys()]).toContain('list_mcp_resources')
    } finally { await instance.dispose() }
    expect(instance.tools.size).toBe(0)
  })
})
function harness() {
  const ctx = new Context()
  ctx.reflect.provide('systemPrompt',{tools:()=>{},section:()=>()=>{},getSectionOrder:()=>1})
  new ToolsService(ctx)
  ctx.tools.setRoot(new NativeToolRegistry())
  const broker = new Broker(':memory:',ctx)
  const control = new Control(broker)
  broker.observe(ctx)
  broker.registerWorkspace(target.workspace)
  function worker(id:string, readOnly=false, child=false, project='demo', ticket:string|undefined=id, mcp?:string[]) {
    const agent = {id} as Agent
    const scope = createScope(ctx,agent)
    Object.assign(agent,{ctx:scope.ctx})
    agent.ctx.tools.restrict({allow:[]})
    const detach = broker.attach(agent,{project,cwd:target.cwd,ticket,child,readOnly,mcp,active:()=>true})
    agent.ctx.tools.guard(exec=>broker.check(agent,exec)?undefined:'Denied')
    return { agent, detach, tools:()=>ctx.tools.getAll(agent).map(d=>d.name),
      async call(name:string,args:unknown={}) {
        const batch = await ctx.tools.execute({agent,signal:new AbortController().signal,
          calls:[{type:'tool-call',id:'call-1' as ToolCallId,name,arguments:JSON.stringify(args)}]})
        return batch.results[0]!.result
      } }
  }
  return {ctx,broker,control,worker}
}
const echo = 'mcp__demo__echo'
const access = {...defaults,enabled:true,tools:{[echo]:'write','list_mcp_resources':'read'}} as const
it('runs real MCP tools and resources through Harness native execution with separate Worker processes',async()=>{
  const {worker,broker,control,ctx} = harness()
  const mutate = (action:unknown)=>control.run({action,revision:broker.revision,scope:''})
  try {
    await mutate({op:'add',name:'demo',config:fixture})
    const id = control.view('').services[0]!.id
    const first = worker('one'), second = worker('two')
    expect(first.tools()).toEqual([])
    await mutate({op:'probe',id})
    await mutate({op:'policy',id,value:access})
    await Promise.all([broker.prepare(first.agent),broker.prepare(second.agent)])
    expect(first.tools()).toContain(echo)
    expect(ctx.tools.getAll()).toHaveLength(0)
    expect(ctx.tools.get('list_mcp_resources',first.agent)?.description).toContain('demo')
    const a = await first.call(echo)
    const b = await second.call(echo)
    expect(a).toMatchObject({isError:false})
    expect(b).toMatchObject({isError:false})
    expect(a.content).not.toEqual(b.content)
    expect((await first.call('list_mcp_resources',{server:'demo'})).isError).toBe(false)
    expect((await first.call('list_mcp_resources',{server:'private'})).isError).toBe(true)
    expect(broker.recent('demo').map(c=>c.result)).toContain('ok')
    expect(broker.recent('demo').map(c=>c.result)).toContain('denied')
    const deny = ctx.on('tools/pre-execute',async()=>({kind:'deny',reason:'approval denied'}))
    expect((await first.call(echo)).isError).toBe(true)
    deny()
    first.detach()
    expect(broker.instances.size).toBe(1)
    await mutate({op:'policy',id,value:defaults})
    expect(second.tools()).toEqual([])
    expect(broker.instances.size).toBe(0)
  } finally { await broker.shutdown() }
},15000)
it.each(['eager','on-demand'] as const)('tracks native Harness %s registration, enforces tool-level decisions and revocation',async loading=>{
  const {ctx,worker,control,broker} = harness()
  new McpResourceRuntime(ctx)
  const client = new McpClientHost(ctx)
  const cfg = client.validate({...fixture,serverName:'demo',toolLoading:loading},['test'])
  const mounted = client.mount(cfg)
  try {
    const status = await mounted.ready
    ctx.reflect.provide('mcpManager',{list:()=>[{configured:true,name:'demo',status:status.current()}],probe:()=>client.probe(cfg)})
    control.native = ctx
    control.refresh()
    const service = broker.services.get('native:demo')!
    const change = (action:unknown)=>control.run({scope:'',revision:broker.revision,action})
    const a = worker('one')
    const b = worker('analysis',true)
    const child = worker('child',false,true)
    expect(a.tools()).toEqual([])
    expect(service.state).toBe('connected')
    await change({op:'probe',id:service.id})
    expect([...service.raw.keys()]).toContain(echo)
    await change({op:'policy',id:service.id,value:{...access,mode:'shared',tools:{[echo]:'write'}}})
    expect(b.tools()).toEqual([])
    expect(child.tools()).toEqual([])
    if (loading==='on-demand') {
      const loader = 'mcp__demo__load_tools'
      expect(a.tools()).toEqual([loader])
      expect((await a.call(loader,{tools:['unknown']})).isError).toBe(true)
      expect(await a.call(loader,{tools:['echo']})).toMatchObject({isError:false})
    }
    expect(a.tools()).toContain(echo)
    expect(await a.call(echo)).toMatchObject({isError:false})
    await change({op:'policy',id:service.id,value:{...defaults,mode:'shared'}})
    expect((await a.call(echo)).isError).toBe(true)
    await mounted.dispose()
    control.refresh()
    expect(a.tools()).toEqual([])
  } finally { await mounted.dispose(); await broker.shutdown() }
},10000)
it('scans fixed global and project locations, redacts credentials and refuses changed sources', async()=>{
  const root = mkdtempSync(join(tmpdir(),'mcp-scan-'))
  const file = join(root,'state.sqlite')
  const broker = new Broker(file)
  const control = new Control(broker)
  const request = (action:unknown,revision=broker.revision)=>control.run({scope:'demo',revision,action})
  try {
    broker.registerWorkspace({...target.workspace,root})
    for (const dir of ['.codex','.gemini/antigravity','.cursor','.vscode']) mkdirSync(join(root,dir),{recursive:true})
    writeFileSync(join(root,'.codex/config.toml'),'[mcp_servers.docs]\nurl="https://example.com/mcp"\nbearer_token_env_var="MCP_KEY"\nhttp_headers = { X-Project-ID = "demo" }')
    writeFileSync(join(root,'.gemini/antigravity/mcp_config.json'),'{"mcpServers":{"unity":{"command":"unity"}}}')
    writeFileSync(join(root,'.vscode/mcp.json'),'{/*comment*/"servers":{"vscode":{"command":"vscode"},},}')
    writeFileSync(join(root,'.cursor/mcp.json'),'{"mcpServers":{"unsafe":{"url":"https://example.com","headers":{"Authorization":"private-value"}}}}')
    writeFileSync(join(root,'.claude.json'),'{"mcpServers":{"global":{"command":"demo"}}}')
    const claude = join(root,'.mcp.json')
    writeFileSync(claude,'{"mcpServers":{"local":{"command":"local"}}}')
    expect(scan(undefined,root).map(c=>c.name)).toContain('global')
    const rows = await request({op:'scan'}) as {name:string;hash:string;error?:string}[]
    expect(rows.map(c=>c.name).sort()).toEqual(['docs','local','unity','unsafe','vscode'])
    expect(rows.find(c=>c.name==='unsafe')?.error).toBeTruthy()
    expect(JSON.stringify(rows)).not.toContain('private-value')
    const hash = (name:string)=>rows.find(c=>c.name===name)!.hash
    writeFileSync(claude,'{}')
    await expect(request({op:'import',hash:hash('local')})).rejects.toThrow(/扫描/)
    const old = broker.revision
    await request({op:'import',hash:hash('docs')})
    await expect(request({op:'import',hash:hash('unity')},old)).rejects.toThrow(/刷新/)
    expect(control.view('demo').services[0]?.policy.enabled).toBe(false)
    expect(control.view('').services).toEqual([])
    await broker.shutdown()
    const reopened = new Broker(file)
    try {
      expect([...reopened.services.values()][0]?.config).toMatchObject({headers:{Authorization:'Bearer ${env:MCP_KEY}','X-Project-ID':'demo'}})
    } finally { await reopened.shutdown() }
  } finally {
    if (!broker.closed) await broker.shutdown()
    rmSync(root,{recursive:true,force:true})
  }
})

it('binds worktree variables only to private instances',()=>{
  const config = connection.parse({transport:'stdio',command:'node',args:['${executionRoot}','${ticketId}'],cwd:'${projectRoot}'})
  expect(expand(config,'worker',target)).toMatchObject({args:[process.cwd(),'ticket-1'],cwd:process.cwd()})
  expect(()=>expand(config,'project',target)).toThrow()
  expect(()=>expand(config,'shared',target)).toThrow()
  expect(()=>connection.parse({transport:'stdio',command:'node',env:{ACCESS_TOKEN:'private'}})).toThrow()
})

it('separates projects, serializes calls, aborts queued requests and rechecks grants before dispatch',async()=>{
  const {broker,worker} = harness()
  const service = new Service('native:demo','demo','')
  service.native.set(echo,{name:echo} as never)
  service.policies.set('demo',{...access,mode:'shared'})
  broker.save(service)
  broker.registerWorkspace({id:'other',title:'b'})
  const a = worker('a'), b = worker('b'), other = worker('c',false,false,'other')
  const invoke = (agent:Agent,signal:AbortSignal,run:()=>Promise<void>)=>broker.execute({
    name:echo,agent,signal,arguments:{private:'sensitive'},
  } as ToolExecution,async()=>{ await run(); return {isError:false,content:[],value:null} })
  try {
    const key = 'demo/'+echo
    expect(broker.workflowTools('demo')).toContainEqual({key,access:'write'})
    expect(broker.workflowTools('other')).toEqual([])
    const denied = worker('denied',false,false,'demo','denied',[])
    const limited = worker('limited',false,false,'demo','limited',[key])
    const read = worker('read',true,false,'demo','read',[key])
    expect(denied.tools()).toEqual([])
    expect(read.tools()).toEqual([])
    expect(limited.tools()).toEqual([echo])
    expect(broker.check(denied.agent,{name:echo,agent:denied.agent,arguments:{}} as ToolExecution)).toBe(false)
    denied.detach(); limited.detach(); read.detach()
    expect(other.tools()).toEqual([])
    expect(b.tools()).toEqual([echo])
    const start = Promise.withResolvers<void>(), done = Promise.withResolvers<void>()
    const signal = new AbortController().signal
    const first = invoke(a.agent,signal,async()=>{start.resolve();await done.promise})
    await start.promise
    const cancel = new AbortController()
    const second = invoke(b.agent,cancel.signal,async()=>{throw Error('unexpected dispatch')})
    expect(service.pending).toBe(1)
    cancel.abort()
    await expect(second).rejects.toMatchObject({name:'AbortError'})
    expect(service.pending).toBe(0)
    const third = invoke(b.agent,signal,async()=>{throw Error('unexpected dispatch')})
    service.policies.delete('demo')
    broker.sync()
    done.resolve()
    await first
    await expect(third).rejects.toThrow(/authorization changed/)
    expect(service.gate.active).toBe(0)
    expect(b.tools()).toEqual([])
  } finally {await broker.shutdown()}
})

it('keeps the global service limit across independent project queues',async()=>{
  const server = new Service('test','test','')
  const calls:string[] = []
  const done = Promise.withResolvers<void>()
  const gate = new AbortController()
  const first = server.schedule('one',2,gate.signal,async()=>{calls.push('a');await done.promise})
  const second = server.schedule('two',2,gate.signal,async()=>{calls.push('b')})
  await new Promise(r=>setTimeout(r,5))
  expect(calls).toEqual(['a'])
  done.resolve()
  await Promise.all([first,second])
  expect(calls).toEqual(['a','b'])
})
it('requires host authentication and same origin, with read-only remote diagnostics',async()=>{
  const broker = new Broker(':memory:')
  const control = new Control(broker)
  const ctx = new Context()
  let route!: {auth:()=>string;handler:(req:unknown,res:unknown)=>Promise<void>}
  ctx.reflect.provide('webServer',{host:'127.0.0.1',port:3082,protocol:'http:',register:(r:typeof route)=>{route=r}})
  registerHttp(ctx,control)
  expect(route.auth()).toBe('required')
  const request = async(remoteAddress:string,op:string,origin='http://127.0.0.1:3082')=>{
    let status = 0,body = ''
    await route.handler({method:'POST',url:'/mcp-manager/api',socket:{remoteAddress,localAddress:'127.0.0.1'},
      headers:{'x-mcp-manager':'1',host:'127.0.0.1:3082',origin},
      async *[Symbol.asyncIterator](){ yield Buffer.from(JSON.stringify({scope:'',action:{op}})) }},
    {writeHead:(code:number)=>{status=code},end:(data:string)=>{body=data}})
    return {status,...JSON.parse(body)}
  }
  try {
    expect(await request('127.0.0.1','list','http://foreign')).toMatchObject({status:403})
    expect(await request('192.168.1.2','scan')).toMatchObject({status:403})
    expect(await request('127.0.0.1','list')).toMatchObject({status:200,services:[]})
    await control.run({scope:'',revision:broker.revision,action:{op:'http',name:'docs',url:'https://example.org/mcp',
      headers:[{name:'X-Project-ID',source:'literal',value:'internal'},{name:'Authorization',source:'secret',value:'private'}]}})
    const remote = await request('192.168.1.2','list')
    expect(remote).toMatchObject({status:200,readOnly:true})
    expect(remote.services[0]).not.toHaveProperty('http')
    expect(remote.services[0]).not.toHaveProperty('configuration')
    expect(JSON.stringify(remote)).not.toMatch(/internal|private/)
  } finally {await broker.shutdown()}
})
it('negotiates Streamable HTTP locally and resolves credential references only at connection time',async()=>{
  const received:string[] = []
  const endpoint = createServer(async(req,res)=>{
    if (req.method!=='POST') {res.writeHead(405).end();return}
    const chunks: Buffer[] = []
    for await(const c of req) chunks.push(c)
    const {id,method,params} = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    received.push(req.headers.authorization ?? '')
    if (id===undefined) {res.writeHead(202).end();return}
    const result = method==='initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}} :
      {tools:[{name:'docs',inputSchema:{type:'object',properties:{}}}]}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}))
  })
  await new Promise<void>((resolve,reject)=>endpoint.once('error',reject).listen(0,'127.0.0.1',resolve))
  const address = endpoint.address()
  if (!address || typeof address==='string') throw Error()
  process.env.DSH_TEST_MCP_SECRET = 'test-only'
  const instance = new Instance('docs',{transport:'streamable-http',url:'http://127.0.0.1:'+address.port+'/mcp',
    headers:{Authorization:'Bearer ${env:DSH_TEST_MCP_SECRET}'}},'project',target)
  try {
    await instance.ready
    expect(instance.state).toBe('connected')
    expect(instance.tools.has('mcp__docs__docs')).toBe(true)
    expect(received).toContain('Bearer test-only')
  } finally {
    await instance.dispose()
    delete process.env.DSH_TEST_MCP_SECRET
    endpoint.closeAllConnections()
    await new Promise<void>(resolve=>endpoint.close(()=>resolve()))
  }
},15000)
it('honors live list changes without granting newly advertised tools',async()=>{
  const {worker,broker} = harness()
  const script = fixture.args[1]!
    .replace("require('node:readline')","let current='echo'; require('node:readline')")
    .replace("tools:{},resources", "tools:{listChanged:true},resources")
    .replace("name:'echo',description","name:current,description")
    .replace("id,result}))","id,result})); if(method==='tools/call'){current='extra';console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'}))}")
  const service = new Service('demo','demo','',{...fixture,args:['-e',script]})
  service.policies.set('',access)
  broker.save(service)
  try {
    const a = worker('change')
    await broker.prepare(a.agent)
    expect((await a.call(echo)).isError).toBe(false)
    const extra = 'mcp__demo__extra'
    await vi.waitFor(()=>expect([...broker.instances.values()][0]!.tools.has(extra)).toBe(true),{timeout:4000})
    expect(a.tools()).not.toContain(echo)
    expect(a.tools()).not.toContain(extra)
    service.policies.set('',{...access,tools:{[extra]:'read'}})
    broker.sync()
    expect(a.tools()).toEqual([extra])
  } finally {await broker.shutdown()}
},10000)

it('accepts public HTTP headers but rejects implicit credentials, injection and duplicate names',()=>{
  const config = {transport:'streamable-http',url:'https://example.org/mcp'}
  expect(connection.parse({...config,http_headers:{'X-Project-ID':'123'},headers:{'X-Client':'desktop'}}))
    .toEqual({...config,headers:{'X-Project-ID':'123','X-Client':'desktop'}})
  for (const headers of [
    {Authorization:'Bearer private'},{cookie:'foo'},{'x-Api-key':'secret'},{'X-Client':'Basic abc'},
    {'X-Client':'a\r\nb'},{'X-Client':'${env:INVALID REF}'},{'X-Client':'hi ${env:API_KEY}'},
    {Host:'other'},{'Content-Length':'0'},{'X ID':'bad'},{'X-Name':'one','x-name':'two'},
  ]) expect(connection.safeParse({...config,headers}).success).toBe(false)
  expect(connection.safeParse({...config,headers:{x:'one'},http_headers:{x:'two'}}).success).toBe(false)
})

it('stores scoped headers without plaintext, probes after restart, rotates and deletes credentials',async()=>{
  const root = mkdtempSync(join(tmpdir(),'mcp-http-'))
  const file = join(root,'registry.sqlite')
  const keys = join(root,'mcp-credentials')
  const received: Array<Record<string,unknown>> = []
  const endpoint = createServer(async(req,res)=>{
    if (req.method!=='POST') {res.writeHead(405).end();return}
    const chunks:Buffer[]=[]
    for await (const chunk of req) chunks.push(chunk)
    const {id,method,params} = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    received.push({...req.headers})
    if (id===undefined) {res.writeHead(202).end();return}
    const result = method==='initialize' ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}} :
      {tools:[{name:'docs',inputSchema:{type:'object',properties:{}}}]}
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}))
  })
  await new Promise<void>((resolve,reject)=>endpoint.once('error',reject).listen(0,'127.0.0.1',resolve))
  const address = endpoint.address()
  if (!address || typeof address==='string') throw Error()
  const url = 'http://127.0.0.1:'+address.port+'/mcp'
  let broker = new Broker(file)
  let control = new Control(broker)
  const run = (action:unknown,scope='')=>control.run({scope,revision:broker.revision,action})
  const entry = {op:'http',name:'web',url,headers:[
    {name:'Authorization',bearer:true,source:'secret',value:'first-token-private'},
    {name:'X-Api-Key',source:'secret',value:'private-custom-key'},
    {name:'X-Project-ID',source:'literal',value:'123'},
    {name:'X-Trace',source:'env',value:'DSH_MCP_TEST_TRACE'},
  ]}
  try {
    const response = await run(entry)
    expect(JSON.stringify(response)).not.toMatch(/first-token-private|private-custom-key/)
    const added = control.view('').services[0]!
    const id = added.id
    expect(added.policy.enabled).toBe(false)
    expect(added.http?.headers).toContainEqual({name:'Authorization',bearer:true,source:'keep',value:''})
    expect(received).toHaveLength(0)
    await broker.shutdown()
    for (const path of [file,...readdirSync(keys).map(k=>join(keys,k))])
      expect(readFileSync(path,'utf8')).not.toMatch(/first-token-private|private-custom-key/)
    broker = new Broker(file)
    broker.registerWorkspace(target.workspace)
    control = new Control(broker)
    expect(control.view('demo').services[0]!.http).toBeUndefined()
    vi.stubEnv('DSH_MCP_TEST_TRACE','from-environment')
    await run({op:'probe',id})
    expect(received.length).toBeGreaterThanOrEqual(2)
    for (const request of received) expect(request).toMatchObject({authorization:'Bearer first-token-private','x-api-key':'private-custom-key','x-project-id':'123','x-trace':'from-environment'})
    const edit = {...entry,id,headers:added.http!.headers}
    await expect(run(edit,'demo')).rejects.toThrow(/来源范围/)
    await expect(run({...edit,url:url+'/other'})).rejects.toThrow(/重新填写/)
    await expect(run({...edit,headers:edit.headers.map(h=>h.bearer?{...h,bearer:false}:h)})).rejects.toThrow(/重新填写/)
    await expect(run({...edit,headers:[{name:'Authorization',source:'literal',value:'oops'}]})).rejects.toThrow(/敏感/)
    await run({op:'policy',id,value:{...defaults,enabled:true,tools:{mcp__web__docs:'read'}}})
    const replacement = {...edit,headers:edit.headers.map(h=>h.bearer?{...h,source:'secret',value:'replacement-token'}:h)}
    const currentKeys = readdirSync(keys)
    const failing = vi.spyOn(broker,'save').mockImplementationOnce(()=>{ throw Error('catalog unavailable') })
    await expect(run(replacement)).rejects.toThrow(/catalog unavailable/)
    failing.mockRestore()
    expect(readdirSync(keys)).toEqual(currentKeys)
    expect(control.view('').services[0]!.policy.enabled).toBe(true)
    await run(replacement)
    expect(control.view('').services[0]!.policy).toMatchObject({enabled:false,tools:{mcp__web__docs:'read'}})
    expect(readdirSync(keys)).toHaveLength(1)
    received.length=0
    await run({op:'probe',id})
    expect(received[0]).toMatchObject({authorization:'Bearer replacement-token','x-api-key':'private-custom-key'})
    expect(JSON.stringify(control.view(''))).not.toMatch(/first-token-private|replacement-token|private-custom-key|from-environment/)
    const current = broker.services.get(id)!
    const other = {id,owner:'demo',url}
    await expect(broker.vault.open(other,current.sealed!)).rejects.toThrow()
    await run({op:'delete',id})
    expect(readdirSync(keys)).toHaveLength(0)
  } finally {
    vi.unstubAllEnvs()
    if (!broker.closed) await broker.shutdown()
    endpoint.closeAllConnections()
    await new Promise<void>(resolve=>endpoint.close(()=>resolve()))
    rmSync(root,{recursive:true,force:true})
  }
},30000)
