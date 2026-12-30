// "There is a newer version" banner at the top of the page with its update button, and the update-check switch in
// Settings. The update is done by DSH's plugin manager; when that fails the page says where to click instead.
import React from 'react'
import { get, post } from './api.js'
import { attempt, Button } from './ui.jsx'
import { Callout } from './viz.jsx'

const DISMISS_KEY = 'lm-update-dismissed'

const howTo = latest => `点左边的「插件」，在「已安装插件」里点 dsh-hxm-bdmx 这张卡片，再点右上角的「更新到 ${latest}」`
const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * The update button and what became of it. Where DSH can reload plugins (the web app, measured 2026-12-11) it takes
 * this page down with the old version and the user comes back to the new one, so nothing below is ever shown. Where
 * it cannot, the reply says a restart is needed; a lost reply is followed by asking the host which version it runs.
 */
export function UpdateButton({ info }) {
  // idle | running | done (reload the page) | restart (quit DSH and open it again) | failed
  const [phase, setPhase] = React.useState('idle')
  const [why, setWhy] = React.useState('')
  const run = async () => {
    setPhase('running')
    try {
      const r = await post('update/apply')
      return setPhase(r.restart ? 'restart' : 'done')
    } catch (err) {
      // An answer that says no is final; only a reply that never came is followed up.
      for (let i = 0; i < 20 && !err.status; i++) {
        await sleep(3000)
        const now = await get('update').catch(() => null)
        if (now && now.current === info.latest) return setPhase('done')
      }
      setWhy(err.message || String(err))
      setPhase('failed')
    }
  }
  if (phase === 'done') return <span className="lm-small">已更新到 {info.latest}。<Button small kind="primary" onClick={() => window.location.reload()}>刷新页面</Button></span>
  if (phase === 'restart') return <span className="lm-small">新版本 {info.latest} 已装好。完全退出 DeepSeek Harness 再打开就生效，正在运行的模型会自动重新启动。</span>
  return (
    <>
      <Button small kind="primary" busy={phase === 'running'} onClick={run}>{phase === 'running' ? '正在更新' : `更新到 ${info.latest}`}</Button>
      {phase === 'failed' ? <span className="lm-small lm-full">{why.includes('更新') ? why : `更新没有成功（${why}）。也可以手动更新：${howTo(info.latest)}。`}</span> : null}
    </>
  )
}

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
        {info.notes ? `${info.notes} ` : ''}点「更新到 {info.latest}」就行，一般不到一分钟。更新时这个页面会自己关掉，正在运行的模型会停一下再自动启动；等左边的「本地模型」重新出现，点进来就是新版本。
      </Callout>
      <div className="lm-row lm-wrap">
        <Button small kind="ghost" onClick={dismiss}>这个版本不再提醒</Button>
        <UpdateButton info={info} />
      </div>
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
    : info.latest ? `有新版本 ${info.latest}。`
    : info.checkedAt ? `已是最新（${new Date(info.checkedAt).toLocaleString()} 查过）。` : ''
  return (
    <div className="lm-row lm-wrap lm-top">
      <span className="lm-label">检查更新</span>
      <input type="checkbox" checked={info ? info.enabled : true} disabled={!info} onChange={e => toggle(e.target.checked)} />
      <span className="lm-small lm-muted lm-grow">DeepSeek Harness 启动时和打开本页面时，问一下有没有新版本，每天最多一次。会发送插件版本、系统类型、显卡后端、一个每月更换的随机编号，和「来自 DeepSeek Harness 版」这个标记（用来统计有多少人在用）；开着的时候点「现在检查」或更新按钮也发这一次。模型下载完成、启动成功或启动失败、做完体检、上传体检报告、对话超出模型长度上限时也各记一次，带上显卡类别、模型在列表里的编号和失败原因的类别（用来统计大家卡在哪一步）。不发送对话、文件和账号。关掉后都不发送，「现在检查」和更新按钮照样能用，只去 npm 读版本号。</span>
      <Button small kind="ghost" disabled={checking} onClick={checkNow}>{checking ? '正在检查' : '现在检查'}</Button>
      {result ? <span className="lm-small lm-full">{result}</span> : null}
      {info?.latest && !info.failed ? <UpdateButton info={info} /> : null}
    </div>
  )
}
