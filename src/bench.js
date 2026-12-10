// Measure how fast this computer runs a model, with one fixed task so numbers from different computers compare.
// The result is shown to the user. Only when they switch sharing on is it also sent, anonymously, to bdmx.ai:
// the payload below is the whole of it, and the page shows it before anything is sent.
import { randomUUID } from 'node:crypto'

export const SHARE_URL = 'https://bdmx.ai/api/local-model/bench'
export const BENCH_VERSION = 1

/** The same text on every computer: about 1,000 tokens to read, then 200 tokens to write. */
const PARAGRAPH = '本地模型指的是把人工智能模型的文件下载到自己的电脑上，由这台电脑自己完成全部计算。它不需要把你输入的内容发送到任何服务器，所以断开网络也能使用，对话内容也只留在本机。运行这样的模型主要看内存：模型文件有多大，大致就要占用多少内存，另外还要留出一部分给正在进行的对话。内存不够时，模型要么无法启动，要么运行得很慢。'
// The answer asked for is longer than MAX_TOKENS on purpose: every model then writes the same number of tokens, and a
// model that would have stopped after two sentences does not get timed over a fraction of a second.
export const BENCH_PROMPT = `${Array.from({ length: 12 }, (_, i) => `（${i + 1}）${PARAGRAPH}`).join('\n')}\n\n请把上面的内容改写成一篇 600 字左右的科普短文，直接写正文。`
const MAX_TOKENS = 200

const round1 = n => Math.round(n * 10) / 10

/**
 * Run the fixed task against the local server.
 * @returns {Promise<{promptTokens:number, promptPerSec:number, genTokens:number, genPerSec:number, charsPerSec:number}>}
 */
export async function runBench({ port, apiKey, modelId, signal, fetchImpl = fetch }) {
  const started = Date.now()
  const res = await fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    // cache_prompt off: a second run must read the text again, not reuse the first run's work.
    body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: BENCH_PROMPT }], max_tokens: MAX_TOKENS, temperature: 0, stream: false, cache_prompt: false }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) : AbortSignal.timeout(10 * 60_000),
  })
  if (!res.ok) throw new Error(`测速没有成功（HTTP ${res.status}）`)
  const data = await res.json()
  const text = String(data.choices?.[0]?.message?.content || '')
  const t = data.timings || {}
  const promptTokens = t.prompt_n ?? data.usage?.prompt_tokens ?? 0
  const genTokens = t.predicted_n ?? data.usage?.completion_tokens ?? 0
  // llama-server reports its own timings; without them only the total wall time is known.
  const genMs = t.predicted_ms ?? (Date.now() - started)
  if (!genTokens || !genMs) throw new Error('测速没有拿到结果')
  return {
    promptTokens,
    promptPerSec: t.prompt_ms ? round1(promptTokens / (t.prompt_ms / 1000)) : 0,
    genTokens,
    genPerSec: round1(genTokens / (genMs / 1000)),
    charsPerSec: round1(text.length / (genMs / 1000)),
  }
}

/** Why a start failed, as one of a few words: the error text itself may hold paths, so it is never shared. */
export function failureKind(message) {
  const m = String(message || '')
  if (m.includes('内存不够')) return 'out_of_memory'
  if (m.includes('VC++')) return 'missing_runtime'
  if (m.includes('端口')) return 'port'
  if (m.includes('超过 10 分钟')) return 'load_timeout'
  if (m.includes('意外关掉') || m.includes('退出了')) return 'crashed'
  return 'other'
}

/**
 * Everything that would be sent for one model, and nothing else. No conversation, file name, path, user name or
 * account goes in; installId is a random number made when sharing is switched on.
 */
const FAILURE_KINDS = ['out_of_memory', 'missing_runtime', 'port', 'load_timeout', 'crashed', 'other']
/** Names come from system commands: keep them short and printable, whatever the system returned. */
const label = (v, max = 80) => String(v ?? '').replace(/[^\P{C}]/gu, ' ').trim().slice(0, max)
const num = v => (Number.isFinite(v) && v >= 0 ? v : 0)

/** The computer, as it is shared: chip and graphics names, sizes in whole GB. Nothing that names its owner. */
export function computerInfo(hw) {
  return {
    os: label(hw.os, 20), arch: label(hw.arch, 20), cpu: label(hw.cpu),
    ramGB: Math.round(num(hw.ramBytes) / 1024 ** 3),
    gpuKind: label(hw.gpu.kind, 20), gpu: label(hw.gpu.name),
    vramGB: Math.round(num(hw.gpu.vramBytes) / 1024 ** 3),
  }
}

export function sharePayload({ installId, pluginVersion, hw, model, sha, fit, build, bench, failure }) {
  return {
    v: BENCH_VERSION,
    installId: label(installId, 40),
    plugin: label(pluginVersion, 20),
    engineBuild: num(build),
    computer: computerInfo(hw),
    // sha256: the weights that were actually measured, recorded at measuring time.
    model: { id: label(model.id, 64), quant: label(model.quant, 20), sha256: /^[0-9a-f]{64}$/.test(sha || '') ? sha : model.files[0].sha256, context: num(fit.context), fit: label(fit.level, 10) },
    result: bench
      ? { ok: true, loadMs: num(bench.loadMs), promptTokens: num(bench.promptTokens), promptPerSec: num(bench.promptPerSec), genTokens: num(bench.genTokens), genPerSec: num(bench.genPerSec), charsPerSec: num(bench.charsPerSec) }
      : { ok: false, failure: FAILURE_KINDS.includes(failure.kind) ? failure.kind : 'other' },
  }
}

export const newInstallId = () => randomUUID()

/**
 * Whether the receiving server really took what was sent. A 200 is not enough: a site answers 200 with its home
 * page for an address it does not serve (bdmx.ai did, before the endpoint existed), and counting that as received
 * would mark results as shared that were never stored. The server has to answer with JSON { "ok": true }.
 */
export async function accepted(res) {
  if (!res.ok || !String(res.headers?.get?.('content-type') || '').includes('json')) return false
  try { return (await res.json())?.ok === true } catch { return false }
}

/**
 * Send one payload. Returns whether the server took it; never throws. The address is fixed (tests pass their own):
 * no environment variable can point it elsewhere, and a redirect is refused instead of followed.
 */
export async function share(payload, { url = SHARE_URL, signal, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(url || SHARE_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    })
    return await accepted(res)
  } catch {
    return false
  }
}
