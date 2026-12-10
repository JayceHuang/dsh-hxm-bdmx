// The pop-up after a speed test (upload this result or not), what would be sent, and the publisher's links.
import React from 'react'
import { get, post } from './api.js'
import { attempt, Button, Card } from './ui.jsx'

/** What would be sent, shown as it is, so the user can check it before deciding. */
export function SharePreview() {
  const [text, setText] = React.useState(null)
  const load = async () => {
    const r = await attempt(() => get('share/preview'))
    if (r) setText(r.payloads.length ? JSON.stringify(r.payloads, null, 2) : '现在没有等待发送的内容。启动一个还没测过的模型，测完就能在这里看到。')
  }
  if (text === null) return <Button small kind="ghost" onClick={load}>查看这次会发送的内容</Button>
  return (
    <>
      <p className="lm-small lm-muted">下面就是会发送的全部内容，一个字不多：</p>
      <pre className="lm-log">{text}</pre>
    </>
  )
}

export const SHARE_SENDS = ['电脑配置：芯片和显卡型号、内存和显存大小、系统类型、笔记本是否在用电池', '测的是哪个模型文件、哪一档量化，插件和推理引擎的版本', '这次的测速结果：启动用时、读取和生成速度、读完长文后多久开始回答、占用多少内存', '一个随机编号，只用来避免重复统计，和你的账号、设备序列号都无关']
export const SHARE_NEVER = ['任何对话内容', '文件、文件名、文件夹路径', '用户名、账号、联系方式']

const secs = ms => (ms >= 10000 ? Math.round(ms / 1000) : (ms / 1000).toFixed(1))

/**
 * Shown over the page once a speed test has finished: here is the result, upload it or not. Asked once per result;
 * "不上传" is final for that result. Not shown when the user switched on automatic sharing in Settings.
 */
export function ResultDialog({ state, reload }) {
  const [busy, setBusy] = React.useState(false)
  const [preview, setPreview] = React.useState(null)
  const m = state.settings.shareBench === true ? null : state.models.find(x => x.bench && !x.bench.shared && !x.bench.declined)
  React.useEffect(() => { setPreview(null) }, [m?.id, m?.bench?.at])
  if (!m) return null
  const b = m.bench
  const decide = async (upload) => {
    setBusy(true)
    await attempt(() => post('share/decide', { id: m.id, upload, at: b.at }), upload ? '已上传，谢谢！' : '好的，这次的结果只留在这台电脑上')
    setBusy(false)
    reload()
  }
  const showPreview = async () => {
    const r = await attempt(() => get('share/preview', { id: m.id }))
    if (r) setPreview(JSON.stringify(r.payloads[0] || {}, null, 2))
  }
  const rows = [
    ['写字速度', `每秒约 ${Math.round(b.charsPerSec)} 个字（${Math.round(b.genPerSec)} 个 token）`],
    b.longFirstTokenMs ? ['读完长文开始回答', `等 ${secs(b.longFirstTokenMs)} 秒（约 ${b.longPromptTokens} 个 token，和 DSH 每次对话前要读的差不多长）`] : null,
    b.loadMs ? ['启动用时', `${secs(b.loadMs)} 秒`] : null,
    b.rssMB ? ['占用内存', `约 ${(b.rssMB / 1024).toFixed(1)}G`] : null,
  ].filter(Boolean)
  return (
    <div className="lm-modal-back" role="presentation">
      <div className="lm-modal" role="dialog" aria-modal="true" aria-labelledby="lm-result-title">
        <h3 id="lm-result-title">检测完成：这台电脑跑「{m.name}」的结果</h3>
        <table className="lm-result"><tbody>{rows.map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}</tbody></table>
        <p className="lm-small">要不要把这次的结果匿名上传到 <a href="https://bdmx.ai" target="_blank" rel="noreferrer">bdmx.ai</a>？汇总后会公开给所有人查，帮别人判断自己的电脑能跑哪个模型。</p>
        <div className="lm-cols">
          <div><p className="lm-small"><strong>会上传</strong></p><ul className="lm-list">{SHARE_SENDS.map(t => <li key={t}>{t}</li>)}</ul></div>
          <div><p className="lm-small"><strong>不会上传</strong></p><ul className="lm-list">{SHARE_NEVER.map(t => <li key={t}>{t}</li>)}</ul></div>
        </div>
        {preview === null ? <Button small kind="ghost" onClick={showPreview}>看看要上传的原始内容</Button> : <pre className="lm-log">{preview}</pre>}
        <div className="lm-row lm-wrap lm-modal-actions">
          <Button kind="primary" busy={busy} onClick={() => decide(true)}>上传</Button>
          <Button disabled={busy} onClick={() => decide(false)}>不上传</Button>
        </div>
      </div>
    </div>
  )
}

/** Things the publisher points to: other plugins, articles. Comes with the online model list. */
export function Links({ links }) {
  if (!links?.length) return null
  return (
    <Card title="更多推荐">
      <ul className="lm-list lm-plain">
        {links.map(l => <li key={l.url}><a href={l.url} target="_blank" rel="noreferrer">{l.title}</a>{l.note ? <span className="lm-muted">　{l.note}</span> : null}</li>)}
      </ul>
    </Card>
  )
}
