import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { blobPath } from '../src/download.js'
import { Library } from '../src/library.js'
import { clientFolder, fromClient, shareNeeds, typedFolder } from '../src/quark.js'

const sha = buf => createHash('sha256').update(buf).digest('hex')
const NAME = 'Demo-Q4.gguf'
const file = randomBytes(300_000)

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-quark-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'Downloads'))
  return dir
}
/** What waits for the file, and what it has said so far. */
function wait(dir, more = {}) {
  const says = []
  const at = { dir }
  const done = fromClient({ folder: async () => clientFolder(at.dir), name: NAME, size: file.length, signal: new AbortController().signal, take: async path => path, onStatus: x => says.at(-1) !== x && says.push(x), everyMs: 15, ...more })
  return { at, says, done }
}

test('the user is told which folder to pick: Downloads by its Chinese name, unless they named another', async () => {
  const usual = join(homedir(), 'Downloads')
  assert.deepEqual(await clientFolder(''), { dir: usual, text: `「下载」文件夹（${usual}）` })
  assert.deepEqual(await clientFolder('/data/quark'), { dir: '/data/quark', text: '「/data/quark」' })
})

test('what a share asks for is said with the room it takes in the drive', () => {
  assert.match(shareNeeds(2.5 * 1024 ** 3), /同一个账号.*2\.5G.*放得下/)
  assert.match(shareNeeds(23 * 1024 ** 3, 10.7 * 1024 ** 3), /主文件.*10\.7G 的共用文件由插件自动从魔搭补.*23\.0G/)
  assert.match(shareNeeds(15.7 * 1024 ** 3), /15\.7G.*放不下这个模型/)
})

test('a folder can be pasted with quotes, or as the path of the file in it', async t => {
  const dir = await folder(t)
  await writeFile(join(dir, NAME), 'x')
  assert.equal(await typedFolder(` "${dir}" `), dir)
  assert.equal(await typedFolder(join(dir, NAME)), dir)
  await assert.rejects(typedFolder(join(dir, 'nowhere')), /没有这个文件夹/)
})

test('it takes the file once the client has finished it, not before', async t => {
  const dir = join(await folder(t), 'Downloads')
  await writeFile(join(dir, 'other.gguf'), file)
  const w = wait(dir)
  let early = true
  w.done.then(() => { assert.equal(early, false, 'taken while it was still being written') })
  await sleep(40)
  // As the client does it: another name while it downloads, its own at the end.
  const part = join(dir, 'Demo-Q4-1a2b3c4d5e6f.gguf.qkdownloading')
  await writeFile(part, file.subarray(0, 100_000))
  await sleep(60)
  await appendFile(part, file.subarray(100_000))
  await sleep(40)
  early = false
  await rename(part, join(dir, NAME))
  assert.equal(await w.done, join(dir, NAME))
  assert.equal(w.says.length, 2)
  assert.ok(w.says[0].includes('点「下载」按钮') && w.says[0].includes(`「${dir}」`), w.says[0])
  assert.equal(w.says[1], '夸克客户端正在下载，下完会自动接着装')
})

test('a file under its own name that is still growing, or still being written, is left alone', async t => {
  const dir = join(await folder(t), 'Downloads')
  const path = join(dir, NAME)
  await writeFile(path, file.subarray(0, 1000))
  const w = wait(dir)
  await sleep(50)
  await writeFile(path, file) // the full size, but it changes between two looks
  let touched = 0
  const busy = setInterval(() => { touched++; utimes(path, new Date(), new Date(Date.now() + touched * 1000)).catch(() => {}) }, 5)
  const first = await Promise.race([w.done.then(() => 'taken'), sleep(120).then(() => 'waiting')])
  clearInterval(busy)
  assert.equal(first, 'waiting')
  assert.equal(await w.done, path)
})

test('a file another program still holds (Windows) is tried again; any other trouble ends the wait', async t => {
  const dir = join(await folder(t), 'Downloads')
  await writeFile(join(dir, NAME), file)
  let tries = 0
  const held = code => async (path) => { if (++tries < 3) throw Object.assign(new Error(code), { code }); return path }
  assert.equal(await wait(dir, { take: held('EBUSY') }).done, join(dir, NAME))
  assert.equal(tries, 3)
  tries = 0
  await assert.rejects(wait(dir, { take: held('ENOSPC') }).done, /ENOSPC/)
})

test('it finds a second copy, a file in a folder of its own, and follows when the user corrects the folder', async t => {
  const root = await folder(t)
  for (const second of ['Demo-Q4-0a1b2c3d4e5f.gguf', 'Demo-Q4(1).gguf']) {
    const dir = join(root, second)
    await mkdir(dir)
    await writeFile(join(dir, NAME), 'an older try, cut short')
    await writeFile(join(dir, second), file)
    assert.equal(await wait(dir).done, join(dir, second))
  }

  await mkdir(join(root, 'D', '千问'), { recursive: true })
  await writeFile(join(root, 'D', '千问', NAME), file)
  const w = wait(join(root, 'nowhere'))
  await sleep(40)
  assert.deepEqual(w.says, [`电脑上没有「${join(root, 'nowhere')}」这个文件夹，请改成夸克存文件的那个`])
  w.at.dir = join(root, 'D')
  assert.equal(await w.done, join(root, 'D', '千问', NAME))
})

test('cancelling ends the wait at once', async t => {
  const ac = new AbortController()
  const w = wait(join(await folder(t), 'Downloads'), { signal: ac.signal, everyMs: 60_000 })
  setTimeout(() => ac.abort(), 20)
  await assert.rejects(w.done)
})

const shared = randomBytes(5000)
const model = o => ({ rank: 1, tagline: 'x', name: o.id, residentBytes: o.files[0].size, kvBytesPerToken: 1, ...o })
const official = model({ id: 'demo-official', repo: 'unsloth/Demo', revision: 'a'.repeat(40), files: [{ path: 'Demo-2.gguf', size: shared.length, sha256: sha(shared) }] })
const build = model({ id: 'demo-free', uncensored: true, source: 'hf', repo: 'someone/Demo-Free', revision: 'b'.repeat(40), quark: 'https://pan.quark.cn/s/0123456789ab', files: [
  { path: `Q/${NAME}`, size: file.length, sha256: sha(file) }, { path: 'Q/Demo-Free-2.gguf', size: shared.length, sha256: sha(shared), onDemand: true },
] })
async function library(t) {
  const dir = await folder(t)
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const asked = []
  globalThis.fetch = async (url) => { asked.push(url); return new Response(shared, { headers: { 'content-length': String(shared.length) } }) }
  const lib = new Library({ blobs: join(dir, 'blobs'), models: join(dir, 'models') }, [official, build])
  lib.lookEveryMs = 20
  return { lib, asked, downloads: join(dir, 'Downloads'), blobs: join(dir, 'blobs'), o: { folder: () => clientFolder(join(dir, 'Downloads')) } }
}

test('the build is put together: its own file from the client, the shared one from ModelScope', async t => {
  const { lib, asked, downloads, blobs, o } = await library(t)
  // Begun the other way before: what that left is of no use any more.
  await mkdir(blobs)
  await writeFile(`${blobPath(blobs, sha(file))}.split`, file.subarray(0, 100))
  await writeFile(`${blobPath(blobs, sha(file))}.split.done`, '[]')
  const job = { done: 0 }
  const seen = []
  const watch = setInterval(() => seen.push(job.waiting && !job.arrived), 5)
  setTimeout(() => writeFile(join(downloads, NAME), file), 60)
  await lib.download(build, job, new AbortController().signal, o)
  clearInterval(watch)
  assert.ok(await lib.installed(build))
  await lib.verify(build)
  assert.ok((await readFile(lib.fileDest(build, build.files[0]))).equals(file))
  assert.ok(asked.length && asked.every(a => a.startsWith('https://modelscope.cn/models/unsloth/Demo/')), asked.join('\n'))
  assert.deepEqual((await readdir(blobs)).sort(), [sha(file), sha(shared)].sort())
  assert.ok(existsSync(join(downloads, NAME)), 'the user\'s own copy stays')
  assert.ok(seen.includes(true) && job.waiting === false && job.arrived, 'marked as waiting only while it waits')
  assert.equal(lib.shareBytes(build), file.length, 'only its own file is in the share')
  // Deleting gives nothing back while that copy is there: it is the same file on the disk.
  assert.ok(await lib.freedOnDelete(build) < file.length)
  await rm(join(downloads, NAME))
  assert.ok(await lib.freedOnDelete(build) >= file.length)
})

test('the file needs no room of ours when it is linked in from the same disk', async t => {
  const { lib } = await library(t)
  assert.equal(await lib.roomBytes(build), file.length + shared.length)
  assert.equal(await lib.roomBytes(build, true), shared.length)
})

test('a file with other content is left alone and named, and the right one is still taken', async t => {
  const { lib, downloads, o } = await library(t)
  const bad = randomBytes(file.length)
  await writeFile(join(downloads, NAME), bad)
  const job = { done: 0 }
  const says = new Set()
  const watch = setInterval(() => says.add(`${job.waiting} ${job.message}`), 5)
  const done = lib.download(build, job, new AbortController().signal, o)
  await sleep(150)
  assert.ok([...says].some(x => x.startsWith('true ') && x.includes(join(downloads, NAME)) && x.includes('对不上')), [...says].join('\n'))
  assert.equal(await lib.installed(build), false)
  await writeFile(join(downloads, 'Demo-Q4-0a1b2c3d4e5f.gguf'), file) // the name is taken, so the client adds to it
  await done
  clearInterval(watch)
  assert.ok(await lib.installed(build))
  assert.ok((await readFile(join(downloads, NAME))).equals(bad), 'the other file stays')
})
