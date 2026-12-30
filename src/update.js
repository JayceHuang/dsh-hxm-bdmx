// Tell the user when a newer plugin version is out, and install it when asked: the update is done by DSH's own plugin
// manager (the same call as the "update" button on its plugin page). The check asks bdmx.ai first, sending the plugin version, the system, the graphics backend and a
// random number that changes every month (so the author can count how many people use the plugin, and nobody can be
// followed for longer than a month); when bdmx.ai does not answer it reads npm directly, sending nothing.
// It runs when DSH starts and when the page opens, at most once a day, and not at all when switched off in Settings.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { detectHardware } from './hardware.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const CURRENT = pkg.version
export const VERSION_URL = 'https://bdmx.ai/api/local-model/version'
/** Which of the two plugins is asking (dsh or workbuddy). For bdmx.ai only: npm and its mirror never get it. */
export const channelHeader = channel => ({ 'x-bdmx-channel': channel })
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
  const get = async (url, headers = {}) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json', ...headers }, redirect: 'error' })
    return res.ok ? res.json() : null
  }
  let siteAnswered = false
  if (ping && versionUrl) {
    try {
      const doc = await get(`${versionUrl}?${new URLSearchParams(ping)}`, channelHeader('dsh'))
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
export async function monthlyId(desk, now) {
  const month = new Date(now).toISOString().slice(0, 7)
  // Read and made inside one queued store update, so two checks at once cannot make two numbers.
  const s = await desk.store.update(cur => (cur.pingId && cur.pingMonth === month ? {} : { pingId: randomUUID(), pingMonth: month }))
  return s.pingId
}

/** What bdmx.ai is told about this computer, and nothing else. */
export async function pingFields(desk, now) {
  const hw = await detectHardware().catch(() => null)
  return { id: await monthlyId(desk, now), v: CURRENT, os: process.platform, arch: process.arch, backend: hw?.backend || '' }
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
  let enabled = s.checkUpdates !== false
  const answer = c => ({ current: CURRENT, enabled, checkedAt: c?.answered ? c.at : null, latest: c && compareVersions(c.version, CURRENT) > 0 ? c.version : null, notes: c?.notes || '' })
  if (!force && !enabled) return answer(null)
  const cached = s.updateCheck
  // A failed check is remembered too (without a version), so an offline computer is not asked again on every open.
  if (!force && cached && now - cached.at < (cached.answered ? DAY_MS : HOUR_MS)) return answer(cached)
  // Switched off in Settings: the buttons still work, but ask npm only and send nothing about this computer.
  let ping = enabled ? await pingFields(desk, now) : null
  // Reading the hardware can take seconds on Windows: the switch may have gone off meanwhile.
  enabled = (await desk.store.read()).checkUpdates !== false
  if (!force && !enabled) return answer(null)
  if (!enabled) ping = null
  const found = await fetchLatestImpl(pkg.name, { ping })
  if (!found) {
    await desk.store.update({ updateCheck: { ...cached, at: now, version: cached?.version || null, answered: false } })
    return { ...answer(cached), failed: force }
  }
  const record = { at: now, version: found.version, notes: found.notes, answered: true }
  await desk.store.update({ updateCheck: record })
  return answer(record)
}

const HOW_TO = '请点左边的「插件」，在「已安装插件」里点 dsh-hxm-bdmx 这张卡片，再点右上角的更新按钮；卡片不见了的话，在插件页重新安装 dsh-hxm-bdmx'

/**
 * Install the newest version through DSH's plugin manager. DSH replaces this plugin while it runs: the model stops
 * and the new version brings it back, at once where DSH can reload plugins, after a restart of DSH where it cannot.
 * Resolves to { from, to, restart }; throws with a sentence the page can show when the update did not happen.
 */
export function applyUpdate(desk, opts = {}) {
  // The banner and Settings both have the button: one update at a time.
  desk.updating ||= runUpdate(desk, opts).finally(() => { desk.updating = null })
  return desk.updating
}

async function runUpdate(desk, { check = checkUpdate } = {}) {
  const info = await check(desk, { force: true })
  if (!info.latest) throw Object.assign(new Error(info.failed ? '没连上，查不到最新版本，过会儿再试' : '已经是最新版本'), { status: 409 })
  const manager = desk.ctx.get?.('pluginManager')
  if (typeof manager?.updateBundle !== 'function') throw Object.assign(new Error(`这个版本的 DeepSeek Harness 不支持在这里更新。${HOW_TO}。`), { status: 501 })
  const out = await manager.updateBundle(pkg.name, info.latest)
  // result.application: 'applied', 'restart-required' or 'overridden' when the new version is in place.
  const r = out?.result
  const done = out?.step === 'install' && ['applied', 'restart-required', 'overridden'].includes(r?.application)
  if (!done) {
    const why = String(r?.error?.diagnostic || r?.error?.code || r?.application || out?.step || '').slice(0, 200)
    throw Object.assign(new Error(`更新没有成功${why ? `（${why}）` : ''}。${HOW_TO}。`), { status: 502 })
  }
  return { from: CURRENT, to: info.latest, restart: r.application !== 'applied' }
}
