// One row per catalog model: how well it fits, and the download / import / start / stop actions.
import React from 'react'
import { gb, isRunning, jobError, post } from './api.js'
import { attempt, Button, Progress, Text } from './ui.jsx'
import { FitBadge, fitMeaning, Meter } from './viz.jsx'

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

function ImportForm({ model, onDone, onCancel }) {
  const [dir, setDir] = React.useState('')
  const files = model.files?.map(f => f.split('/').pop()) || []
  const go = async () => {
    const r = await attempt(() => post('model/import', { id: model.id, dir }))
    if (r) onDone()
  }
  return (
    <div className="lm-import">
      <p className="lm-small lm-muted">如果你已经用别的软件下载过这个模型，填它所在的文件夹，我们会核对文件是否完整，核对通过就直接用，不再重复下载。</p>
      <div className="lm-row">
        <input className="lm-grow" placeholder="例如 /Users/你的名字/models 或 D:\models" value={dir} onChange={e => setDir(e.target.value)} />
        <Button small kind="primary" disabled={!dir.trim()} onClick={go}>开始核对</Button>
        <Button small kind="ghost" onClick={onCancel}>取消</Button>
      </div>
      {files.length ? <p className="lm-small lm-muted">需要的文件：{files.join('、')}</p> : null}
    </div>
  )
}

export function ModelRow({ model, recommended, server, jobs, busy, reload, onStart }) {
  const [importing, setImporting] = React.useState(false)
  const job = jobs.find(j => j.key === `model:${model.id}`)
  const running = server.running && server.ready && server.modelId === model.id
  const startJob = jobs.find(j => j.key === 'server' && isRunning(j) && j.target === model.id)
  const active = isRunning(job)
  const fit = model.fit
  const download = () => attempt(() => post('model/download', { id: model.id })).then(reload)
  const useFound = () => attempt(() => post('model/import', { id: model.id })).then(reload)
  const remove = async () => {
    if (!window.confirm(`删除 ${model.name}？${model.freedOnDelete ? `会释放约 ${gb(model.freedOnDelete)} 硬盘空间` : '它的文件和别的模型共用，不会释放空间'}，以后要用需要重新下载。`)) return
    await attempt(() => post('model/delete', { id: model.id }), '已删除')
    reload()
  }
  const stop = () => attempt(() => post('model/stop'), '已停止').then(reload)
  return (
    <li className={`lm-model${recommended ? ' is-rec' : ''}${running ? ' is-running' : ''}`}>
      <div className="lm-row lm-wrap">
        <strong>{model.name}</strong>
        {model.grade ? <span className="lm-badge is-plain">{model.grade}</span> : null}
        <FitBadge fit={fit} bench={model.bench} />
        {recommended ? <span className="lm-badge is-rec">推荐</span> : null}
        {model.uncensored ? <span className="lm-badge is-slow">去拒答</span> : null}
        {model.tested ? <span className="lm-badge is-plain">实测过</span> : null}
        {model.needsUpdate ? <span className="lm-badge is-slow">需更新插件</span> : null}
        {model.retired ? <span className="lm-badge is-no">已下架</span> : null}
        {running ? <span className="lm-badge is-smooth">运行中</span> : null}
        <span className="lm-grow" />
        <div className="lm-row">
          {running ? <Button small onClick={stop}>停止</Button> : null}
          {!running && model.installed && !active ? <Button small kind="primary" busy={Boolean(startJob)} disabled={busy || fit.level === 'no' || model.needsUpdate} onClick={() => onStart(model.id)}>启动</Button> : null}
          {!model.installed && !active ? <Button small kind={recommended && !model.found ? 'primary' : 'normal'} disabled={fit.level === 'no' || model.fitsDisk === false || model.needsUpdate} onClick={download}>下载（{gb(model.missingBytes || model.diskBytes)}）</Button> : null}
          {!model.installed && !active ? <Button small kind="ghost" disabled={fit.level === 'no' || model.needsUpdate} onClick={() => setImporting(v => !v)}>导入已有文件</Button> : null}
          {model.installed && !running && !active ? <Button small kind="ghost" onClick={remove}>删除</Button> : null}
        </div>
      </div>
      <p className="lm-tagline">{model.tagline}</p>
      {model.found && !model.installed && !active ? (
        <div className="lm-row lm-wrap lm-found">
          <span className="lm-small lm-grow">你的电脑里已经有这个模型（{model.found.label} 下载的），核对完整后直接用，不用重新下载；和它在同一块硬盘上时也不多占空间。</span>
          <Button small kind="primary" disabled={fit.level === 'no' || model.needsUpdate} onClick={useFound}>直接使用</Button>
        </div>
      ) : null}
      {model.needsUpdate ? <p className="lm-small lm-warn">这个模型需要更新的推理引擎，更新插件后就能下载。</p> : null}
      {model.retired ? <p className="lm-small lm-muted">这个模型已经从列表里撤下，你电脑上的这份还能继续用，删除后不能再下载。</p> : null}
      <p className={`lm-small lm-feel is-${fit.level}`}>{fitMeaning(fit, model.bench)}</p>
      {model.fitsDisk === false && fit.level !== 'no' ? <p className="lm-small lm-warn">硬盘剩余空间不够下载这个模型，腾出空间后点右上角的「重新检测」。</p> : null}
      {model.overseas && !model.installed ? <p className="lm-small lm-warn">这个模型只能从海外的 Hugging Face 下载，国内网络可能每秒不到 1MB。电脑里已有文件的话，用「导入已有文件」更快。</p> : null}
      <div className="lm-row lm-fitline">
        {fit.budgetBytes ? <Meter dense label={`内存：${model.name}`} value={fit.needBytes} limit={fit.budgetBytes} valueText={gb(fit.needBytes)} limitText={gb(fit.budgetBytes)} /> : null}
        <span className="lm-small lm-muted">{fit.reason}{fit.level !== 'no' ? `，对话长度 ${fit.context / 1024}K` : ''} · 占硬盘 {gb(model.diskBytes)}</span>
      </div>
      {importing && !active ? <ImportForm model={model} onDone={() => { setImporting(false); reload() }} onCancel={() => setImporting(false)} /> : null}
      <JobProgress job={job} onChanged={reload} onRetry={job?.kind === 'download' ? download : model.found ? useFound : () => setImporting(true)} />
    </li>
  )
}
