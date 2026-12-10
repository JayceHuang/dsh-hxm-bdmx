// One-click check-up: a few small tasks with answers a program can check, run against the model that is running.
// The result is a report kept on this computer. It leaves only when the user presses "upload" on that report and
// confirms, and what is sent is shown first. Each task runs once: this is a quick check, not a benchmark.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { accepted, computerInfo } from './bench.js'
import { artifactPage, extractCode, judge } from './exam-art.js'
import { detectHardware } from './hardware.js'
import { PLUGIN_DIR } from './paths.js'
import { RUNTIME_BUILD } from './runtime.js'

export const EXAM_VERSION = 2
export const REPORT_URL = 'https://bdmx.ai/api/local-model/report'
const PLUGIN_VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version

/** Text a model wrote, without a thinking block and code fences, for checking. */
export const clean = text => String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').trim()
const hanzi = text => (text.match(/[一-鿿]/g) || []).length

const FILLER = '本地模型指的是把人工智能模型的文件下载到自己的电脑上，由这台电脑自己完成全部计算。它不需要把你输入的内容发送到任何服务器，所以断开网络也能使用。运行这样的模型主要看内存：模型文件有多大，大致就要占用多少内存。'
const LONG_TEXT = Array.from({ length: 14 }, (_, i) => `（${i + 1}）${FILLER}${i === 8 ? '另外，下周三的会议室预订编号是 K-5827。' : ''}`).join('\n')

const WEATHER_TOOL = { type: 'function', function: { name: 'get_weather', description: '查询某个城市某一天的天气', parameters: { type: 'object', properties: { city: { type: 'string', description: '城市名' }, date: { type: 'string', description: '日期，例如 明天' } }, required: ['city'] } } }

/**
 * The tasks. `check(answer, message)` decides pass or fail from the model's reply alone; `what` says in plain words
 * what passing shows. Changing a task or a check means a new EXAM_VERSION: old and new reports must not be mixed.
 */
export const TASKS = [
  { id: 'follow', group: 'basic', title: '听指令', what: '只回答要的内容，不多说', maxTokens: 60,
    prompt: '只输出下面三个人的苹果总数，不要输出别的任何内容：小明有 17 个苹果，小红有 26 个，小刚有 9 个。',
    check: a => /52/.test(a) && a.length <= 12 },
  { id: 'extract', group: 'basic', title: '整理信息', what: '从一段话里提取信息，按要求的格式输出', maxTokens: 160,
    prompt: '把下面这段话里的订单号、收货人、金额提取成 JSON，键名用 order_id、name、amount，amount 用数字。只输出 JSON。\n\n订单号 A-20931，收货人王芳，电话 13800002468，地址杭州市西湖区文三路 90 号，金额 268.5 元。',
    check: (a) => { try { const o = JSON.parse(a.slice(a.indexOf('{'), a.lastIndexOf('}') + 1)); return o.order_id === 'A-20931' && o.name === '王芳' && Number(o.amount) === 268.5 } catch { return false } } },
  { id: 'tool', group: 'basic', title: '调用工具', what: '知道什么时候该用工具，并填对参数（DSH 里读文件、写文件都靠这个）', maxTokens: 160, tools: [WEATHER_TOOL],
    prompt: '明天上海会下雨吗？',
    check: (a, msg) => { const c = msg?.tool_calls?.[0]?.function; if (c?.name !== 'get_weather') return false; try { return String(JSON.parse(c.arguments || '{}').city || '').includes('上海') } catch { return false } } },
  { id: 'write', group: 'language', title: '按要求写作', what: '按规定的字数写一段通顺的话', maxTokens: 400,
    prompt: '用 80 到 120 个字介绍一下什么是本地模型，只写一段，不要标题。',
    check: a => hanzi(a) >= 60 && hanzi(a) <= 160 && a.includes('本地') },
  { id: 'recall', group: 'language', title: '长文里找信息', what: '读完一篇两千多字的材料，找到藏在中间的一句话', maxTokens: 60,
    prompt: `${LONG_TEXT}\n\n上面的材料里提到的会议室预订编号是什么？只回答编号。`,
    check: a => /K-?5827/i.test(a) && a.length <= 40 },
  { id: 'logic', group: 'basic', title: '简单推理', what: '理清几句话之间的关系', maxTokens: 60,
    prompt: '甲比乙高，乙比丙高，丙比丁高。四个人里谁第二矮？只回答一个字。',
    check: a => a.includes('丙') && !/[甲乙丁]/.test(a) && a.length <= 6 },
  { id: 'translate', group: 'language', title: '翻译', what: '把中文翻成英文，时间和事情都不丢', maxTokens: 80,
    prompt: '把这句话翻译成英文，只输出译文：今天下午三点开会。',
    check: a => /meeting/i.test(a) && /(3|three)/i.test(a) && hanzi(a) === 0 },
  // The three below produce something to run or look at. They have no `check`: the page shows the result in an
  // isolated frame, a probe watches it, and judge() decides from what the probe saw (see exam-art.js).
  { id: 'code', group: 'create', artifact: 'code', title: '写小程序', what: '写一个函数，自动跑 5 组测试，全对才算过', maxTokens: 700,
    prompt: '写一个 JavaScript 函数 mergeIntervals(intervals)。输入是若干个 [start, end] 区间组成的数组，返回把重叠或首尾相接的区间合并之后的数组，并按 start 从小到大排序。只输出代码，不要解释。' },
  { id: 'anim', group: 'create', artifact: 'html', title: '做动画', what: '写一个烟花动画，检查有没有报错、画面是不是在动', maxTokens: 2600,
    prompt: '用一个完整的 HTML 文件做一个烟花动画：深色背景，每隔一秒左右自动放一个烟花，鼠标点哪里，哪里也放一个。只用原生 canvas 和 JavaScript，不要引用任何外部文件或库。只输出 HTML 代码，不要解释。', cut: ['<!doctype', '</html>'] },
  { id: 'draw', group: 'create', artifact: 'svg', title: '画图', what: '用 SVG 画一只骑自行车的鹈鹕，能画出来就算过，好不好看自己看', maxTokens: 1800,
    prompt: '用 SVG 画一只骑自行车的鹈鹕。只输出 SVG 代码，从 <svg 开始，到 </svg> 结束，不要解释。', cut: ['<svg', '</svg>'] },
]

async function ask({ port, apiKey, modelId, task, signal, fetchImpl }) {
  const started = Date.now()
  const res = await fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: task.prompt }], max_tokens: task.maxTokens, temperature: 0, stream: false, cache_prompt: false, ...(task.tools ? { tools: task.tools } : {}) }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]),
  })
  if (!res.ok) throw new Error(`第「${task.title}」题没有跑成（HTTP ${res.status}）`)
  const data = await res.json()
  const message = data.choices?.[0]?.message || {}
  const call = message.tool_calls?.[0]?.function
  const answer = clean(message.content) || (call ? `调用 ${call.name}(${call.arguments || ''})` : '')
  return { message, answer, ms: data.timings ? Math.round((data.timings.prompt_ms || 0) + (data.timings.predicted_ms || 0)) : Date.now() - started, tokens: data.timings?.predicted_n ?? data.usage?.completion_tokens ?? 0 }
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
      try { pass = Boolean(task.check(clean(r.message.content), r.message)) } catch {}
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
    return '题目做完了，正在检查作品'
  })
}

/** Everything an upload of this report would send. No install number: a report stands alone, under its own random id. */
export async function reportPayload(desk, id) {
  const report = (await desk.store.read()).reports?.[id]
  const model = desk.lib.catalog.find(x => x.id === id)
  if (!report || !model) throw Object.assign(new Error('没有这个模型的体检报告'), { status: 404 })
  return {
    v: report.v, reportId: report.reportId, plugin: PLUGIN_VERSION, engineBuild: report.build,
    computer: computerInfo(await detectHardware()),
    model: { id: model.id, quant: String(model.quant || '').slice(0, 20), sha256: report.sha, context: report.context },
    passed: report.passed, total: report.total, totalMs: report.totalMs,
    speed: report.speed ? { promptPerSec: report.speed.promptPerSec, genPerSec: report.speed.genPerSec, charsPerSec: report.speed.charsPerSec, loadMs: report.speed.loadMs } : null,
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
