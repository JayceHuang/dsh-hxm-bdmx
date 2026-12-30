// How many people use the WorkBuddy plugin: at most one anonymous count a day, sent to the address the DSH plugin asks for
// new versions, with the same fields (pingFields in src/update.js) and a header that tells the two plugins apart. The
// answer is not used: WorkBuddy updates its plugins itself. Off with "daily_count" in local_model_settings.
import { channelHeader, pingFields, VERSION_URL } from '../src/update.js'

const TIMEOUT_MS = 5000
const HOUR_MS = 60 * 60_000

/** The calendar day in China, which is what bdmx.ai counts by. */
const dayOf = now => new Date(now + 8 * HOUR_MS).toISOString().slice(0, 10)

/**
 * Send today's count unless it was tried already or is switched off. Never throws; npm is never asked instead. The day
 * is written down first and nothing is sent when that fails: a request that got lost costs a day, but none is sent twice.
 */
export async function countDay(desk, { url = VERSION_URL, fetchImpl = fetch, now = Date.now } = {}) {
  const due = s => !desk.closing && s.checkUpdates !== false && s.countedDay !== dayOf(now())
  try {
    if (!due(await desk.store.read())) return false
    const fields = await pingFields(desk, now())
    // Looked at again in the same step: reading the hardware can take seconds on Windows. The switch may be off by now,
    // and it may be the next day.
    let mine = false
    await desk.store.update((cur) => { mine = due(cur); return mine ? { countedDay: dayOf(now()) } : {} })
    if (!mine || (await desk.store.read()).checkUpdates === false) return false
    const res = await fetchImpl(`${url}?${new URLSearchParams(fields)}`, { headers: channelHeader('workbuddy'), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' })
    return res.ok
  } catch {
    return false
  }
}

/** Now, then a look every hour, because the daemon may run for days. */
export function countDaily(desk, { everyMs = HOUR_MS, ...opts } = {}) {
  countDay(desk, opts)
  const timer = setInterval(() => { countDay(desk, opts) }, everyMs)
  timer.unref()
  return timer
}
