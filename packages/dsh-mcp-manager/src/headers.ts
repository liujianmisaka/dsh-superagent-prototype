/** Shared by the visual editor and the local configuration API. */
export type Header = {name:string; source:'literal'|'env'|'secret'|'keep'; value:string; bearer?:boolean}
export const sensitive = (name:string)=> /authorization|password|bearer|cookie|secret|token|api[-_]?key|credential|private[-_]?key|signature|session|(?:^|[-_])(key|auth)(?:$|[-_])/i.test(name)
const envName = /^[A-Za-z_]\w*$/
const envHeader = /^(Bearer )?\$\{env:([A-Za-z_]\w*)\}$/
export const validValue = (s:string)=>s.length>0 && s.length<=8192 && !/[^\x20-\x7e]/.test(s) && !!s.trim()
export function headerError(rows:Header[]) {
  const seen = new Set<string>()
  for (const {name,source,value,bearer} of rows) {
    const key = name.toLowerCase()
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]{1,128}$/i.test(name) || ['__proto__','constructor','prototype','host','content-length','transfer-encoding',
      'connection','upgrade','expect','trailer','te','keep-alive','mcp-session-id','mcp-protocol-version'].includes(key)) return '请求头名称无效或由客户端管理'
    if (seen.has(key)) return key==='authorization' ? 'Authorization 重复，请只保留一种认证方式' : '请求头名称重复'
    seen.add(key)
    if (bearer && key!=='authorization') return '仅 Authorization 支持 Bearer Token'
    if (source==='keep') {
      if (value) return '保留凭据时请勿填写新值'
    } else if (source==='env') {
      if (!envName.test(value)) return '请填写环境变量名，例如 MCP_TOKEN'
    } else {
      if (!validValue(value)) return '请求头值不能为空，请使用可打印的 ASCII 字符'
      if (source==='literal' && (sensitive(name) || bearer || /^\s*(Bearer|Basic)\s/i.test(value))) return '敏感请求头请选择安全存储或环境变量'
      if (source==='literal' && value.includes('${')) return '引用变量时请选择环境变量'
      if (bearer && /\s/.test(value)) return '请只填写令牌，不含空格或 Bearer 前缀'
    }
  }
}

export function publicHeaders(headers:Record<string,string>):Header[] {
  return Object.entries(headers).map(([name,value])=>{
    const match = envHeader.exec(value)
    return match ? {name,source:'env',value:match[2]!,bearer:!!match[1]} : {name,source:'literal',value}
  })
}
