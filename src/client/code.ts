/** Highlight a fixed set of languages locally. Only sanitized token spans enter the document. */
import DOMPurify from 'dompurify'
import hljs from 'highlight.js/lib/core'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import python from 'highlight.js/lib/languages/python'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import java from 'highlight.js/lib/languages/java'
import bash from 'highlight.js/lib/languages/bash'
import powershell from 'highlight.js/lib/languages/powershell'
import json from 'highlight.js/lib/languages/json'
import yaml from 'highlight.js/lib/languages/yaml'
import sql from 'highlight.js/lib/languages/sql'
import xml from 'highlight.js/lib/languages/xml'
import css from 'highlight.js/lib/languages/css'
import rust from 'highlight.js/lib/languages/rust'
import go from 'highlight.js/lib/languages/go'
import diff from 'highlight.js/lib/languages/diff'
import markdown from 'highlight.js/lib/languages/markdown'

const engine = hljs.newInstance()
for (const [name, language] of Object.entries({ javascript, typescript, python, cpp, csharp, java, bash, powershell,
  json, yaml, sql, xml, css, rust, go, diff, markdown })) engine.registerLanguage(name, language)
const aliases: Record<string, string> = { c: 'cpp', h: 'cpp', hpp: 'cpp', cxx: 'cpp', ixx: 'cpp', cppm: 'cpp', cc: 'cpp',
  axaml: 'xml', xaml: 'xml', vue: 'xml', jsonc: 'json', tsx: 'typescript', jsx: 'javascript', ps1: 'powershell' }

export function highlight(code: HTMLElement, name: string) {
  const text = code.textContent ?? ''
  const id = name.toLowerCase()
  const language = Object.hasOwn(aliases, id) ? aliases[id]! : id
  if (!/^[a-z0-9+#-]+$/.test(language) || !engine.getLanguage(language) || text.length > 64000) return
  try {
    const result = engine.highlight(text, { language, ignoreIllegals: true })
    const fragment = DOMPurify.sanitize(result.value, {
      ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], RETURN_DOM_FRAGMENT: true,
    })
    if (fragment?.textContent === text) code.replaceChildren(fragment)
  } catch { /* Unknown grammars and pathological inputs stay readable as text. */ }
}

export async function copyCode(text: string) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true }
  } catch { /* Insecure LAN contexts may only support copying the active selection. */ }
  const active = document.activeElement
  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.style.cssText = 'position:fixed;left:-10000px;top:0'
  document.body.append(field)
  try {
    field.select()
    return !!document.execCommand?.('copy')
  } catch { return false }
  finally {
    field.remove()
    if (active instanceof HTMLElement) active.focus({ preventScroll: true })
  }
}
