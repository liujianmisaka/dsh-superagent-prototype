/** Shared Markdown reader for issue descriptions, conversations, reports and deliveries. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SourcePreview } from '../app/source-preview.ts'
import { Button, Modal } from './controls.tsx'
import { copyCode, highlight } from './code.ts'
import { renderMarkdown, type SourceLink } from './markdown.ts'
import { usePanel } from './provider.tsx'
import { ApiError } from './api.ts'

interface DocumentProps { text: string; url?: string; gitlab?: string }
interface Context { issue?: number; ticket?: string }
interface Section { title: string; level: number; heading: HTMLElement; body: HTMLElement; toggle: HTMLButtonElement }

function sections(fragment: DocumentFragment, zh: boolean) {
  const outline: Section[] = [], stack: Section[] = []
  for (const node of [...fragment.childNodes]) {
    const heading = node instanceof HTMLElement && /^H[1-6]$/.test(node.tagName) ? node : undefined
    if (heading) {
      const level = Number(heading.tagName[1])
      while (stack.length && stack.at(-1)!.level >= level) stack.pop()
      const parent = stack.at(-1)?.body ?? fragment
      const title = heading.textContent || (zh ? '无标题' : 'Untitled')
      const body = document.createElement('div')
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'dt-fold'
      function expand(open: boolean) {
        body.hidden = !open
        toggle.setAttribute('aria-expanded', String(open))
        toggle.setAttribute('aria-label', (zh ? open ? '折叠 ' : '展开 ' : open ? 'Collapse ' : 'Expand ') + title)
      }
      expand(true)
      toggle.onclick = () => expand(!!body.hidden)
      heading.prepend(toggle)
      heading.tabIndex = -1
      body.className = 'dt-section-content'
      parent.append(heading, body)
      const section = { title, level, heading, body, toggle }
      stack.push(section)
      outline.push(section)
    } else if (stack.length) stack.at(-1)!.body.append(node)
  }
  return outline
}

function decorateCode(fragment: DocumentFragment, zh: boolean, copy: (value: string) => void) {
  for (const pre of fragment.querySelectorAll('pre')) {
    const code = pre.querySelector('code')
    const value = pre.textContent ?? ''
    const language = code?.className.slice('language-'.length) ?? ''
    if (code && language) highlight(code, language)
    const group = document.createElement('div')
    group.className = 'dt-code-group'
    const toolbar = document.createElement('div')
    toolbar.className = 'dt-code-bar'
    toolbar.textContent = language || (zh ? '纯文本' : 'Text')
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = zh ? '复制代码' : 'Copy code'
    button.onclick = () => copy(value)
    toolbar.append(button)
    pre.replaceWith(group)
    group.append(toolbar, pre)
  }
}

function DocumentBody({ text, url, gitlab, open, preview }: DocumentProps & { open?: () => void; preview: (file: SourceLink) => void }) {
  const { t, notify } = usePanel()
  const zh = t('lang') === 'zh'
  const root = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDetailsElement>(null)
  const [outline, setOutline] = useState<Section[]>([])
  const files = useRef(new Map<string, SourceLink>())
  useLayoutEffect(() => {
    const element = root.current!
    try {
      const result = renderMarkdown(text, url, gitlab)
      files.current = result.files
      decorateCode(result.fragment, zh, value => {
        void copyCode(value).then(ok => notify(ok ? t('copied') : zh ? '复制失败，请手动选择代码。' : 'Copy failed. Select the code manually.'))
      })
      setOutline(sections(result.fragment, zh))
      element.replaceChildren(result.fragment)
    } catch {
      const fallback = document.createElement('pre')
      fallback.textContent = text
      element.replaceChildren(fallback)
      setOutline([])
    }
  }, [text, url, gitlab, zh, t, notify])
  function jump(section: Section) {
    if (menu.current) menu.current.open = false
    for (const parent of outline) {
      if (parent.body.hidden && (parent === section || parent.body.contains(section.heading))) parent.toggle.click()
    }
    section.heading.focus({ preventScroll: true })
    section.heading.scrollIntoView?.({ block: 'start' })
  }
  const compact = open && text.length < 160 && !text.includes('\n') && !outline.length
  return <div className={'dt-reader' + (compact ? ' dt-reader-compact' : '')}>
    {(open || outline.length > 0) && <div className="dt-reading-tools">
      {outline.length > 0 && <details ref={menu} onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); event.currentTarget.open = false }
      }}>
        <summary>{zh ? '目录' : 'Contents'} · {outline.length}</summary>
        <nav aria-label={zh ? '章节目录' : 'Sections'}>{outline.map((item, index) =>
          <button type="button" key={index} style={{ paddingInlineStart: 10 + (item.level - 1) * 12 }}
            onClick={() => jump(item)}>{item.title}</button>)}</nav>
      </details>}
      {open && <Button size="sm" onClick={open}>{zh ? '全文阅读' : 'Reading mode'}</Button>}
    </div>}
    <div ref={root} className="dt-gh-body" onClick={event => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-source-key],[data-heading]') : null
      if (!target) return
      event.preventDefault()
      const file = files.current.get(target.dataset.sourceKey ?? '')
      if (file) { preview(file); return }
      let name = target.dataset.heading ?? ''
      try { name = decodeURIComponent(name) } catch { return }
      const match = outline.find(item => item.title === name || item.title.toLowerCase().replace(/\s+/g, '-') === name.toLowerCase())
      if (match) jump(match)
    }} />
  </div>
}

function SourceContent({ file, location }: { file: SourcePreview; location: SourceLink }) {
  const { t, notify } = usePanel()
  const zh = t('lang') === 'zh'
  const ref = useRef<HTMLElement>(null)
  const lines = file.text.split('\n').length
  useLayoutEffect(() => {
    const code = ref.current!
    code.textContent = file.text
    highlight(code, file.path.split('.').at(-1) ?? '')
    const scroller = code.closest('pre')!
    const height = parseFloat(getComputedStyle(code).lineHeight)
    if (location.line <= lines && Number.isFinite(height)) scroller.scrollTop = Math.max(0, (location.line - 4) * height)
  }, [file, lines, location])
  return <>
    <div className="dt-code-bar">
      <span>{file.workspace ? zh ? '执行工作区' : 'Ticket workspace' : zh ? '项目目录' : 'Project'} · {file.path} · L{location.line}
        {location.end > location.line && '–L' + location.end}</span>
      <Button size="sm" onClick={async () => notify(await copyCode(file.text) ? t('copied') : zh ? '复制失败' : 'Copy failed')}>
        {zh ? '复制代码' : 'Copy code'}</Button>
    </div>
    {location.end > lines && <p role="status">{zh ? '指定行超出当前文件范围。' : 'The requested range exceeds the current file.'}</p>}
    <pre className="dt-source-code"><span className="dt-gutter" aria-hidden>{Array.from({ length: lines }, (_, i) => i + 1).join('\n')}</span>
      <code ref={ref} />{location.line <= lines && <span className="dt-line-mark" aria-hidden
        style={{ top: (location.line - 1) * 22, height: (Math.min(lines, location.end) - location.line + 1) * 22 }} />}</pre>
  </>
}

function SourceViewer({ location, ticket, issue, close }: Context & { location: SourceLink; close(): void }) {
  const { t, call } = usePanel()
  const zh = t('lang') === 'zh'
  const [file, setFile] = useState<SourcePreview>()
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    void call('POST source-preview', { body: { path: location.path, ticket, issue } }).then(
      result => { if (!cancelled) setFile(result) },
      reason => {
        if (!cancelled) setError(reason instanceof ApiError && reason.status === 403
          ? zh ? '请在主机上或通过 HTTPS 预览文件。' : 'Use the host or HTTPS to preview files.'
          : zh ? '无法预览。请确认文件在当前项目或执行工作区内，且为不超过 512 KiB 的可读源码或文档。'
            : 'Preview unavailable. Choose a readable source or document up to 512 KiB in the project or ticket workspace.')
      })
    return () => { cancelled = true }
  }, [call, location, ticket, issue, zh])
  return <Modal open className="dt-source-dialog" title={zh ? '文件预览' : 'File preview'} closeLabel={t('close')} onClose={close}>
    {file ? <SourceContent file={file} location={location} /> : error ? <p role="alert">{error}</p> : <p role="status">{t('loading')}</p>}
  </Modal>
}

export function Markdown({ issue, ticket, ...doc }: DocumentProps & Context) {
  const { t } = usePanel()
  const [reading, read] = useState(false)
  const [file, preview] = useState<SourceLink>()
  if (!doc.text) return null
  return <>
    <DocumentBody {...doc} preview={preview} open={() => read(true)} />
    <Modal open={reading} suspended={!!file} className="dt-reading-dialog"
      title={t('lang') === 'zh' ? '全文阅读' : 'Reading mode'} closeLabel={t('close')} onClose={() => read(false)}>
      <DocumentBody {...doc} preview={preview} />
    </Modal>
    {file && <SourceViewer location={file} ticket={ticket} issue={issue} close={() => preview(undefined)} />}
  </>
}
