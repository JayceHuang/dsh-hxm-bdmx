// "How is this model for you?": one answer per model (good enough, barely, not usable) and what it is used for.
// Kept on this computer and, unless speed sharing is switched off, sent anonymously to bdmx.ai with the same
// description of the computer and the model file as a speed result. It tells the next person with the same computer
// which file people found good enough. Nothing the user typed goes along: only the buttons they pressed.
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { computerInfo, newInstallId, share } from './bench.js'
import { detectHardware } from './hardware.js'
import { PLUGIN_DIR } from './paths.js'
import { RUNTIME_BUILD } from './runtime.js'

export const FEEDBACK_URL = 'https://bdmx.ai/api/local-model/feedback'
export const FEEDBACK_VERSION = 1
export const RATINGS = ['good', 'ok', 'bad']
export const USES = ['write', 'code', 'translate', 'chat', 'office', 'image', 'other']

const PLUGIN_VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version
const badRequest = message => Object.assign(new Error(message), { status: 400 })

/** Everything one answer sends, and nothing else. */
export function feedbackPayload({ installId, hw, model, entry }) {
  return {
    v: FEEDBACK_VERSION, installId, plugin: PLUGIN_VERSION, engineBuild: entry.build || RUNTIME_BUILD, backend: hw.backend,
    computer: computerInfo(hw),
    model: {
      id: model.id, repo: model.repo, file: String(model.files[0].path).split('/').pop(), quant: String(model.quant || '').slice(0, 20),
      sha256: /^[0-9a-f]{64}$/.test(entry.sha || '') ? entry.sha : model.files[0].sha256, context: entry.context || 0, thinking: Boolean(entry.thinking),
    },
    rating: entry.rating, uses: entry.uses,
  }
}

/**
 * Record the answer for the running model (pressing again replaces it) and send it. The weights' hash, the
 * conversation length and the thinking switch as set in Settings are noted now, so the answer stays tied to them.
 */
export async function saveFeedback(desk, { id, rating, uses }) {
  const model = desk.lib.catalog.find(x => x.id === id)
  if (!model) throw badRequest('没有这个模型')
  if (!RATINGS.includes(rating)) throw badRequest('评价只能是够用、勉强或不行')
  if (!Array.isArray(uses) || uses.some(u => !USES.includes(u))) throw badRequest('用途不对')
  const s = await desk.store.read()
  const running = desk.server.status()
  // The question is only asked under the running model: an answer about anything else did not come from the page.
  if (running.modelId !== id) throw badRequest('这个模型现在没有在运行')
  const sha = (await desk.lib.manifest(model))[basename(model.files[0].path)]?.sha || model.files[0].sha256
  const entry = {
    rating, uses: [...new Set(uses)], sha, build: RUNTIME_BUILD, thinking: Boolean(s.thinking),
    context: running.context || 0, at: Date.now(), shared: false,
  }
  await desk.store.update(cur => ({ feedback: { ...cur.feedback, [id]: entry } }))
  shareFeedback(desk)
  return entry
}

const allowed = async desk => !desk.closing && (await desk.store.read()).shareBench !== false

/** The answers waiting to be sent, exactly as they would go out (Settings shows them with the speed results). */
export async function feedbackPreview(desk) {
  const s = await desk.store.read()
  const hw = await detectHardware()
  const out = []
  for (const [id, entry] of Object.entries(s.feedback || {})) {
    const model = desk.lib.catalog.find(x => x.id === id)
    if (!entry.shared && model) out.push({ id, at: entry.at, payload: feedbackPayload({ installId: s.installId || '（上传时随机生成）', hw, model, entry }) })
  }
  return out
}

/** Send the answers not sent yet, one queue at a time. Follows the same switch as speed results. */
export function shareFeedback(desk) {
  desk.feedbackQueue = (desk.feedbackQueue || Promise.resolve()).then(async () => {
    if (!(await allowed(desk))) return
    await desk.store.update(cur => (cur.installId || cur.shareBench === false ? {} : { installId: newInstallId() }))
    for (const item of await feedbackPreview(desk)) {
      // Read again before every send: building the list can take seconds on Windows, and the switch (and with it the
      // random number) may have changed meanwhile.
      const now = await desk.store.read()
      if (!(await allowed(desk)) || !now.installId) return
      desk.feedbackAbort = new AbortController()
      const ok = await share({ ...item.payload, installId: now.installId }, { url: desk.feedbackUrl || FEEDBACK_URL, signal: desk.feedbackAbort.signal })
      desk.feedbackAbort = null
      if (!ok) continue
      await desk.store.update((cur) => {
        const entry = cur.feedback?.[item.id]
        return entry && entry.at === item.at ? { feedback: { ...cur.feedback, [item.id]: { ...entry, shared: true } } } : {}
      })
    }
  }).catch(() => {})
  return desk.feedbackQueue
}

/** Stop an answer that is on its way (sharing switched off, or DSH closing). */
export function cancelFeedback(desk) {
  desk.feedbackAbort?.abort()
}
