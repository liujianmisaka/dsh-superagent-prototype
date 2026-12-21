/** Render project content only after Markdown conversion and a strict HTML allowlist. */
import DOMPurify from 'dompurify'
import { Marked } from 'marked'

const markdown = new Marked({ gfm: true, breaks: true, renderer: {
  // Keep attachments reachable without fetching third-party media when the issue opens.
  image({ href, text }) {
    return this.link({ type: 'link', raw: '', href, title: null, text, tokens: [
      { type: 'text', raw: text, text: text || href },
    ] })
  },
} })

// GitHub descriptions often omit the blank line between a summary and its Markdown content.
function separateDetails(text: string) {
  let fence = ''
  return text.split(/\r?\n/).map(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (mark?.startsWith(fence) && mark === line.trim()) fence = ''
      return line
    }
    if (mark) fence = mark
    if (!fence && /^ {0,3}<(?:details|summary|\/details)\b/i.test(line))
      return line.replace(/<\/summary>/gi, '$&\n\n').replace(/<\/details>/gi, '\n\n$&\n')
    return line
  }).join('\n')
}

function references(fragment: DocumentFragment, site: string, project: string) {
  const walker = document.createTreeWalker(fragment, 4)
  const nodes: Text[] = []
  while (walker.nextNode()) if (!walker.currentNode.parentElement?.closest('a,code,pre,kbd')) nodes.push(walker.currentNode as Text)
  for (const node of nodes) {
    const out = document.createDocumentFragment()
    let offset = 0
    for (const match of node.data.matchAll(/(?<![\w./])(?:[#!][1-9]\d*|@[a-zA-Z0-9_][\w.-]*\b)(?!\w)/g)) {
      const ref = match[0]
      const link = document.createElement('a')
      link.href = ref[0] === '@' ? site + '/' + ref.slice(1) : project + '/-/' + (ref[0] === '!' ? 'merge_requests/' : 'issues/') + ref.slice(1)
      link.textContent = ref
      out.append(node.data.slice(offset, match.index), link)
      offset = match.index + ref.length
    }
    if (offset) { out.append(node.data.slice(offset)); node.replaceWith(out) }
  }
}

export type Inline = { kind: 'text'; text: string } | { kind: 'link'; text: string; url: string }

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 24)}…` : parsed.pathname
    return `${parsed.host}${path === '/' ? '' : path}`
  } catch (error) { void error /* Not a URL after all; show it as written. */; return url }
}
/** Splits plain text into text and bare-URL link nodes, excluding trailing sentence punctuation from URLs. */
export function linkify(text: string): Inline[] {
  return text.split(/(https?:\/\/[^\s)，。]*[^\s)，。.,;:!?'"])/).filter(Boolean).map((part): Inline => /^https?:\/\//.test(part)
    ? { kind: 'link', text: shortUrl(part), url: part } : { kind: 'text', text: part })
}

export interface SourceLink { path: string; line: number; end: number }

export function sourceLink(href: string): SourceLink | undefined {
  let path: string
  try { path = decodeURIComponent(href).replaceAll('\\', '/') } catch { return }
  path = path.replace(/^file:\/\/(?=\/)/i, '').replace(/^\/(?=[a-z]:\/)/i, '')
  if (!path || path.startsWith('//') || /[\x00-\x1f?]/.test(path)) return
  const match = /(?:#L(\d+)(?:-L?(\d+))?(?::\d+)?|:(\d+)(?::\d+)?)$/i.exec(path)
  const line = Number(match?.[1] ?? match?.[3] ?? 1)
  const end = Number(match?.[2] ?? line)
  if (match) path = path.slice(0, match.index)
  if (!path || /[:#]/.test(path.replace(/^[a-z]:\//i, '')) || path.split('/').includes('..')
    || !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(end) || end < line) return
  return { path, line, end }
}

export function renderMarkdown(text: string, url?: string, gitlab?: string) {
  // Never place a drive letter, local URI or file path in a navigable browser href.
  const files = new Map<string, SourceLink>()
  const html = markdown.parse(separateDetails(text), {
    async: false,
    walkTokens(token) {
      if (url || token.type !== 'link' || /^(?:https?:\/\/|#)/i.test(token.href)) return
      const file = sourceLink(token.href)
      if (!file) { token.href = ''; return }
      const key = '#local-file-' + files.size
      files.set(key, file)
      token.href = key
    },
  })
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'b', 'i', 'del', 's',
      'code', 'pre', 'kbd', 'sub', 'sup', 'blockquote', 'ul', 'ol', 'li', 'input', 'a', 'details', 'summary',
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href', 'title', 'open', 'start', 'align', 'checked', 'type', 'colspan', 'rowspan', 'class'],
  })
  if (!fragment) throw new Error('Markdown unavailable')
  for (const node of fragment.querySelectorAll('[class]')) {
    if (node.tagName !== 'CODE' || !/^language-[\w+#-]{1,40}$/.test(node.className)) node.removeAttribute('class')
  }
  const project = url?.split('/-/issues/')[0]
  if (gitlab && project) references(fragment, gitlab, project)
  for (const link of fragment.querySelectorAll('a')) {
    const href = link.getAttribute('href') ?? ''
    const source = files.get(href)
    if (source) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'dt-source-link'
      button.title = source.path + ':' + source.line
      button.dataset.sourceKey = href
      button.append(...link.childNodes)
      link.replaceWith(button)
      continue
    }
    if (!url && href.startsWith('#')) {
      link.dataset.heading = href.slice(1)
      continue
    }
    let target: URL | undefined
    try {
      if (href && (url || /^https?:\/\//i.test(href))) target = new URL(gitlab && href.startsWith('/uploads/') ? project + href : href, url)
    } catch { /* Malformed links keep their label. */ }
    if (!target || !['https:', 'http:'].includes(target.protocol)) { link.replaceWith(...link.childNodes); continue }
    link.href = target.href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  }
  for (const box of fragment.querySelectorAll('input')) {
    if (box.type !== 'checkbox') { box.remove(); continue }
    box.disabled = true
    box.closest('li')?.classList.add('dt-gh-task')
  }
  for (const table of fragment.querySelectorAll('table')) {
    const scroll = document.createElement('div')
    scroll.className = 'dt-gh-table'
    scroll.tabIndex = 0
    table.replaceWith(scroll)
    scroll.append(table)
  }
  return { fragment, files }
}
