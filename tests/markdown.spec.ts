// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { linkify, renderMarkdown, sourceLink } from '../src/client/markdown.ts'

it('renders headings, paragraphs, lists, formatted text, bare URLs and safe links', () => {
  const { fragment } = renderMarkdown('# Plan\nFirst line\n- a\n- b\n\n1. c\n\n**Done**: `npm test` [the PR](https://github.com/a/b) https://example.org')
  expect(fragment.querySelector('h1')?.textContent).toBe('Plan')
  expect(fragment.querySelector('p')?.textContent).toBe('First line')
  expect(fragment.querySelectorAll('ul li')).toHaveLength(2)
  expect(fragment.querySelector('ol li')?.textContent).toBe('c')
  expect(fragment.querySelector('strong')?.textContent).toBe('Done')
  expect(fragment.querySelector('code')?.textContent).toBe('npm test')
  expect([...fragment.querySelectorAll('a')].map(a => a.href)).toEqual(['https://github.com/a/b', 'https://example.org/'])
  expect(linkify('<b>**not bold**</b>')).toEqual([{ kind: 'text', text: '<b>**not bold**</b>' }])
})

it('recognizes encoded host file paths, ranges and editor locations without browser file navigation', () => {
  expect(sourceLink('file:///D:/dev/My%20App/a.ts#L21-L23')).toEqual({ path: 'D:/dev/My App/a.ts', line: 21, end: 23 })
  expect(sourceLink('src/main.cpp:8:10')).toEqual({ path: 'src/main.cpp', line: 8, end: 8 })
  expect(sourceLink('/home/repo/代码.md#L1')).toEqual({ path: '/home/repo/代码.md', line: 1, end: 1 })
  for (const path of ['../other.md', '%2e%2e/out.md', '//host/file', 'file://host/path', 'x.ts#L5-L2', 'x.ts#L0', 'jAvascript:alert(1)', 'data:text/plain,a'])
    expect(sourceLink(path)).toBeUndefined()
  const { fragment, files } = renderMarkdown('[file](C:/Users/示例/a.cpp#L25) [relative](src/a.ts:2) [bad](javascript:alert(1))')
  expect([...files.values()]).toEqual([{ path: 'C:/Users/示例/a.cpp', line: 25, end: 25 }, { path: 'src/a.ts', line: 2, end: 2 }])
  expect(fragment.querySelectorAll('.dt-source-link')).toHaveLength(2)
  expect(fragment.querySelector('a')).toBeNull()
})

it('preserves code and drops unsafe HTML, external embeds, executable links and spoofed UI', () => {
  const { fragment } = renderMarkdown(['```html', '<input onclick="x">', '```', '',
    '[x](javascript:alert(1)) [bad](data:text/html,x)', '<script>alert(1)</script>',
    '<img src="https://evil.test/pixel"><p id="id" class="dt-modal" data-source-key="evil" onclick="x">safe</p>'].join('\n'))
  expect(fragment.querySelector('code')?.textContent).toContain('<input onclick="x">')
  expect(fragment.querySelector('script, img, [id], .dt-modal, [data-source-key], [onclick], [href]')).toBeNull()
})

it('keeps punctuation outside bare addresses in plain-text previews', () => {
  expect(linkify('See https://example.com/a. Then (https://example.com/b) and https://example.com/c?')).toEqual([
    { kind: 'text', text: 'See ' }, { kind: 'link', text: 'example.com/a', url: 'https://example.com/a' }, { kind: 'text', text: '. Then (' },
    { kind: 'link', text: 'example.com/b', url: 'https://example.com/b' }, { kind: 'text', text: ') and ' },
    { kind: 'link', text: 'example.com/c', url: 'https://example.com/c' }, { kind: 'text', text: '?' }])
})
