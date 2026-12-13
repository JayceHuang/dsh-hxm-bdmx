import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_STATE } from '../src/store.js'
import { ModelServer, serverArgs } from '../src/server.js'
import { cleanIdle, IDLE_CHOICES, idleArgs, restIn, wake } from '../src/sleep.js'

const base = { modelPath: '/m.gguf', alias: 'x', port: 18080, context: 65536, gpuLayers: 'all', thinking: false }

test('the model rests after 15 minutes without a message unless told otherwise', () => {
  assert.equal(DEFAULT_STATE.idleMinutes, 15)
  const a = serverArgs({ ...base, idleMinutes: DEFAULT_STATE.idleMinutes })
  assert.equal(a[a.indexOf('--sleep-idle-seconds') + 1], '900')
  // "从不", and anything a damaged settings file may hold, means the model stays loaded.
  for (const v of [0, undefined, null, -5, 'abc', NaN]) assert.ok(!serverArgs({ ...base, idleMinutes: v }).includes('--sleep-idle-seconds'), String(v))
  assert.deepEqual(idleArgs(0.5), ['--sleep-idle-seconds', '30'])
})

test('settings accept only the offered times', () => {
  for (const v of IDLE_CHOICES) assert.equal(cleanIdle(v), v)
  for (const v of [5, '30', true, null, -1, 1e9]) assert.equal(cleanIdle(v), null, String(v))
})

test('resting, waking and awake are read from the server log', () => {
  // As written by b12973 on a MacBook and on a Windows 5070 Ti, 2026-12-13.
  assert.equal(restIn('0.30.758.672 I srv  handle_sleep: server is entering sleeping state'), 'resting')
  assert.equal(restIn('1.45.566.487 I srv  handle_sleep: server is exiting sleeping state'), 'waking')
  assert.equal(restIn("1.45.566.502 I srv    load_model: loading model '/m/Qwen3.5-4B-Q4_K_M.gguf'"), null, 'still reading the file')
  assert.equal(restIn("1.46.126.209 I srv    load_model: initializing, n_slots = 1, n_ctx_slot = 65536, kv_unified = 'false'"), 'awake')
  assert.equal(restIn('1.46.126.632 I slot launch_slot_: id  0 | task 0 | processing task, is_child = 0'), 'awake')
  // The queue's own lines and everything else say nothing.
  assert.equal(restIn('0.30.758.378 I que    start_loop: entering sleeping state'), null)
  assert.equal(restIn('srv  log_server_r: done request: POST /v1/chat/completions 127.0.0.1 200'), null)
})

test('waking sends one small request to a resting model, with the key, and nothing otherwise', async () => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { arrayBuffer: async () => new ArrayBuffer(0) } }
  const desk = status => ({ server: { status: () => status }, store: { read: async () => ({ apiKey: 'k1' }) } })
  assert.deepEqual(await wake(desk({ running: false }), { fetchImpl }), { ok: true, waking: false })
  for (const rest of [undefined, 'awake', 'waking']) assert.deepEqual(await wake(desk({ running: true, ready: true, rest, port: 18080, modelId: 'm' }), { fetchImpl }), { ok: true, waking: false })
  assert.equal(calls.length, 0)
  assert.deepEqual(await wake(desk({ running: true, ready: true, rest: 'resting', port: 18081, modelId: 'm' }), { fetchImpl }), { ok: true, waking: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:18081/v1/chat/completions')
  assert.equal(calls[0].init.headers.authorization, 'Bearer k1')
  assert.equal(JSON.parse(calls[0].init.body).max_tokens, 1)
  // A model that cannot be reached must not take the page's request down with it.
  assert.deepEqual(await wake(desk({ running: true, ready: true, rest: 'resting', port: 1, modelId: 'm' }), { fetchImpl: async () => { throw new Error('down') } }), { ok: true, waking: true })
})

// Stands in for llama-server: answers /health and writes the log line named in the path of any other request.
const FAKE = `
const http = require('node:http')
const lines = {
  '/rest': '0.30.758.672 I srv  handle_sleep: server is entering sleeping state',
  '/wake': '1.45.566.487 I srv  handle_sleep: server is exiting sleeping state',
  '/loaded': "1.46.126.209 I srv    load_model: initializing, n_slots = 1, n_ctx_slot = 65536, kv_unified = 'false'",
}
http.createServer((req, res) => { if (lines[req.url]) console.error(lines[req.url]); res.end('{"status":"ok"}') }).listen(Number(process.argv[2]), '127.0.0.1')
`

test('the resting state follows the running server and is gone after a stop, a restart or a crash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-rest-'))
  const script = join(dir, 'fake.cjs')
  await writeFile(script, FAKE)
  let crashed = 0
  const server = new ModelServer(join(dir, 'logs'), () => { crashed++ })
  const start = () => server.start({ exe: process.execPath, args: port => [script, String(port)], port: 18700 + Math.floor(Math.random() * 200), modelId: 'x', context: 4096 })
  const say = async (path, want) => {
    await fetch(`http://127.0.0.1:${server.status().port}${path}`)
    for (let i = 0; i < 100 && server.status().rest !== want; i++) await new Promise(r => setTimeout(r, 20))
    assert.equal(server.status().rest, want)
  }
  try {
    await start()
    assert.equal(server.status().rest, undefined, 'a fresh server is not resting')
    await say('/rest', 'resting')
    await say('/wake', 'waking')
    await say('/loaded', 'awake')
    await say('/rest', 'resting')
    await start() // a model switch or a restart: the new server starts awake
    assert.equal(server.status().rest, undefined)
    await say('/rest', 'resting')
    await server.stop()
    assert.equal(server.status().rest, undefined)
    assert.equal(server.status().running, false)
    const info = await start()
    await say('/rest', 'resting')
    process.kill(info.pid)
    for (let i = 0; i < 100 && server.status().running; i++) await new Promise(r => setTimeout(r, 20))
    assert.equal(server.status().running, false)
    assert.equal(server.status().rest, undefined, 'a crashed server is not shown as resting')
    assert.equal(crashed, 1)
  } finally {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings refuse an idle time that is not offered and keep the old one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-idle-'))
  process.env.LOCAL_MODEL_HOME = dir
  const { Desk } = await import('../src/desk.js')
  try {
    const desk = new Desk({ get: () => null })
    await desk.updateSettings({ idleMinutes: 60 })
    assert.equal((await desk.store.read()).idleMinutes, 60)
    for (const bad of [5, '30', -1, null]) await assert.rejects(desk.updateSettings({ idleMinutes: bad }), e => e.status === 400)
    assert.equal((await desk.store.read()).idleMinutes, 60)
    await desk.updateSettings({ idleMinutes: 0 })
    assert.equal((await desk.store.read()).idleMinutes, 0)
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    await rm(dir, { recursive: true, force: true })
  }
})
