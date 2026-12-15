import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blobPath } from '../src/download.js'
import { ensureSplitBlob, splitRemaining } from '../src/split.js'

const sha = buf => createHash('sha256').update(buf).digest('hex')
const file = randomBytes((5 << 20) + 123) // three pieces, the last one short

// Answers ranges; `fail(n)` lets a test break the n-th request.
async function serve(t, body, fail = () => false) {
  let n = 0
  const ranges = []
  const srv = createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '')
    if (!m) return res.end(body)
    if (fail(n++)) { res.statusCode = 500; return res.end() }
    ranges.push(Number(m[1]))
    res.writeHead(206)
    res.end(body.subarray(Number(m[1]), Number(m[2]) + 1))
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  return { ranges, url: `http://127.0.0.1:${srv.address().port}/f` }
}

async function opts(t, url, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-split-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { blobsDir: join(dir, 'blobs'), sha256: sha(file), size: file.length, sources: [{ name: 'mirror', url }], signal: new AbortController().signal, ...extra }
}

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

test('a stopped download resumes with only the missing pieces', async t => {
  const dead = await serve(t, file, () => true)
  const o = await opts(t, dead.url)
  await assert.rejects(ensureSplitBlob(o), /已下载的部分会保留/)
  assert.equal(await splitRemaining(o.blobsDir, { sha256: o.sha256, size: o.size }), file.length)
  // Pretend two pieces made it last time: only the third is fetched now.
  const work = `${blobPath(o.blobsDir, o.sha256)}.split`
  const fh = await open(work, 'r+')
  await fh.write(file, 0, 4 << 20, 0)
  await fh.close()
  await writeFile(`${work}.done`, JSON.stringify([0, 2 << 20]))
  assert.equal(await splitRemaining(o.blobsDir, { sha256: o.sha256, size: o.size }), file.length - (4 << 20))
  const good = await serve(t, file)
  const out = await ensureSplitBlob({ ...o, sources: [{ name: 'mirror', url: good.url }] })
  assert.deepEqual(good.ranges, [4 << 20])
  assert.deepEqual(await readFile(out), file)
})

test('a file that does not match the list is thrown away, not installed', async t => {
  const other = Buffer.from(file)
  other[10] ^= 1
  const s = await serve(t, other)
  const o = await opts(t, s.url)
  await assert.rejects(ensureSplitBlob(o), /版本不一致/)
  const target = blobPath(o.blobsDir, o.sha256)
  assert.equal(existsSync(target) || existsSync(`${target}.split`) || existsSync(`${target}.split.done`), false)
})

test('a partial file from an older plugin is kept: only the pieces after it are fetched', async t => {
  const s = await serve(t, file)
  const o = await opts(t, s.url)
  const target = blobPath(o.blobsDir, o.sha256)
  await mkdir(o.blobsDir, { recursive: true })
  await writeFile(`${target}.part`, file.subarray(0, (2 << 20) + 500)) // one whole piece and a bit
  assert.equal(await splitRemaining(o.blobsDir, { sha256: o.sha256, size: o.size }), file.length - (2 << 20))
  const out = await ensureSplitBlob(o)
  assert.deepEqual(s.ranges.sort((a, b) => a - b), [2 << 20, 4 << 20])
  assert.deepEqual(await readFile(out), file)
  assert.equal(existsSync(`${target}.part`), false)
})

test('a download cancelled before it starts never waits for another job', async t => {
  const s = await serve(t, file)
  const o = await opts(t, s.url)
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(ensureSplitBlob({ ...o, signal: ac.signal }), /已取消/)
  assert.equal(s.ranges.length, 0)
})
