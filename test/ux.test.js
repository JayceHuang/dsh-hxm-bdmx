// Beginner-facing behaviour: checks that happen before a big download, and things the plugin now sorts out by itself.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { rankCatalog } from '../src/fit.js'
import { loadCatalog } from '../src/library.js'
import { systemSupport } from '../src/runtime.js'
import { explain, freePort, loadTimeoutMs, ModelServer } from '../src/server.js'

const G = 1024 ** 3
const mac = ram => ({ ramBytes: ram * G, gpu: { kind: 'apple', vramBytes: 0 } })
const catalog = loadCatalog()
const sleep = ms => new Promise(r => setTimeout(r, ms))

function listen(port) {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(port, '127.0.0.1', () => resolve(s))
  })
}

test('the recommendation only picks models the disk can take, and says what it had to skip', () => {
  const all = rankCatalog(catalog, mac(64))
  assert.equal(all.recommended, 'qwen4-35b-a3b-q4')
  assert.equal(all.ideal, 'qwen4-35b-a3b-q4')
  const tight = rankCatalog(catalog, mac(64), m => m.id !== 'qwen4-35b-a3b-q4')
  assert.equal(tight.recommended, 'qwen4-35b-a3b-q3')
  assert.equal(tight.ideal, 'qwen4-35b-a3b-q4')
  const full = rankCatalog(catalog, mac(64), () => false)
  assert.equal(full.recommended, null)
  assert.equal(full.ideal, 'qwen4-35b-a3b-q4')
})

test('an unsupported computer is told so in plain words', () => {
  assert.equal(systemSupport('darwin', 'arm64').ok, true)
  assert.equal(systemSupport('win32', 'x64').ok, true)
  const intel = systemSupport('darwin', 'x64')
  assert.equal(intel.ok, false)
  assert.match(intel.reason, /Intel/)
  assert.match(systemSupport('win32', 'ia32').reason, /win32-ia32/)
})

test('a taken port is skipped for the next free one', async () => {
  const blocker = await listen(0)
  const taken = blocker.address().port
  try {
    const got = await freePort(taken)
    assert.ok(got > taken && got < taken + 20, `expected a port after ${taken}, got ${got}`)
    assert.equal(await freePort(taken, 1), 0, 'nothing free in the range')
  } finally {
    blocker.close()
  }
})

test('the server starts on the next port when the preferred one is taken', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-port-'))
  const fake = join(dir, 'fake-server.mjs')
  await writeFile(fake, `import { createServer } from 'node:http'
createServer((req, res) => { res.statusCode = 200; res.end('{}') }).listen(Number(process.argv[2]), '127.0.0.1')
`)
  const blocker = await listen(0)
  const taken = blocker.address().port
  const server = new ModelServer(join(dir, 'logs'))
  try {
    const info = await server.start({ exe: process.execPath, args: port => [fake, String(port)], port: taken, modelId: 'x', context: 4096 })
    assert.ok(info.port > taken, 'moved off the taken port')
    assert.equal(server.status().port, info.port)
    assert.equal(server.status().ready, true)
  } finally {
    await server.stop()
    blocker.close()
    await rm(dir, { recursive: true, force: true })
  }
})

async function withDesk(run) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-pending-'))
  process.env.LOCAL_MODEL_HOME = dir
  const { Desk } = await import('../src/desk.js')
  const make = () => {
    const desk = new Desk({ get: () => null })
    desk.freeBytes = async () => null
    desk.prepareEngine = async () => 'engine'
    desk.remote.urls = [] // the online list is not asked for
    return desk
  }
  try {
    await run(make)
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    await rm(dir, { recursive: true, force: true })
  }
}
const hang = (m, job, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
const A = 'qwen3.5-4b-q4'
const B = 'qwen3.5-9b-q4'

test('an unfinished download is remembered across a restart, and forgotten when the user cancels it', async () => {
  await withDesk(async (make) => {
    // DSH closes half way: the download is kept.
    const first = make()
    first.lib.download = hang
    await first.downloadModel(A, { autoStart: true })
    await sleep(50)
    assert.deepEqual((await first.store.read()).pending, { [A]: { autoStart: true, whole: true } })
    first.closing = true
    first.jobs.stopAll()
    await sleep(50)

    // Next start: it is picked up again and, once finished and started, forgotten.
    const second = make()
    let resumed = null
    let started = null
    second.lib.download = async (m) => { resumed = m.id }
    second.startModel = (id) => { started = id }
    await second.resumeDownload((await second.store.read()).pending)
    await sleep(50)
    assert.equal(resumed, A)
    assert.equal(started, A)
    assert.deepEqual((await second.store.read()).pending, {})

    // Cancelled by the user, who then quits at once: still not brought back.
    const third = make()
    third.lib.download = hang
    const job = await third.downloadModel(A)
    await sleep(50)
    third.jobs.cancel(job.id, { byUser: true })
    third.closing = true
    await sleep(50)
    assert.deepEqual((await third.store.read()).pending, {})
  })
})

test('a download by the Quark client is waited for again after a restart, and the folder can be corrected', async () => {
  await withDesk(async (make) => {
    const seen = []
    const fresh = () => {
      const desk = make()
      desk.lib.download = async (m, job, signal, o) => { seen.push([m.id, job.via, o.folder ? (await o.folder()).dir : null]); return hang(m, job, signal) }
      return desk
    }
    // The list has no share for either (taken down since the user began, say): what they chose is still waited for,
    // because the file may be in the folder already.
    const first = fresh()
    await first.downloadModel(A, { autoStart: true, via: 'quark' })
    await first.downloadModel(B, { via: 'direct' })
    await sleep(50)
    assert.deepEqual((await first.store.read()).pending, { [A]: { autoStart: true, whole: true, via: 'quark' }, [B]: { autoStart: false, whole: true } })
    await assert.rejects(first.updateSettings({ quarkDir: join(tmpdir(), 'lm-no-such-folder') }), /没有这个文件夹/)
    assert.equal((await first.store.read()).quarkDir, '', 'a folder that is not there is not kept')
    await first.updateSettings({ quarkDir: ` ${tmpdir()} ` })
    first.closing = true
    first.jobs.stopAll()
    await sleep(50)
    const second = fresh()
    await second.resumeDownload((await second.store.read()).pending)
    await sleep(50)
    assert.deepEqual(seen, [[A, 'quark', join(homedir(), 'Downloads')], [B, '', null], [A, 'quark', tmpdir()], [B, '', null]])
    second.closing = true
    second.jobs.stopAll()
    await sleep(50)
  })
})

test('an uncensored build is only ever fetched with Quark: asked for otherwise it says so, and an old download is turned over', async (t) => {
  await withDesk(async (make) => {
    const free = 'qwen3.5-4b-unc'
    const first = make()
    for (const via of [undefined, '', 'direct', 'hf']) await assert.rejects(first.downloadModel(free, { via }), err => err.status === 400 && /只能从夸克网盘下载/.test(err.message))
    assert.deepEqual([first.jobs.list(), (await first.store.read()).pending], [[], {}], 'no failed job, nothing to try again')
    // As 0.1.14 left it, cut short on its way from overseas.
    await first.store.update({ onlineCatalog: false, quarkDir: tmpdir(), pending: { [free]: { autoStart: true, whole: true } } })
    const real = globalThis.fetch
    const asked = []
    globalThis.fetch = async (url) => { asked.push(String(url)); throw new TypeError('fetch failed') }
    try {
      for (const desk of [make(), make()]) { // and the same again after another restart
        t.after(() => desk.jobs.stopAll()) // a wait left running would keep the tests from ending
        await desk.resumeDownload((await desk.store.read()).pending)
        const [job, ...more] = desk.jobs.list()
        for (let i = 0; i < 200 && !/夸克/.test(job.message) && job.status === 'running'; i++) await sleep(20)
        assert.deepEqual([job.status, job.via, job.waiting, more.length], ['running', 'quark', true, 0], job.error)
        assert.match(job.message, /在夸克网页里点「下载」/)
        assert.deepEqual((await desk.store.read()).pending, { [free]: { autoStart: true, whole: true, via: 'quark' } })
        desk.closing = true
        desk.jobs.stopAll()
        await sleep(50)
      }
      assert.deepEqual(asked, [])
    } finally {
      globalThis.fetch = real
    }
  })
})

test('importing by hand takes over from the wait for Quark, and only when the files are there', async (t) => {
  await withDesk(async (make) => {
    const free = 'qwen4-35b-a3b-q4-heretic'
    const desk = make()
    t.after(() => desk.jobs.stopAll())
    const m = desk.lib.model(free)
    const [main, shared] = m.files
    m.files = [main, shared].map((f, i) => ({ ...f, size: 5, sha256: createHash('sha256').update(`file${i}`).digest('hex') }))
    const kept = join(desk.paths.blobs, m.files[1].sha256) // the shared file, fetched from ModelScope already
    await mkdir(desk.paths.blobs, { recursive: true })
    await writeFile(kept, 'file1')
    const [quarkDir, mine] = ['quark', 'mine'].map(d => join(desk.paths.root, d))
    for (const d of [quarkDir, mine]) await mkdir(d)
    await desk.store.update({ quarkDir })
    let started = null
    desk.startModel = (id) => { started = id }
    const wait = await desk.downloadModel(free, { autoStart: true, via: 'quark' })
    for (let i = 0; i < 200 && !wait.waiting; i++) await sleep(20)

    await assert.rejects(desk.importModel(free, mine), /没有找到/)
    assert.equal(wait.status, 'running', 'the wrong folder does not end the wait')
    await writeFile(join(mine, main.path.split('/').pop()), 'file0')
    const job = await desk.importModel(free, mine)
    assert.deepEqual([job.kind, wait.status], ['import', 'cancelled'])
    for (let i = 0; i < 200 && job.status === 'running'; i++) await sleep(20)
    assert.equal(job.status, 'done', job.error)
    await sleep(20)
    assert.ok(await desk.lib.installed(m))
    assert.equal(started, free, 'it was to start by itself when the download was done')
    assert.deepEqual((await desk.store.read()).pending, {})
  })
})

test('an import does not take over once the file from Quark is here, and the model starts once', async (t) => {
  await withDesk(async (make) => {
    const free = 'qwen3.5-4b-unc'
    const desk = make()
    t.after(() => desk.jobs.stopAll())
    const mine = join(desk.paths.root, 'mine')
    const empty = join(desk.paths.root, 'empty')
    for (const d of [mine, empty]) await mkdir(d, { recursive: true })
    const [f] = desk.lib.model(free).files
    await writeFile(join(mine, f.path), 'x')
    let imports = 0
    let starts = 0
    desk.lib.import = async () => { imports++ }
    desk.startModel = () => { starts++ }
    let finish
    let current
    desk.lib.download = (m, job) => { current = job; job.waiting = true; return new Promise(r => { finish = r }) }
    const arrive = () => Object.assign(current, { waiting: false, arrived: true })

    // It is here and being checked: whatever the folder holds.
    const first = await desk.downloadModel(free, { autoStart: true, via: 'quark' })
    for (let i = 0; i < 100 && !current; i++) await sleep(10)
    arrive()
    assert.equal(await desk.importModel(free, mine), first)
    assert.equal(await desk.importModel(free, empty), first)
    // It arrives, and is even done, while the folder is being looked through.
    Object.assign(current, { waiting: true, arrived: false })
    desk.lib.has = () => { arrive(); finish(); return true }
    assert.equal(await desk.importModel(free, empty), first)
    for (let i = 0; i < 100 && first.status === 'running'; i++) await sleep(10)
    await sleep(50)
    assert.deepEqual([first.status, imports, starts], ['done', 0, 1])
  })
})

test('a finished file waiting in the client\'s folder is not refused for lack of room', async () => {
  await withDesk(async (make) => {
    const desk = make()
    const free = 'qwen3.5-4b-unc'
    desk.freeBytes = async () => 3 * 1024 ** 3 // the 2.5 GB file is on this disk already: only a link is needed
    desk.lib.download = hang
    await desk.updateSettings({ onlineCatalog: false, showUncensored: true, quarkDir: desk.paths.root.replace(/[^/\\]+$/, '') })
    const row = async () => (await desk.state()).models.find(m => m.id === free)
    assert.equal((await row()).fitsDisk, false)
    const job = await desk.downloadModel(free, { via: 'quark' })
    await sleep(50)
    assert.equal(job.status, 'running', job.error)
    assert.equal((await row()).fitsDisk, true, 'and the page does not say so either')
    assert.match((await row()).quarkNeeds, /2\.5G/)

    // It may wait for hours. Another model can be deleted meanwhile, but not while files are written.
    desk.lib.remove = async () => {}
    await assert.rejects(desk.deleteModel(A), /有模型正在下载或导入/)
    job.waiting = true
    await desk.deleteModel(A)
    await assert.rejects(desk.deleteModel(free), /先取消/)
    desk.closing = true
    desk.jobs.stopAll()
    await sleep(50)
  })
})

test('a model that must think is started thinking, whatever the setting says', async () => {
  await withDesk(async (make) => {
    const desk = make()
    desk.lib.installed = async () => true
    desk.lib.verify = async () => {}
    let args = null
    desk.server.start = async (o) => { args ??= o.args(18080); throw new Error('far enough') }
    const small = desk.lib.catalog.find(m => m.id === 'qwen3.5-2b-q4')
    const startArgs = async (m) => {
      args = null
      await assert.rejects(desk.runStart(m, {}, { message: '' }, new AbortController().signal), /far enough/)
      return args.join(' ')
    }
    assert.match(await startArgs(small), /--reasoning off/, 'thinking is off unless the user turns it on')
    const must = await startArgs({ ...small, thinks: true, minP: 0 })
    assert.ok(!must.includes('--reasoning') && must.includes('--min-p 0'), must)
    assert.ok(desk.lib.catalog.find(m => m.id === 'minicpm5-15b-q4').thinks)
  })
})

test('two downloads at once keep separate records', async () => {
  await withDesk(async (make) => {
    const desk = make()
    const release = {}
    desk.lib.download = (m) => new Promise((resolve) => { release[m.id] = resolve })
    await desk.downloadModel(A)
    await desk.downloadModel(B, { autoStart: true })
    await sleep(50)
    assert.deepEqual((await desk.store.read()).pending, { [A]: { autoStart: false, whole: true }, [B]: { autoStart: true, whole: true } })
    release[A]()
    await sleep(50)
    assert.deepEqual((await desk.store.read()).pending, { [B]: { autoStart: true, whole: true } }, 'finishing one leaves the other')
    desk.closing = true
  })
})

test('a download that finishes while another model is loading still starts afterwards', async () => {
  await withDesk(async (make) => {
    const desk = make()
    let loaded
    desk.jobs.start({ key: 'server', kind: 'start', label: 'loading the other model', target: A }, () => new Promise((resolve) => { loaded = resolve }))
    const started = []
    desk.startModel = (id) => { started.push(id) }
    desk.lib.download = async () => {}
    await desk.downloadModel(B, { autoStart: true })
    await sleep(100)
    assert.deepEqual(started, [], 'waits for the running start')
    assert.deepEqual((await desk.store.read()).pending, { [B]: { autoStart: true, whole: true } }, 'the promise to start survives a restart')
    loaded()
    await sleep(700)
    assert.deepEqual(started, [B])
    assert.deepEqual((await desk.store.read()).pending, {})

    // Downloaded, then DSH closed before the start: the next launch starts it.
    await desk.store.update({ pending: { [B]: { autoStart: true } } })
    desk.lib.installed = async () => true
    await desk.resumeDownload((await desk.store.read()).pending)
    assert.deepEqual(started, [B, B])
  })
})

test('nothing new starts while DSH is closing', async () => {
  await withDesk(async (make) => {
    const desk = make()
    const before = Date.now()
    assert.ok((await desk.state()).hostStartedAt <= before && desk.startedAt > 0, 'the page is told when this host half started')
    desk.closing = true
    await assert.rejects(desk.downloadModel(A), /正在关闭/)
    assert.throws(() => desk.startModel(A), /正在关闭/)
  })
})

test('the page is told how many uncensored builds the switch keeps off it', async () => {
  const { mkdtemp: tmp, rm: remove } = await import('node:fs/promises')
  const { tmpdir: tmpRoot } = await import('node:os')
  const path = await import('node:path')
  const dir = await tmp(path.join(tmpRoot(), 'lm-hidden-'))
  process.env.LOCAL_MODEL_HOME = dir
  const { Desk } = await import('../src/desk.js')
  try {
    const desk = new Desk({ get: () => null })
    await desk.store.update({ onlineCatalog: false }) // the bundled list only, nothing fetched
    const all = desk.lib.catalog.filter(m => m.uncensored).length
    assert.ok(all >= 2)
    let st = await desk.state()
    assert.equal(st.hiddenUncensored, all, 'switch off, none installed: all of them are hidden')
    assert.equal(st.models.filter(m => m.uncensored).length, 0)
    // The case the page's line is for: the switch is off, one is on the disk and therefore listed.
    const installed = desk.lib.installed.bind(desk.lib)
    desk.lib.installed = async m => m.id === 'qwen4-35b-a3b-q3-heretic' || installed(m)
    st = await desk.state()
    assert.deepEqual(st.models.filter(m => m.uncensored).map(m => m.id), ['qwen4-35b-a3b-q3-heretic'])
    assert.equal(st.hiddenUncensored, all - 1)
    desk.lib.installed = installed
    await desk.updateSettings({ showUncensored: true })
    st = await desk.state()
    assert.equal(st.hiddenUncensored, 0)
    assert.equal(st.models.filter(m => m.uncensored).length, all)
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    await remove(dir, { recursive: true, force: true })
  }
})

test('crash messages are explained in plain words', () => {
  assert.match(explain('ggml_metal: error: Insufficient Memory'), /内存不够/)
  assert.match(explain("llama_model_load: error loading model: unknown model architecture: 'qwen9'"), /版本太旧/)
  assert.match(explain('0.09.840 W srv init', 'SIGKILL'), /意外关掉/)
  // What Windows gave as the reason comes before any guess at memory. Node reports the code unsigned; some tools signed.
  assert.match(explain('', null, 0xC0000135), /VC\+\+ 运行库/)
  assert.match(explain('', null, -1073741515), /VC\+\+ 运行库/)
  assert.match(explain('', null, 0xC000001D), /处理器/)
  assert.match(explain('load_backend: loaded Vulkan backend', null, 0xC0000005), /显卡驱动/)
  assert.match(explain('', null, 0xC0000022), /安全软件/)
  assert.match(explain('', null, 0xC000012D), /页面文件/)
  assert.match(explain('x', 'SIGILL', null), /处理器/)
  // The log still wins when it names the cause, and an ordinary exit code says nothing.
  assert.match(explain('vk::Device::allocateMemory: failed to allocate', null, 0xC0000005), /内存不够/)
  assert.match(explain('', null, 1), /没有留下任何信息/)
  // Ten minutes to load, more for files a slow disk needs longer to read, an hour at most.
  assert.equal(loadTimeoutMs(), 10 * 60_000)
  assert.equal(loadTimeoutMs(8 * 1024 ** 3), 10 * 60_000)
  assert.equal(Math.round(loadTimeoutMs(48 * 1024 ** 3) / 60_000), 27)
  assert.equal(loadTimeoutMs(900 * 1024 ** 3), 60 * 60_000)
})
