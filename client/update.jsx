// "There is a newer version" banner at the top of the page, and the update-check switch in Settings.
// The update itself happens in DSH's plugin page, so the banner says exactly where to click.
import React from 'react'
import { get, post } from './api.js'
import { attempt, Button } from './ui.jsx'
import { Callout } from './viz.jsx'

const DISMISS_KEY = 'lm-update-dismissed'

const howTo = latest => `更新方法：点左边的「插件」，在「已安装插件」里点 dsh-hxm-bdmx 这张卡片，再点右上角的「更新到 ${latest}」。装好后完全退出 DeepSeek Harness 再打开，正在运行的模型会自动重新启动。`

/** Checked once when the page opens; the host asks npm at most once a day and stays quiet when it cannot. */
export function UpdateNotice() {
  const [info, setInfo] = React.useState(null)
  const [dismissed, setDismissed] = React.useState(() => { try { return window.localStorage.getItem(DISMISS_KEY) } catch { return null } })
  React.useEffect(() => { get('update').then(setInfo, () => {}) }, [])
  if (!info?.latest || dismissed === info.latest) return null
  const dismiss = () => {
    try { window.localStorage.setItem(DISMISS_KEY, info.latest) } catch {}
    setDismissed(info.latest)
  }
  return (
    <div className="lm-update">
      <Callout title={`有新版本 ${info.latest}（你现在用的是 ${info.current}）`}>
        {info.notes ? `${info.notes} ` : ''}{howTo(info.latest)}
      </Callout>
      <Button small kind="ghost" onClick={dismiss}>这个版本不再提醒</Button>
    </div>
  )
}

/** The Settings row: the switch, a check-now button and what the last check found. */
export function UpdateSetting() {
  const [info, setInfo] = React.useState(null)
  const [checking, setChecking] = React.useState(false)
  React.useEffect(() => { get('update').then(setInfo, () => {}) }, [])
  const checkNow = async () => {
    setChecking(true)
    const r = await attempt(() => get('update', { force: '1' }))
    setChecking(false)
    if (r) setInfo(r)
  }
  const toggle = async on => {
    await attempt(() => post('settings', { checkUpdates: on }), on ? '已开启，每天最多查一次' : '已关闭，不再自动查')
    get('update').then(setInfo, () => {})
  }
  const result = !info ? '' : info.failed ? '这次没连上，过会儿再试。'
    : info.latest ? `有新版本 ${info.latest}。${howTo(info.latest)}`
    : info.checkedAt ? `已是最新（${new Date(info.checkedAt).toLocaleString()} 查过）。` : ''
  return (
    <div className="lm-row lm-wrap lm-top">
      <span className="lm-label">检查更新</span>
      <input type="checkbox" checked={info ? info.enabled : true} disabled={!info} onChange={e => toggle(e.target.checked)} />
      <span className="lm-small lm-muted lm-grow">DeepSeek Harness 启动时和打开本页面时，问一下有没有新版本，每天最多一次。会发送插件版本、系统类型、显卡后端和一个每月更换的随机编号（用来统计有多少人在用），不发送对话、文件和账号。关掉后都不发送。</span>
      <Button small kind="ghost" disabled={checking} onClick={checkNow}>{checking ? '正在检查' : '现在检查'}</Button>
      {result ? <span className="lm-small lm-full">{result}</span> : null}
    </div>
  )
}
