// 「选择文件」: the system window (choose.js), what a picked file turns out to be, and what then goes on (pick.js).
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { chooseFile } from '../src/choose.js'
import { Desk } from '../src/desk.js'
import { blobPath } from '../src/download.js'
import { fromHere, pickFile } from '../src/pick.js'
import { route } from '../src/routes.js'
import { callTool } from '../wb/tools.js'

const sha = buf => createHash('sha256').update(buf).digest('hex')
const [free1, off1, old1, shared, solo] = [300_000, 300_000, 300_001, 50_000, 70_000].map(n => randomBytes(n))
const file = (path, buf, more) => ({ path, size: buf.length, sha256: sha(buf), ...more })
const entry = (id, name, files, more) => ({ id, name, repo: 'unsloth/X', revision: 'a'.repeat(40), rank: 1, tagline: 'x', residentBytes: 1, kvBytesPerToken: 1, files, ...more })
const share = file('Q/Off-2.gguf', shared)
const OFF = entry('off', '官方 35B', [file('Q/Off-1.gguf', off1), share])
const FREE = entry('free', '去拒答 35B', [file('Free-1.gguf', free1), { ...share, path: 'Free-2.gguf' }], { uncensored: true, quark: 'https://pan.quark.cn/s/0123456789ab' })
const SOLO = entry('solo', '单个 4B', [file('Solo.gguf', solo, { altSha256: [] })])

async function desks(t, { fetched = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-pick-'))
  const [home, real] = [process.env.LOCAL_MODEL_HOME, globalThis.fetch]
  process.env.LOCAL_MODEL_HOME = join(dir, 'data')
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response(shared, { headers: { 'content-length': String(shared.length) } }) }
  const desk = new Desk(null, { link: { host: 'x', status: () => ({}), unregister: async () => false } })
  t.after(async () => {
    desk.jobs.stopAll()
    globalThis.fetch = real
    if (home === undefined) delete process.env.LOCAL_MODEL_HOME; else process.env.LOCAL_MODEL_HOME = home
    await sleep(30)
    await rm(dir, { recursive: true, force: true })
  })
  desk.lib.catalog = [OFF, FREE, SOLO]
  desk.lib.lookEveryMs = 20
  desk.prepareEngine = async () => 'engine'
  const starts = []
  desk.startModel = (id) => { starts.push(id) }
  // The folder Quark is thought to save to, and the one it really did.
  const [quark, mine] = ['quark', '夸克 下载 \'$(x)"'].map(d => join(dir, d))
  for (const d of [quark, mine]) await mkdir(d)
  await desk.store.update({ quarkDir: quark, checkUpdates: false, onlineCatalog: false })
  const over = async (job) => { for (let i = 0; i < 300 && job.status === 'running'; i++) await sleep(10); return job }
  const put = async (name, buf) => { await writeFile(join(mine, name), buf); return join(mine, name) }
  const pick = (id, path, o) => over(pickFile(desk, id, { ...o, choose: async () => path }))
  const settled = async (id) => { for (let i = 0; i < 300 && !(await desk.lib.installed(desk.lib.model(id))); i++) await sleep(10); await sleep(60) }
  return { dir, desk, mine, quark, starts, over, put, pick, settled, fetched }
}

test('a download that waits for Quark takes the picked file, whatever its name, and starts as it was to', async (t) => {
  const { desk, starts, put, pick, settled, fetched, over } = await desks(t)
  const wait = await desk.downloadModel('free', { autoStart: true, via: 'quark' })
  for (let i = 0; i < 200 && !wait.waiting; i++) await sleep(10)
  const path = await put('Free-1-1a2b3c4d5e6f (1).gguf', free1)
  const job = await pick('free', path)
  assert.equal(job.status, 'done', job.error)
  await over(wait)
  assert.equal(wait.status, 'done', wait.error)
  await settled('free')
  assert.ok(await desk.lib.installed(FREE))
  await desk.lib.verify(FREE)
  assert.deepEqual(starts, ['free'])
  assert.deepEqual((await desk.store.read()).pending, {})
  assert.ok((await readFile(path)).equals(free1), 'the user\'s own file stays where it was')
  assert.ok(fetched.length && fetched.every(u => u.startsWith('https://modelscope.cn/')), 'the shared file came from ModelScope')
  assert.equal((await desk.store.read()).pickDir, join(path, '..'), 'the window opens there next time')
})

test('picked while the shared file is still on its way: nothing is asked for again', async (t) => {
  const { desk, put, pick, over } = await desks(t)
  let go
  const held = new Promise((r) => { go = r })
  globalThis.fetch = async () => { await held; return new Response(shared, { headers: { 'content-length': String(shared.length) } }) }
  const wait = await desk.downloadModel('free', { via: 'quark' })
  await sleep(80)
  assert.equal((await pick('free', await put('a.gguf', free1))).status, 'done')
  assert.deepEqual([wait.status, wait.arrived], ['running', true])
  assert.throws(() => pickFile(desk, 'free'), /正在下载或安装/)
  go()
  await over(wait)
  assert.equal(wait.status, 'done', wait.error)
  assert.ok(await desk.lib.installed(FREE))
})

test('with nothing under way an uncensored build is installed, the shared file still from ModelScope', async (t) => {
  const { desk, starts, put, pick, settled, fetched } = await desks(t)
  const job = await pick('free', await put('renamed.gguf', free1), { autoStart: true })
  assert.equal(job.status, 'done', job.error)
  await settled('free')
  assert.ok(await desk.lib.installed(FREE))
  assert.deepEqual(starts, ['free'])
  assert.equal(fetched.length, 1)
  assert.match(desk.jobs.list().find(j => j.target === 'free' && j.kind === 'download').label, /^导入/)
})

test('an official model finds its other file beside the picked one, by content; a missing one is named', async (t) => {
  const { desk, starts, put, pick, settled, fetched } = await desks(t)
  const second = await put('随便叫什么.gguf', shared)
  await put('Off-2.gguf', randomBytes(shared.length)) // the right name and size, but damaged
  const first = await put('Off-1.gguf', off1)
  for (const path of [first, second]) {
    const job = await pick('off', path)
    assert.equal(job.status, 'done', job.error)
    await settled('off')
    assert.ok(await desk.lib.installed(OFF))
    await desk.lib.verify(OFF)
    await desk.deleteModel('off')
  }
  assert.deepEqual([starts, fetched], [[], []], 'not started unless asked, nothing fetched')

  await rm(second)
  assert.match((await pick('off', first)).error, /「Off-1\.gguf」是对的.*「Off-2\.gguf」内容和原版不一样/)
  await rm(join(second, '..', 'Off-2.gguf'))
  assert.match((await pick('off', first)).error, /一共有 2 个文件.*还缺 Off-2\.gguf。/)
  await put('Off-2-0a.gguf.qkdownloading', 'x')
  assert.match((await pick('off', first)).error, /还缺 Off-2\.gguf（还没下完）/)
  assert.ok(!existsSync(desk.paths.blobs) || (await readdir(desk.paths.blobs)).length === 0, 'nothing is kept of half a model')
})

test('an older official upload is as good, and is not read a second time', async (t) => {
  const { desk, put, pick, settled } = await desks(t)
  const other = randomBytes(solo.length)
  desk.lib.catalog = [{ ...SOLO, files: [{ ...SOLO.files[0], altSha256: [sha(other).toUpperCase()] }] }]
  assert.equal((await pick('solo', await put('x.gguf', other))).status, 'done')
  await settled('solo')
  await desk.lib.verify(desk.lib.model('solo'))
  assert.ok(existsSync(blobPath(desk.paths.blobs, sha(other))))
})

test('a wrong file is told apart in plain words, and the wait for Quark goes on', async (t) => {
  const { desk, put, pick } = await desks(t)
  const wait = await desk.downloadModel('free', { via: 'quark' })
  for (let i = 0; i < 200 && !wait.waiting; i++) await sleep(10)
  const wrong = async (name, buf) => (await pick('free', await put(name, buf))).error
  assert.match(await wrong('Free-1.gguf', off1), /是「官方 35B」的文件，不是「去拒答 35B」的/) // the same size and name
  assert.match(await wrong('Free-1-0a1b.gguf', randomBytes(free1.length)), /大小是对的，但内容和原版不一样/)
  assert.match(await wrong('Free-1-0a1b.gguf', free1.subarray(0, 1000)), /还没下完：完整的有 1MB/)
  assert.match(await wrong('Free-1-0a1b.gguf.qkdownloading', free1.subarray(0, 1000)), /还没下完。等夸克下完/)
  assert.match(await wrong('Solo(1).gguf', solo.subarray(0, 9)), /看名字，.*是「单个 4B」的文件.*还没下完/)
  assert.match(await wrong('llama.gguf', old1), /不是「去拒答 35B」的文件.*名字开头是「Free-1」/)
  assert.match((await pick('free', join(desk.paths.root, 'gone.gguf'))).error, /不见了/)
  assert.deepEqual([wait.status, wait.waiting], ['running', true])
})

test('a link stands for its file, and a file already in the store is not lost', { skip: process.platform === 'win32' }, async (t) => {
  const { desk, mine, put, pick, settled } = await desks(t)
  await put('blob', solo)
  await symlink('blob', join(mine, 'Solo.gguf'))
  assert.equal((await pick('solo', join(mine, 'Solo.gguf'))).status, 'done')
  await settled('solo')
  assert.ok((await stat(blobPath(desk.paths.blobs, sha(solo)))).isFile())
  const own = join(desk.paths.models, 'solo', 'Solo.gguf')
  assert.equal((await pick('solo', own)).status, 'done')
  await rm(join(mine, 'blob'))
  assert.ok((await readFile(blobPath(desk.paths.blobs, sha(solo)))).equals(solo))
})

test('one window at a time; closing it leaves everything as it was, and so does DSH closing', async (t) => {
  const { desk, over } = await desks(t)
  let windows = 0
  let close
  const choose = ({ signal }) => { windows++; return new Promise((resolve, reject) => { close = resolve; signal.addEventListener('abort', () => reject(new Error('已取消'))) }) }
  const job = pickFile(desk, 'free', { choose })
  assert.match(job.message, /选择窗口已经打开/, 'said in the very answer to the click')
  await sleep(30)
  for (let i = 0; i < 5; i++) assert.equal(pickFile(desk, 'free', { choose }), job)
  assert.throws(() => pickFile(desk, 'solo', { choose }), err => err.status === 409 && /正在给「去拒答 35B」选文件/.test(err.message))
  assert.equal(windows, 1)
  assert.ok(job.waiting && job.message.includes('选择窗口已经打开') && job.message.includes('挡住'))
  close(null)
  await over(job)
  assert.deepEqual([job.status, job.error], ['cancelled', ''])
  assert.equal((await desk.store.read()).pickDir, '')
  const again = pickFile(desk, 'solo', { choose })
  await sleep(30)
  desk.jobs.stopAll()
  await over(again)
  assert.equal(again.status, 'cancelled')
})

test('the file arrives by itself while the window is open: the window closes, and it is installed once', async (t) => {
  const { desk, quark, over } = await desks(t)
  const choose = ({ signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('已取消'))) })
  const wait = await desk.downloadModel('free', { via: 'quark' })
  const job = pickFile(desk, 'free', { choose })
  await writeFile(join(quark, 'Free-1.gguf'), free1)
  await over(wait)
  await over(job)
  assert.deepEqual([wait.status, job.status], ['done', 'cancelled'])
})

test('the very file the wait has found is picked too: no error, one install', async (t) => {
  const { desk, quark, over, pick } = await desks(t)
  const wait = await desk.downloadModel('free', { via: 'quark' })
  for (let i = 0; i < 200 && !wait.waiting; i++) await sleep(10)
  await writeFile(join(quark, 'Free-1.gguf'), free1)
  const job = await pick('free', join(quark, 'Free-1.gguf'))
  await over(wait)
  assert.deepEqual([job.status, job.error, wait.status], ['done', '', 'done'])
  assert.equal(desk.jobs.list().filter(j => j.target === 'free' && j.kind !== 'pick').length, 1)
  await desk.lib.verify(FREE)
})

test('a download that failed meanwhile was to start the model: the picked file still does', async (t) => {
  const { desk, starts, put, pick, settled } = await desks(t)
  await desk.setPending('free', true, 'quark')
  assert.equal((await pick('free', await put('f.gguf', free1))).status, 'done')
  await settled('free')
  assert.deepEqual(starts, ['free'])
})

test('a build that is switched off is not named', async (t) => {
  const { desk, put, pick } = await desks(t)
  const path = await put('x.gguf', free1)
  assert.doesNotMatch((await pick('off', path)).error, /去拒答/)
  await desk.store.update({ showUncensored: true })
  assert.match((await pick('off', path)).error, /去拒答 35B/)
})

test('only this computer opens the window', async (t) => {
  const { desk } = await desks(t)
  const req = (remoteAddress, host, more = {}) => ({ method: 'POST', socket: { remoteAddress }, headers: { host, ...more } })
  for (const r of [req('127.0.0.1', '127.0.0.1:3000'), req('::1', 'localhost:3000'), req('::ffff:127.0.0.1', '[::1]:80')]) assert.ok(fromHere(r))
  const others = [req('192.168.1.9', '192.168.1.2:3000'), req('192.168.1.9', 'localhost:3000'), req('127.0.0.1', 'dsh.example.com'), req('127.0.0.1', '127.0.0.1.evil.com'), req('127.0.0.1', 'localhost', { 'x-forwarded-for': '1.2.3.4' })]
  for (const r of others) {
    assert.ok(!fromHere(r))
    await assert.rejects(route(desk, Object.assign((async function* () { yield Buffer.from('{"id":"free"}') })(), r), {}, 'model/pick'), err => err.status === 403 && /手动填文件夹/.test(err.message))
  }
  assert.equal(desk.jobs.list().length, 0)
})

test('nothing the user names becomes part of a script', async () => {
  const dir = '/tmp/夸克 "$(touch x)" \'; rm'
  for (const platform of ['darwin', 'win32', 'linux']) {
    const calls = []
    const exec = async (cmd, args, o) => { calls.push([cmd, args, o]); return { code: 0, stdout: '' } }
    assert.equal(await chooseFile({ title: 't"x', dir, signal: new AbortController().signal, platform, env: { DISPLAY: ':0' }, exec }), null)
    const [[, args, o]] = calls
    const script = args[args.findIndex(a => a === '-e' || a === '-Command') + 1]
    if (platform !== 'linux') assert.ok(!script.includes(dir) && !script.includes('t"x'))
    if (platform === 'win32') assert.deepEqual([o.env.LOCAL_MODEL_PICK_DIR, args.length], [dir, 4])
  }
})

test('Linux: zenity, else kdialog, else typing', async () => {
  const signal = new AbortController().signal
  const at = answers => chooseFile({ title: 't', dir: '/d', signal, platform: 'linux', env: { DISPLAY: ':0' }, exec: async cmd => answers[cmd] })
  const missing = { code: -1, stdout: '', missing: true }
  assert.equal(await at({ zenity: { code: 0, stdout: '/d/a b.gguf\n' } }), '/d/a b.gguf')
  assert.equal(await at({ zenity: { code: 1, stdout: '' } }), null)
  assert.equal(await at({ zenity: missing, kdialog: { code: 0, stdout: '/d/k.gguf\n' } }), '/d/k.gguf')
  await assert.rejects(at({ zenity: missing, kdialog: missing }), err => err.noWindow)
  await assert.rejects(chooseFile({ title: 't', dir: '/d', signal, platform: 'linux', env: {} }), err => err.noWindow)
})

// A real process stands in for Windows' powershell: the window itself needs Windows, the way out when it fails does not.
test('Windows: when PowerShell is missing, refuses, breaks off or hangs, the page is told to let the user type', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, desk, over } = await desks(t)
  const bin = join(dir, 'bin')
  await mkdir(bin)
  const PATH = process.env.PATH
  t.after(() => { process.env.PATH = PATH })
  const shell = async (body) => { await writeFile(join(bin, 'powershell'), `#!/bin/sh\n${body}\n`); await chmod(join(bin, 'powershell'), 0o755) }
  const windows = o => pickFile(desk, 'free', { choose: x => chooseFile({ ...x, platform: 'win32', ...o }) })
  const typed = async (what, o) => {
    const at = Date.now()
    const job = await over(windows(o))
    assert.deepEqual([job.status, job.noWindow], ['error', true], what)
    assert.match(job.error, /^这台电脑打不开系统的选择窗口。请改成填文件所在的文件夹$/, what)
    assert.ok(Date.now() - at < 2500, what)
  }
  process.env.PATH = bin
  await typed('missing')
  process.env.PATH = `${bin}${delimiter}${PATH}`
  await shell('echo "Add-Type : Cannot add type. Access is denied." >&2; exit 1')
  await typed('refused')
  await shell('echo "Cannot invoke method. ConstrainedLanguage"')
  await typed('something else printed')
  await shell('exec sleep 30')
  await typed('hangs before the window is up', { openMs: 300 })
  await shell('sleep 5 & exec sleep 5') // csc.exe, started by Add-Type, would hold the pipe like this
  await typed('a process it started hangs', { openMs: 300 })
  const big = pickFile(desk, 'free', { choose: x => chooseFile({ ...x, title: 'x'.repeat(5_000_000), platform: 'win32' }) })
  assert.deepEqual([(await over(big)).noWindow, /spawn/.test(big.error)], [true, false], 'refused by the system at once')
  await shell('echo OPEN; exec sleep 0.6; exit 0')
  assert.equal((await over(windows({ openMs: 200 }))).status, 'cancelled', 'an open window may stay as long as the user likes')

  const picked = 'D:\\夸克 下载\\千问(1).gguf'
  await shell(`echo OPEN; printf %s "${Buffer.from(picked).toString('base64')}"`)
  assert.equal(await chooseFile({ title: 't', dir: 'C:\\', signal: new AbortController().signal, platform: 'win32' }), picked)
  // Typing the folder then works as before.
  const mine = join(dir, 'typed')
  await mkdir(mine)
  await writeFile(join(mine, 'Solo.gguf'), solo)
  await over(await desk.importModel('solo', mine))
  assert.ok(await desk.lib.installed(SOLO))
})

test('WorkBuddy: 我自己选文件 opens the window for the build that waits, or asks which model it is', async () => {
  const posts = []
  const st = { support: { ok: true }, jobs: [], models: [{ id: 'free', name: '去拒答 35B' }, { id: 'done', name: '装好的', installed: true }] }
  const daemon = { get: async () => st, post: async (path, body) => { posts.push([path, body]); return { job: { message: '选择窗口已经打开' } } } }
  assert.match(await callTool(daemon, 'local_model_pick_file', {}), /先问用户这个文件是哪个模型的/)
  assert.match(await callTool(daemon, 'local_model_pick_file', { model_id: 'nope' }), /没有 id 为 nope/)
  assert.match(await callTool(daemon, 'local_model_pick_file', { model_id: 'done' }), /已经装好了/)
  st.jobs.push({ status: 'running', via: 'quark', target: 'free' })
  assert.match(await callTool(daemon, 'local_model_pick_file', {}), /选择窗口已经打开.*去拒答 35B.*local_model_progress/)
  assert.deepEqual(posts, [['model/pick', { id: 'free', autoStart: true }]])
})
