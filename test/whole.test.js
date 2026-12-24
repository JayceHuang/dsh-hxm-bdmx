// Uncensored builds are downloaded whole and started like any other model (2026-12-23). Plugins 0.1.9 to 0.1.12 made
// the large ones on the user's computer, by patching a copy of the official file.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { modelSources, withLock } from '../src/download.js'
import { Library, loadCatalog } from '../src/library.js'
import { validModel } from '../src/remote.js'

const sha = buf => createHash('sha256').update(buf).digest('hex')
const rev = c => c.repeat(40)

// An official model of two files, and a community build of it: its first file differs, the second is the same one.
const officialA = randomBytes(3 << 20)
const buildA = randomBytes((3 << 20) + 77)
const shared = randomBytes(400_000)
const model = o => ({ rank: 1, tagline: 'x', name: o.id, residentBytes: o.files[0].size, kvBytesPerToken: 1, ...o })
const official = model({ id: 'demo-official', repo: 'unsloth/Demo', revision: rev('a'), files: [
  { path: 'Q/Demo-00001-of-00002.gguf', size: officialA.length, sha256: sha(officialA) },
  { path: 'Q/Demo-00002-of-00002.gguf', size: shared.length, sha256: sha(shared), onDemand: true },
] })
const build = model({ id: 'demo-free', uncensored: true, source: 'hf', repo: 'someone/Demo-Free', revision: rev('b'), files: [
  { path: 'Demo-Free-00001-of-00002.gguf', size: buildA.length, sha256: sha(buildA) },
  { path: 'Demo-Free-00002-of-00002.gguf', size: shared.length, sha256: sha(shared), onDemand: true },
] })

/** Stand in for the web: the bodies by address; every request is written down as "host path". */
function fakeWeb(t, bodies) {
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const asked = []
  globalThis.fetch = async (url, { headers = {} } = {}) => {
    const u = new URL(url)
    asked.push(`${u.host}${u.pathname}`)
    const body = bodies[url]
    if (!body) throw new TypeError('fetch failed')
    const m = /bytes=(\d+)-(\d*)/.exec(headers.range || '')
    if (!m) return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
    const start = Number(m[1])
    const end = m[2] ? Number(m[2]) : body.length - 1
    return new Response(body.subarray(start, end + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${body.length}` } })
  }
  return asked
}
const at = (m, i, host) => modelSources(m.repo, m.files[i].path, m.revision, m.source).find(s => s.url.includes(host)).url

async function library(t, catalog = [official, build]) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-whole-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return new Library({ blobs: join(dir, 'blobs'), models: join(dir, 'models') }, catalog)
}

test('every listed uncensored build is a plain whole download from Hugging Face', () => {
  const list = loadCatalog().filter(m => m.uncensored)
  assert.deepEqual(list.map(m => m.id), ['qwen4-35b-a3b-q4-heretic', 'qwen4-35b-a3b-q3-heretic', 'qwen3.8-27b-unc', 'qwen3.5-9b-unc', 'qwen3.5-4b-unc', 'qwen3.5-2b-unc'])
  for (const m of list) {
    assert.ok(validModel(m), m.id)
    assert.equal(m.source, 'hf', m.id)
    for (const f of m.files) assert.deepEqual(Object.keys(f).filter(k => !['path', 'size', 'sha256', 'onDemand'].includes(k)), [], `${f.path}: nothing but the file itself`)
  }
  // The embedding shard is the official one, byte for byte: ModelScope first, then what the build's own page offers,
  // the user's source included. The other file comes from there only.
  const lib = new Library({ blobs: '/nowhere', models: '/nowhere' })
  const hosts = o => o.sources.map(s => `${new URL(s.url).host} ${/(unsloth|OS-Software)/.exec(s.url)[1]}`)
  for (const m of list.filter(m => m.files.length === 2)) {
    const [own, shared] = m.files.map(f => lib.origin(m, f, ['https://mine.example']))
    assert.equal(own.split, true)
    assert.deepEqual(hosts(own), ['mine.example OS-Software', 'hf-mirror.com OS-Software', 'huggingface.co OS-Software'])
    assert.equal(shared.split, false)
    assert.deepEqual(hosts(shared), ['modelscope.cn unsloth', ...hosts(own)])
    assert.ok([...own.sources, ...shared.sources].every(s => s.url.includes(m.revision) || s.url.includes('modelscope.cn')), 'pinned to the revision the hashes came from')
  }
  // An official model is fetched as before.
  const official = loadCatalog().find(m => m.id === 'qwen4-35b-a3b-q4')
  assert.deepEqual(lib.origin(official, official.files[0]), { split: false, sources: modelSources(official.repo, official.files[0].path, official.revision) })
})

test('its own file comes whole from Hugging Face, the shared one from ModelScope, and nothing is made from the official file', async t => {
  const lib = await library(t)
  const asked = fakeWeb(t, { [at(build, 0, 'hf-mirror')]: buildA, [at(official, 1, 'modelscope')]: shared })
  const job = { done: 0, total: 0, message: '' }
  await lib.download(build, job, new AbortController().signal)
  assert.ok(await lib.installed(build))
  await lib.verify(build)
  assert.ok((await readFile(lib.fileDest(build, build.files[0]))).equals(buildA))
  assert.ok((await readFile(lib.fileDest(build, build.files[1]))).equals(shared))
  assert.deepEqual([job.done, job.total], [buildA.length + shared.length, buildA.length + shared.length])
  assert.ok(asked.length && asked.every(a => a.startsWith('hf-mirror.com/someone/Demo-Free/') || a.startsWith('modelscope.cn/models/unsloth/Demo/resolve/') && a.endsWith('00002-of-00002.gguf')), asked.join('\n'))
  assert.deepEqual((await readdir(lib.paths.blobs)).sort(), [sha(buildA), sha(shared)].sort(), 'only the finished files are left')
})

test('the shared file is not fetched again when the official model is already here, and Hugging Face steps in for hf-mirror', async t => {
  const lib = await library(t)
  await mkdir(lib.paths.blobs, { recursive: true })
  await writeFile(join(lib.paths.blobs, sha(shared)), shared)
  assert.equal(lib.missingBytes(build), buildA.length)
  assert.equal(await lib.remainingBytes(build), buildA.length)
  assert.equal(await lib.roomBytes(build), buildA.length)
  // hf-mirror is down: Hugging Face itself has the file.
  const asked = fakeWeb(t, { [at(build, 0, 'huggingface.co')]: buildA })
  await lib.download(build, { done: 0 }, new AbortController().signal)
  assert.ok(await lib.installed(build))
  assert.ok(asked.every(a => a.includes('someone/Demo-Free')), asked.join('\n'))
})

test('ModelScope without the shared file: the build has its own copy', async t => {
  const lib = await library(t)
  fakeWeb(t, { [at(build, 0, 'hf-mirror')]: buildA, [at(build, 1, 'hf-mirror')]: shared })
  await lib.download(build, { done: 0 }, new AbortController().signal)
  assert.ok(await lib.installed(build))
})

test('a build that shares nothing with a listed official model comes from Hugging Face only', async t => {
  const lib = await library(t, [build])
  assert.equal(lib.origin(build, build.files[1]).split, true)
  const asked = fakeWeb(t, { [at(build, 0, 'hf-mirror')]: buildA, [at(build, 1, 'hf-mirror')]: shared })
  await lib.download(build, { done: 0 }, new AbortController().signal)
  assert.ok(await lib.installed(build))
  assert.ok(asked.every(a => a.startsWith('hf-mirror.com/')))
})

/** A desk on a scratch folder holding `entry` as an installed model. The files are sparse: right size, no disk used. */
async function deskWith(t, entry) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-whole-'))
  process.env.LOCAL_MODEL_HOME = dir
  t.after(async () => { delete process.env.LOCAL_MODEL_HOME; await rm(dir, { recursive: true, force: true }) })
  const { Desk } = await import('../src/desk.js')
  const desk = new Desk({ get: () => null })
  await desk.store.update({ onlineCatalog: false, showUncensored: true })
  if (entry) {
    await mkdir(join(dir, 'models', entry.id), { recursive: true })
    for (const f of entry.files) { const fh = await open(desk.lib.fileDest(entry, f), 'w'); await fh.truncate(f.size); await fh.close() }
    await desk.lib.writeManifest(entry, Object.fromEntries(entry.files.map(f => [f.path.split('/').pop(), f.sha256])))
  }
  return desk
}

test('a large uncensored build withdrawn in 0.1.9 is still listed where it is installed', async t => {
  // SC117's 4-bit build as 0.1.8 listed it. 0.1.9 to 0.1.12 took its record for a bad one, so it vanished from the
  // page of everyone who had it, although it was meant to stay usable.
  const sc117 = { ...loadCatalog().find(m => m.id === 'qwen4-35b-a3b-q4-heretic'), id: 'qwen4-35b-a3b-q4-unc', name: '千问 4 · 35B（4 位 · 去拒答）', repo: 'SC117/Qwen4-35B-A3B-abliterated-UD-GGUF' }
  const desk = await deskWith(t, sc117)
  const m = (await desk.state()).models.find(m => m.id === sc117.id)
  assert.equal(m?.installed, true)
  assert.equal(m.retired, true)
  await assert.rejects(desk.downloadModel(sc117.id), /撤下/)
})

test('a build that 0.1.12 made by patching stays installed: its files are the same as the whole ones', async t => {
  const m = loadCatalog().find(m => m.id === 'qwen4-35b-a3b-q3-heretic')
  const patched = { ...m, files: m.files.map(f => ({ ...f, base: { repo: 'unsloth/Qwen4-35B-A3B-GGUF', revision: rev('9'), path: 'x.gguf', size: f.size, sha256: f.sha256, ranges: [] } })) }
  const desk = await deskWith(t, patched)
  const row = (await desk.state()).models.find(x => x.id === m.id)
  assert.equal(row.installed, true)
  assert.equal(row.retired, false)
  assert.equal(row.overseas, true, 'the page says where a fresh download would come from')
})

test('what an unfinished patch install left is cleared at start, and nothing else is', async t => {
  const desk = await deskWith(t)
  const { blobs } = desk.paths
  await mkdir(blobs, { recursive: true })
  const h = c => c.repeat(64)
  const id = 'qwen4-35b-a3b-q4-heretic'
  const officialPart = `${desk.lib.model('qwen4-35b-a3b-q4').files[0].sha256}.part`
  const keep = [h('a'), `${h('b')}.part`, `${h('c')}.split`, `${h('c')}.split.done`, 'notes.patch']
  const after = async (pending) => {
    for (const n of [...keep, `${h('d')}.patch`, `${h('e')}.patch.tmp`, officialPart]) await writeFile(join(blobs, n), 'x')
    await desk.lib.dropPatchLeftovers(pending)
    const left = (await readdir(blobs)).filter(n => !keep.includes(n)).sort()
    for (const n of left) await rm(join(blobs, n))
    return left
  }
  // The official file it was fetching goes with it: up to 23 GB that only the official model could use.
  assert.deepEqual(await after({ [id]: { autoStart: true } }), [])
  // Not when the user is downloading the official model too, was only downloading that, or this version was fetching
  // the build: then the official part is a download the user paused.
  assert.deepEqual(await after({ [id]: {}, 'qwen4-35b-a3b-q4': {} }), [officialPart])
  assert.deepEqual(await after({}), [officialPart])
  await desk.setPending(id, true)
  assert.deepEqual(await after((await desk.store.read()).pending), [officialPart])
  // It runs before downloads are picked up again, also with nothing to pick up.
  await writeFile(join(blobs, `${h('d')}.patch`), 'x')
  await desk.resumeDownload(undefined)
  assert.deepEqual((await readdir(blobs)).sort(), [...keep].sort())
})

test('a download given up can be cleared from the disk, and does not come back on the next start', async t => {
  const desk = await deskWith(t)
  const m = desk.lib.model('qwen4-35b-a3b-q4-heretic')
  await mkdir(desk.paths.blobs, { recursive: true })
  const blob = f => join(desk.paths.blobs, f.sha256)
  await writeFile(`${blob(m.files[0])}.split`, randomBytes(300_000))
  await writeFile(`${blob(m.files[0])}.split.done`, '[]')
  await writeFile(`${blob(m.files[1])}.part`, randomBytes(200_000))
  await desk.setPending(m.id, true)
  const row = async (id = m.id) => (await desk.state()).models.find(x => x.id === id)
  const { freedOnDelete, installed } = await row()
  assert.equal(installed, false)
  assert.ok(freedOnDelete >= 500_000 && freedOnDelete < 600_000, `${freedOnDelete}`)
  // While another model's download is writing the shared file, that one stays.
  let release
  const writing = withLock(blob(m.files[1]), new AbortController().signal, null, () => new Promise(r => { release = r }))
  await desk.deleteModel(m.id)
  assert.deepEqual(await readdir(desk.paths.blobs), [`${m.files[1].sha256}.part`])
  release()
  await writing
  await desk.deleteModel(m.id)
  assert.deepEqual(await readdir(desk.paths.blobs), [])
  assert.equal((await row()).freedOnDelete, 0)
  assert.deepEqual((await desk.store.read()).pending, {})

  // Given up during the second file: the first one, finished (23 GB for the real model), goes too.
  await writeFile(blob(m.files[0]), randomBytes(400_000))
  await mkdir(join(desk.paths.models, m.id), { recursive: true })
  await writeFile(desk.lib.fileDest(m, m.files[0]), 'x')
  await writeFile(`${blob(m.files[1])}.part`, randomBytes(200_000))
  assert.ok((await row()).freedOnDelete >= 600_000)
  // What the two share stays while the official model is waiting to go on with it, and is not counted.
  await desk.setPending('qwen4-35b-a3b-q4', true)
  assert.ok((await row()).freedOnDelete < 500_000)
  await desk.deleteModel(m.id)
  assert.deepEqual(await readdir(desk.paths.blobs), [`${m.files[1].sha256}.part`])
  assert.deepEqual(await readdir(desk.paths.models), [])
  assert.ok((await row('qwen4-35b-a3b-q4')).freedOnDelete >= 200_000, 'the official model can still give it up')
})

test('giving up a download never touches what an installed model uses', async t => {
  const id = 'qwen4-35b-a3b-q3-heretic'
  const desk = await deskWith(t, loadCatalog().find(m => m.id === id))
  const [installed, other] = [id, 'qwen4-35b-a3b-q4-heretic'].map(x => desk.lib.model(x))
  await mkdir(desk.paths.blobs, { recursive: true })
  for (const f of installed.files) await writeFile(join(desk.paths.blobs, f.sha256), 'x') // the second is the other's too
  await writeFile(join(desk.paths.blobs, `${other.files[0].sha256}.split`), 'x')
  await desk.deleteModel(other.id)
  assert.deepEqual((await readdir(desk.paths.blobs)).sort(), installed.files.map(f => f.sha256).sort())
  assert.ok(await desk.lib.installed(installed))
})

test('importing the files by hand clears the download that was given up for it', async t => {
  const lib = await library(t)
  await mkdir(lib.paths.blobs, { recursive: true })
  const mine = join(lib.paths.blobs, '..', 'mine')
  await mkdir(mine)
  for (const [f, body] of [[build.files[0], buildA], [build.files[1], shared]]) await writeFile(join(mine, f.path), body)
  await writeFile(join(lib.paths.blobs, `${sha(buildA)}.split`), 'x')
  await writeFile(join(lib.paths.blobs, `${sha(buildA)}.split.done`), '[]')
  await lib.import(build, async name => join(mine, name), { done: 0 }, new AbortController().signal)
  assert.ok(await lib.installed(build))
  assert.deepEqual((await readdir(lib.paths.blobs)).sort(), [sha(buildA), sha(shared)].sort())
})
