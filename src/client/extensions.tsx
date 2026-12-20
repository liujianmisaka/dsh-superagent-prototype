/** Edit project skills as a single revision. Imports and history loads only change the draft. */
import { useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { emptyExtensions, resolveSkills, STAGES, type ExtensionConfig, type Mode, type Plugin, type Stage } from '../extensions.ts'
import { ApiError } from './api.ts'
import { Button, SegmentedControl, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'

type View = ApiResponse<'GET extensions'>
const example = `apiVersion: 1
id: review-guide
name: Review guide
version: 1.0.0
contributes:
  skills:
    - stage: review
      mode: extend
      content: |
        Check data migrations with an existing database and a clean installation.`

export function ExtensionsPage() {
  const { call } = usePanel()
  const [view, setView] = useState<View>()
  const [error, setError] = useState<Error>()
  useEffect(() => {
    let live = true
    call('GET extensions').then(data => { if (live) setView(data) }, failure => { if (live) setError(failure) })
    return () => { live = false }
  }, [call])
  return view ? <Editor initial={view} /> : <LoadState loading error={error} />
}

function Editor({ initial }: { initial: View }) {
  const { t, call, notify } = usePanel()
  const [view, setView] = useState(initial)
  const [draft, edit] = useState(view.current.config)
  const [stage, select] = useState<Stage>('review')
  const [tab, open] = useState<'stages' | 'plugins' | 'history'>('stages')
  const [text, paste] = useState('')
  const [scan, scanned] = useState<ApiResponse<'GET extensions/discover'>>()
  const [revision, choose] = useState(String(view.current.revision))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dirty = JSON.stringify(draft) !== JSON.stringify(view.current.config)
  const invalid = Object.values(draft.overrides).some(value => !value.content.trim())
  const skills = resolveSkills(view.defaults, draft, view.teamNames)
  const entry = skills.find(item => item.stage === stage)!
  const override = draft.overrides[stage]
  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await operation() }
    catch (failure) { setError(failure instanceof ApiError && failure.status === 409 ? t('ext.conflict') : errorText(failure)) }
    finally { setBusy(false) }
  }
  const update = (mode: Mode, content = override?.content ?? '') => {
    const overrides = { ...draft.overrides }
    if (mode === 'inherit') delete overrides[stage]
    else overrides[stage] = { mode, content }
    edit({ ...draft, overrides })
  }
  const plugins = (plugins: ExtensionConfig['plugins']) => edit({ ...draft, plugins })
  const add = (plugin: Plugin) => {
    if (draft.plugins.some(item => item.plugin.id === plugin.id)) throw new Error(t('ext.duplicate'))
    plugins([...draft.plugins, { plugin, enabled: false }])
    paste('')
  }
  const save = () => run(async () => {
    const current = await call('PUT extensions', { body: { config: draft, baseRevision: view.current.revision } })
    setView({ ...view, current, shown: current }); edit(current.config); choose(String(current.revision)); notify(t('saved'))
  })
  const reload = () => run(async () => {
    const next = await call('GET extensions')
    setView(next); edit(next.current.config); choose(String(next.current.revision)); paste(''); scanned(undefined)
  })
  const picker = (label: string) => <label className="dt-field">{label}
    <select className="dt-select" aria-label={label} value={stage} onChange={event => select(event.target.value as Stage)}>
      {STAGES.map(key => <option key={key} value={key}>{t(`ext.${key}`)}{draft.overrides[key] ? ' •' : ''}</option>)}
    </select>
  </label>
  return <fieldset disabled={busy} className="dt-fieldset dt-form">
    <SegmentedControl label={t('settingsGroup.extensions')} value={tab} onChange={open}
      options={(['stages', 'plugins', 'history'] as const).map(value => ({ value, label: t(`ext.${value}`) }))} />
    {tab === 'stages' && <>
      <Hint>{t('ext.setup')}</Hint>
      <div className="dt-card">
        {picker(t('ext.select'))}
        <SegmentedControl<Mode> label={t('ext.mode')} value={override?.mode ?? 'inherit'} onChange={mode => update(mode)}
          options={(['inherit', 'extend', 'replace'] as const).map(value => ({ value, label: t(`ext.${value}`) }))} />
        {override && <label className="dt-field">{t('ext.text')}
          <textarea className="dt-textarea" rows={5} maxLength={32000} value={override.content} aria-label={t('ext.text')}
            onChange={event => update(override.mode, event.target.value)} />
        </label>}
        <div className="dt-toolbar"><strong className="dt-row-main">{t('ext.preview')}</strong>
          {entry.sources.map(source => <Tag key={source}>{source === 'project' ? t('ext.project')
            : source === view.defaults.id ? t('ext.builtin') : source}</Tag>)}
        </div>
        <code className="dt-mono">dsh-superagent-{entry.name}</code>
        <pre className="dt-event-text dt-mono">{entry.content}</pre>
      </div>
    </>}
    {tab === 'plugins' && <>
      <Hint>{t('ext.warning')}</Hint>
      <div className="dt-card"><div className="dt-toolbar"><Tag>{t('ext.builtin')}</Tag>
        <strong>{view.defaults.name}</strong> v{view.defaults.version} · {STAGES.length} Skills</div>
        {!draft.plugins.length && <Hint>{t('ext.empty')}</Hint>}
        {draft.plugins.map(({ plugin, enabled }, index) => <div className="dt-card" key={plugin.id}>
          <div className="dt-toolbar"><strong className="dt-row-main">{plugin.name}</strong><Tag>{plugin.id} · v{plugin.version}</Tag>
            <label><input type="checkbox" checked={enabled} onChange={() => plugins(draft.plugins.map((row, i) =>
              index === i ? { ...row, enabled: !enabled } : row))} /> {t('ext.enable')}</label>
            <Button onClick={() => plugins(draft.plugins.filter((_, i) => index !== i))}>{t('ext.remove')}</Button>
          </div>
          <details><summary>{t('ext.details')} · {plugin.contributes.skills.map(item => t(`ext.${item.stage}`)).join(' / ')}</summary>
            {plugin.contributes.skills.map(item => <div key={item.stage}><b>{t(`ext.${item.stage}`)} · {t(`ext.${item.mode ?? 'extend'}`)}</b>
              <pre className="dt-event-text dt-mono">{item.content}</pre></div>)}
          </details>
        </div>)}
      </div>
      <div className="dt-card">
        <label className="dt-field">{t('ext.file')}
          <input type="file" accept=".md,.yaml,.yml,.json" onChange={event => {
            const file = event.target.files?.[0]; event.target.value = ''
            if (file) void run(async () => {
              if (file.size > 400000) throw new Error(t('ext.size'))
              paste(await file.text())
            })
          }} />
        </label>
        {picker(t('ext.stage'))}
        <textarea className="dt-textarea dt-mono" aria-label={t('ext.paste')} placeholder={t('ext.paste')}
          rows={7} maxLength={100000} value={text} onChange={event => paste(event.target.value)} />
        <div className="dt-toolbar">
          <Button variant="outline" disabled={!text.trim()} onClick={() => run(async () =>
            add(await call('POST extensions/import', { body: { text, stage } })))}>{t('ext.read')}</Button>
          <Button onClick={() => paste(example)}>{t('ext.sample')}</Button>
          {view.local && <Button onClick={() => run(async () => scanned(await call('GET extensions/discover')))}>{t('ext.scan')}</Button>}
        </div>
        {scan && <><code>{scan.base.slice(0, 12)}</code>
          {!scan.items.length && <Hint>{t('ext.none')}</Hint>}
          {scan.items.map(({ path, error, plugin }) => <div className="dt-toolbar" key={path}>
            <code className="dt-mono">{path}</code>{error}
            {plugin && <Button variant="outline" onClick={() => run(async () => add(plugin))}>{t('ext.read')}</Button>}
          </div>)}
        </>}
      </div>
    </>}
    {tab === 'history' && <div className="dt-card">
      <Hint>{t('ext.revision')} {view.current.revision} · {view.current.savedAt
        ? new Date(view.current.savedAt).toLocaleString() : t('ext.builtin')}</Hint>
      <label className="dt-field">{t('ext.revision')} (0–{view.current.revision})
        <input className="dt-textarea" type="number" min={0} max={view.current.revision} value={revision}
          onChange={event => choose(event.target.value)} /></label>
      <div className="dt-toolbar">
        <Button variant="outline" disabled={!revision || Number(revision) < 0 || Number(revision) > view.current.revision}
          onClick={() => run(async () => {
            const previous = await call('GET extensions', { query: { revision: Number(revision) } })
            edit(previous.shown.config); open('stages')
          })}>{t('ext.load')}</Button>
        <Button onClick={() => { edit(emptyExtensions()); open('stages') }}>{t('ext.reset')}</Button>
      </div>
    </div>}
    <Hint>{t('ext.hint')}</Hint>
    {invalid && <div role="alert">{t('ext.invalid')}</div>}
    {error && <div role="alert">{error}</div>}
    <div className="dt-savebar"><span className="dt-hint">{t('ext.revision')} {view.current.revision}{dirty ? ' · ' + t('unsaved') : ''}</span>
      <Button onClick={reload}>{t('ext.reload')}</Button>
      <Button variant="primary" disabled={!dirty || invalid || busy} onClick={save}>{t('save')}</Button>
    </div>
  </fieldset>
}
