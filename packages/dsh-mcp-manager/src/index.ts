import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { z } from 'zod'
import { Broker } from './broker.ts'
import { Control } from './control.ts'

export const name = 'dsh-mcp-manager'
export const inject = ['tools']

export function registerHttp(ctx: Context, control: Control) {
  const server = ctx.webServer
  const path = '/mcp-manager/api'
  return server.register({ kind:'prefix',path,auth:()=> 'required',handler:async(req,res)=>{
    const send = (status: number, data: unknown) => {
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
      res.end(JSON.stringify(data))
    }
    const { host, origin } = req.headers
    const port = server.port === (server.protocol === 'https:' ? 443 : 80) ? '' : ':' + server.port
    const address = server.host === '::1' ? '[::1]' : server.host
    if (!server.port || req.headers['x-mcp-manager'] !== '1' ||
        host !== address + port && !(address === '127.0.0.1' && host === 'localhost' + port) ||
        origin !== undefined && origin !== server.protocol + '//' + host) return send(403,{error:'同源请求验证失败'})
    if (req.url !== path || req.method !== 'POST') return send(405,{error:'不支持的请求'})
    const peer = req.socket.remoteAddress?.replace(/^::ffff:/,'')
    const local = peer && (peer === '::1' || peer === '127.0.0.1' || peer === req.socket.localAddress?.replace(/^::ffff:/,''))
    try {
      let bytes = 0
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 262144) return send(413,{error:'请求过大'})
        chunks.push(Buffer.from(chunk))
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!local) {
        if (data?.action?.op !== 'list') return send(403,{error:'请在运行 Harness 的主机上管理 MCP'})
        const view = control.view(String(data.scope))
        return send(200,{...view,readOnly:true,services:view.services.map(s=>({...s,configuration:undefined,http:undefined}))})
      }
      send(200,await control.run(data))
    } catch (error) {
      const message = error instanceof z.ZodError || error instanceof SyntaxError ? '配置格式、名称或凭据引用无效' :
        error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : '操作失败，请核对 MCP 配置及连接状态'
      send(400,{error:message})
    }
  }})
}

export function apply(ctx: Context) {
  const dir = join(process.env.DSH_HOME || join(homedir(),'.dsh'),'mcp-manager')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const broker = new Broker(join(dir,'registry.sqlite'),ctx)
  const control = new Control(broker)
  ctx.effect(()=>()=>broker.shutdown())
  broker.observe(ctx)
  ctx.provide('superagentMcp',broker)
  ctx.inject(['webServer'], scope=>{ scope.effect(()=>registerHttp(scope,control)) })
  const refresh = () => {
    if (broker.closed) return
    try { control.refresh() }
    catch { broker.refresh(); broker.sync() }
  }
  let queued = false
  ctx.on('tools/change',()=>{
    if (queued) return
    queued = true
    queueMicrotask(()=>{ queued = false; refresh() })
  })
  ctx.inject(['mcpManager'],scope=>{
    control.native = scope
    refresh()
    scope.on('mcp-manager/status',()=>{ queueMicrotask(refresh) })
    scope.effect(()=>()=>{ control.native = undefined; refresh() })
  })
  // Registered definitions may change without a connection transition.
  const timer = setInterval(refresh,1500)
  timer.unref()
  ctx.effect(()=>()=>clearInterval(timer))
}
