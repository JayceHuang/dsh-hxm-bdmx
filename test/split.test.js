import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blobPath } from '../src/download.js'
import { loadCatalog } from '../src/library.js'
import { ensureSplitBlob, pieces, splitCost } from '../src/split.js'

const sha = buf => createHash('sha256').update(buf).digest('hex')
const file = randomBytes((5 << 20) + 123) // three pieces, the last one short

/** Answers ranges of `body`. `odd(n, start, res, slice)` may answer the n-th request itself (returns true). */
async function serve(t, body, odd = () => false) {
  let n = 0
  const ranges = []
  const sockets = new Set()
  const srv = createServer((req, res) => {
    sockets.add(req.socket)
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '')
    if (!m) return res.end(body)
    const [start, end] = [Number(m[1]), Number(m[2])]
    const slice = body.subarray(start, end + 1)
    if (odd(n++, start, res, slice)) return
    ranges.push(start)
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${body.length}`, 'content-length': slice.length })
    res.end(slice)
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => { srv.closeAllConnections(); srv.close() })
  return { ranges, sockets, url: `http://127.0.0.1:${srv.address().port}/f` }
}
const refuse = status => (n, start, res) => { res.writeHead(status); res.end(); return true }

async function opts(t, url, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-split-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { blobsDir: join(dir, 'blobs'), sha256: sha(file), size: file.length, sources: [{ name: 'mirror', url }], signal: new AbortController().signal, waitMs: 1, ...extra }
}
const left = async o => (await splitCost(o.blobsDir, { sha256: o.sha256, size: o.size })).fetch

test('a whole file is fetched as parallel pieces and checked', async t => {
  const s = await serve(t, file)
  let bytes = 0
  const o = await opts(t, s.url, { onBytes: n => { bytes += n } })
  const out = await ensureSplitBlob(o)
  assert.deepEqual(await readFile(out), file)
  assert.equal(bytes, file.length)
  assert.equal(s.ranges.length, 3)
  assert.equal(existsSync(`${out}.split`) || existsSync(`${out}.split.done`), false)
})

test('pieces cover the file once, and no listed file takes more requests than Hugging Face allows in 5 minutes', () => {
  const G = 1024 ** 3
  assert.deepEqual(pieces((2 << 20) + 1), [[0, 2 << 20], [2 << 20, 1]])
  // The record of a stopped 0.1.9 to 0.1.12 download of the 2B build counts in 2 MB pieces: those must stay.
  assert.equal(pieces(1270809024)[1][0], 2 << 20)
  assert.equal(pieces(24 * G)[1][0], 16 << 20)
  for (const m of loadCatalog().filter(m => m.source === 'hf')) {
    for (const f of m.files) {
      const list = pieces(f.size)
      assert.equal(list.reduce((end, [at, len]) => (assert.equal(at, end), at + len), 0), f.size, f.path)
      assert.ok(list.length < 3000, `${f.path}: ${list.length} requests`)
    }
  }
})

test('a stopped download resumes with only the missing pieces', async t => {
  const dead = await serve(t, file, refuse(500))
  const o = await opts(t, dead.url)
  await assert.rejects(ensureSplitBlob(o), /HTTP 500.*已下载的部分会保留/)
  assert.equal(await left(o), file.length)
  // Pretend two pieces made it last time: only the third is fetched now.
  const work = `${blobPath(o.blobsDir, o.sha256)}.split`
  const fh = await open(work, 'r+')
  await fh.write(file, 0, 4 << 20, 0)
  await fh.close()
  await writeFile(`${work}.done`, JSON.stringify([0, 2 << 20]))
  assert.equal(await left(o), file.length - (4 << 20))
  const good = await serve(t, file)
  const out = await ensureSplitBlob({ ...o, sources: [{ name: 'mirror', url: good.url }] })
  assert.deepEqual(good.ranges, [4 << 20])
  assert.deepEqual(await readFile(out), file)
})

test('a cancelled run keeps every byte it brought, also of begun pieces, and takes no more disk than that', async t => {
  const ac = new AbortController()
  // The first piece arrives whole, the second stops after 700 KB, the third never answers. Then the user cancels.
  const s = await serve(t, file, (n, start, res, slice) => {
    if (start === 2 << 20) { res.writeHead(206, { 'content-range': `bytes ${start}-${start + slice.length - 1}/${file.length}`, 'content-length': slice.length }); res.write(slice.subarray(0, 700_000)) }
    return start > 0
  })
  let got = 0
  const o = await opts(t, s.url, { signal: ac.signal, onBytes: (n) => { got += n; if (got === (2 << 20) + 700_000) ac.abort() } })
  await assert.rejects(ensureSplitBlob(o))
  assert.equal(await left(o), file.length - (2 << 20) - 700_000)
  // Set to its full size up front, a 25 GB file would take all of it on Windows, and keep it after a cancel.
  assert.equal((await stat(`${blobPath(o.blobsDir, o.sha256)}.split`)).size, (2 << 20) + 700_000)
  const good = await serve(t, file)
  assert.deepEqual(await readFile(await ensureSplitBlob({ ...o, signal: new AbortController().signal, onBytes: null, sources: [{ name: 'mirror', url: good.url }] })), file)
  assert.deepEqual(good.ranges.sort((a, b) => a - b), [(2 << 20) + 700_000, 4 << 20], 'goes on inside the second piece')
})

test('a record that cannot be written does not stop the download', async t => {
  const s = await serve(t, file)
  const o = await opts(t, s.url)
  const work = `${blobPath(o.blobsDir, o.sha256)}.split`
  await mkdir(`${work}.done.tmp`, { recursive: true }) // a folder where the record is written first
  await writeFile(work, '')
  assert.deepEqual(await readFile(await ensureSplitBlob(o)), file)
})

test('a line that drops goes on from the last byte it brought', async t => {
  // Every answer stops after 300 KB: a piece never arrives in one go, and no byte is sent twice.
  let sent = 0
  const s = await serve(t, file, (n, start, res, slice) => {
    if (slice.length <= 300_000) { sent += slice.length; return false }
    sent += 300_000
    res.writeHead(206, { 'content-range': `bytes ${start}-${start + slice.length - 1}/${file.length}`, 'content-length': slice.length })
    res.write(slice.subarray(0, 300_000), () => setTimeout(() => res.destroy(), 30))
    return true
  })
  let bytes = 0
  const o = await opts(t, s.url, { onBytes: n => { bytes += n } })
  assert.deepEqual(await readFile(await ensureSplitBlob(o)), file)
  assert.equal(bytes, file.length, 'progress ends at the size of the file')
  assert.equal(sent, file.length)
})

test('a line slowed to a crawl is swapped for a new one, so the end does not wait for it', async t => {
  // The first request for the second piece gets 1 KB every 20 ms (it would take 40 s); every other one is quick.
  let crawled = 0
  const s = await serve(t, file, (n, start, res, slice) => {
    if (start !== 2 << 20 || crawled++) return false
    res.writeHead(206, { 'content-range': `bytes ${start}-${start + slice.length - 1}/${file.length}`, 'content-length': slice.length })
    let at = 0
    const timer = setInterval(() => { if (res.destroyed) return clearInterval(timer); res.write(slice.subarray(at, at += 1000)) }, 20)
    return true
  })
  const o = await opts(t, s.url, { slowMs: 300 })
  const t0 = Date.now()
  let bytes = 0
  assert.deepEqual(await readFile(await ensureSplitBlob({ ...o, onBytes: n => { bytes += n } })), file)
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`)
  assert.equal(bytes, file.length, 'what the slow line brought is kept')
  assert.equal(s.ranges.length, 3, 'one new request, for the rest of that piece')
})

test('a mirror that takes long to answer is not a slow line', async t => {
  // The first piece comes at once, which sets the pace; the others only start after four times what a slow line gets.
  const s = await serve(t, file, (n, start, res, slice) => {
    if (!start) return false
    setTimeout(() => { res.writeHead(206, { 'content-range': `bytes ${start}-${start + slice.length - 1}/${file.length}`, 'content-length': slice.length }); res.end(slice) }, 800)
    return true
  })
  let asked = 0
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  globalThis.fetch = (...a) => { asked++; return real(...a) }
  const o = await opts(t, s.url, { slowMs: 200 })
  assert.deepEqual(await readFile(await ensureSplitBlob(o)), file)
  assert.equal(asked, 3, 'every piece was asked for once')
})

test('while a source brings something, the next one is not tried', async t => {
  let sent = 0
  const drops = await serve(t, file, (n, start, res, slice) => {
    if (slice.length <= 300_000) return false
    sent += 300_000
    res.writeHead(206, { 'content-range': `bytes ${start}-${start + slice.length - 1}/${file.length}`, 'content-length': slice.length })
    res.write(slice.subarray(0, 300_000), () => setTimeout(() => res.destroy(), 30))
    return true
  })
  let asked = 0
  const other = await serve(t, file, (n, start, res) => { asked++; return refuse(503)(n, start, res) })
  const o = await opts(t, drops.url)
  assert.deepEqual(await readFile(await ensureSplitBlob({ ...o, sources: [{ name: 'a', url: drops.url }, { name: 'b', url: other.url }] })), file)
  assert.equal(asked, 0)
})

test('a source that is down for a moment is asked again, and the next source steps in', async t => {
  const s = await serve(t, file, (n, start, res) => n < 9 && refuse(503)(n, start, res))
  const o = await opts(t, s.url)
  assert.deepEqual(await readFile(await ensureSplitBlob(o)), file)
  const down = await serve(t, file, refuse(503))
  const up = await serve(t, file)
  const o2 = await opts(t, down.url)
  assert.deepEqual(await readFile(await ensureSplitBlob({ ...o2, sources: [{ name: 'a', url: down.url }, { name: 'b', url: up.url }] })), file)
})

test('a source that never brings anything is not asked again for every piece', async t => {
  const big = randomBytes(80 << 20) // 40 pieces for 16 lines
  let asked = 0
  const dead = await serve(t, big, (n, start, res) => { asked++; return refuse(503)(n, start, res) })
  const up = await serve(t, big)
  const o = await opts(t, up.url)
  const out = await ensureSplitBlob({ ...o, sha256: sha(big), size: big.length, sources: [{ name: 'dead', url: dead.url }, { name: 'up', url: up.url }] })
  assert.ok((await readFile(out)).equals(big))
  assert.ok(asked <= 16, `${asked} requests to the dead source for 40 pieces`)
})

test('told there were too many requests, it waits that out instead of giving up', async t => {
  const at = []
  const s = await serve(t, file, (n, start, res) => { if (start) return false; at.push(Date.now()); return at.length <= 2 && refuse(429)(n, start, res) })
  const said = []
  const o = await opts(t, s.url, { waitMs: 5, onStatus: x => said.push(x), onSource: x => said.push(x) })
  assert.deepEqual(await readFile(await ensureSplitBlob(o)), file)
  assert.ok(at[1] - at[0] >= 290 && at[2] - at[1] >= 290, `asked again after ${at[1] - at[0]} and ${at[2] - at[1]} ms`)
  // The page says why nothing moves, and stops saying so once something does.
  assert.ok(said.some(x => x.includes('请求太多')))
  assert.deepEqual(said.slice(-2), ['mirror（多线程）', '核对文件'])
})

test('a source the user added that has another upload of the file is left out before anything is fetched', async t => {
  const other = Buffer.alloc(file.length, 7)
  let served = 0
  const mirror = tag => new Promise((resolve) => {
    const srv = createServer((req, res) => {
      if (req.method === 'HEAD') { res.writeHead(302, { location: '/cdn', ...(tag ? { 'x-linked-etag': tag } : {}) }); return res.end() }
      served++
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range)
      res.writeHead(206, { 'content-range': `bytes ${a}-${b}/${file.length}` }); res.end((tag?.includes(sha(file)) ? file : other).subarray(Number(a), Number(b) + 1))
    })
    srv.listen(0, '127.0.0.1', () => { t.after(() => { srv.closeAllConnections(); srv.close() }); resolve(`http://127.0.0.1:${srv.address().port}/f`) })
  })
  const good = await serve(t, file)
  const run = async (own) => { const o = await opts(t, good.url); return ensureSplitBlob({ ...o, sources: [{ name: '你的下载源', url: own, own: true }, ...o.sources] }) }
  assert.deepEqual(await readFile(await run(await mirror(`"${sha(other)}"`))), file)
  assert.equal(served, 0, 'the wrong one is never read')
  assert.deepEqual(await readFile(await run(await mirror(`"${sha(file)}"`))), file)
  assert.equal(served, 3, 'the right one is')
  // One that does not say what it has can only be judged by the result, and the user is told where to look.
  await assert.rejects(run(await mirror('')), /没有通过核对.*自己填的下载源/)
})

test('an answer that is not the piece we asked for is never written', async t => {
  const say = range => (n, start, res, slice) => { res.writeHead(206, range(start, slice)); res.end(Buffer.alloc(slice.length, 7)); return true }
  const wrong = {
    'from the start again': say((start, slice) => ({ 'content-range': `bytes 1-${slice.length}/${file.length}` })),
    'of another upload': say((start, slice) => ({ 'content-range': `bytes ${start}-${start + slice.length - 1}/${file.length + 7}` })),
    'without saying which': say(() => ({})),
    'the whole file': (n, start, res) => { res.end(Buffer.alloc(file.length, 7)); return true },
  }
  const good = await serve(t, file)
  for (const [what, answer] of Object.entries(wrong)) {
    const bad = await serve(t, file, answer)
    const o = await opts(t, bad.url)
    const out = await ensureSplitBlob({ ...o, sources: [{ name: 'bad', url: bad.url }, { name: 'good', url: good.url }] })
    assert.deepEqual(await readFile(out), file, what)
  }
})

test('the answer of one source is not hidden by another that cannot be reached', async t => {
  // huggingface.co, always the last source, cannot be reached from China at all.
  const s = await serve(t, file, refuse(503))
  const o = await opts(t, s.url)
  await assert.rejects(ensureSplitBlob({ ...o, sources: [...o.sources, { name: 'Hugging Face', url: 'http://127.0.0.1:9/' }] }), /HTTP 503/)
  await assert.rejects(ensureSplitBlob({ ...o, sources: [{ name: 'Hugging Face', url: 'http://127.0.0.1:9/' }] }), /连不上下载服务器/)
})

test('a failed download says what went wrong first, not that the other lines were stopped', async t => {
  // The third piece is gone for good while the first two are still on their way.
  const s = await serve(t, file, (n, start, res) => {
    if (start === 4 << 20) return refuse(404)(n, start, res)
    return true // never answered
  })
  const o = await opts(t, s.url)
  await assert.rejects(ensureSplitBlob(o), (err) => {
    assert.match(err.message, /HTTP 404/)
    assert.doesNotMatch(err.message, /abort/i)
    return true
  })
})

test('a file that does not match the list is thrown away, not installed', async t => {
  const other = Buffer.from(file)
  other[10] ^= 1
  const s = await serve(t, other)
  const o = await opts(t, s.url)
  await assert.rejects(ensureSplitBlob(o), /没有通过核对/)
  const target = blobPath(o.blobsDir, o.sha256)
  assert.equal(existsSync(target) || existsSync(`${target}.split`) || existsSync(`${target}.split.done`), false)
})

test('a partial file from an older plugin is kept: only what comes after it is fetched', async t => {
  const s = await serve(t, file)
  const o = await opts(t, s.url)
  const target = blobPath(o.blobsDir, o.sha256)
  await mkdir(o.blobsDir, { recursive: true })
  await writeFile(`${target}.part`, file.subarray(0, (2 << 20) + 500)) // one whole piece and a bit
  assert.equal(await left(o), file.length - (2 << 20) - 500)
  const out = await ensureSplitBlob(o)
  assert.deepEqual(s.ranges.sort((a, b) => a - b), [(2 << 20) + 500, 4 << 20])
  assert.deepEqual(await readFile(out), file)
  assert.equal(existsSync(`${target}.part`), false)
})

test('disk space already given to a stopped download is not asked for again', async t => {
  const o = await opts(t, 'http://127.0.0.1:9/')
  const work = `${blobPath(o.blobsDir, o.sha256)}.split`
  const f = { sha256: o.sha256, size: o.size }
  assert.deepEqual(await splitCost(o.blobsDir, f), { fetch: file.length, disk: file.length }, 'nothing there yet')
  await mkdir(o.blobsDir, { recursive: true })
  // As plugins up to 0.1.12 left it on Windows: the file has all of its space, and hardly anything in it.
  await writeFile(work, Buffer.alloc(file.length, 1))
  await writeFile(`${work}.done`, JSON.stringify([0]))
  assert.deepEqual(await splitCost(o.blobsDir, f), { fetch: file.length - (2 << 20), disk: 0 })
})

test('a download cancelled before it starts never waits for another job', async t => {
  const s = await serve(t, file)
  const o = await opts(t, s.url)
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(ensureSplitBlob({ ...o, signal: ac.signal }), /已取消/)
  assert.equal(s.ranges.length, 0)
})

test('cancelling while another job holds the same file stops at once', async () => {
  const { withLock } = await import('../src/download.js')
  let release
  const holder = withLock('k', new AbortController().signal, null, () => new Promise(r => { release = r }))
  const ac = new AbortController()
  const waiter = withLock('k', ac.signal, null, async () => 'ran')
  ac.abort()
  await assert.rejects(waiter, /已取消/)
  release()
  await holder
})
