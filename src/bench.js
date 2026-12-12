// Measure how fast this computer runs a model, with one fixed task so numbers from different computers compare.
// The result is shown to the user and, unless they switched sharing off, sent anonymously to bdmx.ai: the payload
// below is the whole of it, and Settings shows it as it is.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { hasCard } from './fit.js'

export const SHARE_URL = 'https://bdmx.ai/api/local-model/bench'
// 3: adds what the NVIDIA card drew while writing (gpuPowerW) and its temperature (gpuTempC).
export const BENCH_VERSION = 3

// The same texts on every computer, taken from the author's own articles (catalog/bench-*.txt, frozen with the version).
// Real prose, not one paragraph repeated: a repeated text makes some models read 4 to 6 times faster than real text.
const text = name => readFileSync(new URL(`../catalog/${name}`, import.meta.url), 'utf8').trim()
/** About 900 tokens to read, then 200 to write. */
export const BENCH_PROMPT = `${text('bench-short.txt')}\n\n请把上面的内容改写成一篇 600 字左右的科普短文，直接写正文。`
/** About 7,300 tokens: DSH sends a prompt this long before every conversation, so this is the wait people feel. */
export const LONG_PROMPT = `${text('bench-long.txt')}\n\n用三句话概括上面的内容。`
// The answer asked for is longer than MAX_TOKENS on purpose: every model then writes the same number of tokens, and a
// model that would have stopped after two sentences does not get timed over a fraction of a second.
const MAX_TOKENS = 200
/** Skip the long read when the short one says it would take longer than this (a slow CPU-only computer). */
const LONG_LIMIT_SEC = 180

const round1 = n => Math.round(n * 10) / 10

/**
 * Run the fixed task against the local server.
 * @returns {Promise<{promptTokens:number, promptPerSec:number, genTokens:number, genPerSec:number, charsPerSec:number}>}
 */
async function ask({ port, apiKey, modelId, signal, fetchImpl }, content, maxTokens) {
  const started = Date.now()
  const res = await fetchImpl(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    // cache_prompt off: a second run must read the text again, not reuse the first run's work. Thinking off whatever
    // the user chose, so every computer writes the same kind of answer.
    body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content }], max_tokens: maxTokens, temperature: 0, stream: false, cache_prompt: false, chat_template_kwargs: { enable_thinking: false } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) : AbortSignal.timeout(10 * 60_000),
  })
  if (!res.ok) throw new Error(`测速没有成功（HTTP ${res.status}）`)
  const data = await res.json()
  return { data, wallMs: Date.now() - started }
}

/**
 * Run the fixed tasks against the local server: a short text to rewrite, then (when it will not take minutes) a long
 * text to summarise, which times the wait before the first word.
 * @returns {Promise<{promptTokens:number, promptPerSec:number, genTokens:number, genPerSec:number, charsPerSec:number, longPromptTokens:number, longPromptPerSec:number, longFirstTokenMs:number}>}
 */
export async function runBench({ port, apiKey, modelId, signal, fetchImpl = fetch }) {
  const opts = { port, apiKey, modelId, signal, fetchImpl }
  const { data, wallMs } = await ask(opts, BENCH_PROMPT, MAX_TOKENS)
  const text = String(data.choices?.[0]?.message?.content || '')
  const t = data.timings || {}
  const promptTokens = t.prompt_n ?? data.usage?.prompt_tokens ?? 0
  const genTokens = t.predicted_n ?? data.usage?.completion_tokens ?? 0
  // llama-server reports its own timings; without them only the total wall time is known.
  const genMs = t.predicted_ms ?? wallMs
  if (!genTokens || !genMs) throw new Error('测速没有拿到结果')
  const promptPerSec = t.prompt_ms ? round1(promptTokens / (t.prompt_ms / 1000)) : 0
  const out = {
    promptTokens, promptPerSec, genTokens,
    genPerSec: round1(genTokens / (genMs / 1000)),
    charsPerSec: round1(text.length / (genMs / 1000)),
    longPromptTokens: 0, longPromptPerSec: 0, longFirstTokenMs: 0,
  }
  // About 7,300 tokens at the short run's reading speed; long texts read slower still, so this errs on skipping.
  if (promptPerSec > 0 && 7300 / promptPerSec <= LONG_LIMIT_SEC) {
    try {
      const long = await ask(opts, LONG_PROMPT, 8)
      const lt = long.data.timings || {}
      if (lt.prompt_n && lt.prompt_ms) {
        out.longPromptTokens = lt.prompt_n
        out.longPromptPerSec = round1(lt.prompt_n / (lt.prompt_ms / 1000))
        out.longFirstTokenMs = Math.round(lt.prompt_ms)
      }
    } catch (err) {
      // Stopped or switched: give up the whole run. Anything else (a context too short, say): keep the short result.
      if (signal?.aborted) throw err
    }
  }
  return out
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
 * account goes in; installId is a random number made with the first result sent, forgotten when sharing goes off.
 */
const FAILURE_KINDS = ['out_of_memory', 'missing_runtime', 'port', 'load_timeout', 'crashed', 'other']
/** Names come from system commands: keep them short and printable, whatever the system returned. */
const label = (v, max = 80) => String(v ?? '').replace(/[^\P{C}]/gu, ' ').trim().slice(0, max)
const num = v => (Number.isFinite(v) && v >= 0 ? v : 0)

/** The computer, as it is shared: chip and graphics names, sizes in whole GB. Nothing that names its owner. */
export function computerInfo(hw, battery = null) {
  return {
    os: label(hw.os, 20), arch: label(hw.arch, 20), cpu: label(hw.cpu),
    ramGB: Math.round(num(hw.ramBytes) / 1024 ** 3),
    // Windows: memory generation, speed and module count. What spills off the card runs at the speed of system memory.
    ramType: label(hw.ram?.type, 10), ramMHz: Math.round(num(hw.ram?.mhz)), ramSticks: Math.round(num(hw.ram?.sticks)),
    gpuKind: label(hw.gpu.kind, 20), gpu: label(hw.gpu.name),
    vramGB: Math.round(num(hw.gpu.vramBytes) / 1024 ** 3),
    // Apple: the same chip name comes with different GPU core counts and memory bandwidth.
    gpuCores: Math.round(num(hw.gpu.cores)),
    // A laptop on battery runs slower; without this its numbers look like a weaker computer.
    onBattery: typeof battery === 'boolean' ? battery : null,
  }
}

/** Where the model ran: all on the graphics side, partly spilled into system memory (much slower), or CPU only. */
export function offloadOf(hw, fit) {
  if (hw.gpu.kind === 'apple') return 'full'
  if (!hasCard(hw)) return 'cpu'
  return fit.level === 'slow' || fit.split ? 'partial' : 'full'
}

export function sharePayload({ installId, pluginVersion, hw, battery, model, sha, fit, build, bench, failure }) {
  return {
    // A result measured before an update is sent as what it is: it has no power reading, and must not count as one that has.
    v: bench?.v >= 2 && bench.v < BENCH_VERSION ? bench.v : BENCH_VERSION,
    installId: label(installId, 40),
    plugin: label(pluginVersion, 20),
    engineBuild: num(build),
    backend: label(hw.backend, 10),
    computer: computerInfo(hw, battery),
    // sha256: the weights that were actually measured, recorded at measuring time. repo and file let the website match
    // the model to its own list.
    model: {
      id: label(model.id, 64), repo: label(model.repo, 100), file: label(String(model.files[0].path).split('/').pop(), 120),
      quant: label(model.quant, 20), sha256: /^[0-9a-f]{64}$/.test(sha || '') ? sha : model.files[0].sha256,
      context: num(fit.context), fit: label(fit.level, 10), offload: offloadOf(hw, fit),
    },
    result: bench
      ? {
          ok: true, loadMs: num(bench.loadMs), promptTokens: num(bench.promptTokens), promptPerSec: num(bench.promptPerSec), genTokens: num(bench.genTokens), genPerSec: num(bench.genPerSec), charsPerSec: num(bench.charsPerSec),
          longPromptTokens: num(bench.longPromptTokens), longPromptPerSec: num(bench.longPromptPerSec), longFirstTokenMs: num(bench.longFirstTokenMs),
          rssMB: num(bench.rssMB), vramUsedMB: num(bench.vramUsedMB),
          gpuPowerW: num(bench.gpuPowerW), gpuTempC: num(bench.gpuTempC),
        }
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
