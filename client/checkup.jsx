// The computer: checked by itself when the page opens, shown as one line with a verdict. The list of what was
// checked (one item per line, each with its own verdict), the meters and "重新检测" open with "查看详情".
import React from 'react'
import { gb } from './api.js'
import { Button } from './ui.jsx'
import { Callout, FitBadge, FitIcon, FitMeters } from './viz.jsx'

const OS_NAME = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
const ORDER = { smooth: 3, ok: 2, slow: 1, no: 0 }

/** The four things looked at, each as { level, name, value, note }. `level` reuses the match levels and their icons. */
export function checkItems(state) {
  const { hardware: hw, support, models, freeBytes } = state
  const supported = support?.ok !== false
  const gpu = hw.gpu
  const best = models.reduce((a, m) => (!a || ORDER[m.fit.level] > ORDER[a.fit.level] ? m : a), null)
  const budget = Math.max(0, ...models.map(m => m.fit.budgetBytes || 0))
  const anyFitsDisk = models.some(m => m.fit.level !== 'no' && m.fitsDisk !== false)
  const items = [
    { name: '系统', level: supported ? 'smooth' : 'no', value: `${OS_NAME[hw.os] || hw.os} · ${hw.arch === 'arm64' ? 'ARM 64 位' : hw.arch === 'x64' ? '64 位' : hw.arch}`, note: supported ? '支持' : '暂不支持' },
    gpu.kind === 'apple' ? { name: '芯片', level: 'smooth', value: gpu.name, note: '苹果芯片，内存和显存共用' }
      : gpu.unified ? { name: '芯片', level: 'smooth', value: gpu.name, note: '统一内存，内存和显存共用' }
      : gpu.kind === 'nvidia' || gpu.vramBytes > 0 ? { name: '显卡', level: 'smooth', value: `${gpu.name} · 显存 ${gb(gpu.vramBytes)}`, note: '模型优先放进显存' }
        : gpu.kind === 'other' ? { name: '显卡', level: 'slow', value: gpu.name, note: '集成显卡或读不到显存，按只用 CPU 估算' }
          : { name: '显卡', level: 'slow', value: '没有检测到独立显卡', note: `用 CPU 跑${hw.cpu ? `（${hw.cpu}）` : ''}，会慢一些` },
    { name: '内存', level: !best ? 'no' : best.fit.level === 'smooth' ? 'smooth' : best.fit.level, value: `${gb(hw.ramBytes)}${budget ? `，最多能给模型 ${gb(budget)}` : ''}`,
      note: !best || best.fit.level === 'no' ? '列表里的模型都放不下' : best.fit.level === 'smooth' ? '够用' : best.fit.level === 'ok' ? '能用，比较紧' : '能跑，但要等' },
    freeBytes === null || freeBytes === undefined ? { name: '硬盘', level: 'ok', value: '读不到剩余空间', note: '下载时再检查' }
      : { name: '硬盘', level: anyFitsDisk ? (state.ideal && state.ideal !== state.recommended ? 'ok' : 'smooth') : 'no', value: `剩余 ${gb(freeBytes)}${state.diskTotalBytes ? `，共 ${gb(state.diskTotalBytes)}` : ''}`,
        note: !anyFitsDisk ? '放不下任何一个模型' : state.ideal && state.ideal !== state.recommended ? '放不下最合适的那个，推荐了小一号的' : '够用' },
  ]
  return supported ? items : items.slice(0, 2)
}

/** One sentence for the whole computer, from the best any model can do on it. */
function summary(state) {
  if (state.support?.ok === false) return { level: 'no', text: '这台电脑用不了本地模型' }
  const best = state.models.reduce((a, m) => (!a || ORDER[m.fit.level] > ORDER[a.fit.level] ? m : a), null)
  const anyFitsDisk = state.models.some(m => m.fit.level !== 'no' && m.fitsDisk !== false)
  if (!best || best.fit.level === 'no') return { level: 'no', text: '这台电脑内存太小，跑不了本地模型' }
  if (!anyFitsDisk) return { level: 'no', text: '硬盘空间不够，放不下任何一个模型' }
  if (best.fit.level === 'smooth') return { level: 'smooth', text: '这台电脑适合跑本地模型' }
  if (best.fit.level === 'ok') return { level: 'ok', text: '这台电脑能跑本地模型，内存比较紧' }
  return { level: 'slow', text: '这台电脑能跑本地模型，但会比较慢' }
}

/**
 * The computer in one line: a verdict and the three numbers that decide it. The check ran by itself when the page
 * opened. What exactly was checked, and how the model in play fits, opens with "查看详情".
 */
export function SystemCheck({ state, focus, onRecheck }) {
  const [open, setOpen] = React.useState(false)
  // Changing the key replays the short reveal, so pressing "重新检测" visibly does something.
  const [round, setRound] = React.useState(0)
  const [checking, setChecking] = React.useState(false)
  const hw = state.hardware
  const supported = state.support?.ok !== false
  const noGpu = hw.gpu.kind === 'none' || (hw.gpu.kind === 'other' && !hw.gpu.vramBytes)
  const sum = summary(state)
  const recheck = async () => {
    setChecking(true)
    await onRecheck()
    setChecking(false)
    setRound(n => n + 1)
  }
  const machine = [hw.gpu.kind === 'apple' || hw.gpu.kind === 'nvidia' || hw.gpu.vramBytes > 0 ? hw.gpu.name : hw.cpu || '电脑', `内存 ${gb(hw.ramBytes)}`, state.freeBytes === null || state.freeBytes === undefined ? '' : `硬盘剩余 ${gb(state.freeBytes)}`].filter(Boolean).join(' · ')
  return (
    <section className={`lm-computer is-${sum.level}`}>
      <div className="lm-computer-line">
        <FitIcon level={sum.level} size={18} />
        <strong>{sum.text}</strong>
        <span className="lm-grow lm-small lm-muted">{machine}</span>
        <button type="button" className="lm-link" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? '收起' : '查看详情'}</button>
      </div>
      {!supported ? <p className="lm-small lm-muted">{state.support.reason}</p> : null}
      {open ? (
        <div className="lm-computer-more">
          <ul className="lm-check" key={round}>
            {checkItems(state).map((it, i) => (
              <li key={it.name} style={{ animationDelay: `${i * 140}ms` }}>
                <span className={`lm-fit is-${it.level} lm-check-icon`}><FitIcon level={it.level} /></span>
                <span className="lm-check-name">{it.name}</span>
                <span className="lm-check-value">{it.value}</span>
                <span className="lm-small lm-muted">{it.note}</span>
              </li>
            ))}
          </ul>
          {supported && focus ? <FitMeters model={focus} hardware={hw} freeBytes={state.freeBytes} diskTotalBytes={state.diskTotalBytes} /> : null}
          {supported && focus ? <p className="lm-verdict"><span className="lm-small lm-muted">这台电脑跑「{focus.name}」：</span><FitBadge fit={focus.fit} bench={focus.bench} withMeaning /></p> : null}
          {/* Measured on an i7-10700K with Qwen3.5 4B, CPU only: ~85 prompt tok/s, so DSH's ~10K-token first turn takes ~2 min. */}
          {supported && noGpu ? <Callout tone="note" title="这台电脑会用 CPU 来跑">模型启动后的第一句话要等一两分钟（DSH 要先读完一万多字的说明），之后会快很多。有独立显卡或苹果芯片的电脑会快得多。</Callout> : null}
          <div className="lm-row"><span className="lm-grow lm-small lm-muted">打开页面时已自动检测。换了硬件或者腾出了硬盘，可以再测一次。</span><Button small busy={checking} onClick={recheck}>重新检测</Button></div>
        </div>
      ) : null}
    </section>
  )
}
