// The top of the page: one card that says where things stand and offers the one next thing to click.
// Not supported -> being prepared (download / load / link) -> running (go chat) -> recommendation.
import React from 'react'
import { gb, isRunning, jobError, post } from './api.js'
import { ExamCard } from './exam.jsx'
import { JobProgress } from './models.jsx'
import { ShareAsk } from './share.jsx'
import { attempt, Button, Card, Text, toast } from './ui.jsx'
import { Callout, ModelMark, StatRow, Stepper } from './viz.jsx'

/**
 * Starter tasks, put into the chat box as an editable draft (never sent for the user). All four were run on the local
 * Qwen4 35B (4-bit) on a 64 GB MacBook on 2026-12-10: article 31 s, slides 80 s, poster about 2 min, fireworks 65 s.
 */
const EXAMPLES = [
  { label: '写一篇文章', prompt: '帮我写一篇 600 字左右的公众号短文，主题是：普通人怎么用 AI 提高工作效率。写完保存成 article.md。' },
  { label: '做一份 PPT', prompt: '帮我做一份 5 页的 PPT，主题是：本地模型入门，保存成 pptx 文件。' },
  { label: '做一张海报', prompt: '帮我写代码画一张竖版海报，1080x1440，主题是：周末读书会，保存成 poster.png。' },
  { label: '做个小动画', prompt: '帮我做一个网页小动画：鼠标点哪里，哪里就放烟花。做完告诉我怎么打开。' },
]

/** Chinese characters per token in the speed task's own text (1,942 characters read as about 1,050 tokens). */
const READ_CHARS_PER_TOKEN = 1.85

/** The model being brought up right now by a one-click action or a start, and how far it is. */
function flightOf(jobs) {
  const start = jobs.find(j => j.key === 'server')
  if (isRunning(start)) return { job: start, step: start.linking ? 2 : 1, first: '下载模型' }
  const fetch = jobs.find(j => isRunning(j) && j.autoStart && (j.kind === 'download' || j.kind === 'import'))
  if (fetch) return { job: fetch, step: 0, first: fetch.kind === 'import' ? '核对文件' : '下载模型' }
  return null
}

function Preparing({ flight, models, families, reload }) {
  const { job, step, first } = flight
  const model = models.find(m => m.id === job.target)
  const name = model?.name || job.target
  const hint = step === 0
    ? '可以去做别的事，好了会自动启动。中途关掉 DSH 也没关系，下次打开会接着来。'
    : '大模型第一次读进内存要几十秒，请稍等。'
  return (
    <Card className="lm-rec" title={<><ModelMark model={model || { id: job.target }} families={families} large />{`正在准备：${name}`}</>} hint={hint}>
      <Stepper names={[first, '读进内存', '接入 DSH']} current={step} />
      <JobProgress job={job} onChanged={reload} big />
    </Card>
  )
}

function Running({ state, reload, goChat }) {
  const { server, link, models } = state
  const m = models.find(x => x.id === server.modelId)
  const hint = link.isDefault
    ? '已经设成 DSH 的默认模型，新建对话就会用它。只在这台电脑上运行，对话内容不会发到网上。'
    : link.registered
      ? '已接入 DSH：在对话框的模型选择里选「本地模型」就能用。只在这台电脑上运行，对话内容不会发到网上。'
      : '模型在运行，但还没接入 DSH。点「停止」后重新启动一次。'
  return (
    <Card className="lm-running" title={<><ModelMark model={m || { id: server.modelId }} families={state.families} large />{`可以用了：${m?.name || server.modelId}`}</>} hint={hint}
      actions={<>
        {link.registered ? <Button kind="primary" onClick={() => goChat()}>去对话</Button> : null}
        <Button onClick={() => attempt(() => post('model/stop'), '已停止，DSH 换回了原来的模型').then(reload)}>停止</Button>
      </>}>
      {m?.bench ? (
        <StatRow items={[
          { label: '写字速度', value: Math.round(m.bench.charsPerSec), unit: '字/秒', hint: `这台电脑实测：每秒生成约 ${m.bench.genPerSec} 个 token` },
          { label: '读一万字', value: m.bench.promptPerSec ? Math.max(1, Math.round(10000 / (m.bench.promptPerSec * READ_CHARS_PER_TOKEN))) : '-', unit: '秒', hint: `按测速时每秒读入 ${m.bench.promptPerSec} 个 token 折算` },
          { label: '启动用时', value: (m.bench.loadMs / 1000).toFixed(m.bench.loadMs < 10000 ? 1 : 0), unit: '秒', hint: '从点启动到模型读进内存' },
          { label: '一次能记住', value: Math.round(server.context / 1024), unit: 'K', hint: '对话长度上限，单位是 token' },
        ]} />
      ) : <p className="lm-small lm-muted">{state.measuring === server.modelId ? '正在测这台电脑跑它有多快，十几秒后显示。这期间发的第一句话会晚一点回。' : ''}</p>}
      {link.registered ? (
        <div className="lm-row lm-wrap">
          <span className="lm-small lm-muted">不知道让它做什么？点一个试试，会帮你把这句话填进对话框，可以改了再发：</span>
          {EXAMPLES.map(e => <Button key={e.label} small onClick={() => goChat(e.prompt)}>{e.label}</Button>)}
        </div>
      ) : null}
    </Card>
  )
}

function Recommend({ state, reload, busy, onStart }) {
  const { models, jobs, freeBytes } = state
  const rec = models.find(m => m.id === state.recommended)
  const ideal = models.find(m => m.id === state.ideal)
  if (!rec) {
    if (ideal) {
      return (
        <Callout tone="stop" title="硬盘空间不够">这台电脑适合用「{ideal.name}」，要下载 {gb(ideal.missingBytes)}，但硬盘只剩 {gb(freeBytes)}，其他模型也放不下。腾出空间后点右上角的「重新检测」。</Callout>
      )
    }
    return <Callout tone="stop" title="这台电脑暂时没有合适的模型">内存太小，列表里的模型都放不下。可以继续用 DSH 的在线模型。</Callout>
  }
  const oneClick = async () => {
    if (rec.installed) return onStart(rec.id)
    if (rec.found) {
      const r = await attempt(() => post('model/import', { id: rec.id, autoStart: true }))
      if (r) toast(`正在核对${rec.found.label}里的文件，核对完会自动启动`)
      return reload()
    }
    const r = await attempt(() => post('model/download', { id: rec.id, autoStart: true }))
    if (r) toast('开始下载，下载完会自动启动')
    reload()
  }
  // Newest job for this model: a failed download stays on the card until the next try.
  const last = jobs.find(j => j.key === `model:${rec.id}`)
  const label = rec.installed ? '一键启动' : rec.found ? '直接使用（电脑里已有）' : `一键下载并启动（${gb(rec.missingBytes || rec.diskBytes)}）`
  return (
    <Card className="lm-rec" title={<><ModelMark model={rec} families={state.families} large />{`推荐你用：${rec.name}`}</>} hint={rec.tagline}
      actions={<Button kind="primary" disabled={busy} onClick={oneClick}>{last?.status === 'error' ? `重试：${label}` : label}</Button>}>
      {last?.status === 'error' ? <p className="lm-error"><Text>{jobError(last)}</Text></p> : null}
      <p className="lm-small lm-muted">{rec.fit.reason}。{rec.installed || rec.found || freeBytes === null ? '' : `硬盘剩余 ${gb(freeBytes)}。`}启动后会自动接入 DSH{state.settings.makeDefault ? '，设成默认模型' : ''}。</p>
      {ideal && ideal.id !== rec.id ? (
        <Callout tone="warn" title="因为硬盘空间，先推荐了小一号的">按内存这台电脑能用更好的「{ideal.name}」，但它要下载 {gb(ideal.missingBytes)}，硬盘只剩 {gb(freeBytes ?? 0)}。腾出空间后可以再换。</Callout>
      ) : null}
    </Card>
  )
}

export function Hero({ state, reload, busy, onStart, goChat }) {
  const { support, server, jobs } = state
  // support is missing when the host half is older than this page (plugin updated, DSH not restarted yet).
  if (support?.ok === false) return <Callout tone="stop" title="这台电脑用不了本地模型">{support.reason}</Callout>
  const flight = flightOf(jobs)
  if (flight) return <Preparing flight={flight} models={state.models} families={state.families} reload={reload} />
  const ready = server.running && server.ready
  const lastStart = jobs.find(j => j.key === 'server')
  const failed = !ready && lastStart?.status === 'error'
  return (
    <>
      {ready ? <Running state={state} reload={reload} goChat={goChat} /> : null}
      {ready ? <ExamCard state={state} reload={reload} /> : null}
      {/* Asked once, and only when there is a result to talk about. */}
      {ready && state.settings.shareBench === null && state.models.some(x => x.bench) ? <ShareAsk reload={reload} /> : null}
      {failed ? (
        <Card title="启动没有成功" actions={<Button kind="primary" disabled={busy} onClick={() => onStart(lastStart.target)}>重试</Button>}>
          <p className="lm-error"><Text>{lastStart.error}</Text></p>
        </Card>
      ) : null}
      {!ready && !failed && server.error ? <Card title="模型已退出"><p className="lm-error">{server.error}</p></Card> : null}
      {!ready ? <Recommend state={state} reload={reload} busy={busy} onStart={onStart} /> : null}
    </>
  )
}
