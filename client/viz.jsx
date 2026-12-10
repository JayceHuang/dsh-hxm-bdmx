// Small figures that turn numbers into something read at a glance: a meter (one amount against its limit), a row of
// stat tiles, a model mark, and the stepper. Colors are roles defined in styles.css for light and dark.
import React from 'react'
import { gb } from './api.js'
import { LOGOS } from './logos.js'

/** Fill color says how tight it is: comfortable, tight, over the limit. Words beside the bar say the same. */
const meterTone = ratio => (ratio > 1 ? 'is-over' : ratio > 0.85 ? 'is-tight' : 'is-fine')

/**
 * One amount against its limit. `total` (optional) is the whole the limit sits in: the part beyond the limit is
 * drawn as a neutral block, e.g. memory the system keeps for itself.
 */
export function Meter({ label, value, limit, total, valueText, limitText, restText, dense }) {
  if (!(limit > 0)) return null
  const whole = Math.max(total || 0, limit, value)
  const ratio = value / limit
  const pct = n => `${Math.max(0, Math.min(100, (n / whole) * 100))}%`
  const title = `${label}：${valueText} / ${limitText}（${Math.round(ratio * 100)}%）${restText ? `，${restText}` : ''}`
  return (
    <div className={`lm-meter ${meterTone(ratio)}${dense ? ' is-dense' : ''}`} title={title}>
      {dense ? null : (
        <div className="lm-meter-head">
          <span className="lm-meter-label">{label}</span>
          <span className="lm-meter-figure"><strong>{valueText}</strong> / {limitText}</span>
        </div>
      )}
      <div className="lm-meter-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={Math.round(limit)} aria-valuenow={Math.round(value)} aria-valuetext={title}>
        <div className="lm-meter-limit" style={{ width: pct(limit) }}>
          <div className="lm-meter-fill" style={{ width: `${Math.min(100, ratio * 100)}%` }} />
        </div>
      </div>
      {dense ? null : <p className="lm-meter-note">{ratio > 1 ? '放不下' : ratio > 0.85 ? '比较紧' : '够用'}{restText ? ` · ${restText}` : ''}</p>}
    </div>
  )
}

/** A handful of headline numbers. The number is the chart. */
export function StatRow({ items }) {
  return (
    <div className="lm-stats">
      {items.map(it => (
        <div key={it.label} className="lm-stat" title={it.hint || ''}>
          <span className="lm-stat-label">{it.label}</span>
          <span className="lm-stat-value">{it.value}<small>{it.unit}</small></span>
        </div>
      ))}
    </div>
  )
}

/**
 * The maker's mark for a model's family, picked by the family's `vendor` from the logos built into the plugin.
 * A family the plugin has no logo for gets a plain two-letter tile: never a picture fetched from somewhere.
 */
export function ModelMark({ model, families, large }) {
  const family = families?.[model?.family]
  const logo = LOGOS[family?.vendor]
  const size = large ? 'is-large' : ''
  if (logo) {
    return (
      <span className={`lm-logo ${size}${logo.mono ? ' is-mono' : ''}`} aria-hidden="true">
        <svg viewBox="0 0 24 24" fill={logo.mono ? 'currentColor' : undefined} fillRule={logo.mono ? 'evenodd' : undefined} dangerouslySetInnerHTML={{ __html: logo.body }} />
      </span>
    )
  }
  return <span className={`lm-logo is-text ${size}`} aria-hidden="true">{(family?.name || model?.name || '?').trim().slice(0, 2)}</span>
}

/** How well a model matches this computer. Each level has its own icon, so it never depends on colour alone. */
const FIT_ICON = {
  smooth: <><circle cx="8" cy="8" r="6.5" /><path d="M5.2 8.2l2 2 3.6-4" /></>,
  ok: <><circle cx="8" cy="8" r="6.5" /><path d="M8 4.6v4.2M8 11v.4" /></>,
  slow: <><circle cx="8" cy="8" r="6.5" /><path d="M8 4.6V8l2.4 1.6" /></>,
  no: <><circle cx="8" cy="8" r="6.5" /><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" /></>,
}
export const FIT_WORD = { smooth: '流畅', ok: '能跑', slow: '能跑但慢', no: '跑不动' }

export function FitIcon({ level, size = 16 }) {
  return (
    <svg className={`lm-fit-icon is-${level}`} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {FIT_ICON[level] || FIT_ICON.ok}
    </svg>
  )
}

/** What a level means in practice, in one sentence. Uses this computer's own measurement when there is one. */
export function fitMeaning(fit, bench) {
  const gap = fit.needBytes - (fit.budgetBytes || 0)
  switch (fit.level) {
    case 'smooth': return bench?.charsPerSec ? `放心用。这台电脑实测每秒写约 ${Math.round(bench.charsPerSec)} 个字。` : '放心用。内存有富余，同时开着别的软件也没问题。'
    case 'ok': return '能用，但内存比较紧。同时开很多软件时，可能变慢或者启动不了。'
    case 'slow': return '能跑，但要等。一部分要靠内存或 CPU 来算，一句话可能要等几十秒到一两分钟。'
    default: return gap > 0 && fit.budgetBytes ? `这台电脑用不了，内存还差约 ${gb(gap)}。` : '这台电脑用不了，内存不够。'
  }
}

export function FitBadge({ fit, bench, withMeaning }) {
  return (
    <span className={`lm-fit is-${fit.level}`} title={fitMeaning(fit, bench)}>
      <FitIcon level={fit.level} />
      <span>{FIT_WORD[fit.level] || fit.label}</span>
      {withMeaning ? <span className="lm-fit-meaning">{fitMeaning(fit, bench)}</span> : null}
    </span>
  )
}

/** The four levels side by side, so the icons are explained once. */
export function FitLegend() {
  const items = [['smooth', '放心用'], ['ok', '能用，内存比较紧'], ['slow', '回复要等'], ['no', '内存不够']]
  return (
    <div className="lm-legend">
      {items.map(([level, text]) => <span key={level} className={`lm-fit is-${level}`}><FitIcon level={level} /><span>{FIT_WORD[level]}</span><span className="lm-fit-meaning">{text}</span></span>)}
    </div>
  )
}

/** A notice that must not be missed: something to know (note), to watch (warn), or that stops you (stop). */
export function Callout({ tone = 'note', title, children }) {
  const level = tone === 'stop' ? 'no' : tone === 'warn' ? 'ok' : 'slow'
  return (
    <div className={`lm-callout is-${tone}`} role={tone === 'stop' ? 'alert' : 'note'}>
      <FitIcon level={tone === 'note' ? 'slow' : level} size={18} />
      <div><strong>{title}</strong>{children ? <p>{children}</p> : null}</div>
    </div>
  )
}

export function Stepper({ names, current }) {
  return (
    <ol className="lm-stepper">
      {names.map((name, i) => (
        <li key={name} className={i < current ? 'is-done' : i === current ? 'is-now' : ''} aria-current={i === current ? 'step' : undefined}>
          <span className="lm-stepper-dot">{i + 1}</span>
          <span className="lm-stepper-name">{name}</span>
        </li>
      ))}
    </ol>
  )
}

/**
 * Memory and disk for one model on this computer, as two meters. Memory is drawn inside the whole of the computer's
 * memory; disk is drawn against free space only (inside a nearly full disk the bar would read as "almost empty").
 */
export function FitMeters({ model, hardware, freeBytes, diskTotalBytes }) {
  const fit = model.fit
  const need = fit.needBytes
  const budget = fit.budgetBytes
  const download = model.installed ? 0 : (model.missingBytes || 0)
  return (
    <div className="lm-meters">
      {budget > 0 ? (
        <Meter label={`内存：跑「${model.name}」`} value={need} limit={budget} total={hardware.ramBytes}
          valueText={gb(need)} limitText={`能给模型的 ${gb(budget)}`} restText={`电脑共 ${gb(hardware.ramBytes)}，其余留给系统和别的软件`} />
      ) : null}
      {freeBytes !== null && freeBytes !== undefined ? (
        download > 0
          ? <Meter label="硬盘：要下载" value={download} limit={freeBytes} valueText={gb(download)} limitText={`剩余空间 ${gb(freeBytes)}`} restText={diskTotalBytes ? `硬盘共 ${gb(diskTotalBytes)}` : ''} />
          : <Meter label="硬盘：已经下载好" value={model.diskBytes} limit={model.diskBytes + freeBytes} valueText={gb(model.diskBytes)} limitText={`还剩 ${gb(freeBytes)}`} restText={diskTotalBytes ? `硬盘共 ${gb(diskTotalBytes)}` : ''} />
      ) : null}
    </div>
  )
}
