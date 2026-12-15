// Whole files from slow overseas mirrors, fetched as many byte ranges in parallel. hf-mirror throttles each
// connection hard (0.1 MB/s measured on a Windows PC in China that gets 88 MB/s from ModelScope, 2026-12-15) while
// eight connections together reach about 1.5 MB/s. Only small files are allowed this way (the 2 GB exception for
// small uncensored builds, src/remote.js): anything larger is too slow even in parallel.
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { blobPath, hashFile, withLock } from './download.js'
import { fetchPieces, pieces } from './patch.js'

/** Pieces already written, kept beside the file so a stopped download resumes where it was. */
async function donePieces(record) {
  try { return new Set(JSON.parse(await readFile(record, 'utf8'))) } catch { return new Set() }
}

/** Pieces fully inside a sequential .part file left by older plugins, which wrote this file from the start. */
async function partPieces(part, size) {
  let got = 0
  try { got = (await stat(part)).size } catch { return [] }
  return pieces([[0, size]]).filter(([at, len]) => at + len <= got).map(([at]) => at)
}

/** Bytes a split download still has to fetch. Also the new disk space it may need: a file set to full size up front
 * is sparse on macOS and Linux, so its unfetched pieces are not on disk yet. */
export async function splitRemaining(blobsDir, f) {
  const work = `${blobPath(blobsDir, f.sha256)}.split`
  const done = existsSync(work) ? await donePieces(`${work}.done`) : new Set(await partPieces(`${blobPath(blobsDir, f.sha256)}.part`, f.size))
  return pieces([[0, f.size]]).filter(([at]) => !done.has(at)).reduce((a, [, len]) => a + len, 0)
}

/**
 * Make sure blobs/<sha256> exists, downloading it as parallel ranges from the sources.
 * @param {{blobsDir:string, sha256:string, size:number, sources:{name:string,url:string}[], signal:AbortSignal, onBytes?:(n:number)=>void, onSource?:(name:string)=>void}} o
 */
export async function ensureSplitBlob(o) {
  const target = blobPath(o.blobsDir, o.sha256)
  return withLock(target, o.signal, () => o.onSource?.('另一个下载任务'), async () => {
    if (existsSync(target)) return target
    const work = `${target}.split`
    const record = `${work}.done`
    let done = await donePieces(record)
    if (!existsSync(work)) {
      await mkdir(o.blobsDir, { recursive: true })
      // Keep what an older plugin already fetched in order; the rest of the file is filled in pieces.
      const part = `${target}.part`
      done = new Set(await partPieces(part, o.size))
      try {
        if (done.size) await rename(part, `${work}.new`)
        const fh = await open(`${work}.new`, done.size ? 'r+' : 'w')
        try { await fh.truncate(o.size) } finally { await fh.close() }
        await writeFile(`${record}.tmp`, JSON.stringify([...done]))
        await rename(`${record}.tmp`, record)
        await rename(`${work}.new`, work)
      } catch (err) {
        // Give an older plugin's partial file back rather than lose it.
        if (done.size) await rename(`${work}.new`, part).catch(() => {})
        else await rm(`${work}.new`, { force: true })
        throw new Error(`没法在硬盘上建下载文件：${err.message}`)
      }
    }
    o.onSource?.(`${o.sources[0]?.name || '下载源'}（多线程）`)
    // The record is rewritten as pieces land, one write at a time, so it never lists a piece not yet on disk.
    let saving = Promise.resolve()
    const save = () => { saving = saving.then(async () => { await writeFile(`${record}.tmp`, JSON.stringify([...done])); await rename(`${record}.tmp`, record) }); return saving }
    try {
      await fetchPieces(work, pieces([[0, o.size]]).filter(([at]) => !done.has(at)), o.sources, o.signal, async ([at, len]) => {
        done.add(at)
        o.onBytes?.(len)
        if (done.size % 16 === 0) await save()
      })
    } catch (err) {
      await save().catch(() => {})
      if (o.signal.aborted) throw err
      throw new Error(`下载失败：${err.message}（已下载的部分会保留，稍后重试即可）`)
    }
    await save()
    o.onSource?.('核对文件')
    if ((await hashFile(work, { signal: o.signal })) !== o.sha256.toLowerCase()) {
      await rm(work, { force: true })
      await rm(record, { force: true })
      throw new Error('下载到的文件和插件记录的版本不一致，请更新插件后再下载。')
    }
    await rename(work, target)
    await rm(record, { force: true })
    return target
  })
}
