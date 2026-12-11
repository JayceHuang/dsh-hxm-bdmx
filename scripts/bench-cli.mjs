// Measure models on this computer without DSH: the plugin's own download, start, speed task and sharing, one model
// after another. For the site's own test machines (the speed board on bdmx.ai marks their results as measured by us).
//   LOCAL_MODEL_HOME=/path/to/data node scripts/bench-cli.mjs [--keep] [--no-share] <model id> [<model id> ...]
// Without --keep each model is deleted after it was measured, so a small disk can go through the whole list.
import { BENCH_VERSION } from '../src/bench.js'
import { Desk } from '../src/desk.js'
import { detectHardware } from '../src/hardware.js'

const args = process.argv.slice(2)
const keep = args.includes('--keep')
const noShare = args.includes('--no-share')
const ids = args.filter(a => !a.startsWith('--'))
if (!process.env.LOCAL_MODEL_HOME || !ids.length) {
  console.error('usage: LOCAL_MODEL_HOME=<dir> node scripts/bench-cli.mjs [--keep] [--no-share] <model id> ...')
  process.exit(2)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const log = (...a) => console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a)

// There is no DSH here: a stand-in for its settings service that takes the model route and forgets it.
const settings = {
  values: { 'llm-pi-ai': { providers: {} }, 'agent-default-model': {} },
  describe() { return Object.entries(this.values).map(([ns, value]) => ({ ns, value, revision: 1 })) },
  async mutate(ns, ops) {
    for (const op of ops) {
      let o = this.values[ns]
      for (const k of op.path.slice(0, -1)) o = o[k] ??= {}
      if (op.op === 'set') o[op.path.at(-1)] = op.value
      else delete o[op.path.at(-1)]
    }
  },
}
const desk = new Desk({ get: name => (name === 'settings' ? settings : null) })
if (noShare) await desk.store.update({ shareBench: false })
const hw = await detectHardware()
log('computer:', hw.cpu, '| gpu:', hw.gpu.kind, hw.gpu.name, `${Math.round(hw.gpu.vramBytes / 1024 ** 3)}G`, '| ram', `${Math.round(hw.ramBytes / 1024 ** 3)}G`, '| backend', hw.backend)
await desk.syncCatalog(await desk.store.read())

let failed = 0
for (const id of ids) {
  try {
    if (!desk.lib.catalog.find(m => m.id === id)) throw new Error('not in the model list')
    log(id, 'download and start')
    const t0 = Date.now()
    await desk.downloadModel(id, { autoStart: true })
    // Follow whatever jobs the plugin starts (engine, download, start) until the server answers for this model.
    let last = ''
    for (;;) {
      await sleep(3000)
      const jobs = desk.jobs.list().filter(j => j.startedAt >= t0)
      const bad = jobs.find(j => j.status === 'error')
      if (bad) throw new Error(`${bad.label}: ${bad.error}`)
      const running = jobs.find(j => j.status === 'running')
      const line = running ? `${running.label} ${running.message}${running.total ? ` ${Math.round((running.done / running.total) * 100)}%` : ''}` : ''
      if (line && line !== last && (!running.total || line.slice(-3) !== last.slice(-3))) { log(' ', line); last = line }
      const s = desk.server.status()
      if (s.running && s.ready && s.modelId === id && !running) break
    }
    log(id, 'running, measuring')
    let entry = null
    for (let i = 0; i < 400 && !entry; i++) {
      await sleep(3000)
      const b = (await desk.store.read()).bench?.[id]
      if (b && b.v === BENCH_VERSION) entry = b
      else if (!desk.benchRun && i > 5 && desk.vramShort) throw new Error('not measured: the graphics memory is crowded by other programs')
    }
    if (!entry) throw new Error('no speed result after 20 minutes')
    await desk.shareQueue
    entry = (await desk.store.read()).bench[id]
    log(id, 'RESULT', JSON.stringify({ genPerSec: entry.genPerSec, charsPerSec: entry.charsPerSec, promptPerSec: entry.promptPerSec, longFirstTokenMs: entry.longFirstTokenMs, loadMs: Math.round(entry.loadMs), rssMB: entry.rssMB, vramUsedMB: entry.vramUsedMB, gpuPowerW: entry.gpuPowerW, gpuTempC: entry.gpuTempC, context: entry.context, shared: entry.shared }))
  } catch (err) {
    failed++
    log(id, 'FAILED', err.message)
  }
  await desk.stopModel().catch(() => {})
  desk.jobs.list().filter(j => j.status === 'running').forEach(j => desk.jobs.cancel(j.id))
  if (!keep) await desk.deleteModel(id).catch(() => {})
}
await desk.shutdown?.().catch(() => {})
process.exit(failed ? 1 : 0)
