/** Project selection is local to this panel. Each mounted provider keeps its original request scope. */
import { useEffect, useId, useState } from 'react'
import { Glyph } from '../../packages/panel-ui/workbench.tsx'
import { GitlabAccountsPanel, GitlabBinding } from './gitlab.tsx'
import type { GitlabTarget } from '../app/gitlab-client.ts'
import { JiraAccountsPanel, JiraBinding } from './jira.tsx'
import type { JiraTarget } from '../app/jira-client.ts'
import type { AccountChange } from '../app/github-accounts.ts'
import type { StateView } from './api.ts'
import { Button, Input, Tag } from './controls.tsx'
import { errorText } from './text.ts'
import { useAction, usePanel, usePanelData } from './provider.tsx'

type Catalog = NonNullable<StateView['projects']>

function accountLabel(a: Catalog['accounts'][number]) {
  return a.name.toLowerCase() === a.login.toLowerCase() ? '@' + a.login : a.name + ' · @' + a.login
}

function Accounts({ projects }: { projects: Catalog }) {
  const { call, t } = usePanel()
  const { reload } = usePanelData()
  const zh = t('lang') === 'zh'
  const [name, label] = useState(''), [cli, command] = useState('gh'), [configDir, directory] = useState('')
  const [removing, ask] = useState('')
  const [checks, setChecks] = useState<Record<string, { pending?: boolean; error?: string; time?: string }>>({})
  const [notice, tell] = useState<{ text: string; error?: boolean }>()
  const change = useAction(async (body: AccountChange) => {
    tell(undefined)
    ask('')
    if (body.kind === 'check') {
      const id = body.id
      setChecks(previous => ({ ...previous, [id]: { pending: true } }))
      try {
        await call('POST projects/accounts', { body })
        const time = new Date().toLocaleTimeString(zh ? 'zh-CN' : 'en-US')
        setChecks(previous => ({ ...previous, [id]: { time } }))
      } catch (failure) {
        setChecks(previous => ({ ...previous, [id]: { error: errorText(failure) } }))
      }
      return
    }
    let result
    try { result = await call('POST projects/accounts', { body }) }
    catch (failure) {
      tell({ error: true, text: (zh ? '操作失败，' : 'Operation failed. ') + errorText(failure) })
      return
    }
    if (body.kind === 'add') { label(''); directory('') }
    tell({ text: (body.kind === 'remove' ? zh ? '已移除 ' : 'Removed ' : zh ? '已验证并添加 ' : 'Verified and added ') + '@' + result.login })
    await reload()
  })
  return <div className="dt-card dt-form">
    <strong>{zh ? '全局 GitHub 账号' : 'Global GitHub accounts'}</strong>
    <p className="dt-hint">{zh ? '每个账号使用单独的 GitHub CLI 配置目录。先在该目录登录 gh，再添加账号。请勿填写令牌。' :
      'Sign in to gh using a separate GH_CONFIG_DIR for each account. Never paste tokens here.'}</p>
    {projects.accounts.map(a => {
      const check = checks[a.id]
      const bound = projects.items.filter(p => p.github?.accountId === a.id)
      return <div key={a.id} className="dt-filters">
        <strong>{accountLabel(a)}</strong>
        <span className="dt-hint">{bound.map(p => p.name).join(', ')}</span>
        <Button disabled={change.busy} aria-busy={!!check?.pending} onClick={() => change.run({ kind: 'check', id: a.id })}>
          {check?.pending ? zh ? '正在验证…' : 'Checking…' : zh ? '验证登录' : 'Check login'}
        </Button>
        {check?.time && <span role="status"><Tag tone="success">{zh ? '登录验证成功' : 'Login verified'} · @{a.login} · {check.time}</Tag></span>}
        {check?.error && <span className="dt-error" role="alert">
          {zh ? `@${a.login} 登录验证失败，请检查网络及该账号的 gh 登录状态。` : `Login check failed for @${a.login}. Check connectivity and gh login. `}
          {check.error}
        </span>}
        {!bound.length && <Button disabled={change.busy} onClick={() => removing === a.id ? change.run({ kind: 'remove', id: a.id }) : ask(a.id)}>
          {removing === a.id ? (zh ? '确认移除' : 'Confirm removal') : (zh ? '移除' : 'Remove')}</Button>}
      </div>
    })}
    <form className="dt-filters" onSubmit={event => { event.preventDefault(); void change.run({ kind: 'add', name, cli, configDir }) }}>
      <label className="dt-field">{zh ? '账号别名' : 'Account label'}<Input required value={name} maxLength={80} onChange={e => label(e.target.value)} /></label>
      <label className="dt-field">GitHub CLI<Input required value={cli} onChange={e => command(e.target.value)} /></label>
      <label className="dt-field dt-project-path">GH_CONFIG_DIR<Input required value={configDir} placeholder={zh ? '已登录的配置目录绝对路径' : 'Absolute path to signed-in configuration'} onChange={e => directory(e.target.value)} /></label>
      <Button type="submit" disabled={change.busy}>{zh ? '验证并添加' : 'Verify and add'}</Button>
    </form>
    {notice && <p className={notice.error ? 'dt-error' : undefined} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </div>
}

function projectError(failure: unknown, zh: boolean) {
  const message = errorText(failure)
  if (message === 'Unknown operation') return zh ? '当前服务未加载此接口。请重启 SuperAgent，再刷新页面。' :
    'The running service lacks this operation. Restart SuperAgent and refresh this page.'
  if (message.startsWith('Finish active sessions') && zh) return '请先结束当前项目的会话、评估、待发送回复、工单和工作流。'
  return message
}

function useOrigin(path: string, retry: number) {
  const { call, t } = usePanel()
  const zh = t('lang') === 'zh'
  const [result, setResult] = useState<{ path: string; repository?: string | null; error?: string }>()
  useEffect(() => {
    setResult(undefined)
    if (!path) return
    let active = true
    const timer = setTimeout(async () => {
      try {
        const value = await call('POST projects/detect', { body: { path } })
        if (active) setResult({ path, repository: value.repository })
      } catch (failure) {
        if (active) setResult({ path, repository: null, error: projectError(failure, zh) })
      }
    }, 300)
    return () => { active = false; clearTimeout(timer) }
  }, [call, path, retry, zh])
  return result?.path === path ? result : undefined
}

type PickDirectory = (onPicked: (path: string) => void, onError: (message: string) => void) => void

function ProjectForm({ projects, existing, saving, done, pickDirectory }: {
  pickDirectory?: PickDirectory
  projects: Catalog; existing?: Catalog['items'][number]; saving(busy: boolean): void; done(id?: string): void
}) {
  const { t, call } = usePanel()
  const zh = t('lang') === 'zh'
  const [path, setPath] = useState(existing?.path ?? '')
  const pathId = useId()
  const [alias, setAlias] = useState(''), [ref, setRef] = useState('')
  const [provider, setProvider] = useState(existing?.gitlab ? 'gitlab' : existing?.jira ? 'jira' : existing?.github ? 'github' : 'local')
  const [gl, setGl] = useState<GitlabTarget>(() => ({
    accountId: existing?.gitlab?.accountId ?? (projects.gitlabAccounts?.length === 1 ? projects.gitlabAccounts[0]!.id : ''),
    project: existing?.gitlab?.projectId ?? '', filters: existing?.gitlab?.filters ?? {},
  }))
  const gitlab = provider === 'gitlab' ? gl : undefined
  const github = provider === 'github'
  const [binding, configure] = useState<JiraTarget>(() => {
    const previous = existing?.jira
    return { accountId: previous?.accountId ?? '', key: previous?.key ?? '', jql: previous?.jql ?? '', statuses: previous?.statuses ?? [] }
  })
  const jira = provider === 'jira' ? { ...binding, accountId: binding.accountId ||
    (projects.jiraAccounts?.length === 1 ? projects.jiraAccounts[0]!.id : '') } : undefined
  const [account, setAccount] = useState(existing?.github?.accountId)
  const [manual, setManual] = useState(existing?.github?.repository ?? '')
  const [error, setError] = useState('')
  const [pickerError, setPickerError] = useState('')
  function changePath(value: string) {
    setPickerError('')
    if (value === path) return
    setError('')
    setPath(value)
    setManual('')
    setGl(previous => ({ ...previous, project: '', accountId: '' }))
  }
  const root = path.trim().replace(/^"(.+)"$/, '$1')
  const folder = root.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
  const name = alias.trim() || folder
  const normalize = (value: string) => projects.items[0]?.path.includes('\\')
    ? value.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase() : value.replace(/\/+$/, '')
  const duplicate = !existing && projects.items.find(p => normalize(p.path) === normalize(root))
  const nameTaken = !existing && projects.items.some(p => p.name.toLowerCase() === name.toLowerCase())
  const [retry, refresh] = useState(0)
  const origin = useOrigin(github && !duplicate ? root : '', retry)
  const repository = origin?.repository === null ? manual.trim() : origin?.repository
  const accountId = account ?? (projects.accounts.length === 1 ? projects.accounts[0]!.id : '')
  const ready = !!root && !duplicate && (!!existing || (!!name && !nameTaken && name.length <= 80)) &&
    (!gitlab || (!!gitlab.project && projects.gitlabAccounts?.some(a => a.id === gitlab.accountId))) &&
    (!jira || (!!jira.key.trim() && projects.jiraAccounts?.some(a => a.id === jira.accountId))) &&
    (!github || (!!repository && projects.accounts.some(a => a.id === accountId)))
  const save = useAction(async () => {
    if (!ready) return
    setError('')
    saving(true)
    const target = github && repository ? { accountId, repository } : undefined
    try {
      if (existing) {
        await call('PUT projects/source', { body: gitlab ? { gitlab } : jira ? { jira } : { github: target ?? null } })
        done()
      } else {
        const result = await call('POST projects', { body: { name, path: root, ref: ref.trim() || 'HEAD', github: target, jira, gitlab } })
        done(result.id)
      }
    } catch (failure) { setError(projectError(failure, zh)) }
    finally { saving(false) }
  })
  return <form className="dt-card" onChange={() => setError('')} onSubmit={e => { e.preventDefault(); void save.run() }}>
    <fieldset className="dt-fieldset" disabled={save.busy}>
      <strong>{existing ? zh ? '配置来源 · ' + existing.name : 'Configure source · ' + existing.name : t('projects.add')}</strong>
      {!existing && <div className="dt-field">
        <label htmlFor={pathId}>{t('projects.path')}</label>
        <div className="dt-filters">
          <Input id={pathId} className="dt-project-path" required aria-label={t('projects.path')} value={path}
            placeholder={projects.items[0]?.path.includes('\\') ? 'D:\\dev\\MyApp' : '/home/me/MyApp'}
            onChange={e => changePath(e.target.value)} />
          {pickDirectory && <Button variant="outline" icon={<Glyph name="folder" />} onClick={() => {
            setPickerError('')
            pickDirectory(changePath, message => setPickerError((zh ? '无法打开目录选择器，请手动填写绝对路径。' :
              'Cannot open the folder picker. Enter an absolute path manually.') + (message ? ' ' + message : '')))
          }}>{zh ? '选择文件夹' : 'Choose folder'}</Button>}
        </div>
        {pickerError && <p role="alert" className="dt-error">{pickerError}</p>}
        <small>{zh ? '请选择运行 SuperAgent 的电脑上的 Git 仓库根目录，也可直接粘贴绝对路径。' :
          'Choose a Git repository root on the SuperAgent host or paste its absolute path.'}</small>
      </div>}
      {duplicate ? <p className="dt-error" role="alert">{zh ? '该目录已添加，请选择「' + duplicate.name + '」并点击「配置来源」。' :
        'Already registered. Select ' + duplicate.name + ' and choose Configure source.'}</p> : <>
        <div className="dt-filters">
          <label className="dt-field">{zh ? 'Issue 来源' : 'Issue source'}
            <select className="dt-select" aria-label={zh ? 'Issue 来源' : 'Issue source'} value={provider}
              onChange={e => setProvider(e.target.value)}>
              <option value="local">{t('tab.issues')}</option><option value="github">GitHub Issue</option><option value="gitlab">GitLab Issue</option><option value="jira">Jira Issue</option>
            </select>
          </label>
          {github && (projects.accounts.length ? <label className="dt-field">{zh ? '绑定账号' : 'Bound account'}
            <select className="dt-select" required value={accountId} onChange={e => setAccount(e.target.value)}>
              <option value="">{zh ? '请选择 GitHub 账号' : 'Select a GitHub account'}</option>
              {projects.accounts.map(a => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
            </select>
          </label> : <span className="dt-hint">{zh ? '请先在「账号管理 → GitHub 账号」中添加账号。' : 'Add a GitHub account in Accounts first.'}</span>)}
        </div>
        {gitlab && <GitlabBinding path={root} value={gl} projects={projects} change={setGl} />}
        {jira && <JiraBinding projects={projects} value={jira} change={configure} />}
        {github && !origin && <span role="status" className="dt-hint">{root ? zh ? '正在识别 GitHub 仓库…' : 'Detecting GitHub repository…' :
          zh ? '填写目录后，将从 Git 的 origin 自动识别仓库。' : 'Enter the checkout path to detect the GitHub repository from origin.'}</span>}
        {origin?.error && <div className="dt-filters">
          <span role="alert" className="dt-error">{zh ? '自动识别失败，可手动填写。' : 'Detection failed. Enter the repository below. '}{origin.error}</span>
          <Button variant="outline" onClick={() => { setError(''); refresh(n => n + 1) }}>{zh ? '重新识别' : 'Retry detection'}</Button>
        </div>}
        {origin?.repository && <div role="status" className="dt-filters">
          <span>{zh ? '从 GitHub 读取 Issue' : 'GitHub Issues from'}</span>
          <strong>{origin.repository}</strong><Tag tone="success">{zh ? '已从 origin 识别' : 'Detected from origin'}</Tag>
        </div>}
        {origin?.repository === null && <label className="dt-field">{zh ? 'GitHub 仓库' : 'GitHub repository'}
          <Input required aria-label={zh ? 'GitHub 仓库' : 'GitHub repository'} placeholder="octocat/Hello-World" value={manual}
            pattern="[A-Za-z0-9\\-]+/[A-Za-z0-9_.\\-]+" onChange={e => setManual(e.target.value)} />
          <small>{!origin.error && (zh ? '本地仓库未设置 origin。' : 'No origin configured. ')}
            {zh ? '请输入用户名或组织名和仓库名，例如 octocat/Hello-World。' :
              'Enter the owner and repository, for example octocat/Hello-World.'}</small>
        </label>}
        {!existing && <details className="dt-project-options">
          <summary>{zh ? '可选设置' : 'Optional settings'} · {t('projects.name')} {name || (zh ? '默认使用目录名' : 'Use folder name')} · {t('projects.ref')} {ref.trim() || 'HEAD'}</summary>
          <div className="dt-filters">
            <label className="dt-field">{t('projects.name')}<Input maxLength={80} aria-label={t('projects.name')} value={alias}
              placeholder={folder || (zh ? '默认使用目录名' : 'Folder name')} onChange={e => setAlias(e.target.value)} />
              <small>{zh ? '仅用于在面板中区分项目。' : 'Display name in this panel.'}</small>
            </label>
            <label className="dt-field">{t('projects.ref')}<Input placeholder="HEAD" aria-label={t('projects.ref')} value={ref} onChange={e => setRef(e.target.value)} />
              <small>{zh ? '默认从当前提交开始工作，可指定分支或提交。' : 'Start at the current commit, or specify a branch or commit.'}</small>
            </label>
          </div>
        </details>}
        {!existing && (nameTaken || name.length > 80) && <p role="alert" className="dt-error">{zh ? '名称重复或过长，请在可选设置中修改项目名称。' :
          'Choose a shorter, unique project name under Optional settings.'}</p>}
        {existing && <p className="dt-hint">{zh ? '请先结束未完成的任务。来源变更在重启后生效，各来源独立保存 Issue、设置和运行历史。' :
          'Finish active work first. Changes apply on restart. Each source keeps its own issues, settings and run history.'}</p>}
        {error && <p role="alert" className="dt-error">{error}</p>}
        <div className="dt-filters"><Button type="submit" variant="primary" disabled={save.busy || !ready}>
          {save.busy ? zh ? '正在保存…' : 'Saving…' : t(existing ? 'save' : 'projects.open')}
        </Button></div>
      </>}
    </fieldset>
  </form>
}

export function ProjectBar({ projects, select, pickDirectory }: { projects: Catalog; select: (id: string) => void; pickDirectory?: PickDirectory }) {
  const { t, call } = usePanel()
  const { reload } = usePanelData()
  const zh = t('lang') === 'zh'
  const [managing, manage] = useState(false), [binding, bind] = useState(false)
  const [platform, switchPlatform] = useState('GitHub')
  const [adding, toggle] = useState(false), [submitting, saving] = useState(false)
  const [confirm, ask] = useState(false), [problem, report] = useState('')
  const [limit, edit] = useState<string>()
  const [query, search] = useState('')
  const { notify } = usePanel()
  const current = projects.items.find(item => item.id === projects.current)!
  const remove = useAction(async () => {
    report('')
    try {
      await call('POST projects/remove', { body: { id: current.id } })
      select('default')
    } catch (failure) { report(projectError(failure, zh)) }
  })
  const busy = submitting || remove.busy
  const save = useAction(async () => {
    await call('PUT projects/limit', { body: { limit: Number(limit) } })
    await reload()
    edit(undefined)
    notify(t('saved'))
  })
  return <section className="dt-section">
    <div className="dt-filters">
      <Button variant={managing ? 'outline' : 'primary'} aria-pressed={!managing} onClick={() => manage(false)}>{zh ? '项目管理' : 'Projects'}</Button>
      <Button variant={managing ? 'primary' : 'outline'} disabled={busy} aria-pressed={managing} onClick={() => manage(true)}>{zh ? '账号管理' : 'Accounts'}</Button>
    </div>
    {managing && <>
      <div className="dt-filters">
        {['GitHub','GitLab','Jira'].map(name => <Button key={name} variant={platform === name ? 'outline' : undefined}
          aria-pressed={platform === name} onClick={() => switchPlatform(name)}>{name + (zh ? ' 账号' : ' accounts')}</Button>)}
      </div>
      {platform === 'GitHub' ? <Accounts projects={projects} /> : platform === 'GitLab' ? <GitlabAccountsPanel projects={projects} /> : <JiraAccountsPanel projects={projects} />}
    </>}
    <div hidden={managing}><div className="dt-section">
    <div className="dt-filters">
      <Input type="search" aria-label={zh ? '搜索项目' : 'Search projects'} placeholder={zh ? '搜索项目或仓库' : 'Project or repository'}
        value={query} onChange={e => search(e.target.value)} />
    </div>
    <div className="dt-project-catalog">
      {projects.items.filter(item => [item.name, item.path, item.github?.repository, item.gitlab?.path, item.gitlab?.site, item.jira?.key, item.jira?.projectName].join(' ').toLowerCase().includes(query.toLowerCase().trim()))
        .map(item => <button key={item.id} type="button" disabled={busy} aria-current={current.id === item.id ? 'true' : undefined}
          onClick={() => select(item.id)}>
          <strong>{item.name} · {item.gitlab ? 'GitLab' : item.jira ? 'Jira' : item.github ? 'GitHub' : t('tab.issues')}</strong>
          <span>{t('projects.load', { running: item.running, limit: item.limit, queued: item.queued })}
            {!item.configured ? ' · ' + t('healthCode.setupPending') : item.paused ? ' · ' + t('projects.paused') : ''}</span>
          <small>{item.path} · {item.ref}{item.gitlab && ' · ' + item.gitlab.path + ' · @' + item.gitlab.login}{item.jira && ' · ' + item.jira.key + ' · ' + item.jira.projectName}{item.github && ' · ' + item.github.repository + ' · @' + item.github.login}</small>
        </button>)}
    </div>
    <strong>{current.name}</strong>
    <div className="dt-filters">
      <Button variant="outline" disabled={busy} aria-expanded={adding} onClick={() => { ask(false); bind(false); toggle(!adding) }}>
        {t(adding ? 'cancel' : 'projects.add')}
      </Button>
      <Button disabled={busy} aria-expanded={binding} onClick={() => {
        ask(false); toggle(false); bind(!binding)
      }}>{binding ? t('cancel') : zh ? '配置来源' : 'Configure source'}</Button>
      {current.id !== 'default' && <Button disabled={busy} aria-expanded={confirm} onClick={() => { report(''); ask(!confirm) }}>
        {zh ? '移除项目' : 'Remove project'}
      </Button>}
      <form className="dt-filters dt-global-limit" onSubmit={event => { event.preventDefault(); void save.run() }}>
        <span className="dt-hint">{t('projects.total', { running: projects.running, queued: projects.queued })}</span>
        <label>{t('projects.limit')} <Input aria-label={t('projects.limit')} disabled={save.busy} type="number" required
          min={1} max={64} value={limit ?? projects.limit} onChange={event => edit(event.target.value)} /></label>
        {limit !== undefined && <Button variant="primary" type="submit" disabled={save.busy}>{t('save')}</Button>}
      </form>
    </div>

    {current.restartRequired && <p role="status" className="dt-hint">{zh ? '来源变更已保存，当前项目已暂停派发。请重启 SuperAgent 使变更生效。' : 'Project dispatch suspended. Restart SuperAgent to apply the source change.'}</p>}
    {confirm && <div className="dt-card">
      <strong>{zh ? '从列表移除「' + current.name + '」？' : 'Remove ' + current.name + ' from this list?'}</strong>
      <span className="dt-hint dt-project-path">{current.path}</span>
      <span>{zh ? '保留本地代码、Issue、配置和运行历史。重新添加同一目录并选择原来源即可恢复。' :
        'Keeps the checkout, issues, settings and run history. Add the same path and source to restore them.'}</span>
      {problem && <p role="alert" className="dt-error">{problem}</p>}
      <div className="dt-filters">
        <Button disabled={busy} onClick={() => ask(false)}>{t('cancel')}</Button>
        <Button disabled={busy} variant="outline" onClick={() => remove.run()}>{zh ? '确认移除项目' : 'Confirm project removal'}</Button>
      </div>
    </div>}

    {binding && <div hidden={confirm}><ProjectForm saving={saving} key="bind" projects={projects} existing={current} done={() => { bind(false); notify(t('saved')); void reload() }} /></div>}
    {adding && <div hidden={confirm}><ProjectForm saving={saving} key="add" projects={projects} pickDirectory={pickDirectory} done={id => { if (id) select(id) }} /></div>}
    </div></div>
  </section>
}
