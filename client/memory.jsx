// Asked before a model starts when other programs hold the memory it needs (the host half is src/memory.js).
import React from 'react'
import { gb } from './api.js'
import { Button } from './ui.jsx'
import { Callout } from './viz.jsx'

/**
 * Never a hard stop: our figure for what the model needs is an estimate, and the user may know better.
 * @param {{ask:{id:string, short:{usedBytes:number, freeBytes:number, plannedBytes:number}}, name:string, onRecheck:()=>void, onForce:()=>void, onCancel:()=>void}} props
 */
export function MemoryAsk({ ask, name, onRecheck, onForce, onCancel }) {
  const s = ask.short
  // The start button may be far down the model list: bring the question to the user.
  const box = React.useRef(null)
  React.useEffect(() => { box.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }) }, [ask.id])
  return (
    <div className="lm-memask" ref={box}>
      <Callout tone="warn" title="内存被别的软件占着，现在启动会很卡">
        别的软件现在占着约 {gb(s.usedBytes)} 内存，能给模型的只剩约 {gb(s.freeBytes)}，「{name}」要用约 {gb(s.plannedBytes)}。直接启动的话，回答会非常慢，电脑也会跟着卡。先关掉用不到的软件（浏览器多余的标签页、别的 AI 软件、游戏、剪辑软件），再点「我关好了，重新检查」。
      </Callout>
      <div className="lm-row lm-wrap">
        <Button kind="primary" onClick={onRecheck}>我关好了，重新检查</Button>
        <Button onClick={onForce}>仍然启动</Button>
        <button type="button" className="lm-link" onClick={onCancel}>先不启动</button>
      </div>
    </div>
  )
}
