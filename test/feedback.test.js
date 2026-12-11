import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BENCH_VERSION, sharePayload } from '../src/bench.js'
import { feedbackPayload, saveFeedback, shareFeedback } from '../src/feedback.js'
import { parseGpuDraw } from '../src/hardware.js'

const hw = { os: 'win32', arch: 'x64', cpu: 'Ryzen 7', ramBytes: 32 * 1024 ** 3, backend: 'vulkan', gpu: { kind: 'nvidia', name: 'RTX 5070 Ti', vramBytes: 16 * 1024 ** 3 } }
const model = { id: 'qwen-test', repo: 'unsloth/Qwen-Test-GGUF', quant: 'Q4_K_M', files: [{ path: 'Q4/qwen-test.gguf', sha256: 'a'.repeat(64), size: 1 }] }

test('reads power and temperature of the biggest NVIDIA card; N/A reads as unknown', () => {
  assert.deepEqual(parseGpuDraw('16303, 187.42, 63\n'), { powerW: 187, tempC: 63 })
  assert.deepEqual(parseGpuDraw('8192, 40.1, 50\n24564, 301.9, 71\n'), { powerW: 302, tempC: 71 })
  assert.deepEqual(parseGpuDraw('8192, [N/A], 55\n'), { powerW: 0, tempC: 55 })
  assert.deepEqual(parseGpuDraw('nvidia-smi failed'), { powerW: 0, tempC: 0 })
})

test('a speed result carries the power and temperature read while writing', () => {
  const bench = { loadMs: 1, promptTokens: 900, promptPerSec: 500, genTokens: 200, genPerSec: 60, charsPerSec: 90, gpuPowerW: 187, gpuTempC: 63 }
  const p = sharePayload({ installId: 'x', pluginVersion: '0.1.2', hw, battery: null, model, sha: 'b'.repeat(64), fit: { context: 8192, level: 'smooth' }, build: 1, bench, failure: null })
  assert.equal(p.v, BENCH_VERSION)
  assert.equal(p.result.gpuPowerW, 187)
  assert.equal(p.result.gpuTempC, 63)
})

function fakeDesk(state, extra = {}) {
  return {
    store: { value: { feedback: {}, shareBench: null, installId: null, thinking: true, ...state }, async read() { return this.value }, async update(p) { this.value = { ...this.value, ...(typeof p === 'function' ? p(this.value) : p) }; return this.value } },
    lib: { catalog: [model], manifest: async () => ({ 'qwen-test.gguf': { sha: 'c'.repeat(64) } }) },
    server: { status: () => ({ modelId: 'qwen-test', context: 16384 }) },
    ...extra,
  }
}

/**
 * A stand-in for bdmx.ai that answers the way the real endpoint does. It replaces fetch instead of listening on a
 * port: other test files start servers on neighbouring ports at the same time.
 */
async function receiver() {
  const got = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    got.push(JSON.parse(init.body))
    return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })
  }
  return { got, url: 'https://receiver.test/', close: async () => { globalThis.fetch = real } }
}

test('an answer is refused unless it is one of the buttons', async () => {
  const desk = fakeDesk({ shareBench: false })
  await assert.rejects(saveFeedback(desk, { id: 'nope', rating: 'good', uses: [] }), /没有这个模型/)
  await assert.rejects(saveFeedback(desk, { id: 'qwen-test', rating: 'great', uses: [] }), /评价/)
  await assert.rejects(saveFeedback(desk, { id: 'qwen-test', rating: 'good', uses: ['my secret project'] }), /用途/)
  await assert.rejects(saveFeedback(desk, { id: 'qwen-test', rating: 'good', uses: 'write' }), /用途/)
})

test('an answer is kept with what was running and sent once; nothing typed goes along', async () => {
  const r = await receiver()
  try {
    const desk = fakeDesk({}, { feedbackUrl: r.url })
    await saveFeedback(desk, { id: 'qwen-test', rating: 'ok', uses: ['write', 'write', 'code'] })
    await desk.feedbackQueue
    assert.equal(r.got.length, 1)
    const p = r.got[0]
    assert.deepEqual(Object.keys(p).sort(), ['backend', 'computer', 'engineBuild', 'installId', 'model', 'plugin', 'rating', 'uses', 'v'])
    assert.equal(p.rating, 'ok')
    assert.deepEqual(p.uses, ['write', 'code'])
    assert.deepEqual(p.model, { id: 'qwen-test', repo: 'unsloth/Qwen-Test-GGUF', file: 'qwen-test.gguf', quant: 'Q4_K_M', sha256: 'c'.repeat(64), context: 16384, thinking: true })
    assert.match(p.installId, /^[0-9a-f-]{36}$/)
    assert.equal(desk.store.value.feedback['qwen-test'].shared, true)
    await shareFeedback(desk)
    assert.equal(r.got.length, 1)
    // Changing the answer sends the new one.
    await saveFeedback(desk, { id: 'qwen-test', rating: 'good', uses: [] })
    await desk.feedbackQueue
    assert.equal(r.got.length, 2)
    assert.equal(r.got[1].rating, 'good')
  } finally {
    await r.close()
  }
})

test('with sharing switched off an answer stays on this computer', async () => {
  const r = await receiver()
  try {
    const desk = fakeDesk({ shareBench: false }, { feedbackUrl: r.url })
    await saveFeedback(desk, { id: 'qwen-test', rating: 'bad', uses: [] })
    await desk.feedbackQueue
    assert.equal(r.got.length, 0)
    assert.equal(desk.store.value.feedback['qwen-test'].rating, 'bad')
    assert.equal(desk.store.value.installId, null)
  } finally {
    await r.close()
  }
})

test('the payload builder adds nothing of its own', () => {
  const p = feedbackPayload({ installId: 'id', hw, model, entry: { rating: 'good', uses: ['chat'], sha: 'd'.repeat(64), context: 4096, thinking: false, build: 7 } })
  assert.equal(p.engineBuild, 7)
  assert.equal(p.computer.gpu, 'RTX 5070 Ti')
  assert.equal(p.model.thinking, false)
})

test('an answer about a model that is not running is refused', async () => {
  const desk = fakeDesk({ shareBench: false }, { server: { status: () => ({ modelId: 'another', context: 1 }) } })
  await assert.rejects(saveFeedback(desk, { id: 'qwen-test', rating: 'good', uses: [] }), /没有在运行/)
})

test('a result measured by the previous version is sent as that version', () => {
  const base = { installId: 'x', pluginVersion: '0.1.2', hw, battery: null, model, sha: 'b'.repeat(64), fit: { context: 8192, level: 'smooth' }, build: 1, failure: null }
  const old = { v: 2, loadMs: 1, promptTokens: 900, promptPerSec: 500, genTokens: 200, genPerSec: 60, charsPerSec: 90 }
  assert.equal(sharePayload({ ...base, bench: old }).v, 2)
  assert.equal(sharePayload({ ...base, bench: { ...old, v: BENCH_VERSION } }).v, BENCH_VERSION)
})

test('a DGX Spark is an NVIDIA machine with one pool of memory', async () => {
  const { parseNvidiaSmi } = await import('../src/hardware.js')
  const { budgets, fitModel } = await import('../src/fit.js')
  assert.deepEqual(parseNvidiaSmi('NVIDIA GB10, [N/A]\n'), [{ name: 'NVIDIA GB10', vramBytes: 0, unified: true }])
  assert.deepEqual(parseNvidiaSmi('NVIDIA GeForce RTX 5070 Ti, 16303\n'), [{ name: 'NVIDIA GeForce RTX 5070 Ti', vramBytes: 16303 * 1024 * 1024 }])
  assert.deepEqual(parseGpuDraw('[N/A], 9.78, 50\n'), { powerW: 10, tempC: 50 })
  const spark = { ramBytes: 121 * 1024 ** 3, gpu: { kind: 'nvidia', name: 'NVIDIA GB10', vramBytes: 0, unified: true } }
  const b = budgets(spark)
  assert.equal(b.kind, 'unified')
  assert.ok(b.fast > 100 * 1024 ** 3 && b.spill === 0)
  const big = { residentBytes: 60 * 1024 ** 3, kvBytesPerToken: 20000, contextMax: 65536 }
  const fit = fitModel(big, spark)
  assert.equal(fit.level, 'smooth')
  assert.equal(fit.split, false)
})
