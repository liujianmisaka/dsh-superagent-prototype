/** Guided controls change single YAML nodes. Complex or incomplete documents stay in the source editor. */
import { useMemo } from 'react'
import { isMap, isSeq, parseDocument } from 'yaml'
import { Badge } from '../../packages/panel-ui/workbench.tsx'
import type { ApiResponse } from '../app/api.ts'
import { Input } from './controls.tsx'
import { usePanel } from './provider.tsx'

type Resources = ApiResponse<'GET workflows'>
export function ResourceEditor({ source, edit, data, global, disabled, binding = false }: {
  source: string; edit(text: string): void; data: Resources; global: boolean; disabled: boolean; binding?: boolean
}) {
  const { t } = usePanel()
  const zh = t('lang') === 'zh'
  const doc = useMemo(() => {
    try {
      const parsed = parseDocument(source, { prettyErrors: false })
      if (!parsed.errors.length && !parsed.warnings.length && isMap(parsed.contents)) {
        parsed.toJS({ maxAliasCount: 0 })
        return parsed
      }
    } catch { /* Partial source or aliases. */ }
  }, [source])
  if (!doc) return null
  const kind = String(doc.get('kind'))
  if (!['Workflow', 'Role'].includes(kind)) return null
  const change = (path: (string | number)[], value: unknown) => {
    const next = doc.clone()
    if (['name','description'].includes(String(path[0])) && value === '') next.delete('name')
    else next.setIn(path, value)
    edit(source.trimStart().startsWith('{') ? JSON.stringify(next.toJS(), null, 2) : next.toString())
  }
  const managed = doc.get('managed')
  const bindings = !managed ? [] : isSeq(managed) && managed.items.every(isMap) ? managed.items.map(m => String(m.get('skill'))) : undefined
  const skills = data.skills.filter(skill => !global || skill.scope === 'global')
  return <fieldset className="dt-fieldset dt-guided" disabled={disabled}>
    {!binding && <div className="wb-tools">
      <Badge tone="info">{zh ? ({ Workflow: '流程', Role: '角色' } as Record<string, string>)[kind] : kind}</Badge>
      <label>{zh ? '名称' : 'Name'} <Input value={String(doc.get('name') ?? '')} placeholder={String(doc.get('id') ?? '')}
        onChange={e => change(['name'], e.target.value)} /></label>
      {kind === 'Workflow' && <>
        <label>{zh?'流程说明':'Description'} <Input value={String(doc.get('description') ?? '')} maxLength={4000}
          onChange={e=>change(['description'],e.target.value)}/></label>
        <label>{zh?'并发上限':'Parallelism'} <select aria-label={zh?'并发上限':'Parallelism'} className="dt-select"
        value={String(doc.get('parallelism') ?? (doc.get('extends') ? '' : 2))} onChange={e => change(['parallelism'], Number(e.target.value))}>
        <option disabled value="">{zh ? '默认' : 'Default'}</option>
          {Array.from({length:16},(_,i)=><option key={i}>{i+1}</option>)}</select></label>
      </>}
      {kind === 'Role' && <label>{zh ? '权限' : 'Access'} <select className="dt-select" value={String(doc.get('access') ?? '')}
        onChange={e => change(['access'], e.target.value)}><option value="read">{zh ? '只读' : 'Read'}</option>
        <option value="write">{zh ? '读写' : 'Write'}</option></select></label>}
    </div>}
    {typeof doc.get('extends') === 'string' && <small>{zh ? '继承自' : 'Extends'} · {String(doc.get('extends'))}</small>}
    {kind === 'Role' && <label className="dt-field">{zh ? '角色指令' : 'Instructions'}
      <textarea className="dt-textarea" rows={3} aria-label={zh?'角色指令':'Instructions'} placeholder={zh?'写明职责、工作方法和交付要求。':'Describe responsibilities, methods and expected results.'} value={String(doc.get('instructions') ?? '')}
        onChange={e => change(['instructions'], e.target.value)} /></label>}
    {kind === 'Role' && bindings && <section>
      <strong>{zh ? '绑定托管技能' : 'Managed skills'} · {bindings.length}</strong>
      {!data.connected && <p className="dt-hint">{zh ? '技能管理插件未连接，仍可使用内置技能。' : 'Skill Manager unavailable. Bundled skills remain available.'}</p>}
      {!skills.length && <p className="dt-hint">{zh ? '当前范围没有可用技能' : 'No skills in scope'}</p>}
      {[...new Set([...bindings, ...skills.map(s => s.name)])].map(name => {
        const skill = skills.find(s => s.name === name)
        const index = bindings.indexOf(name)
        return <label key={name} className="dt-binding"><input type="checkbox" checked={index >= 0}
          disabled={index < 0 && (!skill?.enabled || !skill.modelInvocable)} onChange={() => {
            const next = doc.clone()
            if (index >= 0) next.deleteIn(['managed', index])
            else if (managed) next.addIn(['managed'], { skill: name })
            else next.set('managed', [{ skill: name }])
            edit(source.trimStart().startsWith('{') ? JSON.stringify(next.toJS(), null, 2) : next.toString())
          }} /> {name} · {skill?.enabled && skill.modelInvocable ? 'r' + skill.revision : zh ? '不可用' : 'Unavailable'}</label>
      })}
    </section>}
  </fieldset>
}
