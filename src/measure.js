// Speed results for this computer: measure once per model, remember failures, and (unless the user switched
// sharing off) send them. Kept apart from desk.js, which calls these with itself as `desk`.
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { BENCH_VERSION, failureKind, newInstallId, runBench, share, sharePayload } from './bench.js'
import { noteStartFailure } from './events.js'
import { fitModel } from './fit.js'
import { detectHardware, gpuDraw, memoryInUse, onBattery } from './hardware.js'
import { PLUGIN_DIR } from './paths.js'
import { RUNTIME_BUILD } from './runtime.js'

const PLUGIN_VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version
const without = (obj, key) => Object.fromEntries(Object.entries(obj || {}).filter(([k]) => k !== key))

/** The hash of the weights actually on disk (an imported older upload differs from the catalog's first hash). */
async function weightsOf(desk, m) {
  const first = basename(m.files[0].path)
  return (await desk.lib.manifest(m))[first]?.sha || m.files[0].sha256
}

/**
 * After a model came up: run the fixed task once per (weights, engine build, task version) and keep the result.
 * The run belongs to that server process: stopping or switching the model cancels it, and a result is only kept
 * while the same process is still the one running.
 */
export async function measure(desk, m, info, fit) {
  const s = await desk.store.read()
  const sha = await weightsOf(desk, m)
  const have = s.bench?.[m.id]
  // Already measured: only send what is still waiting (a result from a version that asked first and got no answer).
  if (have && have.sha === sha && have.build === RUNTIME_BUILD && have.v === BENCH_VERSION) return void shareResults(desk)
  const abort = new AbortController()
  desk.benchRun = { pid: info.pid, modelId: m.id, abort }
  try {
    // An NVIDIA card is read once a second while the task runs; the highest reading is the one under load.
    const draw = { powerW: 0, tempC: 0 }
    let reading = false, done = false
    const sample = async () => {
      if (reading) return
      reading = true
      const d = await gpuDraw().catch(() => null)
      reading = false
      if (d && !done) { draw.powerW = Math.max(draw.powerW, d.powerW); draw.tempC = Math.max(draw.tempC, d.tempC) }
    }
    const sampler = (await detectHardware()).gpu.kind === 'nvidia' ? setInterval(sample, 1000) : null
    let r
    try {
      r = await runBench({ port: info.port, apiKey: s.apiKey, modelId: m.id, signal: abort.signal })
    } finally {
      done = true
      clearInterval(sampler)
    }
    if (abort.signal.aborted || desk.server.status().pid !== info.pid) return
    // Read right after the run, while the weights and the conversation memory are in use.
    const [mem, battery] = await Promise.all([memoryInUse(info.pid), onBattery()])
    // Reading those can take seconds on Windows: the model may have been stopped or switched meanwhile.
    if (abort.signal.aborted || desk.server.status().pid !== info.pid) return
    const entry = { ...r, ...mem, gpuPowerW: draw.powerW, gpuTempC: draw.tempC, battery, loadMs: info.loadMs || 0, context: fit.context, sha, build: RUNTIME_BUILD, v: BENCH_VERSION, at: Date.now(), shared: false }
    await desk.store.update(cur => ({ bench: { ...cur.bench, [m.id]: entry }, failures: without(cur.failures, m.id) }))
  } catch {
    return // no number is better than a wrong one: the next start tries again
  } finally {
    if (desk.benchRun?.abort === abort) desk.benchRun = null
  }
  shareResults(desk)
}

/** The model is being stopped, switched or DSH is closing: give the server back at once. */
export function cancelMeasure(desk) {
  desk.benchRun?.abort.abort()
  desk.benchRun = null
}

/** A start that failed on its own (not cancelled): which kind, so "does not fit on this computer" can be counted. */
export async function noteFailure(desk, m, err) {
  await desk.store.update(cur => ({ failures: { ...cur.failures, [m.id]: { kind: failureKind(err?.message), at: Date.now(), shared: false } } }))
  noteStartFailure(desk, m.id, err)
  shareResults(desk)
}

/**
 * What is waiting to be sent, built from what was recorded at measuring time (weights, engine build). A result the
 * user said no to is never sent, not even after sharing is switched on later.
 */
async function pending(desk) {
  const s = await desk.store.read()
  const hw = await detectHardware()
  const out = []
  const base = { installId: s.installId || '（上传时随机生成）', pluginVersion: PLUGIN_VERSION, hw }
  for (const [table, entries] of [['bench', s.bench || {}], ['failures', s.failures || {}]]) {
    for (const [id, entry] of Object.entries(entries)) {
      if (entry.shared || entry.declined) continue
      const model = desk.lib.catalog.find(x => x.id === id)
      if (!model) continue
      // At the length it ran with; a failure has none on record, so the length fixed in settings (0: automatic).
      const fit = fitModel(model, hw, entry.context || s.context, desk.contexts)
      const isBench = table === 'bench'
      out.push({
        table, id, at: entry.at,
        payload: sharePayload({ ...base, battery: entry.battery ?? null, model, sha: entry.sha, build: entry.build || RUNTIME_BUILD, fit: isBench ? { ...fit, context: entry.context || fit.context } : fit, bench: isBench ? entry : null, failure: isBench ? null : entry }),
      })
    }
  }
  return out
}

/** Exactly what would be sent next, for the page to show. */
export async function sharePreview(desk) {
  return (await pending(desk)).map(p => p.payload)
}

/** Sharing is on unless it was switched off in Settings (null: never touched). */
const allowed = async desk => !desk.closing && (await desk.store.read()).shareBench !== false

/**
 * Send what has not been sent yet, one at a time, in one queue (so nothing is sent twice). The switch is read again
 * before every single send, and a result is marked as sent only if it is still the one that was sent.
 */
export function shareResults(desk) {
  desk.shareQueue = (desk.shareQueue || Promise.resolve()).then(async () => {
    if (!(await allowed(desk))) return
    // The random number is made with the first result that goes out; never after the switch went off meanwhile.
    await desk.store.update(cur => (cur.installId || cur.shareBench === false ? {} : { installId: newInstallId() }))
    for (const item of await pending(desk)) {
      if (!(await allowed(desk))) return
      desk.shareAbort = new AbortController()
      const ok = await share(item.payload, { url: desk.shareUrl, signal: desk.shareAbort.signal })
      desk.shareAbort = null
      if (!ok) continue
      await desk.store.update((cur) => {
        const entry = cur[item.table]?.[item.id]
        return entry && entry.at === item.at ? { [item.table]: { ...cur[item.table], [item.id]: { ...entry, shared: true } } } : {}
      })
    }
  }).catch(() => {})
  return desk.shareQueue
}

/** Stop a send that is on its way (sharing switched off, or DSH closing). */
export function cancelSharing(desk) {
  desk.shareAbort?.abort()
}

/**
 * Sharing switched on or off in Settings. On: a fresh random install number, then send what is waiting. Off: stop at
 * once and forget the number, so what is shared after switching it back on cannot be tied to what was shared before.
 */
export async function setSharing(desk, on) {
  if (on) {
    const s = await desk.store.read()
    await desk.store.update({ shareBench: true, ...(s.installId ? {} : { installId: newInstallId() }) })
    shareResults(desk)
  } else {
    await desk.store.update({ shareBench: false, installId: null })
    cancelSharing(desk)
  }
}
