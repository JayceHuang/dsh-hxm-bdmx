// Speed on this computer, and the one-time question about sharing it. Sharing is off until the user says yes.
import React from 'react'
import { get, post } from './api.js'
import { attempt, Button, Card } from './ui.jsx'

/** "每秒约 N 个字", from the fixed speed task. */
export function speedText(bench) {
  if (!bench?.charsPerSec) return ''
  return `这台电脑实测：每秒约 ${Math.round(bench.charsPerSec)} 个字`
}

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

export const SHARE_SENDS = ['电脑配置：芯片型号、内存大小、显卡型号和显存、操作系统', '用的是哪个模型、哪个版本，对话长度设置，以及插件和推理引擎的版本', '测速结果：加载用时、读取速度、生成速度', '模型没能启动时的原因（比如内存不够）', '一个随机编号，只用来避免重复统计，和你的账号、设备序列号都无关']
export const SHARE_NEVER = ['任何对话内容', '文件、文件名、文件夹路径', '用户名、账号、联系方式']

/** Asked once, after the first speed result exists. Either answer closes it for good; the switch stays in settings. */
export function ShareAsk({ reload }) {
  const answer = on => attempt(() => post('settings', { shareBench: on }), on ? '谢谢，已开启分享' : '好的，不分享。以后想开可以去高级设置').then(reload)
  return (
    <Card title="愿意把这台电脑的测速结果分享出来吗？"
      hint="同一个模型在不同电脑上能跑多快，现在没有一份靠谱的公开数据。如果你愿意，插件会把这台电脑的测速结果匿名发到 bdmx.ai，汇总后公开给所有人查，帮后来的人选对模型。">
      <div className="lm-cols">
        <div>
          <p className="lm-small"><strong>会发送的内容</strong></p>
          <ul className="lm-list">{SHARE_SENDS.map(t => <li key={t}>{t}</li>)}</ul>
        </div>
        <div>
          <p className="lm-small"><strong>不会发送的内容</strong></p>
          <ul className="lm-list">{SHARE_NEVER.map(t => <li key={t}>{t}</li>)}</ul>
        </div>
      </div>
      <p className="lm-small lm-muted">只在模型启动后跑一道固定的测速题时发送，不记录你平时怎么用。汇总数据会公开展示在 bdmx.ai，会显示具体的芯片和显卡型号，不会显示是谁的电脑。数据库里不保存你的 IP 地址。随时可以在「高级设置」里关掉，关掉后不再发送。</p>
      <div className="lm-row lm-wrap">
        <Button kind="primary" onClick={() => answer(true)}>愿意分享</Button>
        <Button onClick={() => answer(false)}>暂时不用</Button>
      </div>
      <SharePreview />
    </Card>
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
