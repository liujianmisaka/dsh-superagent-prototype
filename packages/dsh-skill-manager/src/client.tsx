import { useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { Workbench, Navigation, Filters, Badge, Glyph } from '../../panel-ui/workbench.tsx'
import { Diagnostics } from './diagnostics.tsx'
import { effective, type Candidate, type Metadata, type Entry, type Library, type Mode, type Mutation, type Scan } from './types.ts'
import { Collections } from './collection-editor.tsx'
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
  const [tab, open] = useState<'library' | 'scan' | 'trash' | 'collections'>('library')
  const [scope, select] = useState('')
  const [scan, show] = useState<Scan>()
  const [q, search] = useState(''), [error, fail] = useState(''), [busy, wait] = useState(false)
  const [confirm, ask] = useState<{ title: string; action: Mutation }>()
  const [batch, choose] = useState<string[]>([])
  const [inspectId, inspect] = useState('')
  const [state, filter] = useState('all'), [source, sourceFilter] = useState('')
  const [notice, tell] = useState('')
  const page = useRef<HTMLElement>(null)
  useEffect(() => {
    if (inspectId || confirm || error) page.current?.closest('.wb-content')?.scrollTo?.(0, 0)
  }, [inspectId, confirm, error])
  useEffect(() => { page.current?.closest('.wb-content')?.scrollTo?.(0, 0) }, [tab, scope])
  const working = async (fn: () => Promise<void>) => {
    if (busy) return
    wait(true); fail(''); tell('')
    try { await fn() } catch (err) { fail(err instanceof Error ? err.message : String(err)) }
    finally { wait(false) }
  }
  const refresh = () => working(async () => {
    const latest = await request<Library>()
    set(latest); reconcile(latest); reset()
  })
  useEffect(() => { void refresh() }, [])
  const spaces = db?.workspaces ?? []
  const title = (id: string) => id === '*' ? t('全局及所有项目', 'All scopes') : id ? spaces.find(w => w.id === id)?.title ?? '—' : t('全局', 'Global')
  const scanNow = () => working(async () => {
    ask(undefined)
    const result = await request<Scan>({ kind: 'scan', workspace: scope })
    set(await request<Library>()); show(result); open('scan'); reset()
  })
  // A scan token describes the original folder. Reconcile statuses with the latest catalog
  // so a successful import cannot leave a different same-name source eligible for batch updates.
  const reconcile = (catalog: Library) => show(previous => previous && {
    ...previous, items: previous.items.map(item => {
      const entry = catalog.entries.find(e => e.workspace === item.workspace && e.name === item.name)
      const current = entry?.history[entry.current - 1]
      const status: Candidate['status'] = !current ? 'new' : entry?.deleted ? 'deleted' : current.hash === item.hash ? 'same'
        : current.path === item.path ? 'changed' : 'conflict'
      return { ...item, status }
    }),
  })
  const mutate = (action: Mutation) => working(async () => {
    const result = await request<Library>({ kind: 'change', generation: db!.generation, action })
    set(result); ask(undefined); choose([]); reconcile(result)
    if (action.kind === 'adopt') {
      inspect('')
      tell(t('已接管。新技能默认禁用，请在技能库中启用。', 'Imported. Enable new skills in the library.'))
    } else tell(t('已保存', 'Saved'))
  })
  const match = (value: string) => value.toLowerCase().includes(q.trim().toLowerCase())
  const details = (entry: Entry) => {
    const space = scope === '*' ? entry.workspace : scope
    const inherited = entry.workspace !== space
    const shadow = inherited && db!.entries.some(e => !e.deleted && e.name === entry.name && e.workspace === space)
    const { revision, enabled } = effective(entry, space)
    return { space, inherited, shadow, revision, enabled, metadata: entry.history[revision - 1]! }
  }
  const available = db?.entries.filter(e => e.deleted === (tab === 'trash') && (!e.workspace || e.workspace === scope || scope === '*')) ?? []
  const matches = (e: Metadata & { source: string }) => (!source || e.source.split(' · ').includes(source)) && match([e.name, e.description, e.source].join(' '))
  const entries = available.filter(e => {
    const { enabled, shadow, metadata } = details(e)
    return matches(metadata) && (state === 'all' || (enabled && !shadow) === (state === 'enabled'))
  })
  const status = { new: t('未接管', 'New'), changed: t('来源已更新', 'Update'), same: t('已接管', 'Managed'),
    conflict: t('同名冲突', 'Name conflict'), deleted: t('回收站中', 'In trash') }
  const visible = scan?.items.filter(s => matches(s) && (state === 'all' || state === s.status)) ?? []
  const target = (s: Candidate) => s.workspace + ':' + s.name
  const counts = new Map<string, number>()
  for (const item of scan?.items ?? []) counts.set(target(item), (counts.get(target(item)) ?? 0) + 1)
  const duplicate = (s: Candidate) => s.status === 'new' && counts.get(target(s))! > 1
  const additions = visible.filter(s => s.status === 'new' && !duplicate(s))
  const adoptBatch = () => working(async () => {
    let current = db!
    let completed = 0
    for (const { token } of selectedItems) {
      current = await request<Library>({ kind: 'change', generation: current.generation, action: { kind: 'adopt', token, global: false } })
      completed++
      set(current)
      choose(tokens => tokens.filter(t => t !== token))
      reconcile(current)
      tell(t('已接管 ', 'Imported ') + completed + ' / ' + batch.length)
    }
  })
  const library = (entry: Entry) => {
    const { space, inherited, shadow, revision, enabled, metadata } = details(entry)
    const groups = db!.collections.filter(c => (!space || !c.workspace || c.workspace === space) && c.members.some(m => m.id === entry.id))
    const refs = db!.references?.filter(r => {
      if (space && space !== r.workspace) return false
      if (r.unresolved) return true
      const masked = !entry.workspace && db!.entries.some(e => !e.deleted && e.workspace === r.workspace && e.name === entry.name)
      return (!masked && r.skills.includes(entry.name)) || groups.some(c => (!c.workspace || c.workspace === r.workspace) &&
        r.collections.includes((c.workspace ? 'project:' : 'global:') + c.name))
    }) ?? []
    const impact = [...groups.map(c => title(c.workspace) + ' / ' + c.title),
      ...refs.map(r => title(r.workspace) + ' / ' + r.template + (r.unresolved ? t('（未解析）', ' (unresolved)') : ''))]
    const affected = impact.length ? t(' 请核对集合与工作流引用 · ', ' Check collections and workflows · ') + impact.join('、') : ''
    const mode = inherited ? entry.policies[space]?.mode ?? 'inherit' : entry.enabled ? 'on' : 'off'
    const pin = inherited ? entry.policies[space]?.pin ?? null : entry.current
    const action = (next: Mode, version: number | null): Mutation => ({ kind: 'configure', id: entry.id, workspace: space, mode: next, pin: version })
    const configure = (next: Mode, version: number | null) => {
      const change = action(next, version)
      if (affected && (next === 'off' || next === 'inherit' && !entry.enabled))
        ask({ title: entry.name + affected, action: change })
      else if (entry.history[(version ?? entry.current) - 1]!.executable && next !== 'off')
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
            <button disabled={busy} onClick={() => ask({ title: entry.name + t(' 将移入回收站并清除项目覆盖，保留历史版本和外部原件。', ' will move to trash and clear overrides. History and originals stay intact.') + affected, action: { kind: 'delete', id: entry.id } })}>{t('删除', 'Delete')}</button>}
        </>}
      </div>
      <details open={!!impact.length}><summary>{t('集合与已发布工作流引用', 'Collections and published workflows')} · {impact.length}</summary>
        {impact.map((x, i) => <small key={i}>{x}</small>)}
        <small>{t('仅列出已连接项目的最新模板。', 'Latest templates of connected projects only.')}</small>
      </details>
      <Versions entry={entry} t={t} />
    </section>
  }

  const tabs = ['library', 'scan', 'collections', 'trash'] as const
  const names = { library: t('技能库', 'Library'), scan: t('扫描发现', 'Discovery'), collections: t('技能集合', 'Collections'), trash: t('回收站', 'Trash') }
  const reset = () => {
    ask(undefined); choose([]); search(''); filter('all'); sourceFilter(''); inspect(''); tell(''); fail('')
  }
  const navigation = <Navigation panel="sm-panel" label={t('技能管理', 'Skill Manager')} tabs={tabs} active={tab}
    name={id => names[id]} disabled={busy} select={id => {
      if (id === 'collections' && scope === '*') { select(''); show(undefined) }
      reset(); open(id)
    }} />
  const picker = <select aria-label={t('管理范围', 'Scope')} value={scope} disabled={busy}
    title={spaces.find(w => w.id === scope)?.path} onChange={e => { reset(); select(e.target.value); show(undefined) }}>
    <option value="">{title('')}</option>
    {tab !== 'collections' && <option value="*">{title('*')}</option>}
    {spaces.map(w => <option key={w.id} value={w.id} title={w.path}>{w.title}</option>)}
  </select>
  const discovery = tab === 'scan'
  const selected = entries.find(e => e.id === inspectId)
  const candidate = visible.find(c => c.token === inspectId)
  const selectedItems = additions.filter(c => batch.includes(c.token))
  const providers = [...new Set((discovery ? scan?.items.map(s => s.source) ?? [] : available.map(e => details(e).metadata.source))
    .flatMap(s => s.split(' · ')))].sort()
  const adopt = (s: Candidate, global = false) => ask({
    title: s.name + ' → ' + title(global ? '' : s.workspace) + ' · ' + s.files + t(' 个文件。保留来源目录，新技能默认禁用，更新将切换当前版本。', ' files. Keeps originals. New copies start disabled. Updates switch revisions.') +
      (s.executable ? t(' 包含脚本，请先检查来源。', ' Check scripts before trusting this source.') : ''),
    action: { kind: 'adopt', global, token: s.token },
  })
  const filters = discovery ? [
    { id: 'all', label: t('全部', 'All') + ' ' + (scan?.items.length ?? 0) },
    ...(['new', 'same', 'changed', 'conflict', 'deleted'] as const).flatMap(id => {
      const count = scan?.items.filter(c => c.status === id).length ?? 0
      return count || id === state ? [{ id, label: status[id] + ' ' + count }] : []
    }),
  ] : [{ id: 'all', label: t('全部', 'All') + ' ' + available.length },
    { id: 'enabled', label: t('已启用', 'Enabled') }, { id: 'disabled', label: t('已禁用', 'Disabled') }]
  const toolbar = <div className="wb-bar">
    {tab !== 'trash' && <Filters label={t('状态筛选', 'Filter by status')} options={filters} value={state} disabled={busy}
      change={value => { filter(value); choose([]); inspect(''); ask(undefined) }} />}
    <div className="sm-actions">
      {!!providers.length && <select disabled={busy} aria-label={t('来源筛选', 'Provider')} value={source}
        onChange={e => { sourceFilter(e.target.value); choose([]); inspect(''); ask(undefined) }}>
        <option value="">{t('全部来源', 'All providers')}</option>
        {providers.map(p => <option key={p}>{p}</option>)}
      </select>}
      <input type="search" aria-label={t('搜索技能', 'Search skills')} placeholder={t('搜索技能', 'Search skills')}
        disabled={busy} value={q} onChange={e => { search(e.target.value); choose([]); inspect(''); ask(undefined) }} />
    </div>
  </div>
  const back = <button onClick={() => { inspect(''); ask(undefined) }}>← {t('返回列表', 'Back')}</button>
  const identity = (id: string, info: Metadata) => <button type="button" className="sm-name" disabled={busy} aria-expanded={inspectId === id}
    onClick={() => { inspect(inspectId === id ? '' : id); ask(undefined) }}>
    <span className="sm-label"><strong className="wb-truncate" title={info.name}>{info.name}</strong>
      {info.executable && <Badge tone="warn">{t('含脚本', 'Scripts')}</Badge>}</span>
    <small className="wb-truncate" title={info.description}>{info.description}</small>
  </button>
  const listing = <div className="sm-results" data-detail={!!(discovery ? candidate : selected)}>
    <div className="sm-list">
      <div className="sm-line sm-legend">
        <span>{discovery && additions.length > 0 && <input type="checkbox" aria-label={t('全选筛选出的新技能', 'Select filtered new skills')}
          disabled={busy} checked={batch.length === additions.length} onChange={e => { ask(undefined); choose(e.target.checked ? additions.map(c => c.token) : []) }} />}</span>
        <span>{t('技能名称与用途', 'Name and description')}</span><span className="sm-origin">{t('来源与范围', 'Provider and scope')}</span>
        <span>{t('状态', 'Status')}</span><span className="sm-action">{t('操作', 'Action')}</span>
      </div>
      {discovery ? visible.map(s => <div className="sm-line" key={s.token} data-current={s.token === inspectId}>
        {s.status === 'new' && !duplicate(s) ? <input type="checkbox" aria-label={t('选择 ', 'Select ') + s.name} disabled={busy}
          checked={batch.includes(s.token)} onChange={e => { ask(undefined); choose(e.target.checked ? [...batch, s.token] : batch.filter(id => id !== s.token)) }} /> : <span />}
        {identity(s.token, s)}
        <small className="sm-origin">{s.source} · {title(s.workspace)}</small>
        <Badge tone={duplicate(s) ? 'warn' : s.status === 'new' ? 'info' : s.status === 'same' ? 'success' : 'warn'}>{duplicate(s) ? status.conflict : status[s.status]}</Badge>
        <button className="sm-action" disabled={busy} onClick={() => {
          if (s.status === 'new' || s.status === 'changed') adopt(s)
          else { inspect(s.token); ask(undefined) }
        }}>{s.status === 'new' ? t('接管', 'Import') : s.status === 'changed' ? t('更新', 'Update') : t('详情', 'Details')}</button>
      </div>) : entries.map(entry => {
        const { enabled, revision, metadata, shadow, inherited, space } = details(entry)
        return <div className="sm-line" key={entry.id} data-current={entry.id === inspectId}>
          <Glyph name={entry.deleted ? 'trash' : 'library'} />
          {identity(entry.id, metadata)}
          <small className="sm-origin">{metadata.source} · {title(entry.workspace)} · r{revision}
            {inherited && <small>{entry.policies[space] ? t('项目覆盖', 'Override') : t('继承全局', 'Inherited')}</small>}</small>
          <Badge tone={enabled && !shadow ? 'success' : 'muted'}>{entry.deleted ? t('已删除', 'Deleted') : shadow ? t('被覆盖', 'Shadowed') :
            enabled ? t('已启用', 'Enabled') : t('已禁用', 'Disabled')}</Badge>
          <button className="sm-action" disabled={busy} onClick={() => { inspect(entry.id); ask(undefined) }}>{t('详情', 'Details')}</button>
        </div>
      })}
      {!(discovery ? visible : entries).length && !busy && <p className="sm-empty">{discovery && !scan ?
        t('选择范围后点击「扫描技能」。', 'Select a scope and scan skills.') : t('没有匹配的技能', 'No matching skills')}</p>}
    </div>
    {discovery ? candidate && <aside className="sm-inspector">{back}
      <h2>{candidate.name}</h2>
      <small>{candidate.source} · {title(candidate.workspace)} · {status[candidate.status]}</small>
      <p>{candidate.description}</p>
      <small>{candidate.path}</small>
      <small>{candidate.version} · {candidate.files} {t('个文件', 'files')} · {Math.ceil(candidate.bytes / 1024)} KB {candidate.executable && t(' · 含脚本', ' · Executables')}</small>
      {(candidate.status === 'conflict' || duplicate(candidate)) && <p className="sm-warning">{t('存在同名技能，请核对来源和内容。', 'Conflicting name. Compare the sources before importing.')}</p>}
      <div className="sm-actions">
        {['new', 'changed'].includes(candidate.status) && <button disabled={busy} onClick={() => adopt(candidate)}>
          {candidate.status === 'changed' ? t('导入更新', 'Import update') : candidate.workspace ? t('项目接管', 'Import privately') : t('全局接管', 'Import globally')}</button>}
        {candidate.workspace && <button disabled={busy} onClick={() => adopt(candidate, true)}>{t('复制到全局库', 'Copy to global library')}</button>}
      </div>
    </aside> : selected && <aside className="sm-inspector">{back}{library(selected)}</aside>}
  </div>
  return <div className="sm-root"><style>{css}</style>
    <Workbench name={t('技能管理', 'Skill Manager')} label={t('折叠或展开导航', 'Toggle navigation')} scope={picker} navigation={navigation}>
      <main role="tabpanel" aria-labelledby={'sm-panel-' + tab} id="sm-panel" ref={page} className="sm-page">
        <header className="wb-bar">
          <div className="sm-actions"><h1 className="wb-heading">{names[tab]}</h1><Badge>{title(scope)}</Badge></div>
          <div className="sm-actions">
            <button disabled={busy} onClick={refresh}>{t('刷新', 'Refresh')}</button>
            {tab !== 'collections' && <button className="sm-primary" disabled={busy || !db} onClick={scanNow}>
              {discovery && scan ? t('重新扫描', 'Rescan') : t('扫描技能', 'Scan skills')}</button>}
          </div>
        </header>
        {error && <p role="alert" className="sm-warning">{error}</p>}
        {busy && <p role="status">{t('处理中…', 'Working…')}</p>}
        {notice && <p className="sm-notice" role="status">{notice}</p>}
        {tab === 'collections' ? db && <Collections key={scope + ':' + db.generation} scope={scope} db={db} busy={busy} t={t} mutate={mutate} /> : <>
          {toolbar}
          {discovery && scan && <>
            <Diagnostics errors={scan.errors} t={t} />
            {!!selectedItems.length && !confirm && <div className="sm-bar">
              <div className="wb-bar"><strong>{t('已选', 'Selected')} {selectedItems.length} · {t('含脚本', 'Scripts')} {selectedItems.filter(c => c.executable).length}</strong>
                <div className="sm-actions">
                  <button disabled={busy} className="sm-primary" onClick={adoptBatch}>{t('确认接管', 'Confirm import')} ({selectedItems.length})</button>
                  <button disabled={busy} onClick={() => choose([])}>{t('取消', 'Cancel')}</button>
                </div>
              </div>
              <details><summary>{t('按来源范围复制，保留原件，默认禁用。查看明细', 'Copy to source scopes, keep originals, start disabled. Review')}</summary>
                {selectedItems.map(s => <small key={s.token}>{s.name} → {title(s.workspace)} · {s.source}</small>)}
              </details>
            </div>}
          </>}
          {confirm && <div className="sm-bar" role="alert"><p>{confirm.title}</p><div className="sm-actions">
            <button className="sm-primary" disabled={busy} onClick={() => void mutate(confirm.action)}>{t('确认', 'Confirm')}</button>
            <button disabled={busy} onClick={() => ask(undefined)}>{t('取消', 'Cancel')}</button></div></div>}
          {listing}
        </>}
      </main>
    </Workbench>
  </div>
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
