/** Root panel shell: header with global search and glossary, top-level navigation tabs, and active route view. */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { Glyph, Navigation, Workbench } from '../../packages/panel-ui/workbench.tsx'
import type { SearchView } from './api.ts'
import { Button, Dot, Icon, Input, Modal, SegmentedTabs } from './controls.tsx'
import type { DeploymentForm } from './deployment.tsx'
import { EvalStatus } from './eval.tsx'
import { ExecutionStatus } from './execution.tsx'
import { ticketMark } from './marks.ts'
import { GLOSSARY, GLOSSARY_VALUES, en, zh, type DshSuperagentKey } from './locales.ts'
import { StageEditor } from './stages.tsx'
import { TemplatePage } from './template-library.tsx'
import { IssuesPage } from './issues.tsx'
import { ProjectBar } from './projects.tsx'
import { OverviewPage } from './overview.tsx'
import { PanelProvider, usePanel, usePanelData } from './provider.tsx'
import { HOME, initialLocation, lastSettingsGroup, remember, routeLabel, settingsRoute, type Location, type Route,
  type Tab } from './route.ts'
import { SettingsPage } from './settings.tsx'
import { SourceStatus } from './source.tsx'
import { actorName, errorText, reasonLabel, valueLabel, type T, readableMarkers } from './text.ts'
import { ThreadPage } from './thread.tsx'
import { TicketPage } from './ticket.tsx'
import { TriggerStatus } from './trigger.tsx'
import { When } from './widgets.tsx'

export interface AppProps {
  t: T; openSession: (sessionId: string) => Promise<void>
  deploymentForm: DeploymentForm
  renderDirectory?: (owner: DirectoryFlowOwnerProps) => ReactNode
}

function Glossary({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = usePanel()
  const chinese = t('tab.overview') === zh['tab.overview']
  const [own, other] = chinese ? [zh, en] : [en, zh]
  const heading = (group: keyof typeof GLOSSARY) => t(group === 'roles' ? 'glossaryGroup.roles' : `tab.${group}`)
  return <Modal className="dt-glossary-modal" open={open} onClose={onClose} title={t('glossary')} closeLabel={t('close')}
    description={t('glossaryIntro')} footer={<Button variant="primary" onClick={onClose}>{t('close')}</Button>}>
    <div className="dt-glossary-body">
      <table className="dt-glossary">
        <thead><tr>
          <th>{t(chinese ? 'glossaryChinese' : 'glossaryEnglish')}</th><th>{t(chinese ? 'glossaryEnglish' : 'glossaryChinese')}</th>
          <th>{t('glossaryMeaning')}</th>
        </tr></thead>
        {Object.entries(GLOSSARY).map(([group, keys]) => <tbody key={group}>
          <tr><th colSpan={3} scope="rowgroup" className="dt-glossary-group">{heading(group as keyof typeof GLOSSARY)}</th></tr>
          {keys.map(key => <tr key={key}><td>{own[`term.${key}`]}</td><td>{other[`term.${key}`]}</td><td>{own[`meaning.${key}`]}</td></tr>)}
        </tbody>)}
      </table>
      <p className="dt-legend-title">{t('legendTitle')}</p>
      <ul className="dt-legend">{(['done', 'ongoing', 'warning', 'error', 'idle'] as const).map(state => <li key={state}>
        <Dot state={state} /><span>{t(`legend.${state}`)}</span>
      </li>)}</ul>
      <dl className="dt-values">{Object.entries(GLOSSARY_VALUES).map(([group, values]) => <div key={group} style={{ display: 'contents' }}>
        <dt>{own[`term.${group}` as DshSuperagentKey]}</dt>
        <dd>{values.map(key => `${own[key]} ${other[key]}`).join(' · ')}</dd>
      </div>)}</dl>
    </div>
  </Modal>
}

function Highlight({ text, query }: { text: string; query: string }) {
  const index = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (index < 0) return <>{text}</>
  return <>{text.slice(0, index)}<mark className="dt-mark">{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}</>
}
function Result({ name, open, children }: { name: ReactNode; open: (() => void) | undefined; children: ReactNode }) {
  return <li className="dt-row dt-link"><div className="dt-row-main">
    <div className="dt-row-title">{open ? <button type="button" className="dt-open" onClick={open}>{name}</button> : name}</div>
    <div className="dt-row-meta">{children}</div>
  </div></li>
}
function SearchResults({ result, query, onClose }: { result: SearchView; query: string; onClose: () => void }) {
  const { t, navigate } = usePanel()
  const { setup } = usePanelData()
  const empty = !result.items.length && !result.threads.length && !result.tickets.length
  const counts = { tickets: result.tickets.length, threads: result.threads.length, items: result.items.length }
  const go = (route: Route) => () => { onClose(); navigate(route) }
  return <div className="dt-search-results" role="region" aria-label={t('searchLabel')}>
    <div className="dt-search-head">
      <span className="dt-hint">{empty ? t(setup?.accounts?.feishu ? 'searchNone' : 'searchNoneGithub')
        : t(result.items.length >= 20 ? 'searchFoundCapped' : 'searchFound', counts)}</span>
      <Button variant="ghost" size="sm" icon={<Icon name="close" size={14} />} aria-label={t('close')} onClick={onClose} />
    </div>
    {!empty && <ul className="dt-list">
      {result.tickets.map(ticket => <Result key={ticket.id} name={<Highlight text={ticket.title} query={query} />}
        open={go({ page: 'execution', id: ticket.id })}>
        <span>{t('term.ticket')}</span><span>{ticket.stage === 'ended' ? t('ticket.ended') : ticketMark(t, ticket).label}</span>
      </Result>)}
      {result.threads.map(thread => <Result key={thread.key} name={readableMarkers(t, thread.title)} open={go({ page: 'trigger',
        id: thread.key })}>
        <span>{t('term.thread')}</span>
      </Result>)}
      {/* Filtered triggers have no Thread and display their filter reason instead of a link. */}
      {result.items.map(item => <Result key={item.id} name={<Highlight text={readableMarkers(t, item.preview) || t('empty')}
        query={query} />}
        open={item.filtered === undefined ? go({ page: 'trigger', id: item.threads[0]!, query: { trigger: item.id } }) : undefined}>
        <span>{valueLabel(t, 'source', item.source)}</span><span>{actorName(t, item.actor)}</span><When at={item.at} />
        {item.threadTitle && <span className="dt-ellipsis">{t('inThread', { thread: readableMarkers(t, item.threadTitle) })}</span>}
        {item.filtered !== undefined && <span>{t('searchFiltered', { reason: reasonLabel(t, item.filtered) })}</span>}
      </Result>)}
    </ul>}
  </div>
}

function Header({ masterId, title, manage }: { masterId?: string; title: string; manage?: ReactNode }) {
  const { t, call, openSession, notify } = usePanel()
  const [glossary, setGlossary] = useState(false)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ query: string; value: SearchView }>()
  // Ignore responses from superseded or cleared search requests.
  const latest = useRef(0)
  const show = (value?: { query: string; value: SearchView }) => { latest.current++; setResult(value) }
  const search = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!result) return
    const close = (event: PointerEvent) => { if (!search.current?.contains(event.target as Node)) show() }
    document.addEventListener('pointerdown', close)
    return () => { document.removeEventListener('pointerdown', close) }
  }, [result])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const text = query.trim()
    if (!text) { show(); return }
    const request = ++latest.current
    call('GET search', { query: { q: text } }).then(value => { if (request === latest.current) setResult({ query: text, value }) },
      failure => { if (request === latest.current) notify(errorText(failure)) })
  }
  return <header className="dt-head">
    <div className="dt-head-title"><h1 className="wb-heading">{title}</h1>{manage}</div>
    <div className="dt-toolbar">
      <form ref={search} className="dt-search" role="search" onSubmit={submit} onKeyDown={event => { if (event.key === 'Escape') show() }}>
        <Input type="search" icon={<Icon name="search" />} value={query} placeholder={t('searchPlaceholder')} aria-label={t('searchLabel')}
          onChange={event => { setQuery(event.target.value); if (!event.target.value) show() }} />
        {result && <SearchResults result={result.value} query={result.query} onClose={() => { show() }} />}
      </form>
      <Button variant="ghost" size="sm" icon={<Icon name="question" />} aria-label={t('glossary')} title={t('glossary')} aria-haspopup="dialog"
        onClick={() => setGlossary(true)} />
      <Button variant="outline" size="sm" icon={<Icon name="session" size={14} />} className="dt-session" title={t('openMaster')} aria-label={t('openMaster')} disabled={!masterId}
        onClick={() => { if (masterId) openSession(masterId).catch(failure => notify(errorText(failure))) }}><span>{t('openMaster')}</span></Button>
    </div>
    <Glossary open={glossary} onClose={() => setGlossary(false)} />
  </header>
}

function Pages({ route, openTab, deploymentForm, select, renderDirectory }: Pick<AppProps, 'deploymentForm' | 'renderDirectory'> & {
  select: (id: string) => void; route: Route; openTab: (tab: Tab) => void
}) {
  const { t } = usePanel()
  const { state, error, reload } = usePanelData()
  const [managing, manage] = useState(false)
  const [picker, setPicker] = useState<DirectoryFlowOwnerProps>()
  const pickDirectory = renderDirectory && ((onPicked: (path: string) => void, onError: (message: string) => void) => {
    setPicker({
      open: true, busy: false,
      onPicked: path => { setPicker(undefined); onPicked(path) },
      onCancel: () => setPicker(undefined),
      onError: message => { setPicker(undefined); onError(message) },
    })
  })
  const catalog = state?.projects
  const current = catalog?.items.find(p => p.id === catalog.current)
  const zh = t('lang') === 'zh'
  const records = ['source', 'trigger', 'eval', 'execution'] as const
  const record = records.find(x => x === route.page)
  const primary = ['overview', 'issues', 'workflows', 'records', 'settings'] as const
  const selected = primary.find(x => x === route.page) ?? 'records'
  const label = (id: typeof primary[number]) => id === 'records' ? zh ? '运行记录' : 'Run history'
    : id === 'issues' && current?.gitlab ? 'GitLab Issue'
    : id === 'issues' && current?.jira ? 'Jira Issue' : id === 'issues' && current?.github ? 'GitHub Issue' : t(`tab.${id}`)
  const manageLabel = zh ? '项目与账号' : 'Projects & accounts'
  const pageRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    pageRef.current?.parentElement?.scrollTo?.(0, 0)
    const tab = pageRef.current?.closest('.wb')?.querySelector(record ? '#dt-tab-' + record : '#dt-page-' + route.page)
    tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [record, route.page])
  const github = current?.github
  const waiting = error ? <p className="dt-error" role="alert">{error.message}</p> : <p className="dt-hint">{t('loading')}</p>
  const page = (() => {
    switch (route.page) {
      case 'workflows': return state?.setup.local ? <TemplatePage /> : state ? <StageEditor /> : waiting
      case 'issues': return state?.setup.local ? <IssuesPage gitlab={current?.gitlab} jira={current?.jira} template={route.query?.template} id={route.id} repository={github?.repository} /> : state ? <OverviewPage /> : waiting
      case 'overview': return <OverviewPage />
      case 'source': return <SourceStatus />
      case 'trigger': return route.id !== undefined ? <ThreadPage key={route.id} id={route.id} target={route.query?.trigger} />
        : <TriggerStatus filter={route.query?.filter ?? 'subscribed'} />
      case 'eval': return <EvalStatus filter={route.query?.filter ?? 'work'} window={route.query?.window}
        paused={!!state?.paused} />
      case 'execution': return route.id !== undefined ? <TicketPage key={route.id} id={route.id} />
        : state ? <ExecutionStatus filter={route.query?.filter ?? 'open'} state={state} reload={reload} /> : waiting
      case 'settings': return state ? <SettingsPage key={state.masterId} group={route.query.group} query={route.query} state={state}
        deploymentForm={deploymentForm} /> : waiting
    }
  })()
  const scope = catalog && <select aria-label={t('projects.current')} className="dt-select" value={catalog.current}
    title={current?.path} onChange={event => select(event.target.value)}>
    {catalog.items.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
  </select>
  const navigation = <Navigation label={t('pagesLabel')} panel="dt-page" active={selected} name={label}
    select={tab => openTab(tab === 'records' ? 'execution' : tab)}
    tabs={primary.filter(id => id !== 'issues' || state?.setup.local)} />
  return <Workbench name="SuperAgent" label={zh ? '折叠或展开导航' : 'Toggle navigation'} scope={scope}
    navigation={navigation} footer={catalog && <Button className="dt-load-link" onClick={() => manage(true)}>
      {zh ? '全局' : 'Global'} {catalog.running}/{catalog.limit} · {zh ? '排队' : 'Queued'} {catalog.queued}
    </Button>}>
    <div ref={pageRef} className="dt-page">
      <Header masterId={state?.masterId} title={label(selected)} manage={catalog &&
        <Button variant="outline" onClick={() => manage(true)} icon={<Glyph name="folder" />}>{manageLabel}</Button>} />
      {catalog && <Modal className="dt-project-dialog" open={managing} suspended={!!picker} title={manageLabel} closeLabel={t('close')} onClose={() => manage(false)}>
        <ProjectBar projects={catalog} pickDirectory={pickDirectory} select={id => { manage(false); if (id !== catalog.current) select(id) }} />
      </Modal>}
      {picker && renderDirectory?.(picker)}
      {current?.restartRequired && <p className="dt-banner" role="status">{zh ? '当前项目已暂停派发。请重启 SuperAgent 使来源变更生效。' : 'Dispatch suspended. Restart SuperAgent to apply the source change.'}</p>}
      {error && state && <p className="dt-error" role="status">{error.message}</p>}
      <main id="dt-page" role="tabpanel" aria-labelledby={'dt-page-' + selected} className="dt-main">
        {record && <SegmentedTabs value={record} label={label('records')} onChange={openTab}
          items={records.map(value => ({ value, label: t(`tab.${value}`), id: 'dt-tab-' + value, panelId: 'dt-record' }))} />}
        {record ? <div role="tabpanel" id="dt-record" aria-labelledby={'dt-tab-' + record}>{page}</div> : page}
      </main>
    </div>
  </Workbench>
}

/** Root panel component managing route history and shared panel state. */
export function App(props: AppProps) {
  const [projectId, select] = useState<string>()
  return <ProjectApp key={projectId} {...props} projectId={projectId} select={select} />
}

function ProjectApp({ t, openSession, deploymentForm, renderDirectory, projectId, select }: AppProps & { projectId?: string; select: (id: string) => void }) {
  const [location, setLocation] = useState<Location>(() => projectId ? { route: { page: 'issues' }, stack: [] } : initialLocation())
  useEffect(() => { if (!projectId || projectId === 'default') remember(location) }, [projectId, location])
  // Preserve the last opened settings group across navigation so the Settings tab reopens at it.
  const move = useCallback((next: (current: Location) => Pick<Location, 'route' | 'stack'>) =>
    setLocation(current => ({ ...next(current), group: lastSettingsGroup(current) })), [])
  /** Navigates to `route`; `replace` swaps the current entry (filters, paging) instead of pushing a back step. */
  const navigate = useCallback((route: Route, replace = false) => move(current => ({ route,
    stack: replace ? current.stack : [...current.stack, current.route].slice(-20) })), [move])
  const back = useCallback(() => move(current => ({ route: current.stack.at(-1) ?? HOME, stack: current.stack.slice(0, -1) })), [move])
  const openTab = useCallback((tab: Tab) => move(current => ({ stack: [], route: tab === 'settings'
    ? settingsRoute(lastSettingsGroup(current)) : { page: tab, id: undefined } })), [move])
  return <PanelProvider projectId={projectId} t={t} openSession={openSession} navigate={navigate} back={back} backLabel={routeLabel(t, location.stack.at(-1) ?? HOME)}>
    <Pages select={select} route={location.route} openTab={openTab} deploymentForm={deploymentForm} renderDirectory={renderDirectory} />
  </PanelProvider>
}
