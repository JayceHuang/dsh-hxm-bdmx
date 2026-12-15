// Files built from an official one. Community uncensored builds of a model are often the official quantized file with
// a few tensors replaced (the same layout, size and header), and only Hugging Face hosts them, which is very slow or
// unreachable in China. So a catalog file can name its `base`: the official file, fetched from ModelScope, plus the
// byte ranges that differ, fetched from the file's own sources. The result is checked against the file's SHA-256
// like any download, so a wrong base or range list can never install a different file. Such a file is only ever
// built this way (2026-12-15 decision): downloading it whole from Hugging Face would take days in China.
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { open, rename, rm, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { blobPath, ensureBlob, fetchBlob, hashFile, modelSources, plainNetError, withLock } from './download.js'

const PARALLEL = 16
const PIECE = 2 << 20
const ROUNDS = 3
const STALL_MS = 60_000

export const rangeBytes = b => b.ranges.reduce((a, [, len]) => a + len, 0)

async function sizeOf(file) {
  try { return (await stat(file)).size } catch { return 0 }
}

/**
 * What building a file still costs: bytes to fetch, and new disk space. `partial` counts a half-downloaded official
 * file as done (for "bytes left"); without it the official file counts whole (for "bytes in total").
 */
export async function buildCost(blobsDir, f, { partial = true } = {}) {
  const b = f.base
  const target = blobPath(blobsDir, f.sha256)
  const baseBlob = blobPath(blobsDir, b.sha256)
  if (b.sha256 === f.sha256) {
    const left = existsSync(baseBlob) ? 0 : b.size - (partial ? await sizeOf(`${baseBlob}.part`) : 0)
    return { fetch: left, disk: left }
  }
  // Ranges are written over the copy in place: they fetch bytes but take no new disk space.
  if (existsSync(`${target}.patch`)) return { fetch: rangeBytes(b), disk: 0 }
  // An official file the user keeps is copied whole; one fetched only for this becomes the copy itself.
  if (existsSync(baseBlob)) return { fetch: rangeBytes(b), disk: f.size }
  const baseLeft = b.size - (partial ? await sizeOf(`${baseBlob}.part`) : 0)
  return { fetch: baseLeft + rangeBytes(b), disk: baseLeft }
}

/** Ranges cut into pieces of at most PIECE bytes: on a throttled mirror many small requests in parallel go faster. */
export function pieces(ranges) {
  const out = []
  for (const [offset, len] of ranges) for (let at = 0; at < len; at += PIECE) out.push([offset + at, Math.min(PIECE, len - at)])
  return out
}

/** Fetch one piece into the open file, trying each source in turn. Gives up on a source only when it stalls. */
async function fetchPiece(fh, [offset, len], sources, signal) {
  let lastError = null
  for (let round = 0; round < ROUNDS; round++) {
    for (const s of sources) {
      if (signal.aborted) throw new Error('已取消')
      const stalled = new AbortController()
      let timer = setTimeout(() => stalled.abort(), STALL_MS)
      try {
        const res = await fetch(s.url, { headers: { range: `bytes=${offset}-${offset + len - 1}` }, redirect: 'follow', signal: AbortSignal.any([signal, stalled.signal]) })
        // A server that ignores Range would send the whole file: only an exact partial answer is usable.
        if (res.status !== 206) { await res.body?.cancel(); throw new Error('下载源不支持分段下载') }
        const chunks = []
        let got = 0
        for await (const chunk of res.body) {
          clearTimeout(timer)
          timer = setTimeout(() => stalled.abort(), STALL_MS)
          chunks.push(chunk)
          got += chunk.length
          if (got > len) break
        }
        if (got !== len) throw new Error('补丁片段长度不对')
        // write() may write less than asked: a piece is only done once every byte of it is down.
        const buf = Buffer.concat(chunks)
        for (let at = 0; at < len;) at += (await fh.write(buf, at, len - at, offset + at)).bytesWritten
        return len
      } catch (err) {
        if (signal.aborted) throw err
        lastError = stalled.signal.aborted ? new Error('下载卡住超过 1 分钟') : err
      } finally {
        clearTimeout(timer)
      }
    }
  }
  throw lastError || new Error('补丁片段下载失败')
}

/**
 * Fetch the given pieces into work in parallel. `onPiece` is told each piece once it is written. The first failure
 * stops the other requests before the file is closed.
 */
export async function fetchPieces(work, list, sources, signal, onPiece) {
  const stop = new AbortController()
  const both = AbortSignal.any([signal, stop.signal])
  const queue = [...list]
  const fh = await open(work, 'r+')
  try {
    const worker = async () => {
      while (queue.length) {
        const piece = queue.shift()
        // Not `onPiece?.(await ...)`: optional chaining would skip the fetch itself when nobody listens.
        await fetchPiece(fh, piece, sources, both)
        await onPiece?.(piece)
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(PARALLEL, queue.length) }, () => worker().catch(err => { stop.abort(); throw err })))
    const failed = results.find(r => r.status === 'rejected')
    if (failed) throw failed.reason
  } finally {
    await fh.close()
  }
}

/** Copy the official file to start the build from. A stream, so cancelling stops it at once. */
async function copyBase(baseBlob, tmp, signal) {
  await pipeline(createReadStream(baseBlob, { highWaterMark: 4 << 20 }), createWriteStream(tmp), { signal })
}

/**
 * Make sure blobs/<f.sha256> exists, building it from the base file.
 * Ranges are written in place, so a run stopped half way is resumed by writing every range again: the bytes outside
 * the ranges are the base's either way.
 * @param {{blobsDir:string, file:object, sources:{name:string,url:string}[], baseSources?:{name:string,url:string}[], signal:AbortSignal, onBytes?:(n:number)=>void, onSource?:(name:string)=>void}} o
 * `sources` are where the finished file itself is published: only the changed ranges are read from them.
 */
export async function ensureBuiltBlob(o) {
  const f = o.file
  const b = f.base
  const baseSources = o.baseSources || modelSources(b.repo, b.path, b.revision, 'modelscope')
  // The same bytes as the official file (the shared Qwen4 embedding shard): just fetch the official one.
  if (b.sha256 === f.sha256) return ensureBlob({ ...o, sha256: b.sha256, size: b.size, sources: baseSources })

  const target = blobPath(o.blobsDir, f.sha256)
  // One lock for building and checking: another job making the same file waits and then reuses it.
  return withLock(target, o.signal, () => o.onSource?.('另一个下载任务'), async () => {
    if (existsSync(target)) return target
    const work = `${target}.patch`
    if (!existsSync(work)) await startFromBase(o, work, baseSources)
    o.onSource?.(`${o.sources[0]?.name || '下载源'}（只补改动的部分）`)
    try {
      await fetchPieces(work, pieces(b.ranges), o.sources, o.signal, ([, len]) => o.onBytes?.(len))
    } catch (err) {
      // The copy and the ranges written so far stay, and are reused when the user tries again.
      if (o.signal.aborted) throw err
      throw new Error(`补丁下载失败：${plainNetError(err)}（已下载的部分会保留，稍后重试即可）`)
    }
    o.onSource?.('核对文件')
    if ((await hashFile(work, { signal: o.signal })) !== f.sha256.toLowerCase()) {
      // Never the whole file instead: from Hugging Face that takes days in China. A wrong result means the list or an
      // upstream file changed, which only a plugin update fixes.
      await rm(work, { force: true })
      throw new Error('补好的文件和插件记录的版本对不上，可能是作者更新了文件。请更新插件后再下载。')
    }
    await rename(work, target)
    return target
  })
}

/** Put a copy of the official file at work, holding the official file's lock so nobody fetches or moves it meanwhile. */
async function startFromBase(o, work, baseSources) {
  const b = o.file.base
  const baseBlob = blobPath(o.blobsDir, b.sha256)
  await rm(`${work}.tmp`, { force: true })
  await withLock(baseBlob, o.signal, () => o.onSource?.('另一个下载任务'), async () => {
    // Decided inside the lock: an official file present now belongs to someone (an installed model, or the download
    // that just finished), so it is copied and left alone. One fetched here only for this becomes the copy itself.
    if (existsSync(baseBlob)) {
      o.onSource?.('复制官方文件')
      await copyBase(baseBlob, `${work}.tmp`, o.signal)
    } else {
      await fetchBlob({ ...o, sha256: b.sha256, size: b.size, sources: baseSources }, baseBlob)
      await rename(baseBlob, `${work}.tmp`)
    }
  })
  await rename(`${work}.tmp`, work)
}
