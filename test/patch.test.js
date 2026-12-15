import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blobPath } from '../src/download.js'
import { Library, loadCatalog } from '../src/library.js'
import { ensureBuiltBlob, pieces } from '../src/patch.js'
import { MAX_WHOLE_UNCENSORED, validModel } from '../src/remote.js'

const sha = buf => createHash('sha256').update(buf).digest('hex')

// A 6 MB "official" file and a community build of it with two regions replaced (one larger than a download piece).
const official = randomBytes(6 << 20)
const built = Buffer.from(official)
const RANGES = [[1000, 3000], [2 << 20, (2 << 20) + 5]]
for (const [off, len] of RANGES) randomBytes(len).copy(built, off)

async function serve(t, files) {
  const hits = []
  const srv = createServer((req, res) => {
    const body = files[req.url]
    if (!body) { res.statusCode = 404; return res.end() }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '')
    hits.push({ url: req.url, range: req.headers.range || '' })
    if (!m) return res.end(body)
    const start = Number(m[1])
    const end = m[2] ? Number(m[2]) : body.length - 1
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${body.length}` })
    res.end(body.subarray(start, end + 1))
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const url = p => `http://127.0.0.1:${srv.address().port}${p}`
  return { hits, url }
}

const fileEntry = (ranges = RANGES, target = built) => ({
  path: 'built.gguf', size: target.length, sha256: sha(target),
  base: { repo: 'unsloth/x', revision: 'a'.repeat(40), path: 'x.gguf', size: official.length, sha256: sha(official), ranges },
})

async function tmp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-patch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'blobs')
}

test('a community build is made from the official file plus the changed ranges only', async t => {
  const { hits, url } = await serve(t, { '/official': official, '/built': built })
  const blobsDir = await tmp(t)
  let fetched = 0
  const f = fileEntry()
  const out = await ensureBuiltBlob({ blobsDir, file: f, signal: new AbortController().signal, onBytes: n => { fetched += n },
    baseSources: [{ name: '魔搭', url: url('/official') }], sources: [{ name: 'HF 镜像', url: url('/built') }] })
  assert.ok((await readFile(out)).equals(built))
  const fromBuilt = hits.filter(h => h.url === '/built')
  assert.ok(fromBuilt.every(h => h.range), 'the community file is only read by range')
  assert.equal(fetched, official.length + 3000 + (2 << 20) + 5)
  assert.ok(!existsSync(blobPath(blobsDir, f.base.sha256)), 'an official file fetched only for this is not left behind')
})

test('an official file the user already has is kept and only the ranges are downloaded', async t => {
  const { hits, url } = await serve(t, { '/official': official, '/built': built })
  const blobsDir = await tmp(t)
  const f = fileEntry()
  await mkdir(blobsDir, { recursive: true })
  await writeFile(blobPath(blobsDir, f.base.sha256), official)
  const lib = new Library({ blobs: blobsDir, models: join(blobsDir, '..', 'models') }, [])
  const m = { files: [f] }
  assert.equal(await lib.remainingBytes(m), 3000 + (2 << 20) + 5, 'only the ranges are left to fetch')
  assert.equal(await lib.roomBytes(m), built.length, 'a full copy still needs the disk space of the whole file')
  await ensureBuiltBlob({ blobsDir, file: f, signal: new AbortController().signal,
    baseSources: [{ name: '魔搭', url: url('/official') }], sources: [{ name: 'HF 镜像', url: url('/built') }] })
  assert.equal(hits.filter(h => h.url === '/official').length, 0)
  assert.ok((await readFile(blobPath(blobsDir, f.base.sha256))).equals(official), 'the official file is untouched')
  assert.ok((await readFile(blobPath(blobsDir, f.sha256))).equals(built))
})

test('a wrong range list never installs a wrong file, and never falls back to the whole file', async t => {
  const { hits, url } = await serve(t, { '/official': official, '/built': built })
  const blobsDir = await tmp(t)
  const f = fileEntry([[1000, 3000]]) // misses the second change
  await assert.rejects(ensureBuiltBlob({ blobsDir, file: f, signal: new AbortController().signal,
    baseSources: [{ name: '魔搭', url: url('/official') }], sources: [{ name: 'HF 镜像', url: url('/built') }] }), /请更新插件/)
  assert.ok(hits.filter(h => h.url === '/built').every(h => h.range === 'bytes=1000-3999'), 'only the listed range was read')
  assert.ok(!existsSync(blobPath(blobsDir, f.sha256)))
  assert.ok(!existsSync(`${blobPath(blobsDir, f.sha256)}.patch`), 'a wrong result is not kept')
})

test('a file identical to the official one comes from the official source', async t => {
  const { hits, url } = await serve(t, { '/official': official })
  const blobsDir = await tmp(t)
  const f = fileEntry([], official)
  const out = await ensureBuiltBlob({ blobsDir, file: f, signal: new AbortController().signal,
    baseSources: [{ name: '魔搭', url: url('/official') }], sources: [{ name: 'HF 镜像', url: url('/nowhere') }] })
  assert.ok((await readFile(out)).equals(official))
  assert.ok(hits.every(h => h.url === '/official'))
})

test('ranges are fetched in pieces small enough to run in parallel', () => {
  assert.deepEqual(pieces([[10, 5]]), [[10, 5]])
  assert.deepEqual(pieces([[0, (2 << 20) + 1]]), [[0, 2 << 20], [2 << 20, 1]])
})

test('the catalog rules for a built file', () => {
  const catalog = loadCatalog()
  const m = catalog.find(x => x.id === 'qwen4-35b-a3b-q4-heretic')
  assert.ok(validModel(m))
  // Every uncensored build is a patch of an official Unsloth file the plugin itself ships (2026-12-15), except small
  // models that come whole (2026-12-16).
  const officialFiles = catalog.filter(x => !x.uncensored).flatMap(x => x.files.map(f => ({ ...f, repo: x.repo, revision: x.revision })))
  const whole = x => x.files.reduce((a, f) => a + f.size, 0) <= MAX_WHOLE_UNCENSORED && x.files.every(f => !f.base)
  assert.ok(catalog.some(x => x.uncensored && whole(x)), 'the small 2B build is listed whole')
  for (const u of catalog.filter(x => x.uncensored && !whole(x))) {
    for (const f of u.files) {
      const o = officialFiles.find(o => o.sha256 === f.base?.sha256 && o.repo === f.base.repo && o.revision === f.base.revision && o.path === f.base.path && o.size === f.base.size)
      assert.ok(o, `${u.id}: ${f.path} is built on an official file in the list`)
      assert.ok(o.repo.startsWith('unsloth/'))
    }
  }
  assert.equal(validModel({ ...m, files: [m.files[0], { ...m.files[1], base: undefined }] }), false, 'a large uncensored file without a base is refused')
  const small = catalog.find(x => x.id === 'qwen3.5-2b-unc')
  assert.ok(validModel(small), 'a small uncensored model may come whole')
  const big = { ...small.files[0], size: MAX_WHOLE_UNCENSORED + 1 }
  assert.equal(validModel({ ...small, files: [big], residentBytes: big.size }), false, 'but not one over 2 GB')
  const withBase = base => validModel({ ...m, files: [{ ...m.files[0], base: { ...m.files[0].base, ...base } }, m.files[1]] })
  assert.equal(withBase({ size: 1 }), false, 'same size only')
  assert.equal(withBase({ ranges: [[10, 5], [12, 5]] }), false, 'no overlap')
  assert.equal(withBase({ ranges: [[20, 5], [10, 5]] }), false, 'sorted')
  assert.equal(withBase({ ranges: [[0, m.files[0].size]] }), false, 'a patch covering most of the file is refused')
  assert.equal(withBase({ ranges: [] }), false, 'a different file needs ranges')
  assert.equal(withBase({ repo: '../x' }), false)
  // A base outside Unsloth could turn any large file into a "patch" of itself and skip the 2 GB rule.
  const self = { ...m.files[0], base: { ...m.files[0].base, repo: 'someone/x', sha256: m.files[0].sha256, ranges: [] } }
  assert.equal(validModel({ ...m, files: [self, m.files[1]] }), false, 'only Unsloth files are bases')
  assert.equal(validModel({ ...m, files: [m.files[0], { ...m.files[1], base: { ...m.files[1].base, ranges: [[0, 1]] } }] }), false, 'an identical file has no ranges')
})

test('the official model and a build of it downloading at once: the official file is never changed', async t => {
  const { url } = await serve(t, { '/official': official, '/built': built })
  const blobsDir = await tmp(t)
  const f = fileEntry()
  const signal = new AbortController().signal
  const { ensureBlob } = await import('../src/download.js')
  const [a, b] = await Promise.all([
    ensureBlob({ blobsDir, sha256: f.base.sha256, size: official.length, signal, sources: [{ name: '魔搭', url: url('/official') }] }),
    ensureBuiltBlob({ blobsDir, file: f, signal, baseSources: [{ name: '魔搭', url: url('/official') }], sources: [{ name: 'HF 镜像', url: url('/built') }] }),
  ])
  assert.ok((await readFile(b)).equals(built))
  // Whichever goes first, the official job ends with the official bytes: it is never moved or patched under it.
  assert.ok((await readFile(a)).equals(official))
  // Two jobs making the same build wait for each other instead of writing one file together.
  await rm(b)
  const both = await Promise.all([1, 2].map(() => ensureBuiltBlob({ blobsDir, file: f, signal, baseSources: [{ name: '魔搭', url: url('/official') }], sources: [{ name: 'HF 镜像', url: url('/built') }] })))
  for (const p of both) assert.ok((await readFile(p)).equals(built))
})

test('a source that ignores ranges fails plainly and keeps the copy for the next try', async t => {
  const blobsDir = await tmp(t)
  const srv = createServer((req, res) => res.end(req.url === '/official' ? official : built)) // never answers 206
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const url = p => `http://127.0.0.1:${srv.address().port}${p}`
  const f = fileEntry()
  await assert.rejects(ensureBuiltBlob({ blobsDir, file: f, signal: new AbortController().signal,
    baseSources: [{ name: '魔搭', url: url('/official') }], sources: [{ name: 'HF 镜像', url: url('/built') }] }), /补丁下载失败.*稍后重试/)
  assert.ok(existsSync(`${blobPath(blobsDir, f.sha256)}.patch`), 'the official copy stays for the retry')
})

test('cancelling while another job holds the same file stops at once', async t => {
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

test('disk space: ranges written over a copy in progress need no new space', async t => {
  const blobsDir = await tmp(t)
  const f = fileEntry()
  await mkdir(blobsDir, { recursive: true })
  await writeFile(`${blobPath(blobsDir, f.sha256)}.patch`, official)
  const lib = new Library({ blobs: blobsDir, models: join(blobsDir, '..', 'models') }, [])
  assert.equal(await lib.roomBytes({ files: [f] }), 0)
  assert.equal(await lib.remainingBytes({ files: [f] }), 3000 + (2 << 20) + 5)
})

test('the catalog rejects numbers and types that only look right', () => {
  const m = loadCatalog().find(x => x.id === 'qwen4-35b-a3b-q4-heretic')
  const withBase = base => validModel({ ...m, files: [{ ...m.files[0], base: { ...m.files[0].base, ...base } }, m.files[1]] })
  assert.equal(withBase({ ranges: [[2 ** 53, 1]] }), false)
  assert.equal(withBase({ ranges: [[0.5, 1]] }), false)
  assert.equal(withBase({ repo: ['unsloth/Qwen4-35B-A3B-GGUF'] }), false)
  assert.equal(withBase({ sha256: [m.files[0].base.sha256] }), false)
  assert.equal(withBase({ revision: [m.files[0].base.revision] }), false)
})
