/** Standard packaged skills and managed collections for shared roles and fragments. */
import { useMemo } from 'react'
import { parseDocument } from 'yaml'
import type { ApiResponse } from '../app/api.ts'
import { WORKFLOW_SKILLS } from '../workflow-skills.ts'
import { usePanel } from './provider.tsx'
import { Hint } from './widgets.tsx'


/** Single-resource shortcut. Multi-document sources stay in the text editor. */
export function SkillBindings({ source, edit, disabled, collections }: { source: string; edit(value: string): void; disabled: boolean
  collections: ApiResponse<'GET workflows'>['collections'] }) {
  const { t } = usePanel()
  const resource = useMemo(() => {
    try {
      const doc = parseDocument(source, { prettyErrors: false })
      if (doc.errors.length || doc.warnings.length || doc.get('kind') !== 'Role') return
      const { skills = [], collections: refs = [] } = doc.toJS({ maxAliasCount: 0 })
      if (Array.isArray(skills) && skills.every(s => WORKFLOW_SKILLS.includes(s)) && Array.isArray(refs) && refs.every(r => typeof r === 'string'))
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
    <strong>{t('skill.bind')}</strong>
    <Hint>{t('skill.bindingHint')}</Hint>
    <div className="dt-filters">{WORKFLOW_SKILLS.map(id =>
      <label key={id}><input type="checkbox" checked={skills.includes(id)} onChange={() => toggle('skills', skills, id)} /> {t(`skill.${id}`)}</label>)}</div>
    <strong>{t('skill.collections')}</strong>
    {!choices.length && <Hint>{t('skill.noCollections')}</Hint>}
    <div className="dt-filters">{choices.map(ref => {
      const group = collections.find(c => c.reference === ref)
      return <label key={ref}><input type="checkbox" checked={refs.includes(ref)}
        onChange={() => toggle('collections', refs, ref)} /> {group ? group.title + ' · ' : '× '}{ref}</label>
    })}</div>
  </fieldset>
}
