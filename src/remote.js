// The online model list. The plugin ships a catalog that always works; a signed list fetched from the web can add
// models and refresh the wording, so a new model reaches users without reinstalling the plugin.
// Trust comes from the signature, not from where the file is hosted: any mirror can serve it. The list can only name
// a repo, a revision and file hashes; download hosts stay fixed in download.js, and the engine build stays pinned in
// runtime.js (a model that needs a newer engine is shown as "update the plugin first").
import { createPublicKey, verify } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const CATALOG_URLS = ['https://bdmx.ai/local-model/catalog.json']
/** Ed25519 public key (raw 32 bytes, base64). The private half never leaves the publisher's machine. */
export const PUBLIC_KEY = 'xnMXH8eVx9PDiuHptvsSGVm0nyq4TJ4SCYxue3+0jLg='
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex')
const REFRESH_MS = 6 * 60 * 60_000
const MAX_BYTES = 2_000_000

const HEX64 = /^[0-9a-f]{64}$/
const isStr = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max
const isPosInt = v => Number.isInteger(v) && v > 0

/** Check the signature and return the signed JSON. Throws when the envelope is not ours. */
export function openEnvelope(text, publicKey = PUBLIC_KEY) {
  const env = JSON.parse(text)
  if (!isStr(env?.payload, MAX_BYTES * 2) || !isStr(env?.signature, 200)) throw new Error('not a signed catalog')
  const payload = Buffer.from(env.payload, 'base64')
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKey, 'base64')]), format: 'der', type: 'spki' })
  if (!verify(null, payload, key, Buffer.from(env.signature, 'base64'))) throw new Error('catalog signature does not match')
  return JSON.parse(payload.toString('utf8'))
}

/** Largest patch accepted: a few GB at most, so the piece list stays small. */
const MAX_PATCH = 4 * 1024 ** 3
/** Largest uncensored model allowed as a whole download instead of a patch. */
export const MAX_WHOLE_UNCENSORED = 2 * 1024 ** 3
const REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/
const validRepo = r => typeof r === 'string' && REPO.test(r) && !r.includes('..')
const validPath = p => isStr(p, 300) && /^[\w.+() -]+(\/[\w.+() -]+)*$/.test(p) && p.endsWith('.gguf')
  && !p.split('/').some(x => x === '.' || x === '..' || x.endsWith('.') || x.endsWith(' '))

/**
 * A file built from an official one (patch.js): the official file on ModelScope, the same size, and the byte ranges
 * that differ, sorted and apart. Byte-identical files name themselves as base with no ranges.
 */
function validBase(f) {
  const b = f.base
  const hex = (v, n) => typeof v === 'string' && new RegExp(`^[0-9a-f]{${n}}$`).test(v)
  // Bases are official Unsloth files only (2026-12-15): anything else could pass a large whole download off as a patch.
  if (!b || typeof b !== 'object' || !validRepo(b.repo) || !b.repo.startsWith('unsloth/') || !hex(b.revision, 40) || !validPath(b.path) || !hex(b.sha256, 64)) return false
  if (!Number.isSafeInteger(f.size) || b.size !== f.size || !Array.isArray(b.ranges) || b.ranges.length > 4096) return false
  if (b.sha256 === f.sha256) return b.ranges.length === 0
  if (!b.ranges.length) return false
  let end = 0
  let total = 0
  for (const r of b.ranges) {
    if (!Array.isArray(r) || r.length !== 2 || !Number.isSafeInteger(r[0]) || !Number.isSafeInteger(r[1])) return false
    const [offset, len] = r
    if (offset < end || len <= 0 || len > f.size - offset) return false
    end = offset + len
    total += len
  }
  // A patch is a small part of the file; a list covering much of it is a mistake, and the whole download is better.
  return total <= Math.min(f.size / 10, MAX_PATCH)
}

/** A complete model entry, held to the same rules as the bundled catalog. */
export function validModel(m) {
  if (!m || typeof m !== 'object') return false
  // Ids become folder names: lower-case, no trailing dot (Windows drops it, which would alias another id).
  if (!/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/.test(m.id || '')) return false
  if (!isStr(m.name, 60) || !isStr(m.tagline, 240) || !(m.rank > 0)) return false
  if (!validRepo(m.repo) || !/^[0-9a-f]{40}$/.test(m.revision || '')) return false
  if (m.source !== undefined && m.source !== 'hf' && m.source !== 'modelscope') return false
  if (!Array.isArray(m.files) || m.files.length < 1 || m.files.length > 8) return false
  const names = new Set()
  for (const f of m.files) {
    if (!validPath(f?.path)) return false
    const parts = f.path.split('/')
    // Files land in one folder under their base name: two files with the same name would overwrite each other.
    const name = parts[parts.length - 1].toLowerCase()
    if (names.has(name)) return false
    names.add(name)
    if (!isPosInt(f.size) || !HEX64.test(f.sha256 || '')) return false
    if (f.altSha256 !== undefined && !(Array.isArray(f.altSha256) && f.altSha256.every(h => HEX64.test(h)))) return false
    if (f.base !== undefined && !validBase(f)) return false
  }
  // Uncensored builds are offered as patches of an official file (2026-12-15). Small models are the one exception
  // (2026-12-16): no patchable 2B build exists, and a file under 2 GB can come whole in parallel pieces.
  if (m.uncensored && m.files.some(f => f.base === undefined) && m.files.reduce((a, f) => a + f.size, 0) > MAX_WHOLE_UNCENSORED) return false
  const resident = m.files.filter(f => !f.onDemand).reduce((a, f) => a + f.size, 0)
  if (!isPosInt(m.residentBytes) || m.residentBytes !== resident) return false
  if (!(m.kvBytesPerToken > 0) || (m.fixedStateBytes !== undefined && !(m.fixedStateBytes >= 0))) return false
  if (m.minRuntimeBuild !== undefined && !(Number.isInteger(m.minRuntimeBuild) && m.minRuntimeBuild >= 0)) return false
  return true
}

/** The whole signed list: known format, a date, and only well-formed entries (a bad entry is dropped, not fatal). */
export function readPayload(p) {
  if (p?.schemaVersion !== 1) throw new Error('catalog format is newer than this plugin')
  if (!isStr(p.issuedAt, 40) || Number.isNaN(Date.parse(p.issuedAt))) throw new Error('catalog has no date')
  const models = (Array.isArray(p.models) ? p.models : []).slice(0, 200)
  const links = (Array.isArray(p.links) ? p.links : []).slice(0, 6)
    .filter(l => isStr(l?.title, 40) && isStr(l?.url, 300) && l.url.startsWith('https://') && (l.note === undefined || isStr(l.note, 120)))
    .map(l => ({ title: l.title, url: l.url, note: l.note || '' }))
  // Families the list introduces or rewords: text only. `vendor` picks one of the logos built into the plugin, so the
  // list can never make the page load a picture from somewhere.
  const families = {}
  for (const [key, f] of Object.entries(p.families && typeof p.families === 'object' ? p.families : {}).slice(0, 60)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(key) || !isStr(f?.name, 24)) continue
    families[key] = { name: f.name, vendor: /^[a-z0-9-]{1,20}$/.test(f.vendor || '') ? f.vendor : '', maker: isStr(f.maker, 30) ? f.maker : '', blurb: isStr(f.blurb, 80) ? f.blurb : '' }
  }
  return { issuedAt: p.issuedAt, models, links, families }
}

/**
 * Bundled catalog + online list. For a model the plugin already ships, the list may only change how it is presented
 * (wording, order, the "tested" mark): its files and hashes stay the ones this plugin version was released with.
 */
export function mergeCatalog(bundled, remoteModels = []) {
  const out = bundled.map(m => ({ ...m }))
  const byId = new Map(out.map(m => [m.id, m]))
  for (const r of remoteModels) {
    const mine = byId.get(r?.id)
    if (mine) {
      if (isStr(r.tagline, 240)) mine.tagline = r.tagline
      if (r.rank > 0) mine.rank = r.rank
      if (typeof r.tested === 'boolean') mine.tested = r.tested
      if (isStr(r.grade, 20)) mine.grade = r.grade
    } else if (validModel(r)) {
      const added = { ...r, online: true }
      out.push(added)
      byId.set(added.id, added)
    }
  }
  return out
}

export class RemoteCatalog {
  /** @param {string} cacheFile @param {{urls?:string[], publicKey?:string, fetchImpl?:typeof fetch}} [o] */
  constructor(cacheFile, o = {}) {
    this.cacheFile = cacheFile
    // The address may be pointed at a mirror: whatever serves the file, only our signature makes it valid.
    // The key itself can only be replaced in code (tests pass their own), never from the environment.
    this.urls = o.urls || (process.env.LOCAL_MODEL_CATALOG_URL ? [process.env.LOCAL_MODEL_CATALOG_URL] : CATALOG_URLS)
    this.publicKey = o.publicKey || PUBLIC_KEY
    this.envelope = ''
    this.fetchImpl = o.fetchImpl || fetch
    this.payload = null
    this.checkedAt = 0
    this.loaded = false
    this.refreshing = null
  }

  /** The last verified list from disk, so the page is right at once and works offline. */
  async load() {
    if (this.loaded) return this.payload
    this.loaded = true
    try {
      const cached = JSON.parse(await readFile(this.cacheFile, 'utf8'))
      this.payload = readPayload(openEnvelope(cached.envelope, this.publicKey))
      this.envelope = cached.envelope
      // A time in the future (clock change, edited file) must not keep the list from ever refreshing.
      this.checkedAt = Math.min(Number(cached.checkedAt) || 0, Date.now())
    } catch {
      this.payload = null
    }
    return this.payload
  }

  stale() {
    return Date.now() - this.checkedAt > REFRESH_MS
  }

  /**
   * Fetch the list from the first source that answers with a valid signature. Returns true when the list changed.
   * Nothing about the user or the computer is sent: it is a plain GET. Every failure is silent.
   */
  refresh() {
    if (!this.refreshing) this.refreshing = this.doRefresh().finally(() => { this.refreshing = null })
    return this.refreshing
  }

  async doRefresh() {
    await this.load()
    for (const url of this.urls) {
      try {
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(8000), redirect: 'follow' })
        if (!res.ok) continue
        const text = await res.text()
        if (text.length > MAX_BYTES * 2) continue
        const next = readPayload(openEnvelope(text, this.publicKey))
        this.checkedAt = Date.now()
        // An older list than the one we hold is ignored: a replayed file must not take a model away again.
        const newer = !this.payload || Date.parse(next.issuedAt) > Date.parse(this.payload.issuedAt)
        // What gets written back is always an envelope this process verified itself, never one re-read from disk.
        if (newer) { this.payload = next; this.envelope = text }
        await this.save(this.envelope)
        return newer
      } catch {
        // try the next source
      }
    }
    this.checkedAt = Date.now() // do not hammer unreachable sources: wait for the next window
    return false
  }

  async save(envelope) {
    await mkdir(dirname(this.cacheFile), { recursive: true })
    const tmp = `${this.cacheFile}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify({ checkedAt: this.checkedAt, envelope }))
    await rename(tmp, this.cacheFile)
  }
}
