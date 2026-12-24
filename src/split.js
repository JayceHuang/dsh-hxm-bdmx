// Files only Hugging Face has, downloaded whole as many byte ranges in parallel. hf-mirror throttles each connection:
// 0.1 MB/s on one Windows PC in China (2026-12-15), where sixteen together brought about 3 MB/s. Like any download the
// result is checked against its SHA-256 before it is used.
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { blobPath, hashFile, plainNetError, rangeOf, tellingError, withLock } from './download.js'
import { rename } from './paths.js'

const PARALLEL = 16
const STALL_MS = 60_000
/** A piece gives up after this many rounds over all sources in a row that brought nothing (31 s of waiting in all). */
const DRY_ROUNDS = 6
const SAVE_MS = 5_000

/**
 * Small files keep the 2 MB pieces that the record of an already stopped download counts in. Above 2 GB a piece is
 * 16 MB: twice the speed on a good line (80 MB/s against 40, a Mac in China, 2026-12-23), and a 25 GB file stays far
 * below the 3,000 requests per 5 minutes Hugging Face allows one address.
 */
const pieceSize = size => (size > 2 * 1024 ** 3 ? 16 : 2) << 20

/** A file of this size cut into [offset, length] pieces. */
export function pieces(size) {
  const step = pieceSize(size)
  return Array.from({ length: Math.ceil(size / step) }, (_, i) => [i * step, Math.min(step, size - i * step)])
}

/**
 * The chunks of a body until it ends or the signal fires. Node 22.11 (its fetch: undici 6.20) never settles a read that
 * waits for the end of a body when the signal fires, and the cancelled download hung for good (2026-12-23).
 */
async function* chunksOf(body, signal) {
  const reader = body.getReader()
  let abort
  const aborted = new Promise((_, reject) => { abort = () => reject(signal.reason); signal.addEventListener('abort', abort) })
  aborted.catch(() => {})
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted])
      if (done) return
      yield value
    }
  } finally {
    signal.removeEventListener('abort', abort)
    reader.cancel().catch(() => {})
  }
}

/**
 * Fetch one piece into the open file, trying each source in turn, those that have brought something first. A line that
 * ends early goes on from the last byte it brought, on the same source as long as that one brings anything.
 * `have` holds how much of each piece is written; `pace.ms` is what a piece has been taking lately: a line that needs
 * four times that is swapped for a new one, because hf-mirror slows single connections to a crawl (100 KB/s among
 * fifteen at 6 MB/s, 2026-12-23) and the whole download would wait for the last of them.
 */
async function fetchPiece(fh, [offset, len], { sources, size, signal, onBytes, onWait, have, live, pace, waitMs = 1000, slowMs = 15_000 }) {
  const got = () => have.get(offset) || 0
  let why = null

  /** One request. Returns whether it brought anything. */
  const attempt = async (source) => {
    if (signal.aborted) throw new Error('已取消')
    const from = got()
    const drop = new AbortController()
    const either = AbortSignal.any([signal, drop.signal])
    const stall = () => setTimeout(() => { why = new Error('下载卡住超过 1 分钟'); drop.abort() }, STALL_MS)
    let timer = stall()
    // Counted from the first byte: a mirror that takes long to answer is not a slow line. Looked at again and again,
    // because the first lines start before anything is known about the pace.
    let begun = 0
    const slow = setInterval(() => { if (begun && pace.ms && Date.now() - begun > Math.max(slowMs, 4 * pace.ms)) drop.abort() }, Math.min(1000, slowMs))
    try {
      const res = await fetch(source.url, { headers: { range: `bytes=${offset + from}-${offset + len - 1}` }, redirect: 'follow', signal: either })
      // Written only when the answer says it starts where we asked, in a file of our length: one wrong piece spoils
      // the whole file, and that shows only once all of it is here.
      const range = res.status === 206 ? rangeOf(res) : null
      if (range?.start !== offset + from || (range.total && range.total !== size)) {
        await res.body?.cancel()
        throw new Error(res.ok ? '下载源给的不是这个文件，或者不支持分段下载' : `HTTP ${res.status}`)
      }
      for await (const chunk of chunksOf(res.body, either)) {
        clearTimeout(timer)
        timer = stall()
        begun ||= Date.now()
        const data = chunk.subarray(0, len - got())
        // write() may write less than asked.
        for (let at = 0; at < data.length;) at += (await fh.write(data, at, data.length - at, offset + got() + at)).bytesWritten
        have.set(offset, got() + data.length)
        live.add(source)
        onBytes(data.length)
        if (data.length < chunk.length) break // more than we asked for: the rest is not ours
      }
      if (got() < len) why = new Error('下载中途断开')
    } catch (err) {
      // A full or failing disk is not the source's fault: asking again would not help.
      if (signal.aborted || err.syscall === 'write') throw err
      if (!drop.signal.aborted) why = tellingError(why, err)
    } finally {
      clearTimeout(timer)
      clearInterval(slow)
    }
    return got() > from
  }

  for (let dry = 0; dry < DRY_ROUNDS;) {
    const before = got()
    why = null
    for (const s of [...sources].sort((a, b) => live.has(b) - live.has(a))) {
      while (got() < len && await attempt(s));
      if (got() === len) return
    }
    dry = got() > before ? 0 : dry + 1
    if (!dry || dry === DRY_ROUNDS) continue
    // Hugging Face counts requests over 5 minutes, hf-mirror's for all of its users together (its share ran out for
    // two minutes, 2026-12-23): after "too many", only waiting that long helps.
    const full = why?.message === 'HTTP 429'
    if (full) onWait?.()
    await sleep(full ? waitMs * 60 : waitMs * 2 ** (dry - 1), null, { signal })
  }
  throw why || new Error('下载源一直没有给出数据')
}

/** Fetch the pieces in parallel. The first failure stops the rest. */
async function fetchPieces(fh, list, o) {
  const stop = new AbortController()
  const shared = { ...o, signal: AbortSignal.any([o.signal, stop.signal]), live: new Set(), pace: { ms: 0 } }
  const queue = [...list]
  let failure = null
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
    try {
      while (queue.length) {
        const piece = queue.shift()
        const rest = o.have.has(piece[0]) // begun in an earlier run: says nothing about how long a piece takes
        const t0 = Date.now()
        await fetchPiece(fh, piece, shared)
        const ms = Date.now() - t0
        if (!rest) shared.pace.ms = shared.pace.ms ? shared.pace.ms * 0.9 + ms * 0.1 : ms
      }
    } catch (err) {
      // The others now end as "aborted": only the first error says what went wrong.
      failure ??= err
      stop.abort()
    }
  }))
  if (failure) throw failure
}

/**
 * How much of each piece is written, by offset. The record beside the file lists whole pieces as their offset (all
 * that plugins up to 0.1.12 wrote) and begun ones as [offset, bytes].
 */
async function readRecord(record, size) {
  let list = []
  try { list = JSON.parse(await readFile(record, 'utf8')) } catch {}
  const seen = new Map(Array.isArray(list) ? list.map(x => (Array.isArray(x) ? x : [x, Infinity])) : [])
  return new Map(pieces(size).filter(([at]) => seen.get(at) > 0).map(([at, len]) => [at, Math.min(len, seen.get(at))]))
}

/** The same for a .part file older plugins left: they wrote this file in order, from the start. */
async function readPart(part, size) {
  const got = (await stat(part).catch(() => null))?.size || 0
  return new Map(pieces(size).filter(([at]) => at < got).map(([at, len]) => [at, Math.min(len, got - at)]))
}

/** Bytes a split download still has to fetch, and the new disk space it needs: what the file does not hold yet. */
export async function splitCost(blobsDir, f) {
  const blob = blobPath(blobsDir, f.sha256)
  const begun = await stat(`${blob}.split`).catch(() => null)
  const have = begun ? await readRecord(`${blob}.split.done`, f.size) : await readPart(`${blob}.part`, f.size)
  const fetch = f.size - [...have.values()].reduce((a, n) => a + n, 0)
  // Plugins up to 0.1.12 set the file to its full size at once, which on Windows takes all of its space.
  return { fetch, disk: begun ? Math.max(0, f.size - begun.blocks * 512) : fetch }
}

/**
 * Whether a source the user added has the file we want. Hugging Face and its mirrors name a file's SHA-256 before they
 * send it; one that serves another upload of the same length would otherwise show only after all of it is here.
 */
async function hasOurFile(source, sha256, signal) {
  const res = await fetch(source.url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }).catch(() => null)
  const named = /^(?:W\/)?"?([0-9a-f]{64})"?$/i.exec(res?.headers.get('x-linked-etag') || '')?.[1]
  return !named || named.toLowerCase() === sha256.toLowerCase()
}

/**
 * Make sure blobs/<sha256> exists, downloading it as parallel ranges from the sources.
 * @param {{blobsDir:string, sha256:string, size:number, sources:{name:string,url:string,own?:boolean}[], signal:AbortSignal, onBytes?:(n:number)=>void, onSource?:(name:string)=>void, onStatus?:(text:string)=>void, waitMs?:number, slowMs?:number}} o
 */
export async function ensureSplitBlob(o) {
  const target = blobPath(o.blobsDir, o.sha256)
  return withLock(target, o.signal, () => o.onSource?.('另一个下载任务'), async () => {
    if (existsSync(target)) return target
    const work = `${target}.split`
    const record = `${work}.done`
    const part = `${target}.part`
    const write = async (have) => {
      const whole = new Map(pieces(o.size))
      await writeFile(`${record}.tmp`, JSON.stringify([...have].map(([at, n]) => (n === whole.get(at) ? at : [at, n]))), { flush: true })
      await rename(`${record}.tmp`, record)
    }
    if (!existsSync(work)) {
      try {
        await mkdir(o.blobsDir, { recursive: true })
        // The record goes first: until the file is there too, it is made anew from what is on disk.
        await write(await readPart(part, o.size))
        if (existsSync(part)) await rename(part, work)
        else await (await open(work, 'w')).close()
      } catch (err) {
        throw new Error(`没法在硬盘上建下载文件：${plainNetError(err)}`)
      }
    }
    const ours = await Promise.all(o.sources.map(s => !s.own || hasOurFile(s, o.sha256, o.signal)))
    const sources = o.sources.filter((s, i) => ours[i])
    const from = () => o.onSource?.(`${sources[0]?.name || '下载源'}（多线程）`)
    from()
    const have = await readRecord(record, o.size)
    const fh = await open(work, 'r+')
    // Written every few seconds. The data is flushed first: after a power cut the record must not speak of bytes that
    // never reached the disk. A record that cannot be written now is no reason to stop: the next one makes up for it.
    let saving = null
    let savedAt = Date.now()
    const save = () => {
      savedAt = Date.now()
      const now = new Map(have)
      saving ??= fh.datasync().then(() => write(now)).catch(() => {}).finally(() => { saving = null })
      return saving
    }
    try {
      const list = pieces(o.size).filter(([at, len]) => (have.get(at) || 0) < len)
      let waiting = false
      const onWait = () => { waiting = true; o.onStatus?.('下载服务器现在请求太多，暂时不给下。会自动接着下，不用重来') }
      await fetchPieces(fh, list, { ...o, sources, have, onWait, onBytes: (n) => {
        if (waiting) { waiting = false; from() }
        o.onBytes?.(n)
        if (Date.now() - savedAt > SAVE_MS) save()
      } })
    } catch (err) {
      if (o.signal.aborted) throw err
      const why = plainNetError(err)
      throw new Error(`下载失败：${why}${why.includes('会保留') ? '' : '（已下载的部分会保留，稍后重试会接着下）'}`)
    } finally {
      await saving
      await save()
      await fh.close()
    }
    o.onSource?.('核对文件')
    if ((await hashFile(work, { signal: o.signal })) !== o.sha256.toLowerCase()) {
      await rm(work, { force: true })
      await rm(record, { force: true })
      throw new Error('下载到的文件没有通过核对，已经删掉。请再下载一次；还是这样的话，看看设置里有没有自己填的下载源，或者更新插件。')
    }
    await rename(work, target)
    await rm(record, { force: true })
    return target
  })
}
