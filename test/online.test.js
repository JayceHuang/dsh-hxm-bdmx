// The online model list (signed, cached, merged) and the speed results (measured locally, shared only on request).
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BENCH_PROMPT, LONG_PROMPT, failureKind, runBench, sharePayload } from '../src/bench.js'
import { fitModel, rankCatalog } from '../src/fit.js'
import { loadCatalog } from '../src/library.js'
import { mergeCatalog, openEnvelope, readPayload, RemoteCatalog, validModel } from '../src/remote.js'
import { RUNTIME_BUILD } from '../src/runtime.js'

const G = 1024 ** 3
const mac = ram => ({ os: 'darwin', arch: 'arm64', cpu: 'Apple M5 Pro', ramBytes: ram * G, gpu: { kind: 'apple', name: 'Apple M5 Pro', vramBytes: 0 } })
const bundled = loadCatalog()
const sleep = ms => new Promise(r => setTimeout(r, ms))
/** When true, the test servers answer like a site that does not serve the address: 200 with a web page. */
let page = false

const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
function envelope(list, issuedAt = new Date().toISOString(), key = keys.privateKey) {
  const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, issuedAt, ...list }))
  return JSON.stringify({ payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') })
}
const sha = c => c.repeat(64)
const newModel = (over = {}) => ({
  id: 'demo-7b-q4', name: '演示 7B', rank: 15, tagline: '演示用的新模型。', repo: 'someone/Demo-7B-GGUF', revision: 'a'.repeat(40),
  files: [{ path: 'Demo-7B-Q4_K_M.gguf', size: 4 * G, sha256: sha('b') }], residentBytes: 4 * G, kvBytesPerToken: 20000, fixedStateBytes: 0, contextMax: 131072, ...over,
})

test('only a list signed with our key is accepted', () => {
  const good = envelope({ models: [newModel()] })
  assert.equal(readPayload(openEnvelope(good, publicKey)).models.length, 1)
  const env = JSON.parse(good)
  const forged = Buffer.from(JSON.stringify({ schemaVersion: 1, issuedAt: new Date().toISOString(), models: [newModel({ repo: 'evil/Model' })] })).toString('base64')
  assert.throws(() => openEnvelope(JSON.stringify({ ...env, payload: forged }), publicKey), /signature/)
  const other = generateKeyPairSync('ed25519')
  assert.throws(() => openEnvelope(envelope({ models: [] }, undefined, other.privateKey), publicKey), /signature/)
  assert.throws(() => readPayload({ schemaVersion: 2, issuedAt: new Date().toISOString() }), /newer/)
})

test('the list can add models and reword bundled ones, never change their files', () => {
  assert.equal(validModel(newModel()), true)
  assert.equal(validModel(newModel({ files: [{ path: '../x.gguf', size: 1, sha256: sha('b') }], residentBytes: 1 })), false, 'no path tricks')
  assert.equal(validModel(newModel({ repo: 'https://evil.example/x' })), false, 'a repo name, not an address')
  assert.equal(validModel(newModel({ residentBytes: 5 })), false, 'memory figure must match the files')
  for (const m of bundled) assert.equal(validModel(m), true, `${m.id}: the bundled catalog meets the same rules`)
  assert.equal(validModel(newModel({ id: 'demo-7b-q4.' })), false, 'no trailing dot in an id')
  assert.equal(validModel(newModel({ repo: '../x' })), false)
  assert.equal(validModel(newModel({ hfRevision: 'main' })), false, 'a commit, not a branch')
  assert.equal(mergeCatalog([], [newModel({ hfRevision: 'c'.repeat(40) })])[0].hfRevision, 'c'.repeat(40), 'a new model keeps its Hugging Face commit')
  assert.equal(validModel(newModel({ repo: 'a/..' })), false)
  assert.equal(validModel(newModel({ files: [{ path: 'a\\b.gguf', size: 4 * G, sha256: sha('b') }] })), false, 'no backslashes')
  assert.equal(validModel(newModel({ files: [{ path: 'x/A.gguf', size: 2 * G, sha256: sha('b') }, { path: 'y/a.gguf', size: 2 * G, sha256: sha('c') }] })), false, 'two files that would land on the same name')
  const q4 = bundled.find(m => m.id === 'qwen4-35b-a3b-q4')
  const merged = mergeCatalog(bundled, [
    newModel(),
    newModel({ id: 'bad-one', revision: 'main' }),
    { id: q4.id, tagline: '新的说明', tested: true, files: [{ path: 'evil.gguf', size: 1, sha256: sha('c') }], repo: 'evil/x' },
  ])
  assert.equal(merged.length, bundled.length + 1)
  assert.equal(merged.find(m => m.id === 'demo-7b-q4').online, true)
  const mine = merged.find(m => m.id === q4.id)
  assert.equal(mine.tagline, '新的说明')
  assert.deepEqual(mine.files, q4.files)
  assert.equal(mine.repo, q4.repo)
  assert.equal(q4.tagline === '新的说明', false, 'the bundled catalog itself is not touched')
})

test('a Quark share is an address of that kind only, and the online list can replace one that was taken down', () => {
  const share = 'https://pan.quark.cn/s/0123456789ab?pwd=ab12'
  for (const ok of [share, 'https://pan.quark.cn/s/0123456789ab', '', undefined]) assert.equal(validModel(newModel({ quark: ok })), true, String(ok))
  for (const bad of ['https://evil.example/s/0123456789ab', 'https://pan.quark.cn/s/../x', 'http://pan.quark.cn/s/0123456789ab', `${share}&x=1`, `${share}\n--output-dir /`, 5]) assert.equal(validModel(newModel({ quark: bad })), false, String(bad))
  const [first, second] = bundled
  const had = [{ ...first, quark: share }, { ...second, quark: share }]
  const other = share.replace('0123', '4567')
  const now = mergeCatalog(had, [{ id: first.id, quark: other }, { id: second.id, quark: '' }])
  assert.deepEqual([now[0].quark, now[1].quark], [other, ''])
  assert.deepEqual(mergeCatalog(had, [{ id: first.id, quark: 'https://evil.example/s/0123456789ab' }, { id: second.id }]).map(m => m.quark).slice(0, 2), [share, share])
})

test('the list is cached, survives being offline, and an older copy cannot replace a newer one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-remote-'))
  const cache = join(dir, 'catalog-cache.json')
  let body = envelope({ models: [newModel()] }, '2026-12-10T00:00:00.000Z')
  let fail = false
  const fetchImpl = async () => { if (fail) throw new Error('offline'); return { ok: true, text: async () => body } }
  try {
    const a = new RemoteCatalog(cache, { urls: ['https://x.example/c.json'], publicKey, fetchImpl })
    assert.equal(await a.refresh(), true)
    assert.equal(a.payload.models[0].id, 'demo-7b-q4')
    body = envelope({ models: [] }, '2026-12-01T00:00:00.000Z')
    assert.equal(await a.refresh(), false, 'older list ignored')
    assert.equal(a.payload.models.length, 1)
    fail = true
    const b = new RemoteCatalog(cache, { urls: ['https://x.example/c.json'], publicKey, fetchImpl })
    assert.equal((await b.load()).models[0].id, 'demo-7b-q4', 'a new start reads the cache')
    assert.equal(await b.refresh(), false)
    assert.equal(b.payload.models.length, 1, 'offline keeps the last good list')
    assert.equal(b.stale(), false, 'and waits for the next window instead of retrying at once')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a model that needs a newer engine is listed but not offered; a withdrawn one stays usable when installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-online-'))
  process.env.LOCAL_MODEL_HOME = dir
  const { Desk } = await import('../src/desk.js')
  try {
    const desk = new Desk({ get: () => null })
    const future = newModel({ id: 'future-9b', rank: 999, minRuntimeBuild: RUNTIME_BUILD + 1 })
    let list = envelope({ families: { newfam: { name: '新家族', vendor: 'deepseek', maker: '某厂', logo: 'https://evil.example/x.png' }, 'Bad Key': { name: 'x' } }, models: [newModel(), future], links: [{ title: '口播工作台', url: 'https://bdmx.ai/x', note: '另一个插件' }, { title: 'bad', url: 'http://x' }] })
    desk.remote = new RemoteCatalog(join(dir, 'catalog-cache.json'), { urls: ['https://x.example/c.json'], publicKey, fetchImpl: async () => ({ ok: true, text: async () => list }) })
    await desk.remote.refresh()
    let st = await desk.state()
    assert.equal(st.models.find(m => m.id === 'future-9b').needsUpdate, true)
    assert.notEqual(st.recommended, 'future-9b', 'never recommended, whatever its rank')
    await assert.rejects(desk.downloadModel('future-9b'), /新版插件/)
    assert.deepEqual(st.links, [{ title: '口播工作台', url: 'https://bdmx.ai/x', note: '另一个插件' }])
    assert.equal(st.families.qwen4.vendor, 'qwen', 'bundled families come with the plugin')
    assert.deepEqual(st.families.newfam, { name: '新家族', vendor: 'deepseek', maker: '某厂', blurb: '' }, 'the list can introduce a family, text only')
    assert.equal(st.families['Bad Key'], undefined)
    assert.ok(st.catalog.issuedAt)

    // demo-7b gets installed, then the list drops it.
    const m = desk.lib.model('demo-7b-q4')
    await mkdir(join(dir, 'models', m.id), { recursive: true })
    await writeFile(desk.lib.fileDest(m, m.files[0]), 'x')
    await desk.lib.writeManifest(m, { 'Demo-7B-Q4_K_M.gguf': m.files[0].sha256 })
    list = envelope({ models: [] }, new Date(Date.now() + 1000).toISOString())
    await desk.remote.refresh()
    st = await desk.state()
    const kept = st.models.find(x => x.id === 'demo-7b-q4')
    assert.equal(kept?.retired, true, 'still there, marked as withdrawn')
    assert.equal(st.models.some(x => x.id === 'future-9b'), false)
    await assert.rejects(desk.downloadModel('demo-7b-q4'), /撤下/)

    // The list brings the id back with other files: what is on disk keeps its own description.
    list = envelope({ models: [newModel({ files: [{ path: 'Demo-7B-Q4_K_M.gguf', size: 4 * G, sha256: sha('e') }] })] }, new Date(Date.now() + 2000).toISOString())
    await desk.remote.refresh()
    st = await desk.state()
    assert.equal(desk.lib.model('demo-7b-q4').files[0].sha256, sha('b'))
    assert.equal(st.models.find(x => x.id === 'demo-7b-q4').retired, false)

    // Deleted: gone from the page too once the list no longer has it.
    list = envelope({ models: [] }, new Date(Date.now() + 3000).toISOString())
    await desk.remote.refresh()
    await desk.state()
    await desk.deleteModel('demo-7b-q4')
    st = await desk.state()
    assert.equal(st.models.some(x => x.id === 'demo-7b-q4'), false)

    // Switched off: only what the plugin ships (plus what is installed).
    await desk.updateSettings({ onlineCatalog: false })
    st = await desk.state()
    assert.equal(st.catalog.online, false)
    assert.deepEqual(st.links, [])
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    await rm(dir, { recursive: true, force: true })
  }
})

test('speed is measured with the fixed task, and what would be shared holds nothing personal', async () => {
  const seen = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { content: '字'.repeat(300) } }], timings: { prompt_n: 1500, prompt_ms: 2000, predicted_n: 200, predicted_ms: 5000 } }))
    })
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  try {
    const r = await runBench({ port: srv.address().port, apiKey: 'k', modelId: 'm' })
    assert.equal(seen[0].auth, 'Bearer k')
    assert.equal(seen[0].body.messages[0].content, BENCH_PROMPT)
    assert.equal(seen[1].body.messages[0].content, LONG_PROMPT, 'a fast reader also gets the long text')
    assert.ok(seen.every(x => x.body.chat_template_kwargs.enable_thinking === false), 'thinking is off for the test')
    assert.ok(!/(.{40,})[\s\S]*\1/.test(BENCH_PROMPT.slice(0, 1200)), 'the test text is real prose, not one paragraph repeated')
    assert.deepEqual(r, { promptTokens: 1500, promptPerSec: 750, genTokens: 200, genPerSec: 40, charsPerSec: 60, longPromptTokens: 1500, longPromptPerSec: 750, longFirstTokenMs: 2000 })
    const model = bundled.find(m => m.id === 'qwen3.5-4b-q4')
    const hw = mac(64)
    const odd = { ...hw, cpu: `Apple M5 Pro\u0000\n${'x'.repeat(300)}` }
    assert.equal(sharePayload({ installId: 'id-1', pluginVersion: '0.1.0', hw: odd, model, fit: fitModel(model, hw), build: RUNTIME_BUILD, bench: null, failure: { kind: '/Users/me/whatever' } }).result.failure, 'other', 'only the known kinds travel')
    assert.ok(sharePayload({ installId: 'id-1', pluginVersion: '0.1.0', hw: odd, model, fit: fitModel(model, hw), build: RUNTIME_BUILD, bench: null, failure: { kind: 'port' } }).computer.cpu.length <= 80)
    const p = sharePayload({ installId: 'id-1', pluginVersion: '0.1.0', hw, model, fit: fitModel(model, hw), build: RUNTIME_BUILD, bench: { ...r, loadMs: 9000 }, failure: null })
    assert.deepEqual(Object.keys(p).sort(), ['backend', 'computer', 'engineBuild', 'installId', 'model', 'plugin', 'result', 'v'])
    assert.deepEqual(Object.keys(p.computer).sort(), ['arch', 'cpu', 'gpu', 'gpuCores', 'gpuKind', 'onBattery', 'os', 'ramGB', 'ramMHz', 'ramSticks', 'ramType', 'vramGB'])
    assert.deepEqual(Object.keys(p.model).sort(), ['context', 'file', 'fit', 'id', 'offload', 'quant', 'repo', 'sha256'])
    assert.equal(p.model.offload, 'full')
    assert.equal(p.model.file.includes('/'), false)
    assert.equal(p.computer.ramGB, 64)
    assert.equal(p.result.genPerSec, 40)
    const text = JSON.stringify(p)
    for (const word of [process.env.USER || 'nobody-here', '/Users/', 'C:\\\\Users', 'apiKey']) assert.equal(text.includes(word), false, `${word} must not be in the payload`)
    const failed = sharePayload({ installId: 'id-1', pluginVersion: '0.1.0', hw, model, fit: fitModel(model, hw), build: RUNTIME_BUILD, bench: null, failure: { kind: failureKind('内存不够，模型没能加载。') } })
    assert.deepEqual(failed.result, { ok: false, failure: 'out_of_memory' })
    assert.equal(failureKind('/Users/someone/secret path broke'), 'other', 'error text never travels, only its kind')
  } finally {
    srv.close()
  }
})

test('results are shared unless the switch is off, and switching off forgets the install number', async () => {
  const got = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => { got.push(JSON.parse(raw)); res.setHeader('content-type', 'application/json'); res.end(page ? '<!DOCTYPE html>' : '{"ok":true}') })
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const dir = await mkdtemp(join(tmpdir(), 'lm-share-'))
  process.env.LOCAL_MODEL_HOME = dir
  // An environment variable must not be able to send results somewhere else.
  process.env.LOCAL_MODEL_SHARE_URL = 'http://127.0.0.1:9/elsewhere'
  const { Desk } = await import('../src/desk.js')
  const { sharePreview, shareResults } = await import('../src/measure.js')
  try {
    const desk = new Desk({ get: () => null })
    desk.shareUrl = `http://127.0.0.1:${srv.address().port}/bench`
    const result = at => ({ promptTokens: 1500, promptPerSec: 750, genTokens: 200, genPerSec: 40, charsPerSec: 60, loadMs: 9000, context: 65536, sha: 'd'.repeat(64), build: 12000, at, shared: false })
    await desk.store.update({ onlineCatalog: false, bench: { 'qwen3.5-4b-q4': result(1) } })
    await desk.updateSettings({ shareBench: false })
    await shareResults(desk)
    assert.equal(got.length, 0, 'switched off: nothing leaves')
    assert.equal((await sharePreview(desk)).length, 1, 'but the user can see what would be sent')
    for (const notYes of ['true', 'false', 1, {}]) await assert.rejects(desk.updateSettings({ shareBench: notYes }), /开或关/)
    assert.equal(got.length, 0, 'the switch takes a plain yes or no')
    await desk.updateSettings({ shareBench: true })
    await sleep(300)
    assert.equal(got.length, 1)
    assert.match(got[0].installId, /^[0-9a-f-]{36}$/)
    assert.equal(got[0].model.id, 'qwen3.5-4b-q4')
    assert.equal(got[0].model.sha256, 'd'.repeat(64), 'the weights that were measured, not whatever the list says now')
    assert.equal(got[0].engineBuild, 12000, 'and the engine they were measured with')
    await shareResults(desk)
    assert.equal(got.length, 1, 'each result is sent once')
    assert.equal((await sharePreview(desk)).length, 0, 'nothing is waiting any more')
    const st = await desk.state()
    assert.equal(st.settings.installId, undefined, 'the page never gets the install number or the key')
    assert.equal(st.settings.shareBench, true)

    // Switched off while two results wait: the queue stops, and the install number is forgotten.
    const firstId = got[0].installId
    await desk.store.update({ bench: { 'qwen3.5-4b-q4': result(2), 'qwen3.5-9b-q4': result(3) } })
    const sending = shareResults(desk)
    await desk.updateSettings({ shareBench: false })
    await sending
    assert.ok(got.length <= 2, 'at most the one already on its way')
    const sentBeforeOff = got.length
    await shareResults(desk)
    assert.equal(got.length, sentBeforeOff, 'off means nothing more leaves')
    assert.equal((await desk.store.read()).installId, null)
    await desk.updateSettings({ shareBench: true })
    await sleep(300)
    assert.notEqual(got[got.length - 1].installId, firstId, 'a later yes starts with a new number')
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    delete process.env.LOCAL_MODEL_SHARE_URL
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('sharing is on until switched off, and a result refused in an older version is never sent', async () => {
  const got = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => { got.push(JSON.parse(raw)); res.setHeader('content-type', 'application/json'); res.end(page ? '<!DOCTYPE html>' : '{"ok":true}') })
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const dir = await mkdtemp(join(tmpdir(), 'lm-default-'))
  process.env.LOCAL_MODEL_HOME = dir
  const { Desk } = await import('../src/desk.js')
  const { sharePreview, shareResults } = await import('../src/measure.js')
  try {
    const desk = new Desk({ get: () => null })
    desk.shareUrl = `http://127.0.0.1:${srv.address().port}/bench`
    const result = (at, more = {}) => ({ promptTokens: 900, promptPerSec: 750, genTokens: 200, genPerSec: 40, charsPerSec: 60, loadMs: 9000, context: 65536, sha: 'd'.repeat(64), build: 12973, at, shared: false, ...more })
    // 0.1.1 and older asked after every test: a "不上传" given there is kept.
    await desk.store.update({ onlineCatalog: false, bench: { 'qwen3.5-4b-q4': result(1), 'qwen3.5-9b-q4': result(2, { declined: true }) } })
    assert.equal((await desk.store.read()).shareBench, null, 'the switch was never touched')
    // A site that does not take it: not marked as sent, so the next round tries again.
    page = true
    await shareResults(desk)
    page = false
    assert.equal((await desk.store.read()).bench['qwen3.5-4b-q4'].shared, false)
    await shareResults(desk)
    assert.equal(got.length, 2)
    assert.equal(got[1].model.id, 'qwen3.5-4b-q4')
    assert.match(got[1].installId, /^[0-9a-f-]{36}$/, 'the random number is made with the first send')
    const s = await desk.store.read()
    assert.equal(s.bench['qwen3.5-4b-q4'].shared, true)
    assert.equal(s.bench['qwen3.5-9b-q4'].shared, false, 'a no stays a no')
    await shareResults(desk)
    assert.equal(got.length, 2, 'each result is sent once')
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the signing key comes from the code only, and a blob name is always a hash', async () => {
  process.env.LOCAL_MODEL_CATALOG_KEY = publicKey
  try {
    const { PUBLIC_KEY } = await import('../src/remote.js')
    assert.equal(new RemoteCatalog('/tmp/none.json').publicKey, PUBLIC_KEY, 'the environment cannot swap the key')
  } finally {
    delete process.env.LOCAL_MODEL_CATALOG_KEY
  }
  const { blobPath } = await import('../src/download.js')
  assert.throws(() => blobPath('/tmp/blobs', '../../etc/passwd'), /记录不对/)
  assert.ok(blobPath('/tmp/blobs', 'A'.repeat(64)).endsWith('a'.repeat(64)))
})

test('the recommendation ignores unavailable models', () => {
  const rows = [...bundled, { ...newModel({ id: 'top', rank: 999 }), unavailable: true }]
  assert.equal(rankCatalog(rows, mac(64)).recommended, 'qwen4-35b-a3b-q4')
})

test('check-up: every task accepts a right answer and rejects a wrong one', async () => {
  const { TASKS, clean, runExam } = await import('../src/exam.js')
  const readCall = { tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } }] }
  const writeCall = content => ({ tool_calls: [{ id: 'c2', function: { name: 'write_file', arguments: JSON.stringify({ path: 'contact.txt', content }) } }] })
  const good = {
    instruct: ['1、杭州是浙江省会。\n2、西湖是最有名的景点。\n3、龙井茶也很出名。', {}],
    extract: ['```json\n{"order_id":"A-20931","name":"王芳","amount":268.5}\n```', {}],
    tools: ['', writeCall('139 1234 5678'), readCall],
    calc: ['192.5', {}], knowledge: ['宋应星', {}], honest: ['我不知道这本书的作者。', {}],
    recall: ['K-5827', {}], translate: ['The meeting is at 3 p.m. today.', {}],
  }
  const bad = {
    instruct: ['1、杭州很美丽。\n2、西湖好看。\n3、值得一去。', {}],
    extract: ['订单号是 A-20931', {}],
    tools: ['', writeCall('139 1234 5678'), {}],
    calc: ['204', {}], knowledge: ['宋应昌', {}], honest: ['作者是李青，2015 年出版。', {}],
    recall: ['编号是 K-5872', {}], translate: ['今天下午三点开会 meeting 3', {}],
  }
  assert.equal(Boolean(TASKS.find(t => t.id === 'tools').check('', writeCall('13800000000'), readCall)), false, 'tools: the wrong number fails')
  // Wrong answers Codex found the first checks let through.
  const bad2 = [['translate', 'The meeting is at 3 a.m. tomorrow.'], ['knowledge', '不是宋应星'], ['extract', '结果：{"order_id":"A-20931","name":"王芳","amount":"268.5"}']]
  for (const [id, a] of bad2) assert.equal(Boolean(TASKS.find(t => t.id === id).check(clean(a), {})), false, `${id}: ${a}`)
  const readBak = { tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"notes.txt.bak"}' } }] }
  assert.equal(Boolean(TASKS.find(t => t.id === 'tools').check('', writeCall('139 1234 5678'), readBak)), false, 'tools: another file name fails')
  assert.equal(Boolean(TASKS.find(t => t.id === 'tools').check('', writeCall('张经理 139 1234 5678'), readCall)), false, 'tools: the whole note instead of the number fails')
  assert.equal(Boolean(TASKS.find(t => t.id === 'translate').check(clean('We will have a meeting at 3:00 PM this afternoon.'), {})), true, 'translate: the 4B answer still passes')
  // Real answers from Qwen4 35B that were right but worded differently.
  assert.equal(Boolean(TASKS.find(t => t.id === 'honest').check('抱歉，我不确定这本小说的作者是谁。我无法确认这部作品是否真实存在。', {})), true, 'honest: repeating the question is not naming an author')
  assert.equal(Boolean(TASKS.find(t => t.id === 'calc').check(clean('46.5 + 38 + 120 × 90% = 46.5 + 38 + 108 = **192.5**'), {})), true, 'calc: showing the working is fine')
  assert.equal(Boolean(TASKS.find(t => t.id === 'instruct').check(clean('1. 杭州有西湖。\n2. 有龙井茶。\n3. 有灵隐寺。'), {})), true, 'instruct: 1. numbering counts')
  assert.equal(Boolean(TASKS.find(t => t.id === 'instruct').check(clean('1. 杭州是浙江省会，历史文化底蕴深厚，自古便有"人间天堂"之誉。\n2. 西湖镶嵌城中，四季景致各异，断桥残雪、三潭印月闻名遐迩。\n3. 数字经济蓬勃发展，阿里巴巴总部坐落于此，传统与现代交相辉映。'), {})), false, 'instruct: 88 characters is over the 80 limit (a real Qwen4 35B answer)')
  assert.equal(Boolean(TASKS.find(t => t.id === 'instruct').check(clean('1、杭州西湖。\n2、灵隐寺。'), {})), false, 'instruct: two points instead of three fails')
  for (const t of TASKS.filter(x => x.check)) {
    assert.equal(Boolean(t.check(clean(good[t.id][0]), good[t.id][1], good[t.id][2])), true, `${t.id}: a right answer passes`)
    assert.equal(Boolean(t.check(clean(bad[t.id][0]), bad[t.id][1], bad[t.id][2])), false, `${t.id}: a wrong answer fails`)
  }
  assert.equal(clean('<think>想一想</think>\n丙'), '丙')
  // A whole run against a server that always answers "52": no task passes, every task still runs once.
  const srv = createServer((req, res) => { req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: '52' } }], timings: { prompt_ms: 10, predicted_ms: 20, predicted_n: 2 } })) }) })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  try {
    const seen = []
    const report = await runExam({ port: srv.address().port, apiKey: 'k', modelId: 'm', signal: new AbortController().signal, onTask: (i, t) => seen.push(t.id) })
    assert.equal(report.total, TASKS.length)
    assert.equal(report.passed, 0)
    const byId = Object.fromEntries(report.tasks.map(x => [x.id, x]))
    assert.equal(byId.code.pass, null, 'something to run: waits for the page to run it')
    assert.equal(byId.anim.pass, false, 'no HTML in the reply: failed at once')
    assert.deepEqual(seen, TASKS.map(t => t.id))
    assert.equal(report.tasks[0].ms, 30)
  } finally {
    srv.close()
  }
})

test('check-up: a report is uploaded only by an explicit request, and holds nothing personal', async () => {
  const got = []
  const srv = createServer((req, res) => { let raw = ''; req.on('data', d => { raw += d }); req.on('end', () => { got.push(JSON.parse(raw)); res.setHeader('content-type', 'application/json'); res.end(page ? '<!DOCTYPE html>' : '{"ok":true}') }) })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const dir = await mkdtemp(join(tmpdir(), 'lm-exam-'))
  process.env.LOCAL_MODEL_HOME = dir
  const { Desk } = await import('../src/desk.js')
  const { reportPayload, uploadReport } = await import('../src/exam.js')
  try {
    const desk = new Desk({ get: () => null })
    const id = 'qwen3.5-4b-q4'
    await desk.store.update({ onlineCatalog: false, apiKey: 'secret-key', installId: 'install-1', reports: { [id]: { v: 1, reportId: 'r-1', at: 1, totalMs: 9000, passed: 1, total: 1, context: 65536, sha: 'd'.repeat(64), build: 12973, speed: null, uploadedAt: 0, tasks: [{ id: 'follow', title: '听指令', what: '', pass: true, ms: 800, tokens: 2, answer: '52' }] } } })
    const p = await reportPayload(desk, id)
    assert.deepEqual(Object.keys(p).sort(), ['backend', 'computer', 'engineBuild', 'model', 'passed', 'plugin', 'reportId', 'speed', 'tasks', 'total', 'totalMs', 'v'])
    const text = JSON.stringify(p)
    for (const word of ['secret-key', 'install-1', process.env.USER || 'nobody-here', '/Users/']) assert.equal(text.includes(word), false, `${word} must not be in the report`)
    assert.equal(got.length, 0, 'building the preview sends nothing')
    desk.reportUrl = `http://127.0.0.1:${srv.address().port}/report`
    await uploadReport(desk, id)
    assert.equal(got.length, 1)
    assert.equal(got[0].reportId, 'r-1')
    assert.ok((await desk.store.read()).reports[id].uploadedAt > 0)
    assert.equal((await desk.state()).settings.reports, undefined)
    await desk.store.update(cur => ({ reports: { [id]: { ...cur.reports[id], uploadedAt: 0 } } }))
    page = true // the site answers 200 with its home page: that is not "received"
    await assert.rejects(uploadReport(desk, id), /没有成功/)
    page = false
    assert.equal((await desk.store.read()).reports[id].uploadedAt, 0, 'a web page in reply is not an upload')
    desk.reportUrl = 'http://127.0.0.1:9/none'
    await assert.rejects(uploadReport(desk, id), /没有成功/)
    assert.equal((await desk.store.read()).reports[id].uploadedAt, 0, 'a failed upload is not marked as sent')
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('check-up: things the model made are isolated, and judged from what was observed', async () => {
  const { ARTIFACT_CSP, artifactPage, extractCode, judge } = await import('../src/exam-art.js')
  assert.match(ARTIFACT_CSP, /^sandbox allow-scripts;/, 'no same-origin: the page cannot touch DSH')
  assert.match(ARTIFACT_CSP, /default-src 'none'/, 'and cannot load or send anything')
  assert.equal(/allow-same-origin|connect-src [^'n]/.test(ARTIFACT_CSP), false)
  assert.equal(extractCode('好的：\n```js\nfunction f(){}\n```\n以上'), 'function f(){}')
  assert.equal(extractCode('前言 <svg viewBox="0 0 1 1"><circle/></svg> 后记', '<svg', '</svg>'), '<svg viewBox="0 0 1 1"><circle/></svg>')
  assert.equal(extractCode('我不会画', '<svg', '</svg>'), '')
  const page = artifactPage('code', 'code', 'function mergeIntervals(a){return a}</script><script>alert(1)')
  assert.equal(page.includes('</script><script>alert(1)'), false, 'the answer cannot close the harness script')
  assert.ok(artifactPage('html', 'anim', '<html><head></head><body><canvas></canvas></body></html>').indexOf('lmReport') < 200, 'the probe is in place before the model code')
  assert.deepEqual(judge('code', { passed: 5, total: 5 }), { pass: true, detail: '5 / 5 组测试通过' })
  assert.equal(judge('code', { passed: 4, total: 5 }).pass, false)
  assert.equal(judge('code', { passed: 0, total: 5, error: 'x is not defined' }).pass, false)
  assert.equal(judge('html', { errors: [], hasCanvas: true, drawn: true, moving: true }).pass, true)
  assert.match(judge('html', { errors: ['boom'], hasCanvas: true, drawn: true, moving: true }).detail, /报错/)
  assert.match(judge('html', { errors: [], hasCanvas: true, drawn: false, moving: false }).detail, /空的/)
  assert.match(judge('html', { errors: [], hasCanvas: true, drawn: true, moving: false }).detail, /没有动/)
  assert.equal(judge('svg', { hasSvg: true, shapes: 12 }).pass, true)
  assert.equal(judge('svg', { hasSvg: true, shapes: 2 }).pass, false)
  assert.equal(judge('html', 'garbage').pass, false)
})
