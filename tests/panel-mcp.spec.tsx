// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect,it,vi } from 'vitest'
import { Panel } from '../packages/dsh-mcp-manager/src/client.tsx'

it('requires explicit import, keeps the selected project and confirms Worker grants',async()=>{
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const requests: {scope:string;action:{op:string;hash?:string;value?:unknown}}[] = []
  const click = async(text:string)=>{
    const element = [...container.querySelectorAll('button')].find(b=>b.textContent?.trim()===text)
    expect(element,text).toBeDefined()
    await act(async()=>element!.click())
  }
  const choose = async(label:string,value:string)=>{
    const field = container.querySelector<HTMLSelectElement>('select[aria-label="'+label+'"]')!
    await act(async()=>{ field.value=value;field.dispatchEvent(new Event('change',{bubbles:true})) })
  }
  const confirm = vi.fn(()=>true)
  vi.stubGlobal('confirm',confirm)
  vi.stubGlobal('fetch',vi.fn(async(url,init)=>{
    expect(url).toBe('/mcp-manager/api')
    expect(init.headers['x-mcp-manager']).toBe('1')
    const payload = JSON.parse(init.body)
    requests.push(payload)
    if (payload.action.op==='scan') return Response.json([{name:'demo',source:'.mcp.json',hash:'digest'}])
    return Response.json({scope:payload.scope,revision:'rev',workspaces:[{title:'App',id:'app'}],calls:[],
      services:payload.action.op==='list'?[]:[{name:'demo',id:'id',owner:'app',state:'offline',sessions:[],tools:['mcp__demo__echo'],
        policy:{enabled:false,limit:1,mode:'worker',master:false,children:false,tools:{}}}]})
  }))
  try {
    await act(async()=>root.render(<Panel t={zh=>zh}/>))
    await choose('作用范围','app')
    await click('扫描导入')
    await click('扫描配置')
    expect(requests.at(-1)).toMatchObject({scope:'app',action:{op:'scan'}})
    await click('导入')
    expect(requests.at(-1)).toMatchObject({scope:'app',action:{op:'import',hash:'digest'}})
    await choose('mcp__demo__echo','read')
    const enable = [...container.querySelectorAll('label')].find(l=>l.textContent?.includes('允许 Worker'))!
    await act(async()=>enable.querySelector('input')!.click())
    confirm.mockReturnValueOnce(false)
    await click('保存权限')
    expect(requests.at(-1)?.action.op).toBe('import')
    await click('保存权限')
    expect(requests.at(-1)).toMatchObject({scope:'app',action:{op:'policy',value:{enabled:true,tools:{mcp__demo__echo:'read'}}}})
  } finally {
    act(()=>root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('adds HTTP services visually and edits a stored token without displaying it',async()=>{
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const click = async(text:string)=>{
    const button = [...container.querySelectorAll('button')].find(b=>b.textContent===text)
    expect(button,text).toBeDefined()
    await act(async()=>button!.click())
  }
  const input = (selector:string)=>container.querySelector<HTMLInputElement>(selector)!
  const enter = async(selector:string,value:string)=>{
    const field = input(selector)
    await act(async()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,value)
      field.dispatchEvent(new Event('input',{bubbles:true}))
    })
  }
  const select = async(selector:string,value:string)=>{
    const field = container.querySelector<HTMLSelectElement>(selector)!
    await act(async()=>{field.value=value;field.dispatchEvent(new Event('change',{bubbles:true}))})
  }
  const calls:unknown[] = []
  vi.stubGlobal('confirm',()=>true)
  vi.stubGlobal('fetch',vi.fn(async(_,init)=>{
    const {action} = JSON.parse(init.body)
    calls.push(action)
    return Response.json({scope:'',revision:String(calls.length),workspaces:[],calls:[],
      services:action.op==='list'?[]:[{name:action.name,id:'server',owner:'',state:'offline',sessions:[],tools:[],
        http:{url:action.url,headers:action.headers.map((h:{source:string})=>h.source==='secret'?{...h,source:'keep',value:''}:h)},
        policy:{enabled:false,limit:1,mode:'worker',master:false,children:false,tools:{}}}]})
  }))
  try {
    await act(async()=>root.render(<Panel t={zh=>zh}/>))
    await click('添加服务')
    await enter('.mc-endpoint input','docs')
    await enter('input[type=url]','https://example.org/mcp')
    await select('.mc-auth select','bearer')
    expect(input('.mc-auth input').type).toBe('password')
    await enter('.mc-auth input','test-secret')
    await click('＋ 添加请求头')
    await enter('[aria-label="请求头 1 名称"]','X-Project-ID')
    await enter('[aria-label="请求头 1 值"]','123')
    await click('＋ 添加请求头')
    await enter('[aria-label="请求头 2 名称"]','authorization')
    expect(input('[aria-label="请求头 2 值"]').type).toBe('password')
    await click('保存为禁用服务')
    expect(container.querySelector('[role=alert]')?.textContent).toContain('重复')
    expect(calls).toHaveLength(1)
    await enter('[aria-label="请求头 2 名称"]','X-API-Key')
    await select('[aria-label="请求头 2 来源"]','env')
    await enter('[aria-label="请求头 2 环境变量名"]','DOCS_KEY')
    await click('保存为禁用服务')
    expect(calls.at(-1)).toMatchObject({op:'http',name:'docs',url:'https://example.org/mcp',headers:[
      {name:'Authorization',source:'secret',value:'test-secret',bearer:true},
      {name:'X-Project-ID',source:'literal',value:'123'},{name:'X-API-Key',source:'env',value:'DOCS_KEY'},
    ]})
    await click('编辑连接')
    expect(container.innerHTML).not.toContain('test-secret')
    expect(container.textContent).toContain('保留已存凭据')
    await enter('input[type=url]','https://new.example.org/mcp')
    await click('保存连接')
    expect(container.textContent).toContain('替换或移除已存凭据')
    await select('[aria-label="Bearer Token 来源"]','env')
    await enter('.mc-auth input','NEXT_TOKEN')
    await click('保存连接')
    expect(calls.at(-1)).toMatchObject({op:'http',id:'server',headers:expect.arrayContaining([{name:'Authorization',source:'env',bearer:true,value:'NEXT_TOKEN'}])})
  } finally {
    act(()=>root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
