/** Render repository content only after Markdown conversion and a strict HTML allowlist. */
import DOMPurify from 'dompurify'
import { Marked } from 'marked'
import { useEffect, useRef } from 'react'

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

export function RepositoryMarkdown({ text, url, gitlab }: { text: string; url: string; gitlab?: string }) {
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = root.current!
    try {
      const fragment = DOMPurify.sanitize(markdown.parse(separateDetails(text), { async: false }), {
        RETURN_DOM_FRAGMENT: true, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
        ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'b', 'i', 'del', 's',
          'code', 'pre', 'kbd', 'sub', 'sup', 'blockquote', 'ul', 'ol', 'li', 'input', 'a', 'details', 'summary',
          'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'],
        ALLOWED_ATTR: ['href', 'title', 'open', 'start', 'align', 'checked', 'type', 'colspan', 'rowspan'],
      })
      if (!fragment) throw new Error('Could not render Markdown')
      const project = url.split('/-/issues/')[0]!
      if (gitlab) references(fragment, gitlab, project)
      for (const link of fragment.querySelectorAll('a')) {
        const href = link.getAttribute('href')
        let target: URL | undefined
        try { if (href) target = new URL(gitlab && href.startsWith('/uploads/') ? project + href : href, url) } catch { /* malformed link, keep its text */ }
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
      element.replaceChildren(fragment)
    } catch {
      const fallback = document.createElement('pre')
      fallback.textContent = text
      element.replaceChildren(fallback)
    }
  }, [text, url, gitlab])
  return <div className="dt-gh-body" ref={root} />
}
