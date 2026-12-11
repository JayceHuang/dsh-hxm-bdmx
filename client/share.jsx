// What would be sent when speed results are shared (shown in Settings), the one-time notice that they are shared,
// and the publisher's links.
import React from 'react'
import { get, post } from './api.js'
import { attempt, Button, Card } from './ui.jsx'
import { Callout } from './viz.jsx'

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

const NOTICE_KEY = 'lm-share-notice-seen'

/**
 * Said once, the first time the page opens: speed results and ratings are shared unless switched off. A model has to
 * be started from this page before anything is measured, so a new user reads this before the first result goes out.
 */
export function ShareNotice({ state, reload, openSettings }) {
  const [seen, setSeen] = React.useState(() => { try { return window.localStorage.getItem(NOTICE_KEY) === '1' } catch { return false } })
  if (seen || state.settings.shareBench === false) return null
  const close = () => {
    try { window.localStorage.setItem(NOTICE_KEY, '1') } catch {}
    setSeen(true)
  }
  const off = async () => {
    await attempt(() => post('settings', { shareBench: false }), '已关闭，测速结果和评价只留在这台电脑上')
    close()
    reload()
  }
  return (
    <div className="lm-update">
      <Callout title="测速结果会匿名分享到 bdmx.ai 的速度榜">
        模型第一次启动后，会测一下这台电脑跑它有多快，结果匿名上传并公开汇总，帮配置相同的人判断该下哪个模型。上传的是电脑配置（芯片和显卡型号、内存和显存大小、系统类型）、模型文件和测速数字，以及你对模型点的「够用、勉强、不行」。不含对话、文件、用户名和账号。不想分享可以现在关掉，以后也能在设置里改。
      </Callout>
      <div className="lm-row lm-wrap">
        <Button small kind="ghost" onClick={off}>关闭分享</Button>
        <Button small kind="ghost" onClick={() => { close(); openSettings() }}>去设置里看会发送什么</Button>
        <Button small onClick={close}>知道了</Button>
      </div>
    </div>
  )
}
