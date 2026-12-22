import { useState } from 'react'
import { headerError, sensitive, type Header } from './headers.ts'

type Initial = {id:string;name:string;url:string;headers:Header[]}
type Props = {initial?:Initial;disabled:boolean;cancel():void;run(a:{op:string;[key:string]:unknown}):void}
const token = ():Header=>({name:'Authorization',source:'secret',value:'',bearer:true})

function HeaderValue({row,index,update}:{row:Header;index?:number;update(r:Header):void}) {
  const title = row.bearer?'Bearer Token':'请求头 '+index
  const env = row.source==='env'
  return <>
    <select aria-label={title+' 来源'} value={row.source}
      onChange={e=>update({...row,source:e.target.value as Header['source'],value:''})}>
      {row.source==='keep' && <option value="keep">保留已存凭据</option>}
      {!row.bearer && !sensitive(row.name) && <option value="literal">直接填写</option>}
      <option value="secret">安全存储</option><option value="env">环境变量</option>
    </select>
    {row.source==='keep' ? <small>已加密保存 · 切换来源可替换</small> :
      <input aria-label={title+(env?' 环境变量名':' 值')} autoComplete="off" spellCheck={false}
        type={row.source==='secret'?'password':'text'} value={row.value}
        placeholder={env?'变量名，例如 MCP_TOKEN':row.bearer?'只填令牌，无需 Bearer 前缀':row.source==='secret'?'输入凭据':'输入普通值'}
        onChange={e=>update({...row,value:e.target.value})}/>}
  </>
}

export function ConnectionForm({initial,disabled,cancel,run}:Props) {
  const [mode,select] = useState('Streamable HTTP')
  const [name,setName] = useState(initial?.name ?? '')
  const [url,setUrl] = useState(initial?.url ?? '')
  const [auth,setAuth] = useState(initial?.headers.find(h=>h.bearer))
  const [headers,setHeaders] = useState<Header[]>(initial?.headers.filter(h=>!h.bearer) ?? [])
  const [command,setCommand] = useState('')
  const [args,setArgs] = useState('')
  const [json,setJson] = useState('')
  const [error,tell] = useState('')
  const rows = auth?[auth,...headers]:headers
  const moved = initial && url.trim()!==initial.url
  const http = mode==='Streamable HTTP'
  const update = (i:number,row:Header)=>setHeaders(headers.map((h,j)=>i===j?row:h))
  const save = ()=>{
    if (mode==='JSON') {
      try {
        const {name,config} = JSON.parse(json)
        run({op:'add',name,config})
      } catch {tell('请检查 JSON 格式')}
      return
    }
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name) || name.includes('__')) return tell('服务名称限 1–32 个英文字母、数字、短横线或下划线，不能包含连续下划线')
    if (!http) {
      if (!command.trim()) return tell('请填写启动命令')
      return run({op:'add',name,config:{transport:'stdio',command:command.trim(),args:args.split('\n').filter(Boolean)}})
    }
    let target:URL
    try { target = new URL(url.trim()) } catch { return tell('请填写有效的服务地址') }
    if (!['https:','http:'].includes(target.protocol) || target.search || target.hash || target.username || target.password)
      return tell('请填写 HTTP 或 HTTPS 地址，不含账号、查询参数和片段')
    if (moved && rows.some(h=>h.source==='keep')) return tell('更改地址后请替换或移除已存凭据')
    const invalid = headerError(rows)
    if (invalid) return tell(invalid)
    run({op:'http',id:initial?.id,name,url:url.trim(),headers:rows})
  }
  return <article className="mc-editor">
    <header className="wb-bar"><strong>{initial?'编辑连接 · '+initial.name:'添加 MCP 服务'}</strong>
      {initial?<small>Streamable HTTP</small>:<div className="wb-tools" aria-label="配置方式">
        {['Streamable HTTP','stdio','JSON'].map(m=><button key={m} disabled={disabled} aria-pressed={mode===m}
          onClick={()=>{select(m);tell('')}}>{m}</button>)}</div>}</header>
    <fieldset disabled={disabled} onChange={()=>tell('')}>
      {mode==='JSON' ? <>
        <p>填写包含 name 和 config 的 JSON。敏感请求头请使用环境变量引用，例如 {'${env:MCP_KEY}'}，或切换至 Streamable HTTP 安全存储。</p>
        <textarea aria-label="服务配置" rows={7} value={json} placeholder={'{"name":"example","config":{"transport":"stdio","command":"node","args":[]}}'} onChange={e=>setJson(e.target.value)}/>
      </> : <>
        <div className="mc-endpoint">
          <label>服务名称<input disabled={!!initial} value={name} placeholder="project-docs" onChange={e=>setName(e.target.value)}/></label>
          {http?<label>服务地址<input type="url" value={url} placeholder="https://example.org/mcp" onChange={e=>setUrl(e.target.value)}/></label>:
            <label>启动命令<input value={command} placeholder="node" onChange={e=>setCommand(e.target.value)}/></label>}
        </div>
        {!http ? <label>启动参数（每行一项）<textarea rows={3} value={args} onChange={e=>setArgs(e.target.value)}/></label>:<>
          <div className="mc-auth">
            <label>认证方式<select value={auth?'bearer':'none'} onChange={e=>setAuth(e.target.value==='bearer'?token():undefined)}>
              <option value="none">不添加令牌</option><option value="bearer">Bearer Token</option>
            </select></label>
            {auth && <HeaderValue row={auth} update={setAuth}/>}
          </div>
          <div className="wb-bar"><strong>自定义请求头</strong>
            <button disabled={rows.length>=64} onClick={()=>setHeaders([...headers,{name:'',source:'literal',value:''}])}>＋ 添加请求头</button></div>
          {headers.map((row,i)=><div key={i} className="mc-header">
            <input aria-label={'请求头 '+(i+1)+' 名称'} placeholder="X-Project-ID" value={row.name}
              onChange={e=>{
                const name=e.target.value
                update(i,row.source==='keep' || row.source==='literal' && sensitive(name) ?
                  {name,source:'secret',value:''} : {...row,name})
              }}/>
            <HeaderValue row={row} index={i+1} update={r=>update(i,r)}/>
            <button aria-label={'移除请求头 '+(i+1)} onClick={()=>setHeaders(headers.filter((_,j)=>j!==i))}>移除</button>
          </div>)}
          <p>普通值按原文保存。密钥、令牌等凭据请选择安全存储或填写 Harness 进程的环境变量名。</p>
          {/^http:/i.test(url.trim()) && rows.length>0 && <p role="alert">HTTP 不加密传输，请仅在可信本地环境使用，远程服务建议使用 HTTPS。</p>}
        </>}
      </>}
      {error && <p role="alert">{error}</p>}
      <footer className="wb-bar">
        <small>{initial ? moved?'更换地址将清除原工具权限，请重新检测并授权。':'保存后各项目暂停使用该服务，原工具选项保留，需重新启用。':'保存后默认禁用，可在服务列表检测连接并授权。'}</small>
        <div className="wb-tools"><button onClick={cancel}>取消</button>
          <button className="primary" onClick={save}>{initial?'保存连接':'保存为禁用服务'}</button></div>
      </footer>
    </fieldset>
  </article>
}
