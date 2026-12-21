import type { RunPolicy } from '../workflow.ts'
import type { Schedule } from '../app/rounds.ts'
import { Button } from './controls.tsx'

const strategies = {continuous:['有待办时连续执行','Continue while work remains'],timer:['定时','Timer'],git:['Git 变化','Git changes'],manual:['手动','Manual']}
const modes = {once:'Once',loop:'Loop',goal:'Goal','loop-goal':'Loop + Goal'}
const labels = {
  idleMinutes:['空闲检查间隔（分钟）','Check interval (min)'], dailyTokens:['每日 Token','Tokens/day'],
  dailyMinutes:['每日运行分钟','Minutes/day'], dailyRounds:['每日轮数','Rounds/day'],stallLimit:['无进展暂停轮数','Stalled rounds'],
}
export function RunSettings({value:p, change, zh, disabled}:{
  value?:RunPolicy; change:(p?:RunPolicy)=>void; zh:boolean; disabled:boolean
}) {
  const i = zh ? 0 : 1
  return <div className="dt-section">
    <div className="dt-toolbar"><strong>{zh?'运行模式':'Run mode'}</strong>
      {(Object.keys(modes) as (keyof typeof modes)[]).map(mode=><Button key={mode} disabled={disabled}
        aria-pressed={(p?.mode ?? 'once')===mode} variant={(p?.mode ?? 'once')===mode?'primary':undefined}
        onClick={()=>change(mode==='once'?undefined:{
          goal:'',criteria:'',dailyTokens:100000,dailyMinutes:60,dailyRounds:10,stallLimit:3,idleMinutes:15,
          writes:[],...p,...mode==='loop' && {goal:'',criteria:''},mode,strategy:mode==='goal'?'continuous':p?.strategy ?? 'continuous',
        })}>{mode==='once' && zh?'单次':modes[mode]}</Button>)}
    </div>
    {p && <>
      {p.mode!=='loop' && (['goal','criteria'] as const).map(key=><label className="dt-field" key={key}>
        {(key==='goal'?['目标','Goal']:['验收条件','Success criteria'])[i]}
        <textarea className="dt-input" disabled={disabled} rows={2} required value={p[key]} onChange={e=>change({...p,[key]:e.target.value})}/>
      </label>)}
      <div className="dt-toolbar"><strong>{zh?'执行策略':'Strategy'}</strong>
        {(Object.keys(strategies) as RunPolicy['strategy'][]).filter(k=>p.mode!=='goal'||k==='continuous').map(k=>
          <Button key={k} disabled={disabled} aria-pressed={p.strategy===k} variant={p.strategy===k?'primary':undefined}
            onClick={()=>change({...p,strategy:k})}>{strategies[k][i]}</Button>)}
      </div>
      <div className="dt-filters">{(Object.keys(labels) as (keyof typeof labels)[]).map(key=>
        (key!=='idleMinutes'||p.strategy!=='manual') && <label key={key} className="dt-field">{labels[key][i]}
          <input className="dt-input" type="number" min={1} disabled={disabled} value={p[key] || ''}
            onChange={e=>change({...p,[key]:Number(e.target.value)})}/></label>)}</div>
      <label className="dt-field">{zh?'可写范围（每行一个相对路径，留空只读，* 允许整个仓库）':'Writable paths, one per line. Blank for read-only, * for the repository.'}
        <textarea className="dt-input" disabled={disabled} rows={2} value={p.writes.join('\n')}
          onChange={e=>change({...p,writes:e.target.value.split('\n')})}/></label>
      <small>{zh?'启动时授权一次，后续轮次按策略自动执行。子任务校验后自动执行，只有人工确认步骤会等待审批。限定目录时仅支持文本交付，禁用命令和 MCP。每日预算按 UTC 重置。Token 按响应计量，单次请求可能超额。':'Authorize once at launch. Validated tasks run automatically across rounds. Only manual checkpoints require approval. Scoped runs allow text delivery without shell or MCP. Daily limits reset at UTC midnight. Metering after responses can overshoot the token budget.'}</small>
    </>}
  </div>
}
const reasons = {budget:'今日预算已用尽',stalled:'连续多轮无进展',changed:'权限、基线或配置变化，请重新派发',unverified:'无法校验远程状态或 Git 版本',blocked:'需要人工处理',usage:'模型未返回用量'}
export function RoundStatus({s,zh}:{s:Schedule;zh:boolean}) {
  const p = s.policy
  return <div className="dt-section">
    <strong>{modes[p.mode]} · {zh?'第 '+s.round+' 轮':'Round '+s.round} · {strategies[p.strategy][zh?0:1]}
      {s.progress?.met && (zh?' · 已达标':' · Goal reached')}</strong>
    {p.mode!=='loop' && <div>{zh?'目标':'Goal'} · {p.goal}<br/>{zh?'验收条件':'Criteria'} · {p.criteria}</div>}
    <div>{zh?'可写范围':'Write scope'} · {p.writes.join(', ') || (zh?'只读':'Read only')} · {s.stalled}/{p.stallLimit} {zh?'轮无进展':'stalled rounds'}</div>
    <div>{s.day} UTC · {s.tokens}/{p.dailyTokens} Token · {Math.ceil(s.ms/60000)}/{p.dailyMinutes} min · {s.rounds}/{p.dailyRounds} {zh?'轮':'rounds'}</div>
    <small>{zh?'本轮':'Round'} · {s.roundTokens} Token · {Math.ceil(s.roundMs/1000)} s · {zh?'空闲检查':'Idle check'} {p.idleMinutes} min</small>
    {s.reason && <strong className="dt-error">{zh?reasons[s.reason]:s.reason}</strong>}
    {s.wait && <div>{zh?({manual:'等待手动唤醒',timer:'等待定时唤醒',git:'等待 Git 变化',ready:'准备自动启动下一轮'})[s.wait]:s.wait}
      {s.due!==undefined && ' · '+new Date(s.due).toLocaleString()}</div>}
    {s.progress && <div>{zh?'最近评估':'Latest assessment'} · {s.progress.summary}<br/>{s.progress.evidence}<br/>{s.progress.next}</div>}
  </div>
}
