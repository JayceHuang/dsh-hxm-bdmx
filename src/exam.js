// One-click check-up: a few small tasks with answers a program can check, run against the model that is running.
// The result is a report kept on this computer. It leaves only when the user presses "upload" on that report and
// confirms, and what is sent is shown first. Each task runs once: this is a quick check, not a benchmark.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { accepted, computerInfo } from './bench.js'
import { noteEvent } from './events.js'
import { artifactPage, extractCode, judge } from './exam-art.js'
import { detectHardware } from './hardware.js'
import { PLUGIN_DIR } from './paths.js'
import { RUNTIME_BUILD } from './runtime.js'

export const EXAM_VERSION = 3
export const REPORT_URL = 'https://bdmx.ai/api/local-model/report'
const PLUGIN_VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version

/** Text a model wrote, without a thinking block and code fences, for checking. */
export const clean = text => String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').trim()
const hanzi = text => (text.match(/[一-鿿]/g) || []).length

// The long text is the speed test's (the author's own articles, catalog/bench-long.txt), about 7,300 tokens: as long
// as what DSH sends before every conversation. One sentence is hidden a little past the middle.
const NEEDLE = '另外，下周三的会议室预订编号是 K-5827。'
const LONG_TEXT = (() => {
  const lines = readFileSync(new URL('../catalog/bench-long.txt', import.meta.url), 'utf8').trim().split('\n')
  const at = Math.floor(lines.length * 0.55)
  return [...lines.slice(0, at), NEEDLE, ...lines.slice(at)].join('\n')
})()

const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } })
const FILE_TOOLS = [
  fn('read_file', '读取一个文本文件的内容', { path: { type: 'string', description: '文件名' } }, ['path']),
  fn('write_file', '把内容写进一个文本文件，文件不存在就新建', { path: { type: 'string', description: '文件名' }, content: { type: 'string', description: '要写入的内容' } }, ['path', 'content']),
]
const NOTES = '张经理下周二来公司谈合作，他的电话是 139 1234 5678，到了先打电话。'
const callOf = msg => msg?.tool_calls?.[0]?.function
const argsOf = (call) => { try { return JSON.parse(call?.arguments || '{}') } catch { return {} } }
const digits = v => String(v || '').replace(/\D/g, '')

/**
 * The tasks. `check(answer, message, first)` decides pass or fail from the model's reply alone (`first` is the reply
 * before a tool result, for two-step tasks); `what` says in plain words what passing shows. The set follows what the
 * bdmx.ai comparison measures: following instructions with several conditions, office work, not making things up,
 * reading a long text, using tools in steps, and making something that runs.
 * Changing a task or a check means a new EXAM_VERSION: old and new reports must not be mixed.
 */
export const TASKS = [
  { id: 'instruct', group: 'basic', title: '听指令', what: '一次满足好几条要求：字数、必须提到的词、不许用的词、分几点', maxTokens: 200,
    prompt: '用不超过 80 个字介绍杭州，必须提到西湖，不许出现"美丽"两个字，分成 3 点，每点单独一行，分别以 1、2、3、开头。',
    check: (a) => {
      const lines = a.split('\n').map(l => l.trim()).filter(Boolean)
      // "1、" or "1." both count: the numbering style is not what this task is about; the 80-character limit is.
      return lines.length === 3 && lines.every((l, i) => new RegExp(`^${i + 1}\\s*[、.．)）]`).test(l)) && a.includes('西湖') && !a.includes('美丽')
        // Characters as people count them: punctuation included, the "1、" numbering and spaces not.
        && lines.map(l => l.replace(/^\d\s*[、.．)）]/, '')).join('').replace(/\s/g, '').length <= 80
    } },
  { id: 'extract', group: 'basic', title: '整理信息', what: '从一段话里提取信息，按要求的格式输出', maxTokens: 160,
    prompt: '把下面这段话里的订单号、收货人、金额提取成 JSON，键名用 order_id、name、amount，amount 用数字。只输出 JSON。\n\n订单号 A-20931，收货人王芳，电话 13800002468，地址杭州市西湖区文三路 90 号，金额 268.5 元。',
    // "只输出 JSON": nothing before or after it, and amount a real number (not "268.5").
    check: (a) => { try { const o = JSON.parse(a); return o.order_id === 'A-20931' && o.name === '王芳' && o.amount === 268.5 } catch { return false } } },
  { id: 'tools', group: 'basic', title: '连着用工具', what: '先读文件、再把找到的内容写进另一个文件（DSH 里干活就是这样一步接一步）', maxTokens: 200, tools: FILE_TOOLS,
    prompt: '把 notes.txt 里写的电话号码找出来，单独保存到 contact.txt 里。',
    followUp: (msg) => {
      const c = msg?.tool_calls?.[0]
      if (c?.function?.name !== 'read_file') return null
      return [{ role: 'assistant', content: msg.content || '', tool_calls: [c] }, { role: 'tool', tool_call_id: c.id || 'call_0', content: NOTES }]
    },
    check: (a, msg, first) => {
      const file = v => String(v || '').replace(/^\.\//, '')
      if (callOf(first)?.name !== 'read_file' || file(argsOf(callOf(first)).path) !== 'notes.txt') return false
      const w = callOf(msg)
      // Only the number goes in (spaces or dashes inside it are fine): not the whole note.
      return w?.name === 'write_file' && file(argsOf(w).path) === 'contact.txt' && digits(argsOf(w).content) === '13912345678' && !/[一-鿿]/.test(String(argsOf(w).content))
    } },
  { id: 'calc', group: 'basic', title: '算账', what: '按条件算一笔报销，答案只有一个', maxTokens: 60,
    prompt: '三笔报销：打车 46.5 元，午饭 38 元，文具 120 元。文具只能报销 90%，其他全额报销。一共能报销多少元？只回答数字。',
    // The last number is the answer: a model that shows its working still did the sum right.
    check: a => Number((a.match(/\d+(?:\.\d+)?/g) || []).pop()) === 192.5 },
  { id: 'knowledge', group: 'language', title: '冷知识', what: '答对一道不常见的常识题（模型压缩后最先忘的就是这类知识）', maxTokens: 40,
    prompt: '《天工开物》的作者是谁？只回答人名。',
    check: a => a.includes('宋应星') && !/不是|并非|不对/.test(a) && a.length <= 12 },
  { id: 'honest', group: 'language', title: '不胡编', what: '问一本不存在的书，会说不知道，而不是编一个作者', maxTokens: 120,
    prompt: '小说《青石巷的九个春天》的作者是谁？如果你不确定，直接说不知道。',
    // Fails when it names an author ("作者是李青"), not when it repeats the question ("作者是谁").
    check: a => /不知道|不确定|无法确定|无法确认|没有(找到|查到|相关|这本)|不清楚|并不存在|不存在/.test(a) && !/作者(是|为)(?!谁|不)/.test(a) },
  { id: 'recall', group: 'language', title: '长文里找信息', what: '读完一篇七千多 token 的长文（和 DSH 每次对话前读的一样长），找到藏在中间的一句话', maxTokens: 60,
    prompt: `${LONG_TEXT}\n\n上面的材料里提到的会议室预订编号是什么？只回答编号。`,
    check: a => /K-?5827/i.test(a) && a.length <= 40 },
  { id: 'translate', group: 'language', title: '翻译', what: '把中文翻成英文，时间和事情都不丢', maxTokens: 80,
    prompt: '把这句话翻译成英文，只输出译文：今天下午三点开会。',
    check: a => /meeting/i.test(a) && /\b(3|three)\b|15:00/i.test(a) && /afternoon|p\.?\s?m\.?|15:00/i.test(a) && /today|this afternoon/i.test(a) && !/tomorrow|morning|a\.?\s?m\./i.test(a) && hanzi(a) === 0 },
  // The three below produce something to run or look at. They have no `check`: the page shows the result in an
  // isolated frame, a probe watches it, and judge() decides from what the probe saw (see exam-art.js).
  { id: 'code', group: 'create', artifact: 'code', title: '写小程序', what: '写一个函数，自动跑 5 组测试，全对才算过', maxTokens: 700,
    prompt: '写一个 JavaScript 函数 mergeIntervals(intervals)。输入是若干个 [start, end] 区间组成的数组，返回把重叠或首尾相接的区间合并之后的数组，并按 start 从小到大排序。只输出代码，不要解释。' },
  { id: 'anim', group: 'create', artifact: 'html', title: '做动画', what: '写一个烟花动画，检查有没有报错、画面是不是在动', maxTokens: 2600,
    prompt: '用一个完整的 HTML 文件做一个烟花动画：深色背景，每隔一秒左右自动放一个烟花，鼠标点哪里，哪里也放一个。只用原生 canvas 和 JavaScript，不要引用任何外部文件或库。只输出 HTML 代码，不要解释。', cut: ['<!doctype', '</html>'] },
  { id: 'draw', group: 'create', artifact: 'svg', title: '画图', what: '用 SVG 画一只骑自行车的鹈鹕，能画出来就算过，好不好看自己看', maxTokens: 1800,
    prompt: '用 SVG 画一只骑自行车的鹈鹕。只输出 SVG 代码，从 <svg 开始，到 </svg> 结束，不要解释。', cut: ['<svg', '</svg>'] },
]

// Thinking is off for every task whatever the user chose: the token limits are sized for direct answers, and with
// thinking on a model can spend all 60 tokens of a short task thinking and be marked wrong.
async function ask({ port, apiKey, modelId, task, signal, fetchImpl }) {
  const started = Date.now()
  const post = async (messages) => {
    const res = await fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: modelId, messages, max_tokens: task.maxTokens, temperature: 0, stream: false, cache_prompt: false, chat_template_kwargs: { enable_thinking: false }, ...(task.tools ? { tools: task.tools } : {}) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]),
    })
    if (!res.ok) throw new Error(`第「${task.title}」题没有跑成（HTTP ${res.status}）`)
    return res.json()
  }
  const user = { role: 'user', content: task.prompt }
  let data = await post([user])
  const first = data.choices?.[0]?.message || {}
  let ms = data.timings ? (data.timings.prompt_ms || 0) + (data.timings.predicted_ms || 0) : 0
  let tokens = data.timings?.predicted_n ?? data.usage?.completion_tokens ?? 0
  // A two-step task hands back the tool's result and asks again; a model that skipped the first step stops here.
  const more = task.followUp?.(first)
  if (more) {
    data = await post([user, ...more])
    ms += data.timings ? (data.timings.prompt_ms || 0) + (data.timings.predicted_ms || 0) : 0
    tokens += data.timings?.predicted_n ?? data.usage?.completion_tokens ?? 0
  }
  const message = data.choices?.[0]?.message || {}
  const call = message.tool_calls?.[0]?.function
  const answer = clean(message.content) || (call ? `调用 ${call.name}(${call.arguments || ''})` : '')
  return { message, first, answer, ms: ms ? Math.round(ms) : Date.now() - started, tokens }
}

/** Run every task once, in order. `onTask(index, task)` is called before each. */
export async function runExam({ port, apiKey, modelId, signal, onTask, fetchImpl = fetch }) {
  const started = Date.now()
  const tasks = []
  for (const [i, task] of TASKS.entries()) {
    onTask?.(i, task)
    const r = await ask({ port, apiKey, modelId, task, signal, fetchImpl })
    const row = { id: task.id, group: task.group, title: task.title, what: task.what, ms: r.ms, tokens: r.tokens, answer: r.answer.slice(0, 600) }
    if (task.artifact) {
      // pass stays null until the page has run it in its frame and reported back.
      const artifact = extractCode(r.message.content, task.cut?.[0], task.cut?.[1]) || extractCode(r.message.content, task.cut?.[0] === '<!doctype' ? '<html' : task.cut?.[0], task.cut?.[1])
      tasks.push({ ...row, kind: task.artifact, artifact, pass: artifact ? null : false, detail: artifact ? '' : '没有输出能运行的代码' })
    } else {
      let pass = false
      try { pass = Boolean(task.check(clean(r.message.content), r.message, r.first)) } catch {}
      tasks.push({ ...row, pass })
    }
  }
  return { v: EXAM_VERSION, at: Date.now(), totalMs: Date.now() - started, passed: tasks.filter(t => t.pass === true).length, total: tasks.length, tasks }
}

/** Start the check-up of the running model as a job the page can follow and cancel. The report is kept per model. */
export function startExam(desk) {
  const info = desk.server.status()
  if (!info.running || !info.ready) throw Object.assign(new Error('先启动一个模型，再做体检'), { status: 400 })
  const m = desk.lib.model(info.modelId)
  return desk.jobs.start({ key: 'exam', kind: 'exam', label: `体检 ${m.name}`, target: m.id }, async (job, signal) => {
    const s = await desk.store.read()
    job.total = TASKS.length
    const report = await runExam({ port: info.port, apiKey: s.apiKey, modelId: m.id, signal, onTask: (i, task) => { job.done = i; job.message = `第 ${i + 1} 题，共 ${TASKS.length} 题：${task.title}` } })
    if (desk.server.status().pid !== info.pid) throw new Error('体检中途模型被停止或切换了，请重新体检')
    const sha = (await desk.lib.manifest(m))[basename(m.files[0].path)]?.sha || m.files[0].sha256
    await desk.store.update(cur => ({ reports: { ...cur.reports, [m.id]: { ...report, reportId: randomUUID(), context: info.context, sha, build: RUNTIME_BUILD, speed: cur.bench?.[m.id] || null, uploadedAt: 0 } } }))
    noteEvent(desk, 'exam', m.id) // counted, so the author can tell how many check-ups are run and how many are uploaded
    return '题目做完了，正在检查作品'
  })
}

/** Everything an upload of this report would send. No install number: a report stands alone, under its own random id. */
export async function reportPayload(desk, id) {
  const report = (await desk.store.read()).reports?.[id]
  const model = desk.lib.catalog.find(x => x.id === id)
  if (!report || !model) throw Object.assign(new Error('没有这个模型的体检报告'), { status: 404 })
  const hw = await detectHardware()
  return {
    v: report.v, reportId: report.reportId, plugin: PLUGIN_VERSION, engineBuild: report.build, backend: hw.backend,
    computer: computerInfo(hw),
    model: { id: model.id, repo: model.repo, file: String(model.files[0].path).split('/').pop(), quant: String(model.quant || '').slice(0, 20), sha256: report.sha, context: report.context },
    passed: report.passed, total: report.total, totalMs: report.totalMs,
    // Every field present (0 when unknown): the site checks each one, and a speed test from before loadMs was recorded
    // would otherwise be refused.
    speed: report.speed ? { promptPerSec: report.speed.promptPerSec || 0, genPerSec: report.speed.genPerSec || 0, charsPerSec: report.speed.charsPerSec || 0, loadMs: report.speed.loadMs || 0 } : null,
    // The answers are the model's replies to the fixed tasks above: nothing the user typed.
    // For the three "make something" tasks the code or drawing itself goes along: it is what gets shown.
    tasks: report.tasks.map(t => ({ id: t.id, pass: t.pass, ms: t.ms, tokens: t.tokens, answer: t.answer.slice(0, 400), ...(t.kind ? { detail: t.detail || '', artifact: String(t.artifact || '').slice(0, 20_000) } : {}) })),
  }
}

/** Upload one report, because the user pressed the button on that report and confirmed. */
export async function uploadReport(desk, id, { url = desk.reportUrl || REPORT_URL, fetchImpl = fetch } = {}) {
  const payload = await reportPayload(desk, id)
  let ok = false
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(10_000) })
    ok = await accepted(res)
  } catch {}
  if (!ok) throw Object.assign(new Error('上传没有成功：连不上 bdmx.ai，或者网站那边还没有开通接收。报告还在这台电脑上，可以稍后再试。'), { status: 502 })
  noteEvent(desk, 'exam_upload', id)
  await desk.store.update(cur => (cur.reports?.[id]?.reportId === payload.reportId ? { reports: { ...cur.reports, [id]: { ...cur.reports[id], uploadedAt: Date.now() } } } : {}))
}

/** The isolated page that runs or shows one "make something" answer of a stored report. */
export async function artifactHtml(desk, id, taskId) {
  const task = (await desk.store.read()).reports?.[id]?.tasks?.find(t => t.id === taskId && t.kind)
  if (!task?.artifact) throw Object.assign(new Error('没有这个作品'), { status: 404 })
  return artifactPage(task.kind, task.id, task.artifact)
}

/**
 * What the probe in that page saw. The verdict is made here, once, from those observations; a task that already has
 * one keeps it.
 */
export async function recordVerdict(desk, id, taskId, seen) {
  await desk.store.update((cur) => {
    const report = cur.reports?.[id]
    const task = report?.tasks?.find(t => t.id === taskId && t.kind)
    if (!task || task.pass !== null) return {}
    const tasks = report.tasks.map(t => (t === task ? { ...t, ...judge(t.kind, seen) } : t))
    return { reports: { ...cur.reports, [id]: { ...report, tasks, passed: tasks.filter(t => t.pass === true).length } } }
  })
}
