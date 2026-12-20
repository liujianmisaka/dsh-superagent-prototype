/** Workflow stage defaults are project-wide. Template bindings are saved by resource revision. */
import { useEffect, useMemo, useState } from 'react'
import { parseDocument } from 'yaml'
import type { ApiResponse } from '../app/api.ts'
import { resolveSkills, STAGES, type Mode, type Stage } from '../stages.ts'
import { ApiError } from './api.ts'
import { Button, SegmentedControl, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'

type View = ApiResponse<'GET workflows/stages'>

/** Single-resource shortcut. Multi-document sources stay in the text editor. */
export function StageBindings({ source, edit, disabled, collections }: { source: string; edit(value: string): void; disabled: boolean
  collections: ApiResponse<'GET workflows'>['collections'] }) {
  const { t } = usePanel()
  const resource = useMemo(() => {
    try {
      const doc = parseDocument(source, { prettyErrors: false })
      if (doc.errors.length || doc.warnings.length || !['Role', 'Module'].includes(String(doc.get('kind')))) return
      const { skills = [], collections: refs = [] } = doc.toJS({ maxAliasCount: 0 })
      if (Array.isArray(skills) && skills.every(s => STAGES.includes(s)) && Array.isArray(refs) && refs.every(r => typeof r === 'string'))
        return { doc, skills, refs }
    } catch { /* The editor can contain an incomplete draft. */ }
  }, [source])
  if (!resource) return null
  const { doc, skills, refs } = resource
  const toggle = (field: 'skills' | 'collections', current: string[], value: string) => {
    doc.set(field, current.includes(value) ? current.filter(s => s !== value) : [...current, value])
    edit(source.trimStart().startsWith('{') ? JSON.stringify(doc.toJS(), null, 2) : doc.toString())
  }
  const choices = [...new Set([...collections.map(c => c.reference), ...refs])]
  return <fieldset disabled={disabled} className="dt-fieldset dt-card">
    <strong>{t('stageSkill.bind')}</strong>
    <Hint>{t('stageSkill.bindingHint')}</Hint>
    <div className="dt-filters">{STAGES.map(stage =>
      <label key={stage}><input type="checkbox" checked={skills.includes(stage)} onChange={() => toggle('skills', skills, stage)} /> {t(`stageSkill.${stage}`)}</label>)}</div>
    <strong>{t('stageSkill.collections')}</strong>
    {!choices.length && <Hint>{t('stageSkill.noCollections')}</Hint>}
    <div className="dt-filters">{choices.map(ref => {
      const group = collections.find(c => c.reference === ref)
      return <label key={ref}><input type="checkbox" checked={refs.includes(ref)}
        onChange={() => toggle('collections', refs, ref)} /> {group ? group.title + ' · ' : '× '}{ref}</label>
    })}</div>
  </fieldset>
}

export function StageEditor({ onSaved }: { onSaved?(): Promise<void> }) {
  const { call } = usePanel()
  const [view, setView] = useState<View>()
  const [error, setError] = useState<Error>()
  useEffect(() => {
    let live = true
    call('GET workflows/stages').then(data => { if (live) setView(data) }, failure => { if (live) setError(failure) })
    return () => { live = false }
  }, [call])
  return view ? <Editor initial={view} onSaved={onSaved} /> : <LoadState loading error={error} />
}

function Editor({ initial, onSaved }: { initial: View; onSaved?(): Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [view, setView] = useState(initial)
  const [draft, edit] = useState(view.overrides)
  const [stage, select] = useState<Stage>('review')
  const [revision, choose] = useState(String(view.revision))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dirty = JSON.stringify(draft) !== JSON.stringify(view.overrides)
  const invalid = Object.values(draft).some(value => !value.content.trim())
  const skills = resolveSkills(view.defaults, draft, view.teamNames)
  const entry = skills.find(item => item.stage === stage)!
  const override = draft[stage]
  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await operation() }
    catch (failure) { setError(failure instanceof ApiError && failure.status === 409 ? t('stageSkill.conflict') : errorText(failure)) }
    finally { setBusy(false) }
  }
  const update = (mode: Mode, content = override?.content ?? '') => {
    const overrides = { ...draft }
    if (mode === 'inherit') delete overrides[stage]
    else overrides[stage] = { mode, content }
    edit(overrides)
  }
  const replace = (next: View) => {
    setView(next); edit(next.overrides); choose(String(next.revision))
  }
  const save = () => run(async () => {
    replace(await call('PUT workflows/stages', { body: { overrides: draft, baseRevision: view.revision } }))
    await onSaved?.()
    notify(t('saved'))
  })
  const reload = () => run(async () => replace(await call('GET workflows/stages')))
  const picker = <label className="dt-field">{t('stageSkill.select')}
    <select className="dt-select" aria-label={t('stageSkill.select')} value={stage} onChange={event => select(event.target.value as Stage)}>
      {STAGES.map(key => <option key={key} value={key}>{t(`stageSkill.${key}`)}{draft[key] ? ' •' : ''}</option>)}
    </select>
  </label>
  return <fieldset disabled={busy} className="dt-fieldset dt-form">
    <h3>{t('stageSkill.stages')}</h3>
    <Hint>{t('stageSkill.location')}</Hint>
    <Hint>{t('stageSkill.setup')}</Hint>
    <div className="dt-card">
      {picker}
      <SegmentedControl<Mode> label={t('stageSkill.mode')} value={override?.mode ?? 'inherit'} onChange={mode => update(mode)}
        options={(['inherit', 'extend', 'replace'] as const).map(value => ({ value, label: t(`stageSkill.${value}`) }))} />
      {override && <label className="dt-field">{t('stageSkill.text')}
        <textarea className="dt-textarea" rows={5} maxLength={32000} value={override.content} aria-label={t('stageSkill.text')}
          onChange={event => update(override.mode, event.target.value)} />
      </label>}
      <div className="dt-toolbar"><strong className="dt-row-main">{t('stageSkill.preview')}</strong>
        {entry.sources.map(source => <Tag key={source}>{source === 'project' ? t('stageSkill.project')
          : t('stageSkill.builtin')}</Tag>)}
      </div>
      <code className="dt-mono">dsh-superagent-{entry.name}</code>
      <pre className="dt-event-text dt-mono">{entry.content}</pre>
    </div>

    <div className="dt-filters">
      <label>{t('stageSkill.history')} <select className="dt-select" value={revision} onChange={e => choose(e.target.value)}>
        {view.history.map(v => <option key={v.revision} value={v.revision}>r{v.revision} · {v.savedAt ? new Date(v.savedAt).toLocaleString() : t('stageSkill.builtin')}</option>)}
      </select></label>
      <Button onClick={() => run(async () => {
        const previous = await call('GET workflows/stages', { query: { revision: Number(revision) } })
        edit(previous.overrides)
      })}>{t('stageSkill.load')}</Button>
      <Button onClick={() => edit({})}>{t('stageSkill.reset')}</Button>
    </div>
    <Hint>{t('stageSkill.hint')}</Hint>
    {invalid && <div role="alert">{t('stageSkill.invalid')}</div>}
    {error && <div role="alert">{error}</div>}
    <div className="dt-savebar"><span className="dt-hint">{t('stageSkill.revision')} {view.revision}{dirty ? ' · ' + t('unsaved') : ''}</span>
      <Button onClick={reload}>{t('stageSkill.reload')}</Button>
      <Button variant="primary" disabled={!dirty || invalid || busy} onClick={save}>{t('save')}</Button>
    </div>
  </fieldset>
}
