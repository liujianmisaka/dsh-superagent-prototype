/** Project-scoped declarative skill plugins. Imports and history changes stay in a draft until saved. */
import { useEffect, useState } from 'react'
import { STAGES, type Plugin, type PluginList, type PluginScan, type PluginView, type Stage } from './stages.ts'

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

type Props = { project: string; t(zh: string, en: string): string; request<T>(data: unknown): Promise<T> }
export function Plugins({ project, request, t }: Props) {
  const [view, set] = useState<PluginView>()
  const [draft, edit] = useState<PluginList>([])
  const [stage, select] = useState<Stage>('review')
  const [text, paste] = useState('')
  const [scan, scanned] = useState<PluginScan>()
  const [revision, choose] = useState(0)
  const [busy, wait] = useState(false), [error, fail] = useState(''), [notice, tell] = useState('')
  const dirty = JSON.stringify(draft) !== JSON.stringify(view?.plugins)
  const run = async (action: () => Promise<void>) => {
    wait(true); fail(''); tell('')
    try { await action() } catch (e) { fail(e instanceof Error ? e.message : String(e)) } finally { wait(false) }
  }
  const load = (data: PluginView) => {
    set(data); edit(data.plugins); choose(data.revision); paste(''); scanned(undefined)
  }
  const refresh = () => run(async () => load(await request({ kind: 'plugins', project })))
  useEffect(() => { void refresh() }, [project])
  const add = (plugin: Plugin) => {
    if (draft.some(item => item.plugin.id === plugin.id)) throw new Error(t('请先从草稿移除同 ID 的旧版本。', 'Remove the old version from the draft first.'))
    edit([...draft, { plugin, enabled: false }]); paste('')
  }
  const save = () => run(async () => {
    load(await request({ kind: 'plugins-save', project, baseRevision: view!.revision, plugins: draft }))
    tell(t('插件配置已保存', 'Plugins saved'))
  })
  const stageTitle = (stage: Stage) => t(['需求分析', '任务拆解', '技术设计', '编码实现', '测试验证', '代码审查', '重构', '文档', '交付'][STAGES.indexOf(stage)]!, stage)
  return <fieldset disabled={busy} className="sm-plugins">
    {error && <p role="alert" className="sm-warning">{error}</p>}
    {busy && <p role="status">{t('处理中…', 'Working…')}</p>}
    {!view ? <button onClick={refresh}>{t('重新加载', 'Reload')}</button> : <>
      <section className="sm-card">
        <h2>{t('项目插件', 'Project plugins')} · r{view.revision}{dirty && t(' · 未保存', ' · Unsaved')}</h2>
        <small>{STAGES.length} {t('个阶段', 'stages')}</small>
        <p>{t('仅导入可信指引。新插件默认禁用，勾选并保存后生效。阶段指引在 SuperAgent → 工作流中配置。', 'Import trusted instructions only. Enable and save to activate. Edit stage defaults in SuperAgent → Workflows.')}</p>
        {!draft.length && <small>{t('尚未导入插件', 'No imported plugins')}</small>}
        {draft.map(({ plugin, enabled }, index) => <article className="sm-card" key={plugin.id}>
          <div className="sm-row"><strong>{plugin.name} · {plugin.id} v{plugin.version}</strong>
            <div className="sm-actions">
              <label><input type="checkbox" checked={enabled} onChange={() => edit(draft.map((row, i) =>
                i === index ? { ...row, enabled: !enabled } : row))} /> {t('启用', 'Enable')}</label>
              <button onClick={() => edit(draft.filter((_, i) => i !== index))}>{t('移除', 'Remove')}</button>
            </div>
          </div>
          <details><summary>{t('查看技能内容', 'View skills')} · {plugin.contributes.skills.map(item => stageTitle(item.stage)).join(' / ')}</summary>
            {plugin.contributes.skills.map(item => <div key={item.stage}>
              <strong>{stageTitle(item.stage)} · {item.mode === 'replace' ? t('替换', 'Replace') : t('追加', 'Extend')}</strong>
              <pre>{item.content}</pre></div>)}
          </details>
        </article>)}
      </section>
      <section className="sm-card">
        <h2>{t('导入声明式插件', 'Import declarative plugin')}</h2>
        <div className="sm-row">
          <input type="file" aria-label={t('选择插件文件', 'Choose a plugin file')} accept=".md,.yaml,.yml,.json" onChange={event => {
            const file = event.target.files?.[0]; event.target.value = ''
            if (file) void run(async () => {
              if (file.size > 400000) throw new Error(t('文件过大', 'File too large'))
              paste(await file.text())
            })
          }} />
          <label>{t('SKILL.md 未指定阶段时使用', 'Fallback stage for SKILL.md')} <select value={stage} onChange={e => select(e.target.value as Stage)}>
            {STAGES.map(s => <option key={s} value={s}>{stageTitle(s)}</option>)}
          </select></label>
        </div>
        <textarea rows={7} maxLength={100000} value={text} aria-label={t('插件清单或 SKILL.md', 'Manifest or SKILL.md')}
          placeholder="YAML / JSON / SKILL.md" onChange={e => paste(e.target.value)} />
        <div className="sm-actions">
          <button disabled={!text.trim()} onClick={() => run(async () => add(await request({ kind: 'plugins-import', text, stage })))}>
            {t('导入到草稿', 'Import to draft')}</button>
          <button onClick={() => paste(example)}>{t('填入示例', 'Insert example')}</button>
          {view.local && <button onClick={() => run(async () => scanned(await request<PluginScan>({ kind: 'plugins-scan', project })))}>
            {t('扫描项目', 'Scan project')}</button>}
        </div>
        {scan && <><small>{scan.base.slice(0, 12)} · {scan.items.length || t('未发现插件或技能', 'No plugins or skills found')}</small>
          {scan.items.map(({ path, error, plugin }) => <div className="sm-row" key={path}>
            <code>{path}</code>{error}
            {plugin && <button onClick={() => run(async () => add(plugin))}>{t('导入到草稿', 'Import to draft')}</button>}
          </div>)}</>}
      </section>
      <section className="sm-card">
        <h2>{t('插件版本历史', 'Plugin history')}</h2>
        <div className="sm-actions">
          <select aria-label={t('插件版本', 'Plugin revision')} value={revision} onChange={e => choose(Number(e.target.value))}>
            {view.history.map(v => <option key={v.revision} value={v.revision}>r{v.revision} · {v.savedAt ? new Date(v.savedAt).toLocaleString() : t('初始', 'Initial')}</option>)}
          </select>
          <button onClick={() => run(async () => edit((await request<PluginView>({ kind: 'plugins', project, revision })).plugins))}>{t('载入到草稿', 'Load as draft')}</button>
          <button onClick={() => edit([])}>{t('恢复默认插件', 'Reset plugins')}</button>
        </div>
      </section>
      <div className="sm-row sm-bar"><small>{dirty ? t('待保存的更改仅影响本项目的声明式插件', 'Changes apply only to this project’s declarative plugins') : notice}</small>
        <div className="sm-actions"><button onClick={refresh}>{t('放弃并重新加载', 'Discard and reload')}</button>
          <button className="sm-primary" disabled={!dirty} onClick={save}>{t('保存插件', 'Save plugins')}</button>
        </div></div>
    </>}
  </fieldset>
}
