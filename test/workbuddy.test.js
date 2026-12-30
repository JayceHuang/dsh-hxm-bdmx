import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { fitModel } from '../src/fit.js'
import { countDaily, countDay } from '../wb/daily.js'
import { Library, loadCatalog } from '../src/library.js'
import { runtimeDir } from '../src/runtime.js'
import { DaemonClient } from '../wb/client.js'
import { alive, WB_CONTEXTS } from '../wb/daemon.js'
import { MAX_OUTPUT, workbuddyLink } from '../wb/link.js'
import { callTool } from '../wb/tools.js'

const info = { port: 18090, modelId: 'qwen3.5-4b-q4', name: '千问 3.5 · 4B', context: 65536 }
const theirs = { id: 'deepseek', url: 'http://192.168.1.2:8000/v1/chat/completions', apiKey: 'k' }
const setup = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-'))
  const file = join(dir, 'models.json')
  return { file, link: workbuddyLink(join(dir, 'entry.json'), file) }
}
const list = async file => JSON.parse(await readFile(file, 'utf8'))

test('register keeps the user\'s models and replaces the entry we wrote before', async () => {
  const { file, link } = await setup()
  await writeFile(file, JSON.stringify([theirs]), { mode: 0o600 })
  await link.register({ ...info, modelId: 'qwen3.5-2b-q4', port: 18080 }, {})
  await link.register(info, { apiKey: 'secret' })
  const l = await list(file)
  assert.deepEqual(l.map(e => e.id), ['deepseek', 'qwen3.5-4b-q4'])
  assert.equal(l[1].url, 'http://127.0.0.1:18090/v1/chat/completions')
  assert.equal(l[1].apiKey, 'secret')
  assert.equal(l[1].supportsToolCall, true)
  assert.equal(l[1].maxInputTokens + l[1].maxOutputTokens, 65536)
  assert.equal(l[1].maxOutputTokens, MAX_OUTPUT)
  assert.equal((await stat(file)).mode & 0o777, 0o600, 'the file holds API keys: its permissions are kept')
  assert.equal((await link.read()).registered, true)
})

test('a model the user added by hand is never ours, even with our id on this computer', async () => {
  const { file, link } = await setup()
  const mine = { id: 'qwen3.5-4b-q4', url: 'http://127.0.0.1:8080/v1/chat/completions', apiKey: 'x' }
  await writeFile(file, JSON.stringify([theirs, mine]))
  await link.register(info, {})
  assert.deepEqual((await list(file)).map(e => e.url), [theirs.url, mine.url, 'http://127.0.0.1:18090/v1/chat/completions'])
  await link.unregister()
  assert.deepEqual(await list(file), [theirs, mine])
  assert.equal((await link.read()).registered, false)
})

test('a damaged models.json is left alone', async () => {
  const { file, link } = await setup()
  await writeFile(file, '{not json')
  await assert.rejects(link.register(info, {}))
  assert.equal(await readFile(file, 'utf8'), '{not json')
})

test('a model that cannot reach WorkBuddy\'s 64K is not runnable', () => {
  const hw = { ramBytes: 64 * 1024 ** 3, gpu: { kind: 'apple', vramBytes: 0 } }
  const m = { residentBytes: 1e9, kvBytesPerToken: 1000, contextMax: 32768 }
  const fit = fitModel(m, hw, 0, WB_CONTEXTS)
  assert.equal(fit.level, 'no')
  assert.equal(fit.context, 0)
  assert.equal(fitModel({ ...m, contextMax: 131072 }, hw, 0, WB_CONTEXTS).context, 131072)
})

test('setup passes on the memory warning instead of crashing, and starts anyway only when told to', async () => {
  const GB = 1024 ** 3
  const posts = []
  const daemon = {
    get: async () => ({ support: { ok: true }, recommended: 'm', models: [{ id: 'm', name: '千问', installed: true, fit: { context: 65536, level: 'ok' } }] }),
    post: async (path, body) => {
      posts.push(body)
      return body.force ? { job: { target: 'm', message: '正在启动' } } : { short: { kind: 'commit', usedBytes: 0, freeBytes: 2 * GB, plannedBytes: 6 * GB } }
    },
  }
  const warned = await callTool(daemon, 'local_model_setup', {})
  assert.match(warned, /没有启动.*虚拟内存.*force: true/s)
  const started = await callTool(daemon, 'local_model_setup', { force: true })
  assert.match(started, /已开始/)
  assert.deepEqual(posts.map(b => b.force), [false, true])
})

test('an uncensored build comes from Quark only: the chat passes on the link', async () => {
  const posts = []
  const model = { id: 'm', name: '千问', uncensored: true, quark: 'https://pan.quark.cn/s/0123456789ab?pwd=ab12', quarkNeeds: '要有 5.0G 的空位', missingBytes: 5 * 1024 ** 3, fit: { context: 65536, level: 'ok' } }
  const jobs = []
  const daemon = {
    get: async path => (path === 'link' ? null : { support: { ok: true }, server: {}, jobs, recommended: 'm', quarkFolder: { dir: 'D:\\Downloads', text: '「下载」文件夹（D:\\Downloads）' }, models: [model] }),
    post: async (path, body) => { posts.push(body.via); return { job: { target: 'm', message: '准备中', kind: 'download', via: body.via } } },
  }
  const told = await callTool(daemon, 'local_model_setup', {})
  assert.ok(told.includes(`${model.quark} `) && told.includes('选「下载」文件夹（D:\\Downloads）') && told.includes('quark_dir') && told.includes(model.quarkNeeds), told)
  // One turned over from overseas at start: the user has not seen the link yet.
  jobs.push({ id: 1, status: 'running', target: 'm', label: '下载 千问', message: '在夸克网页里点「下载」按钮', via: 'quark', total: 0, done: 0 })
  assert.ok((await callTool(daemon, 'local_model_progress', {})).includes(model.quark))
  // The share was taken down: no other way is offered.
  model.quark = ''
  assert.match(await callTool(daemon, 'local_model_setup', {}), /夸克分享暂时用不了/)
  model.uncensored = false
  assert.match(await callTool(daemon, 'local_model_setup', {}), /从魔搭下载/)
  assert.deepEqual(posts, ['quark', ''])
})

function counted(state = {}, answer = async () => ({ ok: true })) {
  const asked = []
  const store = { value: state, read: async () => store.value, update: async (p) => { store.value = { ...store.value, ...(typeof p === 'function' ? p(store.value) : p) }; return store.value } }
  return { desk: { store }, asked, fetchImpl: async (url, o) => { asked.push([new URL(url), o.headers]); return answer() } }
}

test('WorkBuddy is counted once a day, with the DSH fields and its own channel, and not when switched off', async () => {
  const { desk, asked, fetchImpl } = counted()
  const at = (day, hour) => ({ fetchImpl, now: () => Date.UTC(2026, 11, day, hour - 8) }) // China time
  assert.equal(await countDay(desk, at(30, 1)), true)
  const [url, headers] = asked[0]
  assert.equal(url.origin + url.pathname, 'https://bdmx.ai/api/local-model/version')
  assert.deepEqual([...url.searchParams.keys()].sort(), ['arch', 'backend', 'id', 'os', 'v'])
  assert.deepEqual(headers, { 'x-bdmx-channel': 'workbuddy' })
  assert.equal(await countDay(desk, at(30, 23)), false)
  assert.equal(await countDay(desk, at(31, 0)), true, 'the next day counts, however few hours later')
  assert.equal(asked.length, 2)

  // The switch, through the tool the assistant has.
  let patch
  await callTool({ post: async (path, body) => { patch = body } }, 'local_model_settings', { daily_count: false })
  assert.deepEqual(patch, { checkUpdates: false })
  const off = counted(patch)
  assert.equal(await countDay(off.desk, off), false)
  assert.equal(off.asked.length, 0)
  assert.equal(off.desk.store.value.pingId, undefined, 'not even a number is made')
})

test('no day is ever sent twice: one that does not get through is skipped, one that cannot be noted down is not sent', async (t) => {
  for (const answer of [async () => { throw new Error('timeout') }, async () => ({ ok: false })]) {
    const { desk, asked, fetchImpl } = counted({}, answer)
    for (let i = 0; i < 3; i++) assert.equal(await countDay(desk, { fetchImpl }), false)
    assert.deepEqual(asked.map(([url]) => url.host), ['bdmx.ai'])
  }
  const { desk: twice, asked: once, fetchImpl: one } = counted()
  await Promise.all([countDay(twice, { fetchImpl: one }), countDay(twice, { fetchImpl: one })])
  assert.equal(once.length, 1)

  const full = counted({ pingId: 'x', pingMonth: new Date().toISOString().slice(0, 7) })
  const { update } = full.desk.store
  full.desk.store.update = async (p) => { if (typeof p === 'function' && p(full.desk.store.value).countedDay) throw new Error('ENOSPC'); return update(p) }
  assert.equal(await countDay(full.desk, full), false)
  assert.equal(full.asked.length, 0)

  // Midnight passes while the hardware is being read: it is the new day's count, and that day gets no second one.
  const late = counted()
  const save = late.desk.store.update
  let clock = Date.UTC(2026, 11, 30, 15, 59, 59)
  late.desk.store.update = async (p) => { const s = await save(p); clock = Date.UTC(2026, 11, 30, 16, 0, 1); return s }
  for (let i = 0; i < 2; i++) await countDay(late.desk, { ...late, now: () => clock })
  assert.equal(late.asked.length, 1)
  assert.equal(late.desk.store.value.countedDay, '2026-12-31')

  // Switched off while the hardware is being read.
  const off = counted()
  const make = off.desk.store.update
  off.desk.store.update = async (p) => { const s = await make(p); await make({ checkUpdates: false }); return s }
  assert.equal(await countDay(off.desk, off), false)
  assert.equal(off.asked.length, 0)
  assert.equal(off.desk.store.value.countedDay, undefined)

  // Days pass while the daemon runs.
  const long = counted()
  const real = Date.now
  let day = 0
  Date.now = () => Date.UTC(2026, 11, 1 + day)
  const timer = countDaily(long.desk, { fetchImpl: long.fetchImpl, everyMs: 5 })
  t.after(() => { clearInterval(timer); Date.now = real })
  for (; day < 3; day++) {
    for (let i = 0; i < 400 && long.asked.length <= day; i++) await new Promise(r => setTimeout(r, 5))
    await new Promise(r => setTimeout(r, 30))
    assert.equal(long.asked.length, day + 1)
  }
})

test('a switch takes yes or no, also as the text a small model writes, and refuses the rest in Chinese', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-set-'))
  process.env.LOCAL_MODEL_HOME = dir
  t.after(async () => { delete process.env.LOCAL_MODEL_HOME; await rm(dir, { recursive: true, force: true }) })
  const { Desk } = await import('../src/desk.js')
  const desk = new Desk(null, { link: {} })
  const daemon = { post: (path, patch) => desk.updateSettings(patch) }
  const set = args => callTool(daemon, 'local_model_settings', args)
  const keys = { daily_count: 'checkUpdates', share_bench: 'shareBench', show_uncensored: 'showUncensored', thinking: 'thinking' }
  for (const [arg, key] of Object.entries(keys)) {
    await set({ [arg]: 'false' })
    assert.equal((await desk.store.read())[key], false, arg)
    for (const bad of ['no', '关', 0, 1, null, {}]) await assert.rejects(set({ [arg]: bad }), /只能是开或关/, `${arg}: ${bad}`)
    assert.equal((await desk.store.read())[key], false, arg)
  }
  for (const key of ['makeDefault', 'onlineCatalog']) await assert.rejects(desk.updateSettings({ [key]: 'false' }), /只能是开或关/)
  await assert.rejects(set({ thinking: true, daily_count: 'maybe' }), /检查更新/)
  assert.equal((await desk.store.read()).thinking, false, 'nothing is changed when one of them is refused')
  await set({ show_uncensored: 'true' })
  assert.equal((await desk.store.read()).showUncensored, true)
})

const entry = fileURLToPath(new URL('../wb/main.js', import.meta.url))
const until = async (ok, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await ok()) return; await new Promise(r => setTimeout(r, 25)) } assert.fail('waited too long') }

/** A data folder for real daemons, with `engine` as the llama-server in it. Nothing they do can go online. */
async function daemonHome(t, { state = {}, engine = '' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wb-real-'))
  const offline = "const f = globalThis.fetch; globalThis.fetch = async (u, o) => { if (new URL(u).hostname !== '127.0.0.1') throw new TypeError('offline test'); return f(u, o) }"
  const before = process.env.NODE_OPTIONS
  const env = { WORKBUDDY_LOCAL_MODEL_HOME: root, WORKBUDDY_CONFIG_DIR: join(root, 'cfg'), NODE_OPTIONS: `${before || ''} --import data:text/javascript,${encodeURIComponent(offline)}` }
  Object.assign(process.env, env)
  const read = async name => JSON.parse(await readFile(join(root, name), 'utf8').catch(() => '{}'))
  t.after(async () => {
    for (const k of Object.keys(env)) delete process.env[k]
    if (before !== undefined) process.env.NODE_OPTIONS = before
    // The daemons that came second still wait for the lock. It stays taken (a daemon cut off leaves it behind) until the
    // folder has moved away, where none of them can take it: they end.
    const { pid } = await read('daemon.json')
    await writeFile(join(root, 'daemon.lock'), String(process.pid))
    if (pid) { process.kill(pid, 'SIGKILL'); await until(() => !alive(pid)) }
    await rename(root, `${root}-gone`)
    await rm(`${root}-gone`, { recursive: true, force: true })
  })
  await writeFile(join(root, 'state.json'), JSON.stringify({ checkUpdates: false, onlineCatalog: false, shareBench: false, showUncensored: true, ...state }))
  const bin = runtimeDir(join(root, 'runtime'))
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), engine, { mode: 0o755 })
  return { root, info: () => read('daemon.json'), state: () => read('state.json') }
}

const run = promisify(execFile)
const repo = fileURLToPath(new URL('..', import.meta.url))
const RELEASED = '16e3e54' // the commit WorkBuddy's 0.1.13 was packed from
const have = await run('git', ['cat-file', '-e', `${RELEASED}:workbuddy/dist/wb.mjs`], { cwd: repo }).then(() => true, () => false)

test('the daemon of the released 0.1.13 is left alone and not used: the user is told to open WorkBuddy again', { skip: !have && 'needs the git history' }, async (t) => {
  const pending = { 'qwen3.5-2b-unc': { autoStart: false, whole: true, via: 'quark' } }
  const { root, info, state } = await daemonHome(t, { state: { pending } })
  await run('git', ['archive', '-o', join(root, 'old.tar'), RELEASED, 'workbuddy'], { cwd: repo })
  await run('tar', ['-xf', 'old.tar'], { cwd: root })
  const wb = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }) // stands in for WorkBuddy
  t.after(() => wb.kill())
  const old = spawn(process.execPath, [join(root, 'workbuddy', 'dist', 'wb.mjs'), 'daemon', '--watch', String(wb.pid)], { stdio: 'ignore' })
  await until(async () => (await info()).pid === old.pid)
  const was = await state()
  const client = new DaemonClient(entry, process.pid)
  const calls = [['local_model_overview', {}], ['local_model_setup', { model_id: 'qwen3.5-4b-unc' }], ['local_model_settings', { daily_count: false }]]
  for (const [tool, args] of calls) await assert.rejects(callTool(client, tool, args), /^Error: 插件已更新，请完全退出 WorkBuddy 再打开$/)
  assert.equal((await info()).pid, old.pid)
  assert.equal(old.exitCode, null)
  assert.deepEqual(await state(), was, 'it was told to do nothing')
  // WorkBuddy is closed: the old one ends by itself, and the next conversation gets a new one that goes on.
  wb.kill()
  await until(() => old.exitCode !== null, 20_000)
  assert.equal(old.exitCode, 0)
  assert.ok((await client.ensure()).version)
  assert.deepEqual((await state()).pending, pending)
})

test('from this version on a newer plugin has the daemon replaced once, and never one as new as itself', async (t) => {
  const { root, info } = await daemonHome(t)
  const file = join(root, 'daemon.json')
  const first = await new DaemonClient(entry, process.pid).ensure()
  await writeFile(file, JSON.stringify({ ...first, version: '0.0.1' }))
  const seen = await Promise.all([1, 2, 3].map(() => new DaemonClient(entry, process.pid).ensure()))
  assert.equal(new Set(seen.map(i => i.pid)).size, 1, 'they all end up with the same one')
  assert.notEqual(seen[0].pid, first.pid)
  assert.equal(alive(first.pid), false)
  await writeFile(file, JSON.stringify({ ...(await info()), version: '99.0.0' }))
  assert.equal((await new DaemonClient(entry, process.pid).ensure()).pid, seen[0].pid)
})

test('what the daemon has just been asked to do is on record when it is told to quit', { skip: process.platform === 'win32' }, async (t) => {
  const { root, info, state } = await daemonHome(t, { engine: '#!/bin/sh\nexec sleep 60\n' }) // an engine that never gets ready
  const m = loadCatalog().find(x => x.id === 'qwen3.5-2b-q4')
  const lib = new Library({ models: join(root, 'models'), blobs: join(root, 'blobs') })
  await mkdir(join(root, 'models', m.id), { recursive: true })
  await writeFile(lib.fileDest(m, m.files[0]), '')
  await truncate(lib.fileDest(m, m.files[0]), m.files[0].size) // the right size, and no room on the disk
  await lib.writeManifest(m, { [m.files[0].path]: m.files[0].sha256 })

  const client = new DaemonClient(entry, process.pid)
  await client.ensure()
  const start = await client.post('model/start', { id: m.id, force: true })
  assert.equal(start.job.status, 'running')
  const free = 'qwen3.5-4b-unc'
  const { pid } = await info()
  await Promise.all([client.raw('POST', 'model/download', { id: free, via: 'quark', autoStart: true }).then(() => client.raw('POST', 'quit'))])
  await until(() => !alive(pid))
  const { pending } = await state()
  assert.deepEqual([pending[m.id]?.autoStart, pending[free]], [true, { autoStart: true, whole: true, via: 'quark' }])
  // The next one takes both up.
  await until(async () => (await client.get('state')).jobs.filter(j => j.status === 'running').length === 2)
  assert.deepEqual((await client.get('state')).jobs.map(j => `${j.kind} ${j.target}`).sort(), [`download ${free}`, `start ${m.id}`])
  await client.post('model/stop')
})
