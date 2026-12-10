// The check-up report: a score with one block per task, the things the model made (shown live, in isolated
// frames), then every task by group. Reading it needs no explanation of what a token is.
import React from 'react'
import { post } from './api.js'
import { FitIcon } from './viz.jsx'

const seconds = ms => (ms < 10_000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000))
const GROUPS = [['basic', '基础能力'], ['language', '语言'], ['create', '动手做东西']]
const stateOf = t => (t.pass === true ? 'pass' : t.pass === false ? 'fail' : 'wait')
const WORD = { pass: '通过', fail: '没过', wait: '检查中' }
const LEVEL = { pass: 'smooth', fail: 'no', wait: 'slow' }

function Verdict({ task }) {
  const s = stateOf(task)
  return <span className={`lm-fit is-${LEVEL[s]}`}><FitIcon level={LEVEL[s]} /><span>{WORD[s]}</span></span>
}

/**
 * One thing the model made, running in a frame that cannot reach DSH or the network (the page it loads is sent with
 * a sandboxing policy; the sandbox attribute here says the same). The probe inside reports what it saw; while the
 * task has no verdict yet, that goes to the host, which decides.
 */
function ArtFrame({ modelId, task, at, reload, hidden }) {
  const ref = React.useRef(null)
  React.useEffect(() => {
    if (task.pass !== null) return undefined
    const onMessage = (e) => {
      if (e.source !== ref.current?.contentWindow || !e.data?.lmExam || e.data.task !== task.id) return
      post('exam/verdict', { id: modelId, task: task.id, seen: e.data }).then(reload, () => {})
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [modelId, task.id, task.pass, reload])
  return <iframe ref={ref} className={hidden ? 'lm-art-hidden' : 'lm-art-frame'} title={task.title} sandbox="allow-scripts" loading="lazy"
    src={`local-model/exam/artifact?id=${encodeURIComponent(modelId)}&task=${encodeURIComponent(task.id)}&at=${at}`} />
}

function ArtCard({ modelId, task, at, reload }) {
  const [showCode, setShowCode] = React.useState(false)
  const isCode = task.kind === 'code'
  return (
    <article className={`lm-art is-${stateOf(task)}`}>
      <div className="lm-art-stage">
        {!task.artifact ? <p className="lm-small lm-muted">模型没有输出能运行的内容</p>
          : isCode ? <><pre className="lm-art-code">{task.artifact}</pre><ArtFrame modelId={modelId} task={task} at={at} reload={reload} hidden /></>
            : <ArtFrame modelId={modelId} task={task} at={at} reload={reload} />}
      </div>
      <div className="lm-art-foot">
        <div className="lm-row"><strong className="lm-grow">{task.title}</strong><Verdict task={task} /></div>
        <p className="lm-small lm-muted">{task.detail || task.what}　·　{seconds(task.ms)} 秒写完</p>
        {task.artifact && !isCode ? <button type="button" className="lm-link" onClick={() => setShowCode(v => !v)}>{showCode ? '收起代码' : '看它写的代码'}</button> : null}
        {showCode ? <pre className="lm-log">{task.artifact}</pre> : null}
      </div>
    </article>
  )
}

function TaskRow({ task }) {
  const [open, setOpen] = React.useState(false)
  return (
    <li>
      <button type="button" className="lm-exam-row" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <Verdict task={task} />
        <strong>{task.title}</strong>
        <span className="lm-grow lm-small lm-muted">{task.what}</span>
        <span className="lm-small lm-muted">{seconds(task.ms)} 秒</span>
      </button>
      {open ? <pre className="lm-log">{task.answer || '（模型没有回答）'}</pre> : null}
    </li>
  )
}

export function ReportView({ model, report, reload }) {
  const waiting = report.tasks.filter(t => t.pass === null).length
  const made = report.tasks.filter(t => t.kind)
  return (
    <div className="lm-report">
      <div className="lm-report-hero">
        <div className="lm-score">
          <span className="lm-score-num">{report.passed}</span>
          <span className="lm-score-of">/ {report.total} 题通过{waiting ? `，还有 ${waiting} 题在检查` : ''}</span>
        </div>
        {/* One block per task, in the order they were done: the score, and where it was lost, at a glance. */}
        <div className="lm-score-blocks" role="img" aria-label={`${report.total} 题里通过 ${report.passed} 题`}>
          {report.tasks.map(t => <span key={t.id} className={`is-${stateOf(t)}`} title={`${t.title}：${WORD[stateOf(t)]}`} />)}
        </div>
        <div className="lm-score-groups">
          {GROUPS.map(([key, name]) => {
            const mine = report.tasks.filter(t => (t.group || 'basic') === key)
            return mine.length ? <span key={key} className="lm-small"><strong>{name}</strong> {mine.filter(t => t.pass === true).length}/{mine.length}</span> : null
          })}
          <span className="lm-small lm-muted">总用时 {seconds(report.totalMs)} 秒{report.speed?.charsPerSec ? ` · 每秒写约 ${Math.round(report.speed.charsPerSec)} 个字` : ''}</span>
        </div>
      </div>

      {made.length ? (
        <section>
          <h4>它做出来的东西</h4>
          <div className="lm-arts">{made.map(t => <ArtCard key={t.id} modelId={model.id} task={t} at={report.at} reload={reload} />)}</div>
        </section>
      ) : null}

      {GROUPS.filter(([key]) => key !== 'create').map(([key, name]) => {
        const mine = report.tasks.filter(t => !t.kind && (t.group || 'basic') === key)
        return mine.length ? <section key={key}><h4>{name}</h4><ul className="lm-exam">{mine.map(t => <TaskRow key={t.id} task={t} />)}</ul></section> : null
      })}
    </div>
  )
}

export function reportText(model, report) {
  const lines = [`${model.name} 体检报告（${new Date(report.at).toLocaleString()}）`, `通过 ${report.passed} / ${report.total} 题，总用时 ${seconds(report.totalMs)} 秒`]
  for (const t of report.tasks) lines.push(`${WORD[stateOf(t)]}｜${t.title}｜${seconds(t.ms)} 秒｜${t.detail || t.what}`)
  if (report.speed?.charsPerSec) lines.push(`写字速度每秒约 ${Math.round(report.speed.charsPerSec)} 个字`)
  lines.push('说明：每题只跑一次的快速体检，不是严谨评测。')
  return lines.join('\n')
}
