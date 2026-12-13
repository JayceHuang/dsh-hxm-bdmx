// Idle rest: llama-server unloads the model after a while without a request (--sleep-idle-seconds) and loads it
// again on the next one, while the process and our entry in DSH stay. Measured 2026-12-13 on b12973: a 5070 Ti went
// from 15.7 GB of video memory to the desktop's own 1.3 GB (Qwen4 35B, woke in 5.3 s), a MacBook from 2.3 GB to
// 0.1 GB (Qwen3.5 4B, woke in 0.9 s). DSH waits for the answer: a reply held back 3 minutes still arrived.

/** Minutes without a request before the model rests, as offered in Settings. 0: never. */
export const IDLE_CHOICES = [0, 10, 15, 30, 60, 120]

/** What Settings may save, or null for anything else. */
export function cleanIdle(v) {
  return IDLE_CHOICES.includes(v) ? v : null
}

/** The llama-server arguments for a stored value; a hand-edited or damaged one means no rest. */
export function idleArgs(minutes) {
  return Number.isFinite(minutes) && minutes > 0 ? ['--sleep-idle-seconds', String(Math.round(minutes * 60))] : []
}

/**
 * What a log line says about resting: 'resting' (unloaded), 'waking' (a request came, the model is being read back
 * in), 'awake' (loaded again), or null. As b12973 writes them on a MacBook and a Windows 5070 Ti, 2026-12-13:
 *   "0.30.758.672 I srv  handle_sleep: server is entering sleeping state"
 *   "1.45.566.487 I srv  handle_sleep: server is exiting sleeping state"   (written before the reload starts)
 *   "1.46.126.209 I srv    load_model: initializing, n_slots = 1, ..."      (the reload is done)
 * A request being worked on ("launch_slot_") also means awake, in case a later build words the load line differently.
 */
export function restIn(line) {
  const m = /handle_sleep: server is (entering|exiting) sleeping state/.exec(line)
  if (m) return m[1] === 'entering' ? 'resting' : 'waking'
  return /load_model: initializing|launch_slot_/.test(line) ? 'awake' : null
}

/**
 * Load a resting model again ahead of the next message. Any request for text does it; this one asks for a single
 * token. Not awaited by the page: the server's own log line tells when it is awake.
 */
export async function wake(desk, { fetchImpl = fetch } = {}) {
  const s = desk.server.status()
  if (!s.running || !s.ready || s.rest !== 'resting') return { ok: true, waking: false }
  const { apiKey } = await desk.store.read()
  fetchImpl(`http://127.0.0.1:${s.port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: s.modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false, cache_prompt: false }),
    signal: AbortSignal.timeout(10 * 60_000),
  }).then(r => r.arrayBuffer()).catch(() => {})
  return { ok: true, waking: true }
}
