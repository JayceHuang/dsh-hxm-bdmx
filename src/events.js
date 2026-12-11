// Anonymous counts of five moments: a model finished downloading, a model started, a start failed, a check-up was
// done, a check-up report was uploaded. They tell the
// author where people get stuck (how many of those who open the plugin ever get a model running, and why not).
// Sent to bdmx.ai with the same fields as the update check (plugin version, system, graphics backend, the random
// number that changes every month) plus the kind of graphics card, the model's id in our list and, for a failure,
// one word for its kind. Never the error text, a path, a conversation or an account. Off when "检查更新" is off.
import { failureKind } from './bench.js'
import { hasCard } from './fit.js'
import { detectHardware } from './hardware.js'
import { CURRENT, monthlyId } from './update.js'

export const EVENT_URL = 'https://bdmx.ai/api/local-model/event'
const TIMEOUT_MS = 5000

/** What one event sends, and nothing else. */
export async function eventFields(desk, ev, modelId, kind = '', now = Date.now()) {
  const hw = await detectHardware()
  return {
    id: await monthlyId(desk, now), v: CURRENT, os: process.platform, arch: process.arch, backend: hw.backend || '',
    // 'card' is an AMD or Intel card with memory of its own; 'other' one we run on the CPU.
    gpu: hw.gpu.kind === 'other' && hasCard(hw) ? 'card' : hw.gpu.kind,
    ev, model: String(modelId).slice(0, 80), kind: ev === 'start_failed' ? kind || failureKind('') : '',
  }
}

/** Send one count. Never throws and never holds anything up; whether it arrived does not matter to the plugin. */
export async function noteEvent(desk, ev, modelId, kind = '', { url = EVENT_URL, fetchImpl = fetch, now = Date.now() } = {}) {
  try {
    if (!desk.events || desk.closing || (await desk.store.read()).checkUpdates === false) return false
    const fields = await eventFields(desk, ev, modelId, kind, now)
    // Reading the hardware can take seconds on Windows: the switch may have gone off meanwhile.
    if (desk.closing || (await desk.store.read()).checkUpdates === false) return false
    const res = await fetchImpl(`${url}?${new URLSearchParams(fields)}`, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' })
    return res.ok
  } catch {
    return false
  }
}

/** A start that failed: only the kind of failure is sent, never the error text. */
export const noteStartFailure = (desk, modelId, err) => noteEvent(desk, 'start_failed', modelId, failureKind(err?.message))
