/** Guided controls change single YAML nodes. Complex or incomplete documents stay in the source editor. */
import { useMemo } from 'react'
import { isMap, isSeq, parseDocument } from 'yaml'
import { Badge } from '../../packages/panel-ui/workbench.tsx'
import type { ApiResponse } from '../app/api.ts'
import { Button, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'

type Resources = ApiResponse<'GET workflows'>
export function ResourceEditor({ source, edit, data, global, disabled }: {
  source: string; edit(text: string): void; data: Resources; global: boolean; disabled: boolean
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
  if (!['Workflow', 'Role', 'Module', 'Contract'].includes(kind)) return null
  const change = (path: (string | number)[], value: unknown) => {
    const next = doc.clone()
    if (path[0] === 'name' && value === '') next.delete('name')
    else next.setIn(path, value)
    edit(source.trimStart().startsWith('{') ? JSON.stringify(next.toJS(), null, 2) : next.toString())
  }
  const steps = doc.get('steps')
  const managed = doc.get('managed')
  const bindings = !managed ? [] : isSeq(managed) && managed.items.every(isMap) ? managed.items.map(m => String(m.get('skill'))) : undefined
  const roles = doc.get('roles')
  const aliases = new Set(isMap(roles) ? roles.items.map(item => String(item.key)) : [])
  for (const item of data.resources)
    if (item.resource.kind === 'Role' && (!global || item.scope !== 'project')) aliases.add(item.resource.id)
  const skills = data.skills.filter(skill => !global || skill.scope === 'global')
  return <fieldset className="dt-fieldset dt-guided" disabled={disabled}>
    <div className="wb-tools">
      <Badge tone="info">{kind}</Badge>
      <label>ID <Input value={String(doc.get('id') ?? '')} aria-label="Resource ID" maxLength={40}
        onChange={e => change(['id'], e.target.value)} /></label>
      <label>{zh ? '名称' : 'Name'} <Input value={String(doc.get('name') ?? '')} placeholder={String(doc.get('id') ?? '')}
        onChange={e => change(['name'], e.target.value)} /></label>
      {kind === 'Workflow' && <label>{zh ? '并发上限' : 'Parallelism'} <select className="dt-select"
        value={String(doc.get('parallelism') ?? '')} onChange={e => change(['parallelism'], Number(e.target.value))}>
        <option disabled value="">{zh ? '默认' : 'Default'}</option>
        {Array.from({ length: 16 }, (_, i) => <option key={i}>{i + 1}</option>)}</select></label>}
      {kind === 'Role' && <label>{zh ? '权限' : 'Access'} <select className="dt-select" value={String(doc.get('access') ?? '')}
        onChange={e => change(['access'], e.target.value)}><option value="read">{zh ? '只读' : 'Read'}</option>
        <option value="write">{zh ? '读写' : 'Write'}</option></select></label>}
    </div>
    {typeof doc.get('extends') === 'string' && <small>{zh ? '继承自' : 'Extends'} · {String(doc.get('extends'))}</small>}
    {kind === 'Role' && <label className="dt-field">{zh ? '角色指令' : 'Instructions'}
      <textarea className="dt-textarea" rows={3} value={String(doc.get('instructions') ?? '')}
        onChange={e => change(['instructions'], e.target.value)} /></label>}
    {kind === 'Role' && bindings && <details>
      <summary>{zh ? '绑定托管技能' : 'Managed skills'} · {bindings.length}</summary>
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
    </details>}
    {isSeq(steps) && <details open><summary>{zh ? '执行步骤' : 'Steps'} · {steps.items.length}</summary>
      {steps.items.map((item, index) => {
        if (!isMap(item)) return null
        const id = String(item.get('id')), role = String(item.get('role') ?? '')
        return <div className="dt-stage-line" key={index}>
          <span>{index + 1}. {id}</span>
          <Badge>{String(item.get('type'))}</Badge>
          {role && (aliases.size ? <select aria-label={id + (zh ? ' 角色' : ' role')} className="dt-select" value={role}
            onChange={e => change(['steps', index, 'role'], e.target.value)}>
            {[...new Set([role, ...aliases])].map(a => <option key={a}>{a}</option>)}
          </select> : <span>{role}</span>)}
          {item.has('output') && <small>→ {String(item.get('output'))}</small>}
          <span className="wb-tools">{[-1, 1].map(direction => <Button key={direction} size="sm"
            disabled={index + direction < 0 || index + direction >= steps.items.length}
            aria-label={id + (direction < 0 ? zh ? ' 上移' : ' up' : zh ? ' 下移' : ' down')}
            onClick={() => {
              const next = doc.clone()
              const list = next.get('steps')
              if (!isSeq(list)) return
              list.items.splice(index + direction, 0, ...list.items.splice(index, 1))
              edit(source.trimStart().startsWith('{') ? JSON.stringify(next.toJS(), null, 2) : next.toString())
            }}>{direction < 0 ? '↑' : '↓'}</Button>)}</span>
        </div>
      })}
      <small>{zh ? '调整顺序保留原有依赖，请在发布前验证。' : 'Reordering retains dependencies. Validate before publishing.'}</small>
    </details>}
  </fieldset>
}
