// What the anonymous reporting would send (shown in Settings), and the publisher's links. The switch ("埋点") is
// in Settings only, on by default: the owner's decision of 2026-12-12, nothing about it on the main page.
import React from 'react'
import { get } from './api.js'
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
