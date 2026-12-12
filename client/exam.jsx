// The one-click check-up of the running model: start it, follow it, read the report, and (only if the user chooses
// to, per report) upload it.
import React from 'react'
import { get, isRunning, post } from './api.js'
import { JobProgress } from './models.jsx'
import { attempt, Button, Card, toast } from './ui.jsx'
import { ReportView, reportText } from './report.jsx'

function Upload({ model, report, reload }) {
  const [preview, setPreview] = React.useState(null)
  if (report.uploadedAt) return <p className="lm-small lm-muted">这份报告已经在 {new Date(report.uploadedAt).toLocaleString()} 上传。</p>
  const open = async () => {
    const r = await attempt(() => get('exam/preview', { id: model.id }))
    if (r) setPreview(JSON.stringify(r.payload, null, 2))
  }
  if (preview === null) return <Button small onClick={open}>上传这份报告</Button>
  const send = async () => {
    const r = await attempt(() => post('exam/upload', { id: model.id }), '已上传，谢谢')
    if (r) { setPreview(null); reload() }
  }
  return (
    <div className="lm-import">
      <p className="lm-small"><strong>确认上传到 bdmx.ai 吗？</strong>上传后会和别人的报告汇总，公开展示。</p>
      <p className="lm-small lm-muted">会发送：电脑的芯片型号、内存大小（Windows 上还有代数、频率和条数）、显卡型号和显存、操作系统；模型和版本；每道题的结果、用时，以及模型对这几道固定题目的回答原文，包括它写的那段小程序、动画和画。不会发送：你自己的任何对话、文件、文件名、用户名和账号。下面是将要发送的全部内容：</p>
      <pre className="lm-log">{preview}</pre>
      <div className="lm-row">
        <Button small kind="primary" onClick={send}>确认上传</Button>
        <Button small kind="ghost" onClick={() => setPreview(null)}>不上传</Button>
      </div>
    </div>
  )
}

function Report({ model, report, reload }) {
  const copy = () => navigator.clipboard?.writeText(reportText(model, report)).then(() => toast('报告已复制，可以粘贴给别人看'), () => toast('复制没有成功', true))
  return (
    <>
      <ReportView model={model} report={report} reload={reload} />
      <p className="lm-small lm-muted">体检时间 {new Date(report.at).toLocaleString()}。每道题只跑一次，由程序判对错，是一次快速体检，不是严谨评测；点某一题可以看模型的原始回答。它写的代码和动画在隔离的小窗口里运行，碰不到你的文件，也连不了网。报告只存在这台电脑上，上传与否由你决定。</p>
      <div className="lm-row lm-wrap lm-top">
        <Button small onClick={copy}>复制报告</Button>
        <Upload model={model} report={report} reload={reload} />
      </div>
    </>
  )
}

/** Shown under the running model. */
export function ExamCard({ state, reload }) {
  const model = state.models.find(m => m.id === state.server.modelId)
  if (!model) return null
  const job = state.jobs.find(j => j.key === 'exam')
  const running = isRunning(job) && job.target === model.id
  const start = () => attempt(() => post('exam/start')).then(reload)
  return (
    <Card title="一键体检" hint={`让「${model.name}」做 11 道小题：听指令、整理信息、连着用工具、算账、冷知识、会不会胡编、长文里找信息、翻译，再写一个小程序、做一个烟花动画、画一幅画。看看它在这台电脑上能干什么活、要多久。`}
      actions={running ? null : <Button kind={model.report ? 'normal' : 'primary'} onClick={start}>{model.report ? '重新体检' : '开始体检'}</Button>}>
      {running ? <JobProgress job={job} onChanged={reload} big /> : null}
      {!running && job?.status === 'error' && job.target === model.id ? <p className="lm-error">{job.error}</p> : null}
      {!running && model.report ? <Report model={model} report={model.report} reload={reload} /> : null}
      {!running && !model.report ? <p className="lm-small lm-muted">一般一两分钟做完，写动画那道题最久。体检期间它在忙，你发的消息要等它做完才会回。</p> : null}
    </Card>
  )
}
