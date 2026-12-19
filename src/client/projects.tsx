/** Project selection is local to this panel. Each mounted provider keeps its original request scope. */
import { useState } from 'react'
import type { StateView } from './api.ts'
import { Button, Input } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'

type Catalog = NonNullable<StateView['projects']>

export function ProjectBar({ projects, select }: { projects: Catalog; select: (id: string) => void }) {
  const { t, call } = usePanel()
  const { reload } = usePanelData()
  const [adding, toggle] = useState(false)
  const [name, setName] = useState(''), [path, setPath] = useState(''), [ref, setRef] = useState('HEAD')
  const [limit, edit] = useState<string>()
  const current = projects.items.find(item => item.id === projects.current)!
  const add = useAction(async () => {
    const result = await call('POST projects', { body: { name: name.trim(), path: path.trim(), ref: ref.trim() || 'HEAD' } })
    select(result.id)
  })
  const save = useAction(async () => {
    await call('PUT projects/limit', { body: { limit: Number(limit) } })
    await reload()
    edit(undefined)
  })
  return <section className="dt-section">
    <div className="dt-filters">
      <select className="dt-select dt-project-select" aria-label={t('projects.current')} value={projects.current}
        disabled={add.busy} onChange={event => select(event.target.value)}>
        {projects.items.map(item => <option key={item.id} value={item.id}>
          {item.name} · {t('projects.load', { running: item.running, limit: item.limit, queued: item.queued })}
          {!item.configured ? ' · ' + t('healthCode.setupPending') : item.paused ? ' · ' + t('projects.paused') : ''}
        </option>)}
      </select>
      <Button variant="outline" disabled={add.busy} aria-expanded={adding} onClick={() => toggle(!adding)}>
        {t(adding ? 'cancel' : 'projects.add')}
      </Button>
      <form className="dt-filters dt-global-limit" onSubmit={event => { event.preventDefault(); void save.run() }}>
        <span className="dt-hint">{t('projects.total', { running: projects.running, queued: projects.queued })}</span>
        <label>{t('projects.limit')} <Input aria-label={t('projects.limit')} disabled={save.busy} type="number" required
          min={1} max={64} value={limit ?? projects.limit} onChange={event => edit(event.target.value)} /></label>
        {limit !== undefined && <Button variant="primary" type="submit" disabled={save.busy}>{t('save')}</Button>}
      </form>
    </div>
    <p className="dt-hint dt-project-path">{current.path} · {current.ref}</p>
    {adding && <form className="dt-section" onSubmit={event => { event.preventDefault(); void add.run() }}>
      <div className="dt-filters">
        <label className="dt-field">{t('projects.name')}<Input required maxLength={80} aria-label={t('projects.name')}
          value={name} onChange={event => setName(event.target.value)} /></label>
        <label className="dt-field dt-project-path">{t('projects.path')}<Input required aria-label={t('projects.path')}
          value={path} onChange={event => setPath(event.target.value)} /></label>
        <label className="dt-field">{t('projects.ref')}<Input placeholder="HEAD" aria-label={t('projects.ref')}
          value={ref} onChange={event => setRef(event.target.value)} /></label>
      </div>
      <div className="dt-filters">
        <Button variant="primary" type="submit" disabled={add.busy || !name.trim() || !path.trim()}>{t('projects.open')}</Button>
        <span className="dt-hint">{t('projects.shared')}</span>
      </div>
    </form>}
  </section>
}
