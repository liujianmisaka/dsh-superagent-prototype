import type { Scan } from './types.ts'

type T = (zh: string, en: string) => string

function advice(message: string, t: T) {
  switch (message) {
    case 'Skipped link or junction':
      return t('已跳过链接或目录联接。请检查原目录是否已被扫描。', 'Skipped links or junctions. Check the original directory.')
    case 'Remove private metadata from the skill before importing':
      return t('发现私有元数据。请从待导入的副本中移除敏感文件。', 'Remove private metadata from the copy before importing.')
    case 'Expected a lowercase kebab-case skill name':
      return t('检查 SKILL.md 的 name 字段，使用小写字母、数字及短横线。', 'Use lowercase kebab-case for name in SKILL.md.')
    default: return message
  }
}

export function Diagnostics({ errors, t }: { errors: Scan['errors']; t: T }) {
  const groups = new Map<string, string[]>()
  for (const { message, path } of errors) {
    if (!groups.has(message)) groups.set(message, [])
    groups.get(message)!.push(path)
  }
  if (!errors.length) return null
  return <details className="sm-diagnostics">
    <summary>{t('扫描提示', 'Diagnostics')} · {errors.length}</summary>
    {[...groups].map(([message, paths]) => <details key={message}>
      <summary>{advice(message, t)} ({paths.length})</summary>
      <small>{message}</small>
      {paths.map((path, i) => <small key={i}>{path}</small>)}
    </details>)}
  </details>
}
