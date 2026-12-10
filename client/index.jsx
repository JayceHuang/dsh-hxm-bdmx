// dsh-local-model browser half: sidebar entry + the "本地模型" page.
import React from 'react'
import { get, gb, isRunning, post } from './api.js'
import { Hero } from './hero.jsx'
import { FamilyList } from './families.jsx'
import { JobProgress } from './models.jsx'
import { Settings } from './settings.jsx'
import { Links } from './share.jsx'
import css from './styles.css'
import { attempt, Button, Card, Toaster, toast } from './ui.jsx'
import { Callout, FitBadge, FitLegend, FitMeters } from './viz.jsx'

const PANEL_ID = 'local-model'

function useDeskState() {
  const [state, setState] = React.useState(null)
  const [error, setError] = React.useState('')
  const reload = React.useCallback(async (refresh) => {
    try {
      setState(await get('state', refresh ? { refresh: '1' } : undefined))
      setError('')
    } catch (err) {
      setError(err.message)
    }
  }, [])
  const busy = Boolean(state?.jobs?.some(isRunning))
  React.useEffect(() => { reload() }, [reload])
  React.useEffect(() => {
    const t = setInterval(() => reload(), busy ? 1500 : 6000)
    return () => clearInterval(t)
  }, [busy, reload])
  return { state, error, reload, busy }
}

function hardwareLine(hw, freeBytes) {
  const disk = freeBytes !== null ? ` · 硬盘剩余 ${gb(freeBytes)}` : ''
  if (hw.gpu.kind === 'apple') return `${hw.gpu.name} · 内存 ${gb(hw.ramBytes)}${disk}`
  if (hw.gpu.kind === 'nvidia') return `${hw.gpu.name} · 显存 ${gb(hw.gpu.vramBytes)} · 内存 ${gb(hw.ramBytes)}${disk}`
  return `${hw.cpu || '电脑'} · 内存 ${gb(hw.ramBytes)}${disk}`
}

function hardwareHint(hw) {
  if (hw.gpu.kind === 'apple') return '苹果芯片的内存和显存是共用的，其中一大半可以给模型用。'
  if (hw.gpu.kind === 'nvidia') return '模型优先放进显存；放不下的部分会用内存，能跑但会明显变慢。'
  // What running on the CPU means for the user is said once, in the notice under the meters.
  if (hw.gpu.kind === 'other') return `检测到显卡 ${hw.gpu.name}，但读不到它的显存大小，下面按只用 CPU 估算。`
  return '没有检测到独立显卡。'
}

const LIST_OPEN_KEY = 'dsh-local-model:list-open'
function readListOpen() {
  try { return window.localStorage.getItem(LIST_OPEN_KEY) === '1' } catch { return false }
}

/** Every model, folded away by default: a beginner only needs the recommendation above it. */
function ModelList({ state, reload, busy, onStart }) {
  const [open, setOpen] = React.useState(readListOpen)
  const toggle = (next) => {
    setOpen(next)
    try { window.localStorage.setItem(LIST_OPEN_KEY, next ? '1' : '0') } catch {}
  }
  // Something is happening in a row that the top card does not show (a plain download, an import): keep it in sight.
  const rowBusy = state.jobs.some(j => isRunning(j) && !j.autoStart && (j.kind === 'download' || j.kind === 'import'))
  // Same for a failure: the top card only shows the recommended model's, and only while no model is running.
  const ready = state.server.running && state.server.ready
  const newest = new Map()
  for (const j of state.jobs) if (j.key.startsWith('model:') && !newest.has(j.key)) newest.set(j.key, j)
  const rowFailed = [...newest.values()].some(j => j.status === 'error' && (ready || j.target !== state.recommended))
  if (!open && !rowBusy && !rowFailed && state.recommended) {
    const others = state.models.length - 1
    return <Button className="lm-fold" kind="ghost" small onClick={() => toggle(true)}>{`换一个模型（还有 ${others} 个可选）`}</Button>
  }
  return (
    <Card title="全部模型" hint="按家族分组，和这台电脑越合适的排得越靠前。"
      actions={state.recommended ? <Button small kind="ghost" onClick={() => toggle(false)}>收起</Button> : null}>
      <FitLegend />
      <FamilyList state={state} reload={reload} busy={busy} onStart={onStart} />
    </Card>
  )
}

function Page({ goChat }) {
  const { state, error, reload, busy } = useDeskState()

  const start = React.useCallback(id => attempt(() => post('model/start', { id })).then(reload), [reload])

  if (!state) {
    return <div className="lm-root"><style>{css}</style><div className="lm-empty">{error ? <><p>本地模型页面加载失败：{error}</p><Button onClick={() => reload()}>重试</Button></> : <><span className="lm-spin" /> 正在检测这台电脑</>}</div></div>
  }
  const supported = state.support?.ok !== false
  const noGpu = state.hardware.gpu.kind === 'none' || state.hardware.gpu.kind === 'other'
  // The meters describe the model in play: the one running, else the one being prepared, else the recommendation.
  const preparing = state.jobs.find(j => isRunning(j) && (j.key === 'server' || j.autoStart))
  const focusId = (state.server.running && state.server.modelId) || preparing?.target || state.recommended
  const focus = state.models.find(m => m.id === focusId && m.fit?.budgetBytes !== undefined)
  return (
    <div className="lm-root">
      <style>{css}</style>
      <div className="lm-body">
        <div className="lm-stack">
          <header className="lm-row lm-wrap">
            <div className="lm-grow">
              <h2>本地模型</h2>
              <p className="lm-muted">把 AI 模型装在你自己的电脑上，对话内容不出这台电脑，也不花钱。</p>
            </div>
            <Button small kind="ghost" onClick={() => reload(true)}>重新检测</Button>
          </header>

          {error ? (
            <div className="lm-row lm-wrap lm-stale">
              <span className="lm-grow lm-small">和 DSH 的连接断了（{error}），下面显示的是上一次读到的状态。</span>
              <Button small onClick={() => reload()}>重试</Button>
            </div>
          ) : null}

          <Card title="你的电脑" hint={supported ? hardwareHint(state.hardware) : ''}>
            <p className="lm-hw">{hardwareLine(state.hardware, state.freeBytes)}</p>
            {supported && focus ? <FitMeters model={focus} hardware={state.hardware} freeBytes={state.freeBytes} diskTotalBytes={state.diskTotalBytes} /> : null}
            {supported && focus ? <p className="lm-verdict"><span className="lm-small lm-muted">这台电脑跑「{focus.name}」：</span><FitBadge fit={focus.fit} bench={focus.bench} withMeaning /></p> : null}
            {/* Measured on an i7-10700K with Qwen3.5 4B, CPU only: ~85 prompt tok/s, so DSH's ~10K-token first turn takes ~2 min. */}
            {supported && noGpu ? <Callout tone="note" title="这台电脑会用 CPU 来跑">模型启动后的第一句话要等一两分钟（DSH 要先读完一万多字的说明），之后会快很多。有独立显卡或苹果芯片的电脑会快得多。</Callout> : null}
          </Card>

          <Hero state={state} reload={reload} busy={busy} onStart={start} goChat={goChat} />

          {supported ? <ModelList state={state} reload={reload} busy={busy} onStart={start} /> : null}

          {state.jobs.filter(j => j.key === 'runtime').slice(0, 1).map(j => <JobProgress key={j.id} job={j} onChanged={reload} />)}

          <Links links={state.links} />

          {supported ? <Settings state={state} reload={reload} /> : null}
        </div>
      </div>
      <Toaster />
    </div>
  )
}

function PanelIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="2" y="3" width="12" height="8" rx="1.5" />
      <path d="M5.5 14h5M8 11v3M5 7h2M9 7h2" />
    </svg>
  )
}

export const inject = ['slots']

export function apply(ctx) {
  // Leave the plugin page for the chat. uiWorkspace.startSession opens the new-conversation page and puts the text in
  // the input box without sending it (the built-in "new plugin" and "new task" buttons do the same). Both services are
  // looked up when clicked instead of injected, so a DSH without them still loads the page.
  const goChat = (prompt) => {
    const workspace = ctx.get('uiWorkspace')
    if (typeof workspace?.startSession === 'function') return workspace.startSession(undefined, prompt ? { prompt, whenDraftExists: 'append' } : undefined)
    const layout = ctx.get('layout')
    if (typeof layout?.selectPanel === 'function') return layout.selectPanel(null)
    toast('点左上角的「新会话」就可以开始对话')
  }
  const Panel = () => <Page goChat={goChat} />
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel))
  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 7,
    label: () => '本地模型',
  }, PanelIcon)), 'dsh-local-model: sidebar entry')
}
