// Resuming a download: the part on disk is only continued by a source that says it continues there.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureBlob } from '../src/download.js'

const body = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251))
const sha = createHash('sha256').update(body).digest('hex')

/** Serve `body` at paths that behave differently; `sent` counts the bytes each path wrote. */
async function serve(sent) {
  const srv = createServer((req, res) => {
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0)
    const write = (status, headers, data) => { sent[req.url] = (sent[req.url] || 0) + data.length; res.writeHead(status, headers); res.end(data) }
    const range = from => ({ 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` })
    if (req.url === '/good') return write(start ? 206 : 200, start ? range(start) : { 'content-length': body.length }, body.subarray(start))
    // Says 206 but starts from the beginning again.
    if (req.url === '/from-zero') return write(start ? 206 : 200, start ? range(0) : {}, body)
    // Says 206 and nothing about where it starts.
    if (req.url === '/silent') return write(start ? 206 : 200, {}, body.subarray(start))
    // Another upload: 7 bytes longer.
    if (req.url === '/longer') return write(200, { 'content-length': body.length + 7 }, Buffer.alloc(body.length + 7, 1))
    if (req.url === '/other-upload') return write(206, { 'content-range': `bytes ${start}-${body.length + 6}/${body.length + 7}` }, Buffer.alloc(10, 1))
    // Continues correctly, 50 KB a time, then drops the line.
    if (req.url === '/flaky') {
      res.writeHead(start ? 206 : 200, start ? range(start) : { 'content-length': body.length })
      res.write(body.subarray(start, start + 50_000), () => (start + 50_000 >= body.length ? res.end() : setTimeout(() => res.destroy(), 40)))
      return
    }
    // Refuses any range, as if the file had ended, but sends the whole file when asked from the start.
    if (req.url === '/refuse') return start ? write(416, {}, Buffer.alloc(0)) : write(200, { 'content-length': body.length }, body)
    res.writeHead(404); res.end()
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  srv.unref() // a failed assertion must not leave the test run waiting on this server
  return { srv, url: path => `http://127.0.0.1:${srv.address().port}${path}` }
}

async function withPart(bytes) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-dl-'))
  const blobs = join(dir, 'b')
  await mkdir(blobs, { recursive: true })
  if (bytes) await writeFile(join(blobs, `${sha}.part`), body.subarray(0, bytes))
  return { dir, blobs }
}

const fetchIt = (blobs, sources, seen = [], onBytes) => ensureBlob({ blobsDir: blobs, sha256: sha, size: body.length, signal: new AbortController().signal, sources, onSource: n => seen.push(n), onBytes })

test('a source that does not continue where the part stops is passed over, and the part is kept for the next', async () => {
  for (const path of ['/from-zero', '/silent']) {
    const sent = {}
    const { srv, url } = await serve(sent)
    const { dir, blobs } = await withPart(100_000)
    const seen = []
    const out = await fetchIt(blobs, [{ name: 'odd', url: url(path) }, { name: 'good', url: url('/good') }], seen)
    assert.deepEqual(await readFile(out), body, path)
    assert.equal(sent['/good'], body.length - 100_000, 'the good source only sent what was missing')
    // Reading the old part back is shown as its own step, and done once, not again for every source.
    assert.deepEqual(seen, ['odd', '核对文件', 'odd', 'good'])
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('when no source can continue the part, the download starts over instead of failing for good', async () => {
  const sent = {}
  const { srv, url } = await serve(sent)
  const { dir, blobs } = await withPart(100_000)
  assert.deepEqual(await readFile(await fetchIt(blobs, [{ name: 'only', url: url('/silent') }])), body)
  srv.close()
  await rm(dir, { recursive: true, force: true })
})

test('another length in the range is another upload; a whole answer of another length is a bad answer, and neither is kept', async () => {
  const sent = {}
  const { srv, url } = await serve(sent)
  const { dir, blobs } = await withPart(0)
  assert.deepEqual(await readFile(await fetchIt(blobs, [{ name: 'longer', url: url('/longer') }, { name: 'good', url: url('/good') }])), body)
  // A login page instead of the file: a network problem, not a reason to update the plugin.
  const again = await withPart(0)
  await assert.rejects(fetchIt(again.blobs, [{ name: 'longer', url: url('/longer') }]), /大小对不上/)
  // The part is resumed and the source speaks of a file 7 bytes longer: that one is another upload.
  const third = await withPart(100_000)
  await assert.rejects(fetchIt(third.blobs, [{ name: 'other', url: url('/other-upload') }]), /上游被更新了/)
  assert.equal((await readFile(join(third.blobs, `${sha}.part`))).length, 100_000, 'the part is kept')
  srv.close()
  for (const d of [dir, again.dir, third.dir]) await rm(d, { recursive: true, force: true })
})

test('a source that cannot continue the part does not throw away what a flaky source keeps adding', async () => {
  const sent = {}
  const { srv, url } = await serve(sent)
  const { dir, blobs } = await withPart(100_000)
  const sources = [{ name: 'silent', url: url('/silent') }, { name: 'flaky', url: url('/flaky') }]
  // The flaky source gives 50 KB a time and drops the line: the part only ever grows.
  let last = 100_000
  for (let i = 0; i < 3; i++) {
    const out = await fetchIt(blobs, sources).catch(() => null)
    if (out) { assert.deepEqual(await readFile(out), body); last = body.length; break }
    const now = (await readFile(join(blobs, `${sha}.part`)).catch(() => Buffer.alloc(0))).length
    assert.ok(now > last, `grew from ${last} to ${now}`)
    last = now
  }
  assert.equal(last, body.length)
  srv.close()
  await rm(dir, { recursive: true, force: true })
})

test('a complete part left on disk is checked and used without downloading again', async () => {
  const sent = {}
  const { srv, url } = await serve(sent)
  const { dir, blobs } = await withPart(body.length)
  const srv416 = createServer((req, res) => { res.writeHead(416); res.end() })
  await new Promise(r => srv416.listen(0, '127.0.0.1', r))
  assert.deepEqual(await readFile(await fetchIt(blobs, [{ name: 'done', url: `http://127.0.0.1:${srv416.address().port}/f` }])), body)
  srv.close(); srv416.close()
  await rm(dir, { recursive: true, force: true })
})

test('a 416 to a part shorter than the file is not taken as finished: with no other source, it starts over', async () => {
  const sent = {}
  const { srv, url } = await serve(sent)
  const { dir, blobs } = await withPart(100_000)
  // Another source can continue it: the part is kept.
  assert.deepEqual(await readFile(await fetchIt(blobs, [{ name: 'refuse', url: url('/refuse') }, { name: 'good', url: url('/good') }])), body)
  assert.equal(sent['/good'], body.length - 100_000, 'the part was continued, not thrown away')
  // Only the refusing source: the part used to stay forever and every retry failed the same way.
  const alone = await withPart(100_000)
  assert.deepEqual(await readFile(await fetchIt(alone.blobs, [{ name: 'refuse', url: url('/refuse') }])), body)
  await rm(alone.dir, { recursive: true, force: true })
  srv.close()
  await rm(dir, { recursive: true, force: true })
})

test('starting over takes the dropped bytes back off the progress count', async () => {
  const sent = {}
  const { srv, url } = await serve(sent)
  const { dir, blobs } = await withPart(100_000)
  let done = 100_000 // what the page shows before the download starts: the part already on disk
  let most = done
  await fetchIt(blobs, [{ name: 'only', url: url('/silent') }], [], n => { done += n; most = Math.max(most, done) })
  assert.equal(done, body.length)
  assert.ok(most <= body.length, `never past 100% (peak ${most})`)
  srv.close()
  await rm(dir, { recursive: true, force: true })
})

test('what one source answered is not hidden by the last one being out of reach', async () => {
  // huggingface.co, the last source of every file, cannot be reached from China: its failure used to be the message.
  const { srv, url } = await serve({})
  const { dir, blobs } = await withPart(0)
  await assert.rejects(fetchIt(blobs, [{ name: 'gone', url: url('/nowhere') }, { name: 'Hugging Face', url: 'http://127.0.0.1:9/' }]), /地址失效了（HTTP 404）/)
  await assert.rejects(fetchIt(blobs, [{ name: 'Hugging Face', url: 'http://127.0.0.1:9/' }]), /连不上下载服务器/)
  srv.close()
  await rm(dir, { recursive: true, force: true })
})

test('the failure told is the last one, not something from an earlier round', async () => {
  // The first round finds the source too slow; then the line is gone.
  let n = 0
  const srv = createServer((req, res) => {
    if (n++) return res.destroy()
    res.writeHead(200, { 'content-length': body.length })
    res.write(body.subarray(0, 10))
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  srv.unref()
  const { dir, blobs } = await withPart(0)
  const u = `http://127.0.0.1:${srv.address().port}/x`
  await assert.rejects(ensureBlob({ blobsDir: blobs, sha256: sha, size: body.length, signal: new AbortController().signal, slow: { windowMs: 100, minBytes: 1000 }, sources: [{ name: 'a', url: u }, { name: 'b', url: 'http://127.0.0.1:9/' }] }), /连不上下载服务器/)
  assert.ok(n > 1)
  srv.closeAllConnections()
  srv.close()
  await rm(dir, { recursive: true, force: true })
})
