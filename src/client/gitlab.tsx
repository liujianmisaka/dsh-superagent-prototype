/** GitLab project selection and read-only issue views. Credentials only live in the password input until submission. */
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type { GitlabChange } from '../app/gitlab-accounts.ts'
import type { GitlabProject, GitlabTarget } from '../app/gitlab-client.ts'
import type { Issue } from '../app/issues.ts'
import type { ApiResponse } from '../app/api.ts'
import type { StateView } from './api.ts'
import { Button, Input, Tag } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { errorText } from './text.ts'
import { RepositoryMarkdown } from './github-markdown.tsx'

type Catalog = NonNullable<StateView['projects']>
export function GitlabAccountsPanel({ projects }: { projects: Catalog }) {
  const { call, t } = usePanel(), { reload } = usePanelData()
  const zh = t('lang') === 'zh'
  const [name, label] = useState(''), [site, address] = useState('https://gitlab.com')
  const [rotate, update] = useState(''), [remove, confirm] = useState('')
  const [notice, tell] = useState<{ text: string; error?: boolean }>()
  const selected = projects.gitlabAccounts?.find(a => a.id === rotate)
  const secure = window.isSecureContext !== false || ['localhost','127.0.0.1'].includes(window.location.hostname)
  const change = useAction(async (body: GitlabChange) => {
    confirm('')
    tell(undefined)
    try {
      const info = await call('POST projects/gitlab/accounts', { body })
      if (body.kind === 'add') label('')
      update('')
      const text = { add: zh ? '已验证并添加' : 'Verified and added', remove: zh ? '已移除' : 'Removed',
        rotate: zh ? '已验证并更新令牌' : 'Token updated', check: zh ? '登录验证成功' : 'Login verified' }
      tell({ text: text[body.kind] + ' · @' + info.login })
      await reload()
    } catch (error) { tell({ error: true, text: (zh ? '操作失败，' : 'Failed. ') + errorText(error) }) }
  })
  return <section className="dt-card dt-form">
    <strong>{zh ? '全局 GitLab 账号' : 'Global GitLab accounts'}</strong>
    {projects.gitlabAccounts?.map(a => {
      const bound = projects.items.filter(p => p.gitlab?.accountId === a.id)
      return <div key={a.id} className="dt-filters">
        <strong>{a.name} · @{a.login}</strong>
        <small className="dt-project-path">{a.site} · {bound.map(p => p.name).join(', ')}</small>
        {secure && <>
          <Button disabled={change.busy} onClick={() => change.run({ kind: 'check', id: a.id })}>{zh ? '验证登录' : 'Check login'}</Button>
          <Button disabled={change.busy} onClick={() => { confirm(''); update(a.id) }}>{zh ? '更新令牌' : 'Update token'}</Button>
          {!bound.length && <Button disabled={change.busy} onClick={() => remove === a.id ? change.run({ kind: 'remove', id: a.id }) : confirm(a.id)}>
            {remove === a.id ? zh ? '确认移除' : 'Confirm removal' : zh ? '移除' : 'Remove'}</Button>}
        </>}
      </div>
    })}
    {!secure ? <p className="dt-hint">{zh ? '请通过本机回环地址或 HTTPS 管理凭据。' : 'Use loopback or HTTPS to manage credentials.'}</p> :
      <form key={rotate} onSubmit={e => {
        e.preventDefault()
        const input = e.currentTarget.elements.namedItem('token') as HTMLInputElement
        const token = input.value
        input.value = ''
        void change.run(selected ? { kind: 'rotate', id: selected.id, token } : { kind: 'add', name, site, token })
      }}>
        <fieldset disabled={change.busy} className="dt-fieldset">
          {selected ? <strong>{selected.name} · {selected.site}</strong> : <div className="dt-filters">
            <label className="dt-field">{zh ? '账号别名' : 'Account label'}<Input required maxLength={80} value={name} onChange={e => label(e.target.value)} /></label>
            <label className="dt-field dt-project-path">{zh ? 'GitLab 站点地址' : 'GitLab site URL'}
              <Input required type="url" value={site} placeholder="https://git.example.org/gitlab" onChange={e => address(e.target.value)} /></label>
          </div>}
          <small className="dt-hint">{zh ? '支持 GitLab.com 和自托管 HTTPS 站点。使用具备 read_api 权限的个人、项目或群组访问令牌。' :
            'Use a personal, project or group token with read_api for GitLab.com or an HTTPS self-managed site.'}</small>
          <div className="dt-filters">
            <label className="dt-field dt-project-path">{zh ? '访问令牌' : 'Access token'}
              <Input name="token" type="password" autoComplete="new-password" required maxLength={4096} /></label>
            <Button type="submit" variant="primary">{selected ? zh ? '验证并更新' : 'Verify and update' : zh ? '验证并添加' : 'Verify and add'}</Button>
            {selected && <Button onClick={() => update('')}>{t('cancel')}</Button>}
          </div>
        </fieldset>
      </form>}
    {change.busy ? <span role="status">{zh ? '正在处理…' : 'Working…'}</span> :
      notice && <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'dt-error' : 'dt-hint'}>{notice.text}</p>}
  </section>
}

const split = (v: string) => v.split(/[,，]/).map(s => s.trim()).filter(Boolean)
export function GitlabBinding({ projects, path, value, change }: {
  projects: Catalog; path: string; value: GitlabTarget; change: Dispatch<SetStateAction<GitlabTarget>>
}) {
  const { call, t } = usePanel(), zh = t('lang') === 'zh'
  const [matches, detected] = useState<ApiResponse<'POST projects/gitlab/detect'>['matches']>([])
  const [page, setPage] = useState<ApiResponse<'POST projects/gitlab/discover'>>()
  const [error, report] = useState(''), [query, search] = useState(''), [number, move] = useState(1)
  const [retry, retryDetection] = useState(0)
  const accounts = projects.gitlabAccounts
  useEffect(() => {
    detected([])
    report('')
    if (!path) return
    let active = true
    const timer = setTimeout(async () => {
      try {
        const { matches } = await call('POST projects/gitlab/detect', { body: { path } })
        if (!active) return
        detected(matches)
        change(old => {
          const match = old.accountId ? matches.find(m => m.accountId === old.accountId) : matches.length === 1 ? matches[0] : undefined
          return { ...old, accountId: old.accountId || match?.accountId || (accounts?.length === 1 ? accounts[0]!.id : ''),
            project: old.project || match?.path || '' }
        })
      } catch (e) { if (active) report(errorText(e)) }
    }, 300)
    return () => { active = false; clearTimeout(timer) }
  }, [path, retry, call, change, accounts?.length])
  const discover = useAction(async (n: number) => {
    report('')
    try {
      const result = await call('POST projects/gitlab/discover', { body: { accountId: value.accountId, query, page: n } })
      setPage(result)
      move(n)
    } catch (e) { report(errorText(e)) }
  })
  if (!accounts?.length) return <p className="dt-hint">{zh ? '请先在「账号管理 → GitLab 账号」添加账号。' : 'Add a GitLab account in Accounts first.'}</p>
  const origin = matches.find(m => m.accountId === value.accountId)?.path
  const bound = projects.items.find(item => item.path === path)?.gitlab
  const selectedPath = bound && value.accountId === bound.accountId && String(value.project) === String(bound.projectId)
    ? bound.path : page?.items.find(p => String(p.id) === String(value.project))?.path ?? String(value.project)
  const filters = value.filters ?? {}
  const patch = (v: typeof filters) => change(old => ({ ...old, filters: { ...old.filters, ...v } }))
  const field = (key: 'labels' | 'exclude' | 'dispatchLabels', title: string) => <label className="dt-field">{title}
    <Input defaultValue={filters[key]?.join(', ')} placeholder="Backend, Bug" onChange={e => patch({ [key]: split(e.target.value) })} /></label>
  return <>
    <div className="dt-filters">
      <label className="dt-field">{zh ? '绑定账号' : 'Bound account'}
        <select className="dt-select" required disabled={discover.busy} value={value.accountId} onChange={e => {
          const accountId = e.target.value
          change({ ...value, accountId, project: matches.find(m => m.accountId === accountId)?.path ?? '' })
          setPage(undefined); report('')
        }}>
          <option value="">{zh ? '选择 GitLab 账号' : 'Select GitLab account'}</option>
          {accounts.map(a => <option key={a.id} value={a.id}>{a.name} · @{a.login}</option>)}
        </select></label>
      <label className="dt-field dt-project-path">{zh ? 'GitLab 项目路径或 ID' : 'GitLab project path or ID'}
        <Input required placeholder="team/group/app" value={value.project} onChange={e => change({ ...value, project: e.target.value.trim() })} /></label>
      <Button onClick={() => { change({ ...value, project: '' }); retryDetection(x => x+1) }}>{zh ? '重新识别' : 'Detect again'}</Button>
    </div>
    <small className="dt-hint">{origin && selectedPath.toLowerCase() === origin.toLowerCase()
      ? (zh ? '已从 origin 识别项目' : 'Detected from origin') + ' · ' + origin :
      origin ? (zh ? '绑定与 origin 不同，请确认目标项目。' : 'Check target. Origin differs. ') + origin :
      zh ? '可输入多级项目路径或数字 ID，也可在下方查找。' : 'Enter a nested path or numeric ID, or search below.'}</small>
    <div className="dt-filters">
      <Input placeholder={zh ? '按项目名称查找' : 'Search by project name'} disabled={discover.busy} value={query} onChange={e => { search(e.target.value); setPage(undefined) }} />
      <Button disabled={!value.accountId || discover.busy} onClick={() => discover.run(1)}>{discover.busy ? t('loading') : zh ? '查找项目' : 'Find projects'}</Button>
      {page && <>
        <select className="dt-select" aria-label={zh ? '可用项目' : 'Available projects'} value={selectedPath}
          onChange={e => change({ ...value, project: e.target.value })}>
          <option value="">{zh ? '选择项目' : 'Select project'} ({page.items.length})</option>
          {page.items.map(p => <option key={p.id} value={p.path}>{p.path}</option>)}
        </select>
        <Button disabled={discover.busy || number < 2} onClick={() => discover.run(number-1)}>{t('issues.prev')}</Button>
        <Button disabled={discover.busy || !page.more} onClick={() => discover.run(number+1)}>{t('issues.next')}</Button>
      </>}
    </div>
    {error && <span role="alert" className="dt-error">{error}</span>}
    <details className="dt-project-options">
      <summary>{zh ? '同步范围与派发条件' : 'Sync scope and dispatch rules'}</summary>
      <div className="dt-filters">
        {field('labels', zh ? '包含全部标签' : 'Require all labels')}
        {field('exclude', zh ? '排除任一标签' : 'Exclude any label')}
        <label className="dt-field">{zh ? '负责人' : 'Assignee'}<Input placeholder="@username / me" value={filters.assignee ?? ''}
          onChange={e => patch({ assignee: e.target.value || undefined })} /></label>
        <label className="dt-field">{zh ? '里程碑' : 'Milestone'}<Input value={filters.milestone ?? ''} onChange={e => patch({ milestone: e.target.value || undefined })} /></label>
      </div>
      <div className="dt-filters">{(['issue','task','incident','test_case'] as const).map(type =>
        <label key={type}><input type="checkbox" checked={filters.types?.includes(type) ?? false}
          onChange={e => patch({ types: e.target.checked ? [...filters.types ?? [],type] : filters.types?.filter(v => v !== type) })} /> {type}</label>)}
        <small>{zh ? '留空同步全部类型' : 'Empty includes all types'}</small>
      </div>
      <label><input type="checkbox" checked={!!filters.confidential} onChange={e => patch({ confidential: e.target.checked })} />
        {zh ? '同步机密 Issue（内容可能进入模型上下文和本地历史）' : 'Include confidential issues in cache, model context and local history'}</label>
      <div className="dt-filters">
        {field('dispatchLabels', zh ? '派发必需标签' : 'Required dispatch labels')}
        <label><input type="checkbox" checked={!!filters.assignedToMe} onChange={e => patch({ assignedToMe: e.target.checked })} />
          {zh ? '只派发分配给当前账号的 Issue' : 'Dispatch only issues assigned to this account'}</label>
      </div>
    </details>
  </>
}

export function GitlabDescription({ issue, project }: { issue: Issue; project: GitlabProject }) {
  const { t } = usePanel(), zh = t('lang') === 'zh'
  const gl = issue.gitlab!
  const missing = project.filters.dispatchLabels?.filter(label => !gl.labels.includes(label)) ?? []
  return <article className="dt-section">
    <div className="dt-filters">
      <a href={gl.url} target="_blank" rel="noopener noreferrer">{project.path}{gl.key} ↗</a>
      <Tag tone={issue.state === 'open' ? 'success' : 'neutral'}>{t('issues.' + issue.state as 'issues.open' | 'issues.closed')}</Tag>
      {gl.confidential && <Tag tone="warning">{zh ? '机密' : 'Confidential'}</Tag>}
      <small>{gl.type} · {new Date(issue.updated).toLocaleString()}</small>
    </div>
    <h2 className="dt-title">{issue.title}</h2>
    <div className="dt-filters">
      {gl.labels.map(label => <Tag key={label}>{label}</Tag>)}
      {gl.assignees.map(name => <span key={name}>@{name}</span>)}
      {gl.milestone && <span>{zh ? '里程碑' : 'Milestone'} · {gl.milestone}</span>}
      {gl.due && <span>{zh ? '截止' : 'Due'} · {gl.due}</span>}
    </div>
    {issue.state === 'open' && !gl.dispatchable && <div className="dt-hint">
      {gl.archived && <div>{zh ? 'GitLab 项目已归档。' : 'This project is archived.'}</div>}
      {project.filters.assignedToMe && !gl.assigned && <div>{zh ? '仅可派发分配给当前账号的 Issue。' : 'Only issues assigned to this account can be dispatched.'}</div>}
      {missing.length > 0 && <div>{zh ? '缺少派发必需标签' : 'Missing dispatch labels'} · {missing.join(', ')}</div>}
    </div>}
    <RepositoryMarkdown text={issue.body} url={gl.url} gitlab={project.site} />
    <small className="dt-hint">{zh ? 'GitLab 只读，派发和回复保存在本项目。' : 'Read-only GitLab. Dispatch and replies stay in this project.'}</small>
  </article>
}
