// Pieces the model list uses: the progress line of a job, and the form to adopt files already on this computer.
import React from 'react'
import { gb, isRunning, jobError, post } from './api.js'
import { attempt, Button, Progress, Text } from './ui.jsx'

function useSpeed(job) {
  const last = React.useRef(null)
  const [speed, setSpeed] = React.useState(0)
  React.useEffect(() => {
    if (!isRunning(job)) { last.current = null; setSpeed(0); return }
    const now = Date.now()
    // A new stage (engine install, then the model, whose count starts at what an earlier run already fetched) is not
    // download speed: start measuring again.
    if (last.current && last.current.total !== job.total) { last.current = null; setSpeed(0) }
    if (last.current && now > last.current.t) {
      const s = (job.done - last.current.done) / ((now - last.current.t) / 1000)
      if (s >= 0) setSpeed(v => (v ? v * 0.6 + s * 0.4 : s))
    }
    last.current = { t: now, done: job.done, total: job.total }
  }, [job?.done, job?.total, job?.status])
  return speed
}

export function JobProgress({ job, onChanged, onRetry, big }) {
  const speed = useSpeed(job)
  if (!job) return null
  if (job.status === 'error') {
    return (
      <div className="lm-row lm-wrap">
        <p className="lm-error lm-grow"><Text>{jobError(job)}</Text></p>
        {onRetry ? <Button small onClick={onRetry}>重试</Button> : null}
      </div>
    )
  }
  if (!isRunning(job)) return null
  const frac = job.total ? job.done / job.total : 0
  const left = speed > 0 && job.total ? Math.max(0, (job.total - job.done) / speed) : 0
  return (
    <div className="lm-job">
      {big && job.total ? <p className="lm-percent">{Math.floor(frac * 100)}<small>%</small></p> : null}
      <div className="lm-row lm-small">
        <span className="lm-grow lm-muted">{job.message}</span>
        {job.total && job.kind !== 'exam' ? <span className="lm-muted">{gb(job.done)} / {gb(job.total)}</span> : null}
        {speed > 0 && job.kind !== 'exam' ? <span className="lm-muted">{(speed / 1024 ** 2).toFixed(1)}MB/s{left > 60 ? ` · 约 ${Math.ceil(left / 60)} 分钟` : ''}</span> : null}
        <Button small kind="ghost" onClick={() => attempt(() => post('job/cancel', { id: job.id })).then(onChanged)}>取消</Button>
      </div>
      {job.total ? <Progress value={frac} big={big} /> : <Progress value={0.15} big={big} indeterminate />}
    </div>
  )
}

/**
 * 选择文件 first, typing the folder behind a click. `fallback`: this computer could not show the window, so the box to
 * type in is there without asking for it.
 */
export function PickOrType({ picking, onPick, fallback, children }) {
  const [typing, setTyping] = React.useState(false)
  return (
    <>
      <div className="lm-row">
        <Button small kind={fallback ? 'normal' : 'primary'} disabled={isRunning(picking)} onClick={onPick}>选择文件</Button>
        {fallback ? null : <button type="button" className="lm-link lm-mid" aria-expanded={typing} onClick={() => setTyping(v => !v)}>{typing ? '收起手动填' : '手动填文件夹'}</button>}
      </div>
      {typing || fallback ? children : null}
    </>
  )
}

export function ImportForm({ model, picking, onPick, fallback, onDone, onCancel }) {
  const [dir, setDir] = React.useState('')
  const files = model.files?.map(f => f.split('/').pop()) || []
  const go = async () => {
    const r = await attempt(() => post('model/import', { id: model.id, dir }))
    if (r) onDone()
  }
  return (
    <div className="lm-import">
      <p className="lm-small lm-muted">如果你已经用别的软件下载过这个模型，点「选择文件」找到它。我们会核对文件是否完整，核对通过就直接用，不再重复下载，也不会动你原来的文件。</p>
      <PickOrType picking={picking} onPick={onPick} fallback={fallback}>
        <div className="lm-row">
          <input className="lm-grow" placeholder="文件所在的文件夹，例如 /Users/你的名字/models 或 D:\models" value={dir} onChange={e => setDir(e.target.value)} />
          <Button small disabled={!dir.trim()} onClick={go}>开始核对</Button>
        </div>
      </PickOrType>
      {files.length ? <p className="lm-small lm-muted">需要的文件：{files.join('、')}</p> : null}
      <button type="button" className="lm-link" onClick={onCancel}>收起</button>
    </div>
  )
}
