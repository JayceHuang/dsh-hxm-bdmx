// Tell the user when a newer plugin version is out. The update itself is DSH's own "update" button on the plugin page,
// which can roll back. The check asks bdmx.ai first, sending the plugin version, the system, the graphics backend and a
// random number that changes every month (so the author can count how many people use the plugin, and nobody can be
// followed for longer than a month); when bdmx.ai does not answer it reads npm directly, sending nothing.
// It runs when DSH starts and when the page opens, at most once a day, and not at all when switched off in Settings.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { detectHardware } from './hardware.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const CURRENT = pkg.version
export const VERSION_URL = 'https://bdmx.ai/api/local-model/version'
/** The China mirror first: npmjs.org is slow or blocked for many users. */
export const REGISTRIES = ['https://registry.npmmirror.com/', 'https://registry.npmjs.org/']
const DAY_MS = 24 * 60 * 60_000
const HOUR_MS = 60 * 60_000
const TIMEOUT_MS = 5000

/** -1, 0 or 1 for two plain x.y.z versions; a pre-release or malformed version is never "newer". */
export function compareVersions(a, b) {
  const parse = v => /^\d+\.\d+\.\d+$/.test(v || '') ? v.split('.').map(Number) : null
  const x = parse(a), y = parse(b)
  if (!x || !y) return 0
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1
  return 0
}

const notesOf = doc => (typeof doc?.updateNotes === 'string' ? doc.updateNotes.slice(0, 200) : typeof doc?.notes === 'string' ? doc.notes.slice(0, 200) : '')

/**
 * The latest published version and its one-line notes, or null when nobody answered. `ping` (when given) goes to
 * bdmx.ai as query parameters; the npm registries get only the package name.
 */
export async function fetchLatest(name, { ping = null, versionUrl = VERSION_URL, registries = REGISTRIES, fetchImpl = fetch } = {}) {
  const get = async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' }, redirect: 'error' })
    return res.ok ? res.json() : null
  }
  let siteAnswered = false
  if (ping && versionUrl) {
    try {
      const doc = await get(`${versionUrl}?${new URLSearchParams(ping)}`)
      siteAnswered = doc?.ok === true
      if (doc?.ok === true && typeof doc.latest === 'string') return { version: doc.latest, notes: notesOf(doc) }
      // No version from bdmx.ai (its cache may be an hour old): npm is still asked, and an answer of "nothing published"
      // from bdmx.ai counts as an answer if npm says the same.
    } catch {}
  }
  for (const base of registries) {
    try {
      const doc = await get(`${base}${name.replace('/', '%2F')}/latest`)
      if (typeof doc?.version === 'string') return { version: doc.version, notes: notesOf(doc) }
    } catch {}
  }
  return siteAnswered ? { version: null, notes: '' } : null
}

/** The random number sent with the check: a new one each calendar month, kept in the plugin's settings. */
async function monthlyId(desk, now) {
  const month = new Date(now).toISOString().slice(0, 7)
  // Read and made inside one queued store update, so two checks at once cannot make two numbers.
  const s = await desk.store.update(cur => (cur.pingId && cur.pingMonth === month ? {} : { pingId: randomUUID(), pingMonth: month }))
  return s.pingId
}

/**
 * What the page shows: the current version and, when a newer one exists, that version and its notes.
 * Asks the registry at most once a day (once an hour after a failure) unless `force` (the "检查更新" button); a failed check stays quiet.
 */
export function checkUpdate(desk, opts = {}) {
  // DSH starting and the page opening at the same moment share one check instead of asking twice.
  if (desk.updateChecking && !opts.force) return desk.updateChecking
  const run = checkOnce(desk, opts).finally(() => { if (desk.updateChecking === run) desk.updateChecking = null })
  if (!opts.force) desk.updateChecking = run
  return run
}

async function checkOnce(desk, { force = false, now = Date.now(), fetchLatestImpl = fetchLatest } = {}) {
  const s = await desk.store.read()
  const answer = c => ({ current: CURRENT, enabled: s.checkUpdates !== false, checkedAt: c?.answered ? c.at : null, latest: c && compareVersions(c.version, CURRENT) > 0 ? c.version : null, notes: c?.notes || '' })
  if (!force && s.checkUpdates === false) return answer(null)
  const cached = s.updateCheck
  // A failed check is remembered too (without a version), so an offline computer is not asked again on every open.
  if (!force && cached && now - cached.at < (cached.answered ? DAY_MS : HOUR_MS)) return answer(cached)
  const hw = await detectHardware().catch(() => null)
  const ping = { id: await monthlyId(desk, now), v: CURRENT, os: process.platform, arch: process.arch, backend: hw?.backend || '' }
  const found = await fetchLatestImpl(pkg.name, { ping })
  if (!found) {
    await desk.store.update({ updateCheck: { ...cached, at: now, version: cached?.version || null, answered: false } })
    return { ...answer(cached), failed: force }
  }
  const record = { at: now, version: found.version, notes: found.notes, answered: true }
  await desk.store.update({ updateCheck: record })
  return answer(record)
}
