import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { effective, type Entry, type Library, type Mode, type Mutation, type Scan } from './types.ts'
import { Plugins } from './plugins.tsx'
import css from './panel.css?raw'

type Inspection = { content: string; files: { path: string; hash: string; bytes: number }[] }
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { dshSkillManager: 'title' | 'lang' }
}
type Translate = (zh: string, en: string) => string
async function request<T>(data?: unknown): Promise<T> {
  const res = await fetch('/skill-manager/api', { method: data ? 'POST' : 'GET',
    headers: { 'x-skill-manager': '1', 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined })
  const body = await res.json()
  if (!res.ok) throw new Error(body.error || res.statusText)
  return body
}
function Versions({ entry, t }: { entry: Entry; t: Translate }) {
  const [data, set] = useState<{ rev: number; a: Inspection; b?: Inspection }>()
  const [error, fail] = useState('')
  const inspect = async (rev: number) => {
    const read = (revision: number) => request<Inspection>({ kind: 'inspect', id: entry.id, revision })
    try {
      const [a, b] = await Promise.all([read(rev), rev > 1 ? read(rev - 1) : undefined])
      set({ rev, a, b }); fail('')
    } catch (error) { fail(String(error)) }
  }
  return <details><summary>{t('版本与文件', 'Versions and files')} · {entry.history.length}</summary>
    {[...entry.history].reverse().map(v => <div key={v.revision} className="sm-rev">
      <div className="sm-row"><strong>r{v.revision} {v.version} · {new Date(v.created).toLocaleString()}</strong>
        <button onClick={() => void inspect(v.revision)}>{t('查看与比较', 'Inspect & compare')}</button></div>
      <small>{v.path} · {v.hash.slice(0, 12)} · {v.files} {t('个文件', 'files')}</small>
      {data?.rev === v.revision && <>
        {data.b && <small>{t('相对上一版本', 'Compared with previous version')} r{v.revision - 1}</small>}
        <pre>{data.a.files.map(f => {
          const old = data.b?.files.find(item => item.path === f.path)
          return (!old ? '+ ' : old.hash === f.hash ? '  ' : '~ ') + f.path + '  ' + f.bytes + ' B'
        }).concat(data.b?.files.filter(f => !data.a.files.some(item => item.path === f.path)).map(f => '- ' + f.path) ?? []).join('\n')}</pre>
        <pre>{data.a.content}</pre>
        {data.b && data.b.content !== data.a.content && <details><summary>{t('上一版正文', 'Previous instructions')}</summary><pre>{data.b.content}</pre></details>}
      </>}
    </div>)}
    {error && <p role="alert">{error}</p>}
  </details>
}

export function Panel({ t }: { t: Translate }) {
  const [db, set] = useState<Library>()
  const [tab, open] = useState<'library' | 'scan' | 'trash' | 'plugins'>('library')
  const [scope, select] = useState('')
  const [scan, show] = useState<Scan>()
  const [q, search] = useState(''), [error, fail] = useState(''), [busy, wait] = useState(false)
  const [confirm, ask] = useState<{ title: string; action: Mutation }>()
  const [batch, choose] = useState<string[]>([])
  const [notice, tell] = useState('')
  const working = async (fn: () => Promise<void>) => {
    if (busy) return
    wait(true); fail(''); tell('')
    try { await fn() } catch (err) { fail(err instanceof Error ? err.message : String(err)) }
    finally { wait(false) }
  }
  const refresh = () => working(async () => { set(await request<Library>()); ask(undefined) })
  useEffect(() => { void refresh() }, [])
  const spaces = db?.workspaces ?? []
  const projects = db?.pluginProjects ?? []
  const project = projects.find(p => (p.workspace ?? p.id) === scope)
  const title = (id: string) => id ? spaces.find(w => w.id === id)?.title ?? '—' : t('全局', 'Global')
  const scanNow = () => working(async () => {
    ask(undefined)
    const result = await request<Scan>({ kind: 'scan', workspace: scope })
    set(await request<Library>()); show(result); open('scan'); choose([])
  })
  const mutate = (action: Mutation) => working(async () => {
    const result = await request<Library>({ kind: 'change', generation: db!.generation, action })
    set(result); ask(undefined); choose([])
    if (action.kind === 'adopt') {
      show(previous => previous && { ...previous, items: previous.items.filter(item => item.token !== action.token) })
      tell(t('已接管。新技能默认禁用，请在技能库中启用。', 'Imported. Enable new skills in the library.'))
    } else tell(t('已保存', 'Saved'))
  })
  const match = (value: string) => value.toLowerCase().includes(q.trim().toLowerCase())
  const entries = db?.entries.filter(e => e.deleted === (tab === 'trash') && (!e.workspace || e.workspace === scope || scope === '*') &&
    match(e.name + ' ' + e.history[e.current - 1]!.description)) ?? []
  const status = { new: t('未接管', 'New'), changed: t('来源已更新', 'Update'), same: t('已接管', 'Managed'),
    conflict: t('同名冲突', 'Name conflict'), deleted: t('回收站中', 'In trash') }
  const visible = scan?.items.filter(s => match(s.name + ' ' + s.description)) ?? []
  const additions = visible.filter(s => s.status === 'new')
  const adoptBatch = () => working(async () => {
    let current = db!
    let completed = 0
    for (const token of batch) {
      current = await request<Library>({ kind: 'change', generation: current.generation, action: { kind: 'adopt', token, global: false } })
      completed++
      set(current)
      choose(tokens => tokens.filter(t => t !== token))
      show(previous => previous && { ...previous, items: previous.items.filter(item => item.token !== token) })
      tell(t('已接管 ', 'Imported ') + completed + ' / ' + batch.length)
    }
  })
  const library = (entry: Entry) => {
    const space = scope === '*' ? entry.workspace : scope
    const inherited = entry.workspace !== space
    const shadow = inherited && db!.entries.some(e => !e.deleted && e.name === entry.name && e.workspace === space)
    const { revision, enabled } = effective(entry, space)
    const metadata = entry.history[revision - 1]!
    const mode = inherited ? entry.policies[space]?.mode ?? 'inherit' : entry.enabled ? 'on' : 'off'
    const pin = inherited ? entry.policies[space]?.pin ?? null : entry.current
    const action = (next: Mode, version: number | null): Mutation => ({ kind: 'configure', id: entry.id, workspace: space, mode: next, pin: version })
    const configure = (next: Mode, version: number | null) => {
      const change = action(next, version)
      if (entry.history[(version ?? entry.current) - 1]!.executable && next !== 'off')
        ask({ title: entry.name + t(' 含有脚本或可执行文件，请确认来源可信。', ' includes executable files. Confirm you trust this source.'), action: change })
      else void mutate(change)
    }
    return <section className="sm-card" key={entry.id}>
      <div className="sm-row"><div className="sm-actions"><h2>{entry.name}</h2>
        <span className="sm-badge">{title(entry.workspace)}</span>
        {!entry.deleted && <span className={'sm-badge ' + (enabled && !shadow ? 'sm-on' : '')}>
          {shadow ? t('项目同名技能优先', 'Shadowed by project') : enabled ? t('已启用', 'Enabled') : t('已禁用', 'Disabled')}</span>}</div>
        <small>{metadata.source} · r{revision} {metadata.version}</small></div>
      <p>{metadata.description}</p>
      {metadata.executable && <small>{t('包含脚本或可执行文件', 'Includes scripts or executables')}</small>}
      {!metadata.modelInvocable && <small>{t('禁止模型自动调用', 'Automatic invocation disabled')}</small>}
      <div className="sm-actions" style={{marginTop:12}}>
        {entry.deleted ? <button disabled={busy} onClick={() => void mutate({ kind: 'restore', id: entry.id })}>{t('恢复为禁用', 'Restore disabled')}</button> : <>
          {inherited ? <select aria-label={entry.name + ' policy'} disabled={busy || shadow} value={mode} onChange={e => configure(e.target.value as Mode, pin)}>
            <option value="inherit">{t('继承全局', 'Inherit')}</option><option value="on">{t('项目启用', 'Enable here')}</option>
            <option value="off">{t('项目禁用', 'Disable here')}</option></select> :
            <button disabled={busy} onClick={() => configure(enabled ? 'off' : 'on', pin)}>{enabled ? t('禁用', 'Disable') : t('启用', 'Enable')}</button>}
          <select aria-label={entry.name + ' revision'} disabled={busy || shadow} value={pin ?? ''} onChange={e => configure(mode, Number(e.target.value) || null)}>
            {inherited && <option value="">{t('跟随全局版本', 'Follow global revision')}</option>}
            {[...entry.history].reverse().map(v => <option key={v.revision} value={v.revision}>{inherited ? t('固定', 'Pin') : t('使用', 'Use')} r{v.revision} {v.version}</option>)}
          </select>
          {inherited ? <button disabled={busy || (mode === 'inherit' && !pin)} onClick={() => configure('inherit', null)}>{t('移除项目覆盖', 'Reset overrides')}</button> :
            <button disabled={busy} onClick={() => ask({ title: entry.name + t(' 将移入回收站并清除项目覆盖，保留历史版本和外部原件。', ' will move to trash and clear overrides. History and originals stay intact.'), action: { kind: 'delete', id: entry.id } })}>{t('删除', 'Delete')}</button>}
        </>}
      </div>
      <Versions entry={entry} t={t} />
    </section>
  }

  return <div className="sm-root"><style>{css}</style><div className="sm-page">
    <header className="sm-row"><div><h1>{t('技能管理', 'Skill Manager')}</h1>
      <small>{t('管理 Harness 使用的技能副本，保留来源目录。', 'Manage copies for Harness. Original directories stay intact.')}</small></div>
      <div className="sm-actions">
        <button disabled={busy} onClick={refresh}>{t('刷新', 'Refresh')}</button>
        {tab !== 'plugins' && <button className="sm-primary" disabled={busy || !db} onClick={scanNow}>{t('扫描技能', 'Scan skills')}</button>}
      </div>
    </header>
    <div className="sm-top sm-row">
      <div className="sm-nav">{(['library', 'scan', 'plugins', 'trash'] as const).map((id, i) =>
        <button key={id} disabled={busy} aria-pressed={id === tab} onClick={() => { if (tab === 'plugins' && !project?.workspace) select('')
          open(id); ask(undefined); tell(''); fail('') }}>
          {[t('技能库', 'Library'), t('扫描发现', 'Discovery'), t('声明式插件', 'Declarative plugins'), t('回收站', 'Trash')][i]}</button>)}</div>
      <div className="sm-actions">
        {tab === 'plugins' ? <select aria-label={t('插件项目', 'Plugin project')} value={project ? scope : ''} disabled={busy}
          onChange={e => { select(e.target.value); show(undefined); choose([]) }}>
          <option value="">{t('选择项目', 'Choose project')}</option>
          {projects.map(p => <option key={p.id} value={p.workspace ?? p.id}>{p.title}</option>)}
        </select> : <>
        <select aria-label={t('管理范围', 'Scope')} value={scope} disabled={busy}
          onChange={e => { select(e.target.value); show(undefined); choose([]); ask(undefined); tell('') }}>
          <option value="">{title('')}</option><option value="*">{t('全局及所有项目', 'Global and all projects')}</option>
          {spaces.map(w => <option key={w.id} value={w.id} title={w.path}>{w.title}</option>)}
        </select>
        <input type="search" placeholder={t('搜索技能', 'Search skills')} value={q} onChange={e => { search(e.target.value); choose([]) }} />
        </>}
      </div>
    </div>
    {scope && scope !== '*' && <small>{spaces.find(w => w.id === scope)?.path}</small>}
    {error && <p role="alert" className="sm-warning">{error}</p>}
    {busy && <p role="status">{t('处理中…', 'Working…')}</p>}
    {notice && <p className="sm-warning" role="status">{notice}</p>}
    {confirm && <div className="sm-card sm-bar"><p>{confirm.title}</p><div className="sm-actions">
      <button className="sm-primary" disabled={busy} onClick={() => void mutate(confirm.action)}>{t('确认', 'Confirm')}</button>
      <button disabled={busy} onClick={() => ask(undefined)}>{t('取消', 'Cancel')}</button></div></div>}
    {tab === 'plugins' ? project ? <Plugins key={project.id} project={project.id} request={request} t={t} />
      : <p className="sm-card">{projects.length ? t('请选择要管理声明式插件的项目。', 'Select a project to manage its declarative plugins.')
        : t('当前没有已连接的 SuperAgent 项目。', 'No SuperAgent projects are connected.')}</p>
      : tab === 'scan' ? <>
      {scan && <p>{t('发现', 'Found')} {scan.items.length} · {t('跳过或失败', 'Skipped or failed')} {scan.errors.length}</p>}
      {scan && scan.errors.length > 0 && <details><summary>{t('查看扫描提示', 'View diagnostics')}</summary>
        {scan.errors.map((e, i) => <p key={i}>{e.path} · {e.message}</p>)}</details>}
      {!scan?.items.length && <p className="sm-empty">{scan ? t('未发现技能', 'No skills found') :
        t('选择全局、项目或所有范围，再点击扫描技能。', 'Choose a scope and scan skills.')}</p>}
      {additions.length > 1 && !confirm && <div className="sm-card sm-bar">
        {batch.length ? <>
          <p>{t('按来源范围复制以下新技能，默认禁用。含脚本的技能请先检查。', 'Copy new skills to their source scopes, disabled. Review scripts first.')}</p>
          <small>{additions.map(s => s.name).join(' · ')}</small>
          <div className="sm-actions"><button disabled={busy} className="sm-primary" onClick={adoptBatch}>{t('确认接管', 'Confirm import')} ({batch.length})</button>
            <button disabled={busy} onClick={() => choose([])}>{t('取消', 'Cancel')}</button></div>
        </> : <button disabled={busy} onClick={() => choose(additions.map(s => s.token))}>{t('批量接管筛选出的新技能', 'Import filtered new skills')} ({additions.length})</button>}
      </div>}
      {visible.map(s => {
        const adopt = (global: boolean) => ask({
          title: s.name + ' → ' + title(global ? '' : s.workspace) + ' · ' + s.files + t(' 个文件。将复制整个目录，现有技能更新会切换当前版本。', ' files. Copies the folder. Updates switch the active version.') +
            (s.executable ? t(' 包含脚本，请先检查来源。', ' Check scripts before trusting this source.') : ''),
          action: { kind: 'adopt', global, token: s.token },
        })
        return <section className="sm-card" key={s.token}>
          <div className="sm-row"><div className="sm-actions"><h2>{s.name}</h2><span className="sm-badge">{status[s.status]}</span></div><small>{s.source} · {title(s.workspace)}</small></div>
          <p>{s.description}</p>
          <small>{s.path}</small><small>{s.version} · {s.files} {t('个文件', 'files')} · {Math.ceil(s.bytes / 1024)} KB {s.executable && t(' · 含脚本', ' · Executables')}</small>
          <div className="sm-actions" style={{marginTop:12}}>
            {['new', 'changed'].includes(s.status) && <button disabled={busy} onClick={() => adopt(false)}>
              {s.status === 'changed' ? t('导入更新', 'Import update') : s.workspace ? t('项目接管', 'Import privately') : t('全局接管', 'Import globally')}</button>}
            {s.workspace && <button disabled={busy} onClick={() => adopt(true)}>{t('复制到全局库', 'Copy to global library')}</button>}
          </div>
        </section>
      })}
    </> : entries.length ? entries.map(library) : <p className="sm-empty">{tab === 'trash' ? t('回收站为空', 'Trash is empty') :
      t('暂无匹配技能。选择范围后扫描，或更换搜索条件。', 'No matches. Scan this scope or change the search.')}</p>}
  </div></div>
}

const panel = 'dsh-skill-manager' as MainPanelId
function Icon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden>
    <path d="M3 4h4v16H3zM10 4h3v16h-3zM15 5l4-1 3 15-4 1z" /></svg>
}
export const inject = ['slots', 'locale']
export function apply(ctx: Context) {
  const ns = 'dshSkillManager'
  ctx.effect(() => ctx.locale.register(ns, { zh: { title: '技能管理', lang: 'zh' }, en: { title: 'Skill Manager', lang: 'en' } }))
  const label = ctx.locale.bind(ns)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel, locale: ns, inject: () => ({}) },
    ({ t }: { t: (key: 'title' | 'lang') => string }) => <Panel t={(zh, en) => t('lang') === 'zh' ? zh : en} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: panel, order: 11,
    label: () => label('title'), locale: ns }, Icon))
}
