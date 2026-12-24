// Resumable, verified downloads. Every file is stored once as blobs/<sha256> (only after its hash matched) and
// hard-linked into place, so files shared between models (the Qwen4 per-layer embedding shard) download once.
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { copyFile, link, mkdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { rename } from './paths.js'

const STALL_MS = 60_000
/** A source this slow for a whole window is given up for the next one in the first round (the .part file is kept). */
export const SLOW = { windowMs: 30_000, minBytes: 30_000 * 256 } // 256 KB/s
const ROUNDS = 3

/**
 * Candidate URLs for a model file, fastest in China first. ModelScope is pinned to the commit our hashes came from;
 * the Hugging Face fallbacks can only follow main, so a changed upload there fails verification instead of slipping in.
 * source 'hf': the repo only exists on Hugging Face, so both the mirror and HF itself are pinned to the revision.
 * `own`: Hugging Face-style mirrors the user added (their own mirror or company proxy), tried first for 'hf' repos.
 * They are safe to trust that far because every file is checked against the catalog SHA-256 before it is used.
 */
export function modelSources(repo, path, revision = 'master', source = 'modelscope', own = []) {
  const p = path.split('/').map(encodeURIComponent).join('/')
  if (source === 'hf') {
    return [
      ...own.map(base => ({ own: true, name: `你的下载源 ${new URL(base).host}`, url: `${base}/${repo}/resolve/${revision}/${p}` })),
      { name: 'HF 镜像', url: `https://hf-mirror.com/${repo}/resolve/${revision}/${p}` },
      { name: 'Hugging Face', url: `https://huggingface.co/${repo}/resolve/${revision}/${p}` },
    ]
  }
  return [
    { name: '魔搭', url: `https://modelscope.cn/models/${repo}/resolve/${revision}/${p}` },
    { name: 'HF 镜像', url: `https://hf-mirror.com/${repo}/resolve/main/${p}` },
    { name: 'Hugging Face', url: `https://huggingface.co/${repo}/resolve/main/${p}` },
  ]
}

export function blobPath(blobsDir, sha256) {
  // The name comes from catalogs and manifests: anything but a hash must never become a path.
  if (!/^[0-9a-fA-F]{64}$/.test(String(sha256))) throw new Error('模型文件记录不对，请删除这个模型后重新下载')
  return join(blobsDir, sha256.toLowerCase())
}

async function sizeOf(file) {
  try { return (await stat(file)).size } catch { return 0 }
}

/** Throw away a partial file, taking its bytes back off the progress count so a fresh start does not pass 100%. */
async function dropPart(part, onBytes) {
  const n = await sizeOf(part)
  await rm(part, { force: true })
  if (n) onBytes?.(-n)
}

/** Hash an existing file, reporting progress. */
export async function hashFile(file, { signal, onBytes } = {}) {
  const hash = createHash('sha256')
  const stream = createReadStream(file, { highWaterMark: 4 << 20, signal })
  for await (const chunk of stream) {
    hash.update(chunk)
    onBytes?.(chunk.length)
  }
  return hash.digest('hex')
}

/** Where a partial answer starts and how long the whole file is, from "content-range: bytes 1000-1999/2000". */
export function rangeOf(res) {
  const m = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(res.headers.get('content-range') || '')
  return m ? { start: Number(m[1]), total: Number(m[2]) || 0 } : null
}

/**
 * Fetch url into part, resuming from its current size. `memo` ({bytes, hash}) is the hash of what part holds, kept
 * by the caller from one try to the next, so a part is read back from disk once and not again for every source.
 * `size` is the length the file must have: a source whose range speaks of another length serves another upload
 * (the error carries `mismatch`).
 */
async function fetchInto(url, part, memo, { size, signal, onBytes, onVerify, slow }) {
  let offset = await sizeOf(part)
  if (memo.bytes !== offset || !memo.hash) {
    memo.hash = createHash('sha256')
    memo.bytes = 0
    // Read back what is already on disk before asking the server: a hard disk takes minutes over 20 GB, and the
    // timers below must only ever time the network.
    if (offset) {
      onVerify?.(true)
      for await (const chunk of createReadStream(part, { highWaterMark: 4 << 20, signal })) { memo.hash.update(chunk); memo.bytes += chunk.length }
      onVerify?.(false)
      offset = memo.bytes
    }
  }
  const stalled = new AbortController()
  const tooSlow = new AbortController()
  let timer = setTimeout(() => stalled.abort(), STALL_MS)
  const bump = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(), STALL_MS) }
  let windowBytes = 0
  const slowTimer = slow ? setInterval(() => { if (windowBytes < slow.minBytes) tooSlow.abort(); windowBytes = 0 }, slow.windowMs) : null
  const both = AbortSignal.any([signal, stalled.signal, tooSlow.signal])
  try {
    const res = await fetch(url, { headers: offset ? { range: `bytes=${offset}-` } : {}, redirect: 'follow', signal: both })
    if (res.status === 416) {
      // Nothing left to send is only true when the part is already whole; shorter than that, this source cannot
      // continue it (a longer part fails the size check later and starts over).
      if (!size || offset >= size) return
      throw Object.assign(new Error('这个下载源接不上已下载的部分，换下一个'), { noResume: true })
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const range = res.status === 206 ? rangeOf(res) : null
    if (size && range?.total && range.total !== size) {
      await res.body?.cancel()
      throw Object.assign(new Error('下载到的文件和插件记录的版本不一致'), { mismatch: true })
    }
    // A whole answer of another length is as often a login or error page as another upload: not kept, not blamed.
    const whole = res.status !== 200 || res.headers.get('content-encoding') ? 0 : Number(res.headers.get('content-length')) || 0
    if (size && whole && whole !== size) {
      await res.body?.cancel()
      throw new Error('下载源给的不是这个模型文件（大小对不上），多半是网络要先登录，或者下载源出了问题')
    }
    if (offset && res.status === 206 && range?.start !== offset) {
      // Part of the file, but not the part we asked for: joining it on would spoil what is already here.
      await res.body?.cancel()
      throw Object.assign(new Error('这个下载源接不上已下载的部分，换下一个'), { noResume: true })
    }
    if (offset && res.status !== 206) {
      await dropPart(part, onBytes)
      offset = 0
      memo.hash = createHash('sha256')
      memo.bytes = 0
    }
    const out = createWriteStream(part, { flags: offset ? 'a' : 'w' })
    await pipeline(res.body, async function* (source) {
      for await (const chunk of source) {
        bump()
        windowBytes += chunk.length
        memo.hash.update(chunk)
        memo.bytes += chunk.length
        onBytes?.(chunk.length)
        yield chunk
      }
    }, out, { signal: both })
  } catch (err) {
    if (stalled.signal.aborted && !signal.aborted) throw new Error('下载卡住超过 1 分钟')
    if (tooSlow.signal.aborted && !signal.aborted) throw new Error('这个下载源太慢，换下一个')
    throw err
  } finally {
    clearTimeout(timer)
    if (slowTimer) clearInterval(slowTimer)
  }
}

/** Blobs being written right now, by path, so two jobs never write the same one (two Qwen4 quants sharing a file). */
const locks = new Map()
export const isLocked = key => locks.has(key)

/** Run fn while holding the lock on key. Waiting stops at once when the caller cancels. */
export async function withLock(key, signal, onWait, fn) {
  // An abort that happened before we got here fires no event, so look first.
  if (signal.aborted) throw new Error('已取消')
  while (locks.has(key)) {
    onWait?.()
    const cancelled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    await Promise.race([locks.get(key).catch(() => {}), cancelled])
    if (signal.aborted) throw new Error('已取消')
  }
  const work = fn()
  locks.set(key, work)
  try {
    return await work
  } finally {
    locks.delete(key)
  }
}

/**
 * Make sure blobs/<sha256> exists and is verified, downloading from the sources in turn.
 * A second caller for the same file waits for the first, then reuses its result or takes over if it failed.
 * @param {{blobsDir:string, sha256:string, size:number, sources:{name:string,url:string}[], signal:AbortSignal, onBytes?:(n:number)=>void, onSource?:(name:string)=>void}} o
 */
export async function ensureBlob(o) {
  const target = blobPath(o.blobsDir, o.sha256)
  return withLock(target, o.signal, () => o.onSource?.('另一个下载任务'), async () => existsSync(target) ? target : fetchBlob(o, target))
}

/** Download blobs/<sha256> whole. The caller holds the lock on target. */
async function fetchBlob(o, target) {
  await mkdir(o.blobsDir, { recursive: true })
  const part = `${target}.part`
  let lastError = null
  const mismatched = new Set()
  const restarted = new Set()
  const noResume = new Set()
  const memo = { bytes: 0, hash: null }
  for (let round = 0; round < ROUNDS; round++) {
    lastError = null // the user is told about the last round, not about something long past
    for (const [i, source] of o.sources.entries()) {
      if (mismatched.has(source.name)) continue
      // First round only, and only when another source is left to try: later rounds take whatever speed there is.
      const slow = round === 0 && o.sources.slice(i + 1).some(s => !mismatched.has(s.name)) ? (o.slow ?? SLOW) : null
      if (o.signal.aborted) throw new Error('已取消')
      o.onSource?.(source.name)
      const before = await sizeOf(part)
      try {
        // Reading back a part downloaded earlier gets a line of its own on the page, so the bar does not look stuck.
        await fetchInto(source.url, part, memo, { size: o.size, signal: o.signal, onBytes: o.onBytes, slow, onVerify: on => o.onSource?.(on ? '核对文件' : source.name) })
      } catch (err) {
        if (o.signal.aborted) throw err
        lastError = tellingError(lastError, err)
        // Another length than ours: another upload. No point fetching it whole to find that out.
        if (err.mismatch) mismatched.add(source.name)
        // The part is given up only when none of the sources still in play can continue it: better to start over
        // than to be stuck, but never while another source is carrying it forward.
        if (err.noResume) {
          noResume.add(source.name)
          if (o.sources.every(x => mismatched.has(x.name) || noResume.has(x.name))) { await dropPart(part, o.onBytes); noResume.clear() }
        }
        continue
      }
      const got = await sizeOf(part)
      if (got < o.size) { lastError = new Error(`文件不完整（${got}/${o.size}）`); continue }
      // The file can be shorter than what was hashed when a write failed half way: then it is read again.
      const digest = memo.bytes === got ? memo.hash.copy().digest('hex') : await hashFile(part, { signal: o.signal })
      if (got !== o.size || digest !== o.sha256.toLowerCase()) {
        await dropPart(part, o.onBytes)
        // A resumed download may have joined an old partial file to the current one: retry once from zero.
        if (before > 0 && !restarted.has(source.name)) { restarted.add(source.name); lastError = new Error('续传的文件对不上，从头重新下载'); continue }
        // Complete from scratch and still different: this source serves another upload. Do not download it again.
        mismatched.add(source.name)
        lastError = new Error('下载到的文件和插件记录的版本不一致')
        continue
      }
      await rename(part, target)
      return target
    }
    if (mismatched.size === o.sources.length) break
  }
  if (mismatched.size === o.sources.length) throw new Error('模型文件在上游被更新了，和插件记录的版本对不上。请更新插件后再下载。')
  throw new Error(`下载失败：${plainNetError(lastError)}`)
}

/**
 * Which failure to tell the user about: not reaching one server says less than what another one answered.
 * huggingface.co, the last source of every file, cannot be reached from China at all, so its failure would hide the rest.
 */
export const tellingError = (before, err) => (before && err?.message === 'fetch failed' ? before : err)

/** Node's fetch says "fetch failed" for every network problem; say what a beginner can do instead. */
export function plainNetError(err) {
  const msg = String(err?.message || '')
  const code = String(err?.cause?.code || '')
  if (!msg) return '所有下载源都不可用'
  if (msg === 'fetch failed' || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR/.test(code)) return '连不上下载服务器，请检查网络后重试（已下载的部分会保留）'
  if (err.code === 'ENOSPC') return '硬盘满了，腾出空间后重试'
  if (msg === 'HTTP 429') return '下载服务器嫌请求太多，暂时不给下，过几分钟再试'
  if (/^HTTP (403|404|410)$/.test(msg)) return `下载地址失效了（${msg}），请更新插件后再试`
  return msg
}

/** Put a verified blob at dest: hard link when possible (no extra disk), else copy, which can take minutes (onCopy). */
export async function placeBlob(blob, dest, onCopy) {
  await mkdir(dirname(dest), { recursive: true })
  await rm(dest, { force: true })
  try {
    await link(blob, dest)
  } catch {
    // To another disk. Under its own name only once it is whole: a copy cut short by a crash would pass for the file.
    onCopy?.()
    await copyFile(blob, `${dest}.copy`).catch((err) => { throw err.code === 'ENOSPC' ? new Error(plainNetError(err)) : err })
    await rename(`${dest}.copy`, dest)
  }
}

/**
 * Adopt a file the user already has: verify its hash against the current and known older uploads,
 * then link (or copy) it into the blob store.
 * @returns {Promise<string|null>} the matching sha256, or null when the file is not one we know
 */
export async function adoptFile(file, { blobsDir, sha256s, size, signal, onBytes, onCopy }) {
  // Always hash the user's file: an earlier import hard-linked it into the store, so if another app rewrote it,
  // the cached blob changed with it and must not be trusted just because it exists.
  const accepted = sha256s.map(h => h.toLowerCase())
  if ((await sizeOf(file)) !== size) return null
  const digest = await hashFile(file, { signal, onBytes })
  if (!accepted.includes(digest)) return null
  await mkdir(blobsDir, { recursive: true })
  await placeBlob(file, blobPath(blobsDir, digest), onCopy)
  signal?.throwIfAborted() // a copy cannot be cut short: cancelled meanwhile, it ends here
  return digest
}

/** User-added download mirrors: http(s) base URLs only, no query or credentials, at most 3, trailing slash removed. */
export function parseSources(list) {
  const bad = msg => Object.assign(new Error(msg), { status: 400 })
  if (!Array.isArray(list)) throw bad('下载源格式不对')
  const out = []
  for (const raw of list) {
    const text = String(raw || '').trim()
    if (!text) continue
    let u
    try { u = new URL(text) } catch { throw bad(`不是有效的网址：${text}`) }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw bad('下载源要以 https:// 或 http:// 开头')
    if (u.username || u.password || u.search || u.hash) throw bad('下载源里不要带账号密码或问号后面的参数')
    out.push(u.origin + u.pathname.replace(/\/+$/, ''))
  }
  if (out.length > 3) throw bad('最多填 3 个下载源')
  return [...new Set(out)]
}
