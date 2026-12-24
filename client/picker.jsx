// The model list: the one thing the page is for. One row per model, one button per row. The pick for this computer
// is first and marked; models this computer cannot run are folded away; everything else about a model is behind
// its own "详情".
import React from 'react'
import { gb, isRunning, post } from './api.js'
import { ImportForm, JobProgress } from './models.jsx'
import { attempt, Button, toast } from './ui.jsx'
import { FitBadge, fitMeaning, Meter, ModelMark } from './viz.jsx'

/**
 * Two ways to the same file, each with what it asks of the user. The direct one comes first: it asks for nothing, and it
 * was the faster one on the author's Mac (2.5 GB in 3:21, against 8:54 with a paying Quark account, 2026-12-23).
 */
function WhereFrom({ model, folder, onPick, onCancel }) {
  return (
    <div className="lm-import">
      <div className="lm-row">
        <strong className="lm-grow lm-small">从哪里下载？下到的是同一个文件</strong>
        <Button small kind="ghost" onClick={onCancel}>取消</Button>
      </div>
      <div className="lm-row lm-top">
        <Button small kind="primary" className="lm-way" onClick={() => onPick('direct')}>海外直连</Button>
        <span className="lm-small lm-muted">先试这个：不用登录，也不用会员。快慢看你的网络，断了会接着下，随时可以取消。</span>
      </div>
      <div className="lm-row lm-top">
        <a className="lm-btn lm-btn-normal lm-btn-sm lm-way" href={model.quark} target="_blank" rel="noreferrer" onClick={() => onPick('quark')}>夸克网盘</a>
        <div className="lm-small lm-muted lm-grow">
          <p>海外下不动、又有夸克会员的，选这个。会打开夸克的网页，在网页里点「下载」按钮，夸克问存到哪里时，选{folder.text}。下完会自动装好。</p>
          <p>{model.quarkNeeds}</p>
        </div>
      </div>
    </div>
  )
}

/** While the Quark client downloads: the way back to its page, and the folder it saves to when that is another one. */
function QuarkWait({ share, dir, reload }) {
  const [text, setText] = React.useState(dir)
  React.useEffect(() => { setText(dir) }, [dir])
  return (
    <div className="lm-import">
      <p className="lm-small lm-muted">{share ? <>没看到夸克的网页？<a href={share} target="_blank" rel="noreferrer">再打开一次</a>。</> : null}插件在等下面这个文件夹里出现下好的文件。夸克要是存到了别处，就在这里改成那个文件夹：</p>
      <div className="lm-row">
        <input className="lm-grow" value={text} onChange={e => setText(e.target.value)} />
        <Button small disabled={!text.trim() || text.trim() === dir} onClick={() => attempt(() => post('settings', { quarkDir: text }), '已改好，会在这个文件夹里等').then(reload)}>改成这个</Button>
      </div>
      <p className="lm-small lm-muted">装好以后，你网盘里和这个文件夹里的那份都可以删掉，不影响使用。</p>
    </div>
  )
}

function PickRow({ model, pick, state, busy, reload, onStart }) {
  const [open, setOpen] = React.useState(false)
  const [importing, setImporting] = React.useState(false)
  // Set while the user picks where to download from: { autoStart }.
  const [choosing, setChoosing] = React.useState(null)
  const { server, jobs } = state
  const fit = model.fit
  const job = jobs.find(j => j.key === `model:${model.id}`)
  const fetching = isRunning(job)
  const starting = jobs.find(j => j.key === 'server' && isRunning(j) && j.target === model.id)
  const running = server.running && server.ready && server.modelId === model.id
  const blocked = fit.level === 'no' || model.needsUpdate
  const size = gb(model.missingBytes || model.diskBytes)

  // via: 'quark' or 'direct'. A build that is in both places asks first, a retry goes the way it went before.
  const fetchIt = (autoStart, via) => {
    if (model.quark && !via) return setChoosing({ autoStart })
    setChoosing(null)
    return attempt(() => post('model/download', { id: model.id, autoStart, via })).then((r) => { if (r && autoStart) toast(via === 'quark' ? '在夸克网页里点「下载」，下完会自动装好并启动' : '开始下载，下完会自动启动'); reload() })
  }
  const useFound = () => attempt(() => post('model/import', { id: model.id, autoStart: true })).then(reload)
  const stop = () => attempt(() => post('model/stop'), '已停止，DSH 换回了原来的模型').then(reload)
  // An installed model, or what a download that never finished left on the disk.
  const remove = async () => {
    const what = model.installed ? `删除 ${model.name}？${model.freedOnDelete ? `会释放约 ${gb(model.freedOnDelete)} 硬盘空间` : '它的文件在别处还有一份（别的模型、别的软件，或者夸克下载的那份），不会释放空间'}，以后要用需要重新下载。`
      : `清掉 ${model.name} 没下完的部分？会释放约 ${gb(model.freedOnDelete)} 硬盘空间，以后要用需要从头下载。`
    if (!window.confirm(what)) return
    await attempt(() => post('model/delete', { id: model.id }), model.installed ? '已删除' : '已清掉')
    reload()
  }

  // Exactly one thing to press, whatever state the model is in.
  let action = null
  if (running) action = <Button onClick={stop}>停止</Button>
  else if (starting || fetching) action = null // the progress line below is the action
  else if (model.installed) action = <Button kind={pick ? 'primary' : 'normal'} disabled={busy || blocked} onClick={() => onStart(model.id)}>启动</Button>
  else if (model.found) action = <Button kind={pick ? 'primary' : 'normal'} disabled={busy || blocked} onClick={useFound}>直接使用</Button>
  else action = <Button kind={pick ? 'primary' : 'normal'} disabled={busy || blocked || model.fitsDisk === false} onClick={() => fetchIt(true)}>{`下载并启动 ${size}`}</Button>

  const note = running ? '正在运行' : model.needsUpdate ? '需要先更新插件' : model.retired ? '已下架，这份还能用' : model.fitsDisk === false && !model.installed && fit.level !== 'no' ? '硬盘空间不够' : model.found && !model.installed ? `电脑里已有（${model.found.label}）` : model.installed ? '已下载' : ''
  return (
    <li className={`lm-pick${pick ? ' is-pick' : ''}${running ? ' is-running' : ''}${fit.level === 'no' ? ' is-off' : ''}`}>
      <div className="lm-pick-main">
        <ModelMark model={model} families={state.families} large />
        <div className="lm-pick-text">
          <div className="lm-pick-name">
            <strong>{model.name}</strong>
            {pick ? <span className="lm-badge is-rec">推荐</span> : null}
            <FitBadge fit={fit} bench={model.bench} />
            {note ? <span className="lm-small lm-muted">{note}</span> : null}
          </div>
          <p className="lm-pick-line">{model.grade ? `${model.grade} · ` : ''}{model.tagline}</p>
        </div>
        <div className="lm-pick-act">
          {action}
          <button type="button" className="lm-link" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? '收起' : '详情'}</button>
        </div>
      </div>
      {choosing && !fetching && !model.installed ? <WhereFrom model={model} folder={state.quarkFolder} onPick={via => fetchIt(choosing.autoStart, via)} onCancel={() => setChoosing(null)} /> : null}
      {starting ? <JobProgress job={starting} onChanged={reload} /> : null}
      <JobProgress job={job} onChanged={reload} onRetry={job?.kind === 'download' ? () => fetchIt(job.autoStart, job.via || 'direct') : model.found ? useFound : () => { setOpen(true); setImporting(true) }} />
      {fetching && job.kind === 'download' && model.quark && job.via !== 'quark' ? <p className="lm-small lm-muted">下不动的话，有夸克会员的可以先取消，再点一次下载，改走夸克网盘。</p> : null}
      {fetching && job.via === 'quark' && !job.arrived ? <QuarkWait share={model.quark} dir={state.quarkFolder?.dir || ''} reload={reload} /> : null}
      {open ? (
        <div className="lm-pick-more">
          <p className="lm-small">{fitMeaning(fit, model.bench)}</p>
          <div className="lm-row lm-fitline">
            {fit.budgetBytes ? <Meter dense label={`内存：${model.name}`} value={fit.needBytes} limit={fit.budgetBytes} valueText={gb(fit.needBytes)} limitText={gb(fit.budgetBytes)} /> : null}
            <span className="lm-small lm-muted">{fit.reason}{fit.level !== 'no' ? `，对话长度 ${fit.context / 1024}K` : ''} · 占硬盘 {gb(model.diskBytes)}{model.tested ? ' · 我们实测过' : ''}</span>
          </div>
          {model.overseas && !model.installed ? <p className="lm-small lm-warn">从海外的 Hugging Face 下载，国内网络可能很慢。{model.quark ? '下不动的话，有夸克会员的可以改走夸克网盘。' : ''}电脑里已有文件的话，用「导入已有文件」更快。</p> : null}
          <div className="lm-row lm-wrap">
            {!model.installed && !fetching ? <Button small disabled={blocked || model.fitsDisk === false} onClick={() => fetchIt(false)}>只下载，先不启动</Button> : null}
            {!model.installed && !fetching ? <Button small disabled={blocked} onClick={() => setImporting(v => !v)}>导入已有文件</Button> : null}
            {model.installed && !running && !starting ? <Button small onClick={remove}>删除</Button> : null}
            {!model.installed && !fetching && model.freedOnDelete ? <Button small onClick={remove}>{`清掉没下完的部分（${gb(model.freedOnDelete)}）`}</Button> : null}
          </div>
          {importing && !fetching ? <ImportForm model={model} onDone={() => { setImporting(false); reload() }} onCancel={() => setImporting(false)} /> : null}
        </div>
      ) : null}
    </li>
  )
}

/** `models` are the ones of the current tab, already ordered best-first by the host. */
export function ModelPicker({ state, models, pick, busy, reload, onStart }) {
  const [showOff, setShowOff] = React.useState(false)
  const first = models.find(m => m.id === pick)
  const usable = models.filter(m => m.fit.level !== 'no' && m.id !== pick)
  const off = models.filter(m => m.fit.level === 'no' && m.id !== pick)
  const row = m => <PickRow key={m.id} model={m} pick={m.id === pick} state={state} busy={busy} reload={reload} onStart={onStart} />
  return (
    <section className="lm-picker">
      <h3>选一个模型</h3>
      <ul className="lm-picks">
        {first ? row(first) : null}
        {usable.map(row)}
        {showOff ? off.map(row) : null}
      </ul>
      {off.length ? <button type="button" className="lm-link" onClick={() => setShowOff(v => !v)}>{showOff ? '收起跑不动的' : `还有 ${off.length} 个这台电脑跑不动，点开看看`}</button> : null}
    </section>
  )
}
