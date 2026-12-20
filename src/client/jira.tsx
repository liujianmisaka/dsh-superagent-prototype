/** The panel sees public account summaries only. Tokens are submitted once, never reloaded. */
import { useState } from 'react'
import type { JiraChange } from '../app/jira-accounts.ts'
import type { JiraTarget } from '../app/jira-client.ts'
import type { ApiResponse } from '../app/api.ts'
import type { StateView } from './api.ts'
import { Button, Input, Tag } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { errorText } from './text.ts'

type Catalog = NonNullable<StateView['projects']>

export function JiraAccountsPanel({ projects }: { projects: Catalog }) {
  const { call, t } = usePanel()
  const { reload } = usePanelData()
  const zh = t('lang') === 'zh'
  const [name, label] = useState(''), [site, address] = useState(''), [email, user] = useState('')
  const [cloud, choose] = useState(true), [scoped, scope] = useState(false)
  const [rotate, update] = useState(''), [remove, confirm] = useState('')
  const [notice, tell] = useState<{ text: string; error?: boolean }>()
  const selected = projects.jiraAccounts?.find(a => a.id === rotate)
  const change = useAction(async (body: JiraChange) => {
    confirm('')
    tell(undefined)
    try {
      const info = await call('POST projects/jira/accounts', { body })
      if (body.kind === 'add') { label(''); address(''); user('') }
      if (body.kind === 'rotate') update('')
      const text = { add: zh ? '已验证并添加' : 'Verified and added', remove: zh ? '已移除' : 'Removed',
        rotate: zh ? '已验证并更新令牌' : 'Token verified and updated', check: zh ? '登录验证成功' : 'Login verified' }
      tell({ text: text[body.kind] + ' · ' + info.login })
      await reload()
    } catch (error) { tell({ error: true, text: (zh ? '操作失败，' : 'Failed. ') + errorText(error) }) }
  })
  const secure = window.isSecureContext !== false || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
  return <section className="dt-card dt-form">
    <strong>{zh ? '全局 Jira 账号' : 'Global Jira accounts'}</strong>
    <span className="dt-hint">{zh ? '只读取项目和 Issue。任务派发、审批及回复均保留在 SuperAgent。' :
      'Projects and issues are read-only. Dispatch, approvals and replies stay in SuperAgent.'}</span>
    {projects.jiraAccounts?.map(a => {
      const bound = projects.items.filter(p => p.jira?.accountId === a.id)
      return <div key={a.id} className="dt-filters">
        <strong>{a.name} · {a.login}</strong><Tag>{a.deployment === 'cloud' ? 'Cloud' : 'Data Center'}</Tag>
        <small className="dt-project-path">{a.site} {bound.map(p => p.name).join(', ')}</small>
        <Button disabled={change.busy} onClick={() => change.run({ kind: 'check', id: a.id })}>{zh ? '验证登录' : 'Check login'}</Button>
        <Button disabled={change.busy || !secure} onClick={() => { confirm(''); update(a.id) }}>{zh ? '更新令牌' : 'Update token'}</Button>
        {!bound.length && <Button disabled={change.busy} onClick={() => remove === a.id ? change.run({ kind: 'remove', id: a.id }) : confirm(a.id)}>
          {remove === a.id ? zh ? '确认移除' : 'Confirm removal' : zh ? '移除' : 'Remove'}</Button>}
      </div>
    })}
    {!secure ? <p className="dt-hint">{zh ? '请使用本机回环地址或 HTTPS 添加账号和更新令牌。' : 'Use loopback or HTTPS to enter credentials.'}</p> :
      <form key={rotate + String(cloud)} onSubmit={e => {
        e.preventDefault()
        const input = e.currentTarget.elements.namedItem('token') as HTMLInputElement
        const token = input.value
        input.value = ''
        void change.run(selected ? { kind: 'rotate', id: selected.id, token }
          : { kind: 'add', name, site, deployment: cloud ? 'cloud' : 'dc', token, email: cloud ? email : '', scoped: cloud && scoped })
      }}>
        <fieldset disabled={change.busy} className="dt-fieldset">
          {selected ? <strong>{selected.name} · {selected.site}</strong> : <>
            <div className="dt-filters">
              <label className="dt-field">{zh ? '部署方式' : 'Deployment'}
                <select className="dt-select" value={cloud ? 'cloud' : 'dc'} onChange={e => { choose(e.target.value === 'cloud'); address('') }}>
                  <option value="cloud">Jira Cloud</option><option value="dc">Jira Data Center</option>
                </select></label>
              <label className="dt-field">{zh ? '账号别名' : 'Label'}<Input required maxLength={80} value={name} onChange={e => label(e.target.value)} /></label>
              <label className="dt-field dt-project-path">{zh ? '站点地址' : 'Site URL'}
                <Input required type="url" value={site} placeholder={cloud ? 'https://team.atlassian.net' : 'https://jira.example.org/jira'}
                  onChange={e => address(e.target.value)} /></label>
            </div>
            {cloud && <div className="dt-filters">
              <label className="dt-field">{zh ? 'Atlassian 邮箱' : 'Atlassian email'}<Input required type="email" value={email} onChange={e => user(e.target.value)} /></label>
              <label><input type="checkbox" checked={scoped} onChange={e => scope(e.target.checked)} /> {zh ? '使用带作用域的 API 令牌' : 'Scoped API token'}</label>
            </div>}
          </>}
          <div className="dt-filters">
            <label className="dt-field">{(selected ? selected.deployment === 'cloud' : cloud) ? 'API Token' : 'Personal Access Token'}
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

export function JiraBinding({ projects, value, change }: { projects: Catalog; value: JiraTarget; change(next: JiraTarget): void }) {
  const { call, t } = usePanel()
  const zh = t('lang') === 'zh'
  const [page, setPage] = useState<ApiResponse<'POST projects/jira/discover'>>()
  const [error, report] = useState('')
  const [statuses, setStatuses] = useState(value.statuses?.join(', ') ?? '')
  const discover = useAction(async () => {
    report('')
    const items = page?.items ?? []
    try {
      const result = await call('POST projects/jira/discover', { body: { accountId: value.accountId, offset: items.length } })
      setPage({ ...result, items: [...items, ...result.items] })
    } catch (e) { report(errorText(e)) }
  })
  if (!projects.jiraAccounts?.length) return <p className="dt-hint">{zh ? '请先在「账号管理 → Jira 账号」中验证并添加账号。' : 'Add a Jira account in Accounts first.'}</p>
  return <>
    <div className="dt-filters">
      <label className="dt-field">{zh ? '绑定账号' : 'Bound account'}
        <select className="dt-select" required disabled={discover.busy} value={value.accountId}
          onChange={e => { change({ ...value, accountId: e.target.value, key: '' }); setPage(undefined); report('') }}>
          <option value="">{zh ? '选择 Jira 账号' : 'Choose Jira account'}</option>
          {projects.jiraAccounts.map(a => <option key={a.id} value={a.id}>{a.name} · {a.login}</option>)}
        </select></label>
      <label className="dt-field">{zh ? 'Jira 项目键' : 'Jira project key'}
        <Input placeholder="APP" required list="jira-projects" value={value.key} onChange={e => change({ ...value, key: e.target.value.toUpperCase() })} />
        <datalist id="jira-projects">{page?.items.map(p => <option key={p.id} value={p.key}>{p.name}</option>)}</datalist>
      </label>
      {(!page || page.more) && <Button variant="outline" disabled={!value.accountId || discover.busy} onClick={() => discover.run()}>
        {discover.busy ? t('loading') : page ? zh ? '加载更多' : 'Load more' : zh ? '读取项目' : 'Load projects'}</Button>}
      {page && <select className="dt-select" aria-label={zh ? '可用项目' : 'Available projects'} value={value.key}
        onChange={e => change({ ...value, key: e.target.value })}>
        <option value="">{zh ? '选择项目' : 'Select project'} ({page.items.length})</option>
        {page.items.map(p => <option key={p.id} value={p.key}>{p.key} · {p.name}</option>)}
      </select>}
    </div>
    {error && <span role="alert" className="dt-error">{error}</span>}
    <label className="dt-field">{zh ? 'JQL 筛选条件（可选）' : 'JQL condition (optional)'}
      <Input value={value.jql ?? ''} placeholder={'component = "Editor" AND labels = agent'} maxLength={2000} onChange={e => change({ ...value, jql: e.target.value })} />
      <small>{zh ? '自动限定到所选项目，按更新时间排序。只填条件，留空同步整个项目。' : 'Scoped to this project and sorted by update time. Leave blank for all issues.'}</small>
    </label>
    <label className="dt-field">{zh ? '允许派发的状态（可选）' : 'Dispatchable statuses (optional)'}
      <Input value={statuses} placeholder="To Do, In Progress" onChange={e => {
        setStatuses(e.target.value)
        change({ ...value, statuses: e.target.value.split(/[,，]/).map(v => v.trim()).filter(Boolean) })
      }} />
      <small>{zh ? '用逗号分隔完整状态名。留空允许所有未完成的 Issue。' : 'Comma-separated names. Blank permits all issues outside Done.'}</small>
    </label>
  </>
}
