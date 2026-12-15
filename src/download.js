// Resumable, verified downloads. Every file is stored once as blobs/<sha256> (only after its hash matched) and
// hard-linked into place, so files shared between models (the Qwen4 per-layer embedding shard) download once.
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { copyFile, link, mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'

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
      ...own.map(base => ({ name: `你的下载源 ${new URL(base).host}`, url: `${base}/${repo}/resolve/${revision}/${p}` })),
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

/** Fetch url into part, resuming from its current size. Feeds every byte (old and new) into hash. */
async function fetchInto(url, part, hash, { signal, onBytes, slow }) {
  let offset = await sizeOf(part)
  const stalled = new AbortController()
  const tooSlow = new AbortController()
  let timer = setTimeout(() => stalled.abort(), STALL_MS)
  const bump = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(), STALL_MS) }
  let windowBytes = 0
  const slowTimer = slow ? setInterval(() => { if (windowBytes < slow.minBytes) tooSlow.abort(); windowBytes = 0 }, slow.windowMs) : null
  const both = AbortSignal.any([signal, stalled.signal, tooSlow.signal])
  try {
    const res = await fetch(url, { headers: offset ? { range: `bytes=${offset}-` } : {}, redirect: 'follow', signal: both })
    if (res.status === 416) return
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    if (offset && res.status !== 206) {
      await rm(part, { force: true })
      offset = 0
    }
    if (offset) {
      for await (const chunk of createReadStream(part, { highWaterMark: 4 << 20, signal })) hash.update(chunk)
    }
    const out = createWriteStream(part, { flags: offset ? 'a' : 'w' })
    await pipeline(res.body, async function* (source) {
      for await (const chunk of source) {
        bump()
        windowBytes += chunk.length
        hash.update(chunk)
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

/**
 * Blobs being written right now, by path, so two jobs never write the same blob (two Qwen4 quants sharing a file, or
 * a community build made from an official file another download is fetching). The holder may also move or replace
 * the blob: a waiter always looks again after the lock is released.
 */
const locks = new Map()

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
export async function fetchBlob(o, target) {
  await mkdir(o.blobsDir, { recursive: true })
  const part = `${target}.part`
  let lastError = null
  const mismatched = new Set()
  const restarted = new Set()
  for (let round = 0; round < ROUNDS; round++) {
    for (const [i, source] of o.sources.entries()) {
      if (mismatched.has(source.name)) continue
      // First round only, and only when another source is left to try: later rounds take whatever speed there is.
      const slow = round === 0 && o.sources.slice(i + 1).some(s => !mismatched.has(s.name)) ? (o.slow ?? SLOW) : null
      if (o.signal.aborted) throw new Error('已取消')
      o.onSource?.(source.name)
      const hash = createHash('sha256')
      const before = await sizeOf(part)
      try {
        await fetchInto(source.url, part, hash, { signal: o.signal, onBytes: o.onBytes, slow })
      } catch (err) {
        if (o.signal.aborted) throw err
        lastError = err
        continue
      }
      const got = await sizeOf(part)
      if (got < o.size) { lastError = new Error(`文件不完整（${got}/${o.size}）`); continue }
      const digest = got === before && before > 0 ? await hashFile(part, { signal: o.signal }) : hash.digest('hex')
      if (got !== o.size || digest !== o.sha256.toLowerCase()) {
        await rm(part, { force: true })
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

/** Node's fetch says "fetch failed" for every network problem; say what a beginner can do instead. */
export function plainNetError(err) {
  const msg = String(err?.message || '')
  const code = String(err?.cause?.code || '')
  if (!msg) return '所有下载源都不可用'
  if (msg === 'fetch failed' || /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR/.test(code)) return '连不上下载服务器，请检查网络后重试（已下载的部分会保留）'
  if (/^HTTP (403|404|410)$/.test(msg)) return `下载地址失效了（${msg}），请更新插件后再试`
  return msg
}

/** Put a verified blob at dest: hard link when possible (no extra disk), else copy. */
export async function placeBlob(blob, dest) {
  await mkdir(dirname(dest), { recursive: true })
  await rm(dest, { force: true })
  try {
    await link(blob, dest)
  } catch {
    await copyFile(blob, dest)
  }
}

/**
 * Adopt a file the user already has: verify its hash against the current and known older uploads,
 * then link (or copy) it into the blob store.
 * @returns {Promise<string|null>} the matching sha256, or null when the file is not one we know
 */
export async function adoptFile(file, { blobsDir, sha256s, size, signal, onBytes }) {
  // Always hash the user's file: an earlier import hard-linked it into the store, so if another app rewrote it,
  // the cached blob changed with it and must not be trusted just because it exists.
  const accepted = sha256s.map(h => h.toLowerCase())
  if ((await sizeOf(file)) !== size) return null
  const digest = await hashFile(file, { signal, onBytes })
  if (!accepted.includes(digest)) return null
  await mkdir(blobsDir, { recursive: true })
  await placeBlob(file, blobPath(blobsDir, digest))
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
