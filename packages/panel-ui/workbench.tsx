/** Shared at build time only. No host services, global state or cross-plugin imports. */
import { useState, type ReactNode } from 'react'
import styles from './workbench.css?raw'

const paths = {
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  issues: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M13 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
  closed: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
  workflows: 'M3 3h7v7H3zM14 14h7v7h-7zM6 10v4q0 4 4 4h4',
  records: 'M3 11a9 9 0 1 1 3 8M3 5v6h6m3-4v6l3 2',
  settings: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11M8 4h4v4H8zm6 6h4v4h-4zM6 16h4v4H6z',
  library: 'M12 2l9 5-9 5-9-5zM3 12l9 5 9-5M3 17l9 5 9-5',
  scan: 'M3 9V5q0-2 2-2h4m6 0h4q2 0 2 2v4m0 6v4q0 2-2 2h-4M9 21H5q-2 0-2-2v-4M3 12h18',
  collections: 'M3 4h4v16H3zM10 4h3v16h-3zM15 5l4-1 3 15-4 1z',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  panel: 'M3 4h18v16H3zM9 4v16',
  folder: 'M3 5h7l2 3h9v12H3z',
}
export function Glyph({ name }: { name: keyof typeof paths }) {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={paths[name]} />
  </svg>
}
export function Workbench({ name, label, scope, navigation, footer, children }: {
  name: string; label: string; scope?: ReactNode; navigation: ReactNode; footer?: ReactNode; children: ReactNode
}) {
  const [compact, collapse] = useState(false)
  return <div className="wb" data-compact={compact}>
    <style>{styles}</style>
    <div className="wb-layout">
      <aside className="wb-side">
        <div className="wb-brand"><strong>{name}</strong>
          <button className="wb-collapse" type="button" aria-label={label} title={label} aria-expanded={!compact}
            onClick={() => collapse(!compact)}><Glyph name="panel" /></button>
        </div>
        {scope && <div className="wb-scope">{scope}</div>}
        {navigation}
        {footer && <div className="wb-footer">{footer}</div>}
      </aside>
      <div className="wb-content">{children}</div>
    </div>
  </div>
}
/** One active stop in the tab order for both rail and compact horizontal navigation. */
export function Navigation<T extends keyof typeof paths>({ label, panel, tabs, active, name, select, disabled }: {
  label: string; panel: string; tabs: readonly T[]; active: T; name(id: T): string; select(id: T): void; disabled?: boolean
}) {
  return <nav className="wb-nav" role="tablist" aria-label={label} onKeyDown={event => {
    const current = tabs.indexOf(active)
    const positions: Record<string, number> = {
      ArrowDown: current + 1, ArrowRight: current + 1, ArrowUp: current - 1, ArrowLeft: current - 1,
      Home: 0, End: tabs.length - 1,
    }
    const index = positions[event.key]
    if (disabled || index === undefined) return
    event.preventDefault()
    const next = (index + tabs.length) % tabs.length
    event.currentTarget.querySelectorAll('button')[next]?.focus()
    select(tabs[next]!)
  }}>
    {tabs.map(id => <button type="button" role="tab" key={id} id={panel + '-' + id} aria-controls={panel}
      title={name(id)} aria-label={name(id)} aria-selected={id === active} disabled={disabled}
      tabIndex={id === active ? 0 : -1} onClick={() => select(id)}>
      <Glyph name={id} /><span>{name(id)}</span>
    </button>)}
  </nav>
}
export function Filters<T extends string>({ label, options, value, change, disabled }: {
  label: string; options: { id: T; label: string }[]; value: T; change: (id: T) => void; disabled?: boolean
}) {
  return <div role="group" className="wb-filters" aria-label={label}>
    {options.map(o => <button key={o.id} type="button" aria-pressed={value === o.id}
      disabled={disabled} onClick={() => change(o.id)}>{o.label}</button>)}
  </div>
}
export function Badge({ tone = 'muted', children }: {
  tone?: 'muted' | 'info' | 'success' | 'warn' | 'error'; children: ReactNode
}) {
  return <span className="wb-badge" data-tone={tone}>{children}</span>
}
