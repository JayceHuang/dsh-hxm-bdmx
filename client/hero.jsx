// What is going on with the model itself: the one that is running (go chat, stop), or a start that failed.
// Speed figures, starter tasks and the check-up stay folded until asked for.
import React from 'react'
import { gb, post } from './api.js'
import { ExamCard } from './exam.jsx'
import { attempt, Button, Text } from './ui.jsx'
import { Callout, ModelMark, StatRow } from './viz.jsx'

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

const RATINGS = [['good', '够用'], ['ok', '勉强'], ['bad', '不行']]
const USES = [['write', '写作'], ['code', '编程'], ['translate', '翻译'], ['chat', '聊天问答'], ['office', '办公文档'], ['image', '看图'], ['other', '其他']]

/**
 * One question under the running model: is it good enough, and what for. Pressing an answer saves it at once; the
 * uses can be added or changed after. Shared anonymously with the speed results unless that is switched off.
 */
function Feedback({ model, reload }) {
  const fb = model.feedback
  // One request at a time: a second press while the first is on its way would be built from the old answer.
  const [busy, setBusy] = React.useState(false)
  const send = async (rating, uses) => {
    setBusy(true)
    await attempt(() => post('feedback', { id: model.id, rating, uses }), fb ? '已更新' : '记下了，谢谢')
    await reload()
    setBusy(false)
  }
  const toggle = u => send(fb.rating, fb.uses.includes(u) ? fb.uses.filter(x => x !== u) : [...fb.uses, u])
  return (
    <div className="lm-row lm-wrap lm-feedback">
      <span className="lm-small lm-muted">这个模型用下来怎么样？</span>
      {RATINGS.map(([id, label]) => <Button key={id} small disabled={busy} kind={fb?.rating === id ? 'primary' : 'normal'} onClick={() => send(id, fb?.uses || [])}>{label}</Button>)}
      {fb ? (
        <>
          <span className="lm-small lm-muted lm-full">主要拿它做什么？可以多选：</span>
          {USES.map(([id, label]) => <Button key={id} small disabled={busy} kind={fb.uses.includes(id) ? 'primary' : 'ghost'} onClick={() => toggle(id)}>{label}</Button>)}
        </>
      ) : null}
    </div>
  )
}

const OVERFLOW_KEY = 'lm-overflow-seen'
const DAY_MS = 24 * 60 * 60_000
const HOW_TO_SHORTEN = '在对话框里输入 /compact 把前面的对话压缩成摘要，或者新开一个会话；很长的文档分几段发'

/**
 * A request in the last day was longer than the model's conversation length. DSH usually recovers by itself (it
 * shortens the conversation and tries again); when it cannot, the chat shows a raw English error. Either way the
 * user learns here what happened and what to do. Shown until dismissed; a later one shows again.
 */
function OverflowNotice({ overflow, models }) {
  const [seen, setSeen] = React.useState(() => { try { return Number(window.localStorage.getItem(OVERFLOW_KEY)) || 0 } catch { return 0 } })
  // Compared by identity, not order: a clock set back must not hide a later one.
  if (!overflow?.at || overflow.at === seen || Math.abs(Date.now() - overflow.at) > DAY_MS) return null
  const close = () => {
    try { window.localStorage.setItem(OVERFLOW_KEY, String(overflow.at)) } catch {}
    setSeen(overflow.at)
  }
  const name = models.find(m => m.id === overflow.modelId)?.name || overflow.modelId
  return (
    <Callout tone="warn" title="有一次发给模型的内容超出了它一次能记住的长度">
      {new Date(overflow.at).toLocaleString()}，发给「{name}」的内容共 {overflow.promptTokens} 个 token，当时的上限是 {overflow.context} 个，超出 {overflow.promptTokens - overflow.context} 个。DeepSeek Harness 一般会自动把前面的对话压缩成摘要再重试，中间会卡几十秒，等它就行。如果对话页显示「处理失败」和 CONTEXT_WINDOW_EXCEEDED，说明它没救回来：{HOW_TO_SHORTEN}。　<button type="button" className="lm-link" onClick={close}>知道了</button>
    </Callout>
  )
}

function Running({ state, reload, goChat }) {
  const { server, link, models, jobs } = state
  const [more, setMore] = React.useState(false)
  const [exam, setExam] = React.useState(false)
  const m = models.find(x => x.id === server.modelId)
  const examRunning = jobs.some(j => j.key === 'exam' && j.status === 'running')
  const sub = !link.registered ? '模型在运行，但还没接入 DSH。点「停止」后重新启动一次。'
    : state.vramShort ? '只在这台电脑上运行，对话内容不会发到网上' // the measured speed does not hold on a crowded card
    : m?.bench ? `每秒写约 ${Math.round(m.bench.charsPerSec)} 个字 · 只在这台电脑上运行`
      : state.measuring === server.modelId ? '正在测速，十几秒后显示' : '只在这台电脑上运行，对话内容不会发到网上'
  // Resting: unloaded after a while without a message; waking: being read back in for one that came (src/sleep.js).
  const rest = link.registered && (server.rest === 'resting' || server.rest === 'waking') ? server.rest : null
  return (
    <>
      <section className="lm-runbar">
        <ModelMark model={m || { id: server.modelId }} families={state.families} large />
        <div className="lm-grow">
          <strong>{rest === 'resting' ? '休息中' : rest === 'waking' ? '正在唤醒' : '正在运行'}：{m?.name || server.modelId}</strong>
          <p className="lm-small lm-muted">{rest === 'resting' ? '有一阵没用了，模型先把内存让了出来。直接去发消息就会自动唤醒，第一条回复要多等一会儿。' : rest === 'waking' ? '正在把模型重新读进内存，稍等一会儿就好。' : sub}</p>
        </div>
        {link.registered ? <Button kind="primary" onClick={() => goChat()}>去对话</Button> : null}
        {rest === 'resting' ? <Button onClick={() => attempt(() => post('model/wake'), '正在唤醒，稍等一会儿就好').then(() => setTimeout(reload, 800))}>现在唤醒</Button> : null}
        <Button onClick={() => setExam(v => !v)}>{m?.report ? `体检 ${m.report.passed}/${m.report.total}` : '体检'}</Button>
        <Button onClick={() => attempt(() => post('model/stop'), '已停止，DSH 换回了原来的模型').then(reload)}>停止</Button>
        <button type="button" className="lm-link" aria-expanded={more} onClick={() => setMore(v => !v)}>{more ? '收起' : '详情'}</button>
      </section>
      {state.vramShort ? (
        <Callout tone="warn" title="显存被别的程序占用，现在会很慢">
          启动时显卡的显存已经被别的程序占了约 {gb(state.vramShort.usedBytes)}，只剩约 {gb(state.vramShort.freeBytes)}，这个模型要用约 {gb(state.vramShort.plannedBytes)}。放不下的部分只能挤进内存，回答会慢很多。先关掉游戏、别的 AI 软件或占显存的程序，再点「停止」后重新启动。
        </Callout>
      ) : null}
      {link.registered ? <p className="lm-small lm-muted">对话太长报错（CONTEXT_WINDOW_EXCEEDED）时：{HOW_TO_SHORTEN}。</p> : null}
      {m ? <Feedback model={m} reload={reload} /> : null}
      {more ? (
        <section className="lm-fold-body">
          {m?.bench && !state.vramShort ? (
            <StatRow items={[
              { label: '写字速度', value: Math.round(m.bench.charsPerSec), unit: '字/秒', sub: `即每秒生成 ${Math.round(m.bench.genPerSec)} 个 token`, hint: '这台电脑实测的生成速度：模型写出来的字数除以用时。token 是模型计数的单位，一个 token 大约是一到两个汉字。' },
              { label: '读一万字', value: m.bench.promptPerSec ? Math.max(1, Math.round(10000 / (m.bench.promptPerSec * READ_CHARS_PER_TOKEN))) : '-', unit: '秒', hint: `按测速时每秒读入 ${m.bench.promptPerSec} 个 token 折算` },
              { label: '启动用时', value: (m.bench.loadMs / 1000).toFixed(m.bench.loadMs < 10000 ? 1 : 0), unit: '秒', hint: '从点启动到模型读进内存' },
              { label: '一次能记住', value: Math.round(server.context / 1024), unit: 'K', hint: '对话长度上限，单位是 token' },
            ]} />
          ) : null}
          {link.registered ? (
            <div className="lm-row lm-wrap">
              <span className="lm-small lm-muted">不知道让它做什么？点一个，会把这句话填进对话框：</span>
              {EXAMPLES.map(e => <Button key={e.label} small onClick={() => goChat(e.prompt)}>{e.label}</Button>)}
            </div>
          ) : null}
        </section>
      ) : null}
      {exam || examRunning ? <ExamCard state={state} reload={reload} /> : null}
    </>
  )
}

export function Hero({ state, reload, busy, onStart, goChat }) {
  const { support, server, jobs } = state
  // support is missing when the host half is older than this page (plugin updated, DSH not restarted yet).
  if (support?.ok === false) return <Callout tone="stop" title="这台电脑用不了本地模型">{support.reason}</Callout>
  const ready = server.running && server.ready
  const lastStart = jobs.find(j => j.key === 'server')
  const failed = !ready && lastStart?.status === 'error'
  return (
    <>
      <OverflowNotice overflow={state.settings.overflow} models={state.models} />
      {ready ? <Running state={state} reload={reload} goChat={goChat} /> : null}
      {failed ? (
        <Callout tone="stop" title="启动没有成功">
          <Text>{lastStart.error}</Text>　<button type="button" className="lm-link" disabled={busy} onClick={() => onStart(lastStart.target)}>重试</button>
        </Callout>
      ) : null}
      {!ready && !failed && server.error ? <Callout tone="stop" title="模型已退出">{server.error}</Callout> : null}
    </>
  )
}
