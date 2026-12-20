import { useState } from 'react'
import { effective, selectedEntries, type Collection, type Library, type Mutation } from './types.ts'

interface Props {
  db: Library; scope: string; busy: boolean; mutate(action: Mutation): Promise<void>
  t(zh: string, en: string): string
}
export function Collections({ db, scope, busy, mutate, t }: Props) {
  const [draft, edit] = useState<Collection>()
  const [remove, ask] = useState('')
  const [query, filter] = useState('')
  const rows = db.collections.filter(c => c.workspace === scope)
  const entries = selectedEntries(db.entries, scope).filter(e => !e.deleted)
  const byId = new Map(entries.map(e => [e.id, e]))
  const label = (id: string) => db.entries.find(e => e.id === id)?.name ?? id
  const prefix = scope ? 'project:' : 'global:'
  const references = (name: string) => db.references?.filter(ref => (!scope || ref.workspace === scope) && ref.collections.includes(prefix + name)) ?? []
  if (!draft) return <>
    <div className="sm-row"><p>{t('集合引用标准技能。删除集合不会删除技能。', 'Collections reference skills. Removing a collection keeps the skills.')}</p>
      <button className="sm-primary" disabled={busy} onClick={() => {
        ask(''); filter(''); edit({ workspace: scope, title: '', name: '', revision: 0, members: [] })
      }}>{t('新建集合', 'New collection')}</button></div>
    {!rows.length && <p className="sm-empty">{t('当前范围暂无技能集合', 'No collections in this scope')}</p>}
    {rows.map(c => <section key={c.name} className="sm-card">
      <div className="sm-row"><h2>{c.title} <span className="sm-badge">r{c.revision}</span></h2>
        <div className="sm-actions">
          <button disabled={busy} onClick={() => { ask(''); filter(''); edit(c) }}>{t('编辑', 'Edit')}</button>
          <button disabled={busy} onClick={() => ask(c.name)}>{t('删除', 'Delete')}</button>
        </div></div>
      <code>{prefix + c.name}</code>
      {references(c.name).map(ref => <small key={ref.workspace + ':' + ref.template}>
        {db.workspaces.find(w => w.id === ref.workspace)?.title} · {ref.template}
      </small>)}
      <p>{c.members.map(m => label(m.id) + (m.revision ? '@' + m.revision : '')).join(' · ')}</p>
      {c.members.some(m => {
        const entry = byId.get(m.id)
        return !entry || !effective(entry, scope).enabled || !entry.history.find(h => h.revision === (m.revision ?? effective(entry, scope).revision))?.modelInvocable
      }) && <small>{t('当前范围有不可用的成员，请检查启用状态与版本。', 'Some members are unavailable here. Check their status and versions.')}</small>}
      {remove === c.name && <div className="sm-actions sm-warning">
        <span>{t('引用此集合的工作流将无法重新启动。', 'Workflows referencing this collection will fail on the next launch.')}</span>
        <button disabled={busy} onClick={() => void mutate({ kind: 'delete-collection', workspace: scope, name: c.name })}>{t('确认删除', 'Confirm deletion')}</button>
        <button onClick={() => ask('')}>{t('取消', 'Cancel')}</button>
      </div>}
    </section>)}
  </>
  const { name, title, members } = draft
  const valid = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) && (draft.revision || !rows.some(c => c.name === name))
  const missing = members.filter(m => !byId.has(m.id))
  const drop = (id: string) => edit({ ...draft, members: members.filter(m => m.id !== id) })
  return <fieldset disabled={busy} className="sm-card sm-collection">
    <div className="sm-row"><h2>{draft.revision ? t('编辑集合', 'Edit collection') : t('新建集合', 'New collection')}</h2>
      <div className="sm-actions"><button onClick={() => edit(undefined)}>{t('取消', 'Cancel')}</button>
        <button className="sm-primary" disabled={!valid || !title.trim() || !members.length || !!missing.length}
          onClick={() => void mutate({ kind: 'save-collection', workspace: scope, name, title, members })}>{t('保存集合', 'Save collection')}</button>
      </div></div>
    <div className="sm-actions">
      <label>{t('集合名称', 'Title')} <input value={title} maxLength={120} onChange={e => edit({ ...draft, title: e.target.value })} /></label>
      <label>{prefix}<input aria-label={t('集合标识', 'Collection ID')} placeholder="team-review" maxLength={64} value={name}
        disabled={!!draft.revision} onChange={e => edit({ ...draft, name: e.target.value })} /></label>
    </div>
    {!valid && <small>{t('标识在当前范围内必须唯一。以小写字母开头，可使用小写字母、数字和单连字符。', 'Use a unique lowercase ID beginning with a letter, with digits and single hyphens allowed.')}</small>}
    <small>{t('集合不会自动启用技能。工作流启动前，所有成员都必须可用并允许模型调用。', 'Collections never enable skills. Every member must be available and allow model invocation at launch.')}</small>
    <div className="sm-row"><strong>{t('已选', 'Selected')} {members.length} / 64</strong>
      <input type="search" placeholder={t('搜索技能', 'Search skills')} value={query} onChange={e => filter(e.target.value)} /></div>
    {missing.map(m => <div key={m.id} className="sm-row sm-warning">{label(m.id)} · {t('不可用', 'Unavailable')}
      <button onClick={() => drop(m.id)}>{t('移除', 'Remove')}</button></div>)}
    {!entries.length && <p>{t('请先扫描并接管技能。', 'Scan and import skills first.')}</p>}
    {entries.filter(e => e.name.includes(query.trim().toLowerCase())).map(entry => {
      const { id } = entry
      const selected = members.find(m => m.id === id)
      const state = effective(entry, scope)
      return <div className="sm-row sm-rev" key={id}>
        <label><input type="checkbox" checked={!!selected} disabled={!selected && members.length >= 64}
          onChange={() => selected ? drop(id) : edit({ ...draft, members: [...members, { id }] })} /> {entry.name}</label>
        <div className="sm-actions">
          {!state.enabled && <small>{t('已禁用', 'Disabled')}</small>}
          {selected && <select aria-label={entry.name + ' ' + t('版本', 'revision')} value={selected.revision ?? ''}
            onChange={e => edit({ ...draft, members: members.map(m => m.id !== id ? m : e.target.value ? { id, revision: Number(e.target.value) } : { id }) })}>
            <option value="">{t('跟随生效版本', 'Follow effective version')} · r{state.revision}</option>
            {entry.history.map(v => <option key={v.revision} value={v.revision}>r{v.revision} {v.version}</option>)}
          </select>}
        </div>
      </div>
    })}
  </fieldset>
}
