import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { lstatSync, readFileSync } from 'node:fs'
import { parse as toml } from 'smol-toml'
import { parse, type ParseError } from 'jsonc-parser'
import { z } from 'zod'
import { headerError, publicHeaders } from './headers.ts'

export const serverName = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).refine(s => !s.includes('__'))
const strings = z.record(z.string().min(1), z.string().max(8192))
const envRef = /^\$\{env:[A-Za-z_]\w*\}$/
const privateKey = /authorization|password|bearer|cookie|secret|token|api[-_]?key|credential|private[-_]?key/i
const text = z.string().min(1).max(8192).regex(/^[^\0\r\n]+$/)
export const connection = z.discriminatedUnion('transport', [
  z.object({ transport: z.literal('stdio'), command: text, args: z.array(text).max(128).default([]),
    cwd: text.optional(), env: strings.default({}) }).strict(),
  z.object({ transport: z.literal('streamable-http'), url: text, headers: strings.default({}), http_headers: strings.optional() }).strict()
    .refine(s=>!s.http_headers || !Object.keys(s.http_headers).some(k=>Object.hasOwn(s.headers,k)))
    .transform(({http_headers, ...s}) => ({ ...s, headers:{...s.headers,...http_headers} })),
]).superRefine((value, ctx) => {
  const invalid = () => ctx.addIssue({ code: 'custom', message: '请检查地址、命令或凭据引用' })
  if (value.transport === 'stdio') {
    if (value.args.some((a,i) => privateKey.test(a) && !envRef.test(a) &&
          !(a.startsWith('-') && !a.includes('=') && envRef.test(value.args[i+1] ?? ''))) ||
        Object.entries(value.env).some(([key,v]) => !/^[A-Za-z_]\w*$/.test(key) || /^(?:NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$/i.test(key) || privateKey.test(key) && !envRef.test(v))) invalid()
  } else {
    try {
      const url = new URL(value.url)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
          value.url.includes('${') || headerError(publicHeaders(value.headers))) invalid()
    } catch { invalid() }
  }
})
export type Connection = z.infer<typeof connection>
export const policy = z.object({
  enabled: z.boolean(), mode: z.enum(['shared','project','worker','exclusive']),
  limit: z.number().int().min(1).max(32), master: z.boolean(), children: z.boolean(),
  tools: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.enum(['read','write'])),
}).strict()
export type Policy = z.infer<typeof policy>
export const defaults: Policy = { enabled: false, mode: 'worker', limit: 1, master: false, children: false, tools: {} }
export interface Workspace { id: string; title: string; root?: string }
export interface Target { workspace: Workspace; cwd?: string; ticket?: string }
export function expand(config: Connection, mode: Policy['mode'], target: Target): Connection {
  const local = mode === 'worker'
  const project = local || mode === 'project'
  const expandValue = (s: string) => s.replace(/\$\{([^}]+)\}/g, (_, key: string) => {
    const v = key.startsWith('env:') && /^[A-Za-z_]\w*$/.test(key.slice(4)) ? process.env[key.slice(4)] :
      key === 'projectRoot' || key === 'workspaceFolder' ? project && target.workspace.root :
      key === 'projectId' ? project && target.workspace.id : key === 'executionRoot' ? local && target.cwd :
      key === 'ticketId' ? local && target.ticket : undefined
    if (!v) throw Error('缺少环境变量或当前实例模式不支持此占位符')
    return v
  })
  const record = (r: Record<string,string>) => Object.fromEntries(Object.entries(r).map(([k,v]) => [k,expandValue(v)]))
  if (config.transport === 'streamable-http') return { ...config, headers: record(config.headers) }
  const cwd = config.cwd ? expandValue(config.cwd) : local ? target.cwd : project ? target.workspace.root : homedir()
  if (!cwd || !isAbsolute(cwd)) throw Error('需要绝对工作目录')
  return { ...config, args: config.args.map(expandValue), env: record(config.env), cwd }
}

const rawServer = z.object({
  type: z.string().optional(), url: z.string().optional(), httpUrl: z.string().optional(), serverUrl: z.string().optional(), command: z.string().optional(),
  args: z.array(z.string()).optional(), cwd: z.string().optional(), env: strings.optional(), env_vars: z.array(z.string()).optional(),
  headers: strings.optional(), http_headers: strings.optional(), env_http_headers: strings.optional(), bearer_token_env_var: z.string().optional(),
})
const ref = (k: string) => '${env:' + k + '}'
function normalize(value: unknown): Connection {
  const s = rawServer.parse(value)
  if (s.type && !['stdio','http','streamable-http','streamableHttp'].includes(s.type)) throw Error()
  if (s.command) {
    if (s.url || s.httpUrl || s.serverUrl) throw Error()
    const env = { ...s.env, ...Object.fromEntries((s.env_vars ?? []).map(key => [key,ref(key)])) }
    return connection.parse({ transport:'stdio', command:s.command, args:s.args, cwd:s.cwd, env })
  }
  const entries = [...Object.entries(s.headers ?? {}), ...Object.entries(s.http_headers ?? {}),
    ...Object.entries(s.env_http_headers ?? {}).map(([k,v])=>[k,ref(v)] as const)]
  if (s.bearer_token_env_var) entries.push(['Authorization','Bearer '+ref(s.bearer_token_env_var)])
  const headers = Object.fromEntries(entries)
  if (Object.keys(headers).length!==entries.length) throw Error('请求头名称重复')
  return connection.parse({ transport:'streamable-http', url:s.httpUrl ?? s.serverUrl ?? s.url, headers })
}
export interface Candidate { source: string; name: string; config?: Connection; error?: string }
export function scan(root?: string, home = homedir()): Candidate[] {
  const base = root ?? home
  const paths = ['.codex/config.toml','.mcp.json','.claude/settings.json','.cursor/mcp.json','.vscode/mcp.json',
    '.gemini/settings.json','.gemini/antigravity/mcp_config.json','.gemini/antigravity-ide/mcp_config.json','.antigravity/mcp_config.json','.windsurf/mcp_config.json']
  if (!root) paths.push('.claude.json', '.codeium/windsurf/mcp_config.json', process.platform === 'win32'
    ? 'AppData/Roaming/Code/User/mcp.json' : process.platform === 'darwin' ? 'Library/Application Support/Code/User/mcp.json' : '.config/Code/User/mcp.json')
  if (!root) paths.push(process.platform === 'win32' ? 'AppData/Roaming/Claude/claude_desktop_config.json' :
    process.platform === 'darwin' ? 'Library/Application Support/Claude/claude_desktop_config.json' : '.config/Claude/claude_desktop_config.json')
  const results: Candidate[] = []
  for (const source of paths) {
    try {
      let file = base
      for (const piece of source.split('/')) {
        file = join(file, piece)
        if (lstatSync(file).isSymbolicLink()) throw Error()
      }
      const info = lstatSync(file)
      if (!info.isFile() || info.size > 1024 * 1024) throw Error()
      const contents = readFileSync(file, 'utf8').replace(/^\uFEFF/,'')
      const errors: ParseError[] = []
      const doc = source.endsWith('.toml') ? toml(contents) : parse(contents,errors,{allowTrailingComma:true})
      if (errors.length) throw Error()
      const entries = Object.entries(doc.mcpServers ?? doc.mcp_servers ?? doc.servers ?? {})
      if (entries.length > 256) throw Error()
      for (const [name,raw] of entries) {
        try { results.push({source,name:serverName.parse(name),config:normalize(raw)}) }
        catch { results.push({source,name:name.slice(0,64),error:'名称、传输方式或凭据不受支持。请改用环境变量引用并手动添加。'}) }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') results.push({source,name:'—',error:'配置不可读、链接、格式错误或文件过大'})
    }
  }
  return results
}
