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
