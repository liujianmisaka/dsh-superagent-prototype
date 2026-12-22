import { useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { Workbench, Navigation, Badge } from '../../panel-ui/workbench.tsx'
import type { ScanRow, View } from './control.ts'
import type { Policy } from './config.ts'
import { ConnectionForm } from './connection-form.tsx'
import css from './panel.css?raw'
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { dshMcpManager: 'title' | 'lang' }
}
type Translate = (zh: string, en: string) => string

const tabs = ['library','scan','records'] as const
const states: Record<string,string> = {connected:'在线',connecting:'连接中',failed:'连接失败',offline:'未启动',tested:'检测通过',
  conflict:'与原生服务重名',reconnecting:'重连中',disabled:'已停用','waiting-authorization':'等待认证','waiting-credentials':'等待凭据',
  denied:'已拒绝',cancelled:'已取消',ok:'成功'}
type Action = { op: string; [key:string]:unknown }
type Row = View['services'][number]
function Details({s,scope,run,disabled}: {s:Row;scope:string;run(a:Action):void;disabled:boolean}) {
  const [editing,edit] = useState(false)
  const [draft,set] = useState(s.policy)
  const mode = scope === s.owner && !s.native
  const update = (patch: Partial<Policy>)=>set({...draft,...patch})
  const prefix = 'mcp__'+s.name+'__'
  return <article>
    <header className="wb-bar"><div className="wb-tools"><strong>{s.name}</strong>
      <Badge>{s.native?'Harness 原生':s.owner?'项目':'全局'}</Badge>
      {s.inherited && <Badge>继承全局</Badge>}
      <span>{s.policy.enabled?'已授权':'未启用'} · {s.state.split(', ').map(k=>states[k]??k).join(' / ')}</span></div>
      <small>{s.instances} 实例 · {s.active} 调用中 · {s.pending} 排队</small></header>
    {s.http && <div className="wb-bar"><small>Streamable HTTP · {s.http.url} · {s.http.headers.some(h=>h.bearer)?'Bearer Token · ':''}{s.http.headers.length} 个请求头</small>
      {!editing && <button disabled={disabled} onClick={()=>edit(true)}>编辑连接</button>}</div>}
    {editing && s.http && <ConnectionForm initial={{...s.http,name:s.name,id:s.id}} disabled={disabled} run={run} cancel={()=>edit(false)}/>}
    <details><summary>连接与会话诊断 · {s.sessions.length} 个会话</summary>
      {s.diagnostics?.map((d,i)=><p key={i}>{d}</p>)}
      {s.configuration && <pre>{JSON.stringify(s.configuration,null,2)}</pre>}
      {s.native && <p>连接、认证和启停由 Harness 管理。这里仅控制 SuperAgent 访问权限。</p>}
      {s.sessions.map(a=><p key={a.agent}>{a.agent} · {a.readOnly?'只读':'可写'} · {a.tools.join('、') || '尚无可用工具'}</p>)}
      {!s.sessions.length && <p>授权后，在符合规则的会话中按需连接。未运行的任务不会创建独立实例。</p>}
    </details>
    {s.policy.enabled && !Object.keys(s.policy.tools).length && <p>尚未授权任何工具。请检测连接并选择工具权限。</p>}
    <fieldset disabled={disabled || editing}>
      <div className="wb-tools">
        <button onClick={()=>run({op:'probe',id:s.id})}>检测连接与工具</button>
        {scope===s.owner && <button onClick={()=>run({op:'restart',id:s.id})}>重启</button>}
        {scope!==s.owner && !s.inherited && <button onClick={()=>run({op:'inherit',id:s.id})}>恢复继承</button>}
        {mode && <button onClick={()=>run({op:'delete',id:s.id})}>移除配置</button>}
      </div>
      <div className="wb-tools">
        <label>实例 <select disabled={!mode} value={draft.mode} onChange={e=>update({mode:e.target.value as Policy['mode']})}>
          <option value="worker">每个 Worker 独立</option><option value="project">项目共享</option>
          <option value="shared">服务共享</option><option value="exclusive">共享且串行</option></select></label>
        <label>并发上限 <input type="number" min={1} max={scope===s.owner?32:s.limit} disabled={draft.mode==='exclusive'}
          value={draft.mode==='exclusive'?1:draft.limit} onChange={e=>update({limit:Number(e.target.value)})}/></label>
        <label><input type="checkbox" checked={draft.master} onChange={e=>update({master:e.target.checked})}/>主 Agent 只读</label>
        <label><input type="checkbox" checked={draft.children} onChange={e=>update({children:e.target.checked})}/>允许子 Agent</label>
      </div>
      <details open={s.tools.length>0 && s.tools.length<7}><summary>工具权限 · {Object.keys(draft.tools).length} / {s.tools.length}</summary>
        <p>只读任务仅能使用你确认无副作用的工具。新增工具默认禁用。{s.lazy?'按需加载的服务请先检测。':''}</p>
        {s.tools.map(name=><label key={name} className="wb-bar"><code title={name}>{name.startsWith(prefix)?name.slice(prefix.length):name}</code>
          <select aria-label={name} value={draft.tools[name]??''} onChange={e=>{
            const tools = {...draft.tools}
            if (e.target.value) tools[name]=e.target.value as 'read'|'write'
            else delete tools[name]
            update({tools})
          }}><option value="">禁用</option><option value="read">只读可用</option><option value="write">仅可写任务</option></select></label>)}
      </details>
      <div className="wb-bar"><label><input type="checkbox" checked={draft.enabled} onChange={e=>update({enabled:e.target.checked})}/>允许 Worker 使用</label>
        <button className="primary" disabled={JSON.stringify(draft)===JSON.stringify(s.policy)} onClick={()=>run({op:'policy',id:s.id,value:draft})}>
          {s.inherited?'保存项目覆盖':'保存权限'}</button></div>
    </fieldset>
  </article>
}

export function Panel({t}: {t: Translate}) {
  const [view,show] = useState<View & {readOnly?:boolean}>()
  const [tab,select] = useState<typeof tabs[number]>('library')
  const [scan,results] = useState<ScanRow[]>()
  const [busy,wait] = useState(false)
  const [message,tell] = useState('')
  const [query,search] = useState('')
  const [adding,add] = useState(false)
  const seq = useRef(0)
  const scope = view?.scope ?? ''
  const names = {library:t('MCP 服务','Servers'),scan:t('扫描导入','Import'),records:t('调用记录','Calls')}
  async function run(action:Action, target=scope) {
    const confirm = action.op === 'delete' ? '移除该服务及其项目授权？源文件不受影响。' :
      action.op==='http' ? action.id ? '确定保存连接并停用该服务的现有授权？' : '确定添加此 HTTP 服务？保存后默认禁用。' :
      action.op==='import' || action.op==='add' ? '将保存服务配置副本，默认禁用。请确认不含明文凭据。' :
      action.op==='probe' || action.op==='restart' || action.op==='inherit' || action.op==='policy' && (action.value as Policy).enabled ?
      '此操作可能在主机执行命令或访问网络。请确认来源、参数和工作目录可信。' + (target?'作用于当前项目。':'作用于全局及继承项目。') : ''
    if (confirm && !window.confirm(confirm)) return
    const current = ++seq.current
    wait(true); tell('')
    try {
      const response = await fetch('/mcp-manager/api',{method:'POST',headers:{'Content-Type':'application/json','x-mcp-manager':'1'},
        body:JSON.stringify({scope:target,revision:view?.revision,action})})
      const data = await response.json()
      if (current!==seq.current) return
      if (!response.ok) throw Error(data.error)
      if (action.op==='scan') results(data)
      else {
        if (scope!==target) { results(undefined);search('');add(false) }
        show(data)
        if (action.op!=='list') tell(action.op==='probe'?'检测完成，请核对工具权限。':'配置已更新')
        if (['import','add','http'].includes(action.op)) {select('library');search('');add(false)}
      }
    } catch (e) { if(current===seq.current) tell(e instanceof Error?e.message:'请求失败') }
    finally { if(current===seq.current) wait(false) }
  }
  useEffect(()=>{ void run({op:'list'}) },[])
  const disabled = busy || !!view?.readOnly
  const match = (name:string)=>name.toLowerCase().includes(query.trim().toLowerCase())
  return <div className="mc-root"><style>{css}</style>
    <Workbench name={t('MCP 管理','MCP Manager')} label="折叠导航" scope={<select aria-label="作用范围" disabled={busy} value={scope}
      onChange={e=>run({op:'list'},e.target.value)}><option value="">全局</option>
      {view?.workspaces.map(w=><option key={w.id} value={w.id}>{w.title}</option>)}</select>}
      navigation={<Navigation tabs={tabs} name={id=>names[id]} active={tab} select={id=>{select(id);search('');add(false)}} disabled={busy} label="MCP" panel="mc-panel"/>}>
      <main id="mc-panel" role="tabpanel"><header className="wb-bar"><h1>{names[tab]}</h1>
        <div className="wb-tools"><input type="search" placeholder="搜索服务或工具" value={query} onChange={e=>search(e.target.value)}/>
          <button disabled={busy} onClick={()=>run({op:'list'})}>刷新</button>
          {tab!=='records' && !adding && <button className="primary" disabled={disabled || !view} onClick={()=>add(true)}>添加服务</button>}
          {tab==='scan' && <button className="primary" disabled={disabled || !view} onClick={()=>run({op:'scan'})}>扫描配置</button>}</div></header>
        {view?.readOnly && <p>远程只读。请在运行 Harness 的主机上调整 MCP 配置。</p>}
        <div role="status">{busy?'处理中…':message}</div>
        {adding && <ConnectionForm key={scope} disabled={disabled} cancel={()=>add(false)} run={run}/>}
        {tab==='library' && <>
          <p>{scope?'项目设置可覆盖全局授权。':'全局授权适用于所有继承项目。'} 先检测连接，逐项分配工具权限，再启用 Worker。</p>
          {!adding && !view?.services.length && <button disabled={disabled} onClick={()=>select('scan')}>从已有配置扫描导入</button>}
          {view?.services.filter(s=>match(s.name)||s.tools.some(match)).map(s=><Details key={scope+s.id+view.revision} s={s} scope={scope} run={run} disabled={disabled}/>)}</>}
        {tab==='scan' && <>
          <p>扫描{scope?'当前项目':'用户目录'}中的 Codex、Claude、Cursor、VS Code、Gemini 等配置。仅复制选中项，保留源文件。</p>
          {scan && !scan.length && <p>未发现配置</p>}
          {scan?.filter(s=>match(s.name)).map(s=><article key={s.hash}><header className="wb-bar"><strong>{s.name} · {s.source}</strong>
            {!s.error && <button disabled={disabled} onClick={()=>run({op:'import',hash:s.hash})}>导入</button>}</header>
            {s.error ?? <pre>{JSON.stringify(s.preview,null,2)}</pre>}</article>)}</>}
        {tab==='records' && <><p>最近 100 次调用，仅保存元数据。点击刷新获取最新状态。</p>
          {view?.calls.map((c,i)=>match(c.server+' '+c.tool) && <article key={i}><header className="wb-bar"><strong>{c.server} · {c.tool}</strong>
            <span>{states[c.result]??c.result} · {c.elapsed} ms</span></header>
            <small>{new Date(c.at).toLocaleString()} · {c.agent} {c.ticket}</small></article>)}</>}
      </main>
    </Workbench>
  </div>
}
const panel = 'dsh-mcp-manager' as MainPanelId
function Icon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden>
    <path d="M9 2v6m6-6v6M5 8h14v3a7 7 0 0 1-14 0zM12 18v4" /></svg>
}
export const inject = ['slots', 'locale']
export function apply(ctx: Context) {
  const ns = 'dshMcpManager'
  ctx.effect(() => ctx.locale.register(ns, { zh: { title: 'MCP 管理', lang: 'zh' }, en: { title: 'MCP Manager', lang: 'en' } }))
  const label = ctx.locale.bind(ns)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel, locale: ns, inject: () => ({}) },
    ({ t }: { t: (key: 'title' | 'lang') => string }) => <Panel t={(zh, en) => t('lang') === 'zh' ? zh : en} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: panel, order: 12,
    label: () => label('title'), locale: ns }, Icon))
}
