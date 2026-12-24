import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { totalmem } from 'node:os'
import { test } from 'node:test'
import { fitModel, rankCatalog } from '../src/fit.js'
import { availableBytes, commitFreeBytes, commitNeed, commitShortage, promptCacheMiB, ramNeed, ramShortage, startShortage } from '../src/memory.js'
import { DEFAULT_STATE } from '../src/store.js'

const G = 1024 ** 3
const catalog = JSON.parse(readFileSync(new URL('../catalog/models.json', import.meta.url), 'utf8')).models
const model = id => catalog.find(m => m.id === id)
const mac = ram => ({ ramBytes: ram * G, gpu: { kind: 'apple', vramBytes: 0 } })
const nvidia = (vram, ram) => ({ ramBytes: ram * G, gpu: { kind: 'nvidia', vramBytes: vram * G } })
const cpuOnly = ram => ({ ramBytes: ram * G, gpu: { kind: 'none', vramBytes: 0 } })

test('macOS: available memory is the kernel figure, not the unused pages', async () => {
  // M5 Pro 64 GB, 2026-12-17: `sysctl -n kern.memorystatus_level` printed 46 while os.freemem() said 6.5 GB.
  assert.ok(Math.abs((await availableBytes({ platform: 'darwin', read: async () => '46' })) - totalmem() * 0.46) < 1024)
  for (const bad of ['', '0', '101', 'abc']) assert.equal(await availableBytes({ platform: 'darwin', read: async () => bad }), null, bad)
  assert.ok((await availableBytes({ platform: 'win32' })) > 0)
})

test('only the part of a model that lives in system memory is counted', () => {
  const m4 = model('qwen3.5-4b-q4')
  const onMac = fitModel(m4, mac(16))
  assert.equal(ramNeed(onMac, mac(16)), onMac.needBytes)
  const onCpu = fitModel(m4, cpuOnly(8))
  assert.equal(ramNeed(onCpu, cpuOnly(8)), onCpu.needBytes)
  // Whole on the card: system memory is not what it runs out of (the card has its own check).
  assert.equal(ramNeed(fitModel(m4, nvidia(16, 32)), nvidia(16, 32)), 0)
  // Spilling off an 8 GB card: only the overflow.
  const big = fitModel(model('qwen4-35b-a3b-q4'), nvidia(8, 64))
  assert.ok(big.split)
  assert.ok(ramNeed(big, nvidia(8, 64)) > 15 * G && ramNeed(big, nvidia(8, 64)) < big.needBytes)
  assert.equal(ramNeed({ level: 'no', needBytes: 40 * G }, mac(8)), 0)
  // DGX Spark: an NVIDIA chip whose graphics side uses system memory, so the whole model counts.
  const spark = { ramBytes: 128 * G, gpu: { kind: 'nvidia', vramBytes: 0, unified: true } }
  const onSpark = fitModel(model('qwen4-35b-a3b-q4'), spark)
  assert.equal(ramNeed(onSpark, spark), onSpark.needBytes)
  assert.equal(ramShortage(onSpark, spark, 4 * G)?.kind, 'ram')
})

test('a warning needs more than 2 GB missing', () => {
  // Windows, 8 GB, Qwen3.5 4B on the CPU at 32K, 2026-12-17. Available before the start and what happened:
  // 3.11 GB -> 8.4 tokens/s (fine); 2.35 GB -> 5.9 and the prompt 10 times slower; 0.96 GB -> 0.2 (unusable).
  const hw = cpuOnly(8)
  const fit = fitModel(model('qwen3.5-4b-q4'), hw, 32768)
  assert.ok(Math.abs(fit.needBytes - 4.5 * G) < 0.2 * G, String(fit.needBytes / G))
  assert.equal(ramShortage(fit, hw, 3.11 * G), null)
  assert.equal(ramShortage(fit, hw, 2.35 * G)?.kind, 'ram')
  const worst = ramShortage(fit, hw, 0.96 * G)
  assert.ok(worst.shortBytes > 3.3 * G && worst.plannedBytes === fit.needBytes && worst.freeBytes === Math.round(0.96 * G))
  assert.ok(Math.abs(worst.usedBytes - 7.04 * G) < 0.01 * G)
  // Nothing to compare: say nothing.
  assert.equal(ramShortage(fit, hw, null), null)
  assert.equal(ramShortage(fit, hw, 0), null)
})

test('the start button asks first, counts the model being replaced, and never blocks on a failed reading', async () => {
  const hw = mac(16)
  const m9 = model('qwen3.5-9b-q4'), m4 = model('qwen3.5-4b-q4')
  const desk = (running = { running: false }) => ({ assertSupported() {}, store: { read: async () => ({ context: 0 }) }, server: { status: () => running }, lib: { model } })
  const need = fitModel(m9, hw).needBytes
  const ask = (d, free) => startShortage(d, m9.id, { detect: async () => hw, avail: async () => free })
  assert.equal(await ask(desk(), need), null)
  assert.equal((await ask(desk(), need - 3 * G)).kind, 'ram')
  // Switching from a loaded 4B: its memory comes back, so the same reading is enough.
  const held = { running: true, rest: 'awake', modelId: m4.id, context: 65536 }
  assert.ok(fitModel(m4, hw, 65536).needBytes > 3 * G)
  assert.equal(await ask(desk(held), need - 3 * G), null)
  // A resting model has already given its memory back.
  assert.equal((await ask(desk({ ...held, rest: 'resting' }), need - 3 * G)).kind, 'ram')
  assert.equal(await ask(desk(), null), null)
  assert.equal(await startShortage(desk(), 'no-such-model', { detect: async () => hw, avail: async () => 1 }), null)
  assert.equal(await startShortage(desk(), m9.id, { detect: async () => { throw new Error('x') }, avail: async () => 1 }), null)
  // Refused for another reason: no question, the start itself reports it.
  assert.equal(await startShortage({ ...desk(), assertSupported() { throw new Error('unsupported') } }, m9.id, { detect: async () => hw, avail: async () => 1 }), null)
})

test('a conversation length fixed in settings is taken as is', () => {
  assert.equal(DEFAULT_STATE.context, 0)
  const m9 = model('qwen3.5-9b-q4')
  assert.equal(fitModel(m9, mac(16)).context, 65536)
  assert.equal(fitModel(m9, mac(16), 32768).context, 32768)
  // Asking for more than the computer has room for lowers the level instead of being ignored.
  const big = fitModel(m9, mac(16), 131072)
  assert.equal(big.context, 131072)
  assert.ok(big.needBytes > fitModel(m9, mac(16)).needBytes)
  assert.equal(fitModel(model('qwen4-35b-a3b-q4'), mac(32), 131072).level, 'no')
  // Anything that is not one of the offered lengths means automatic.
  for (const v of [0, undefined, null, 16384, 100000, '65536']) assert.equal(fitModel(m9, mac(16), v).context, 65536, String(v))
  assert.equal(rankCatalog(catalog, mac(64), () => true, 32768).rows.every(r => r.fit.context === 32768), true)
})

test('settings accept only the offered conversation lengths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-ctx-'))
  process.env.LOCAL_MODEL_HOME = dir
  const { Desk } = await import('../src/desk.js')
  try {
    const desk = new Desk({ get: () => null })
    await desk.updateSettings({ context: 131072 })
    assert.equal((await desk.store.read()).context, 131072)
    for (const bad of [16384, 262144, -1, 'big', 1.5, null, '', false, '65536', [65536]]) await assert.rejects(desk.updateSettings({ context: bad }), e => e.status === 400)
    assert.equal((await desk.store.read()).context, 131072)
    await desk.updateSettings({ context: 0 })
    assert.equal((await desk.store.read()).context, 0)
  } finally {
    delete process.env.LOCAL_MODEL_HOME
    await rm(dir, { recursive: true, force: true })
  }
})

test('Windows: what the system can still promise is read, and a model asking for more is questioned before it starts', async () => {
  // Read on the 8 GB Windows test computer, 2026-12-18.
  const run = async () => ({ code: 0, stdout: '95476940800|13606309888\r\n' })
  assert.equal(await commitFreeBytes({ platform: 'win32', run }), 95476940800 - 13606309888)
  assert.equal(await commitFreeBytes({ platform: 'darwin', run }), null)
  for (const out of ['', 'error', '0|0']) assert.equal(await commitFreeBytes({ platform: 'win32', run: async () => ({ code: 0, stdout: out }) }), null, out)
  assert.equal(await commitFreeBytes({ platform: 'win32', run: async () => ({ code: 1, stdout: '5|1' }) }), null)

  const m9 = model('qwen3.5-9b-q4')
  // Without a card the weights are a mapped file: only the rest is charged.
  const cpu = cpuOnly(32), onCpu = fitModel(m9, cpu)
  assert.equal(commitNeed(m9, onCpu, cpu), onCpu.needBytes - m9.residentBytes)
  // On a card that holds the model whole, nothing we know of; past the card, the overflow.
  const big = nvidia(24, 32), small = nvidia(4, 32)
  assert.equal(commitNeed(m9, fitModel(m9, big), big), 0)
  const spilled = fitModel(m9, small)
  assert.ok(spilled.split && commitNeed(m9, spilled, small) === ramNeed(spilled, small))
  const need = commitNeed(m9, onCpu, cpu)
  assert.equal(commitShortage(m9, onCpu, cpu, need), null)
  assert.equal(commitShortage(m9, onCpu, cpu, null), null)
  assert.deepEqual(commitShortage(m9, onCpu, cpu, need - G), { kind: 'commit', usedBytes: 0, freeBytes: need - G, plannedBytes: need, shortBytes: G })

  // Behind the start button: memory itself is fine, the promise is not. An unreadable promise never blocks.
  const desk = { assertSupported() {}, store: { read: async () => ({ context: 0 }) }, server: { status: () => ({ running: false }) }, lib: { model } }
  const ask = promised => startShortage(desk, m9.id, { detect: async () => cpu, avail: async () => 30 * G, commit: async () => promised })
  assert.equal((await ask(need - G)).kind, 'commit')
  assert.equal(await ask(need + G), null)
  assert.equal(await ask(null), null)
})

test('the prompt cache only gets the memory the model leaves free, and never more than llama-server would take', () => {
  const m4 = model('qwen3.5-4b-q4')
  // 8 GB without a card: 3 GB kept for the system, about 4.5 GB for the model, so far less than the 8 GiB default.
  const small = cpuOnly(8)
  const cache = promptCacheMiB(fitModel(m4, small), small)
  assert.ok(cache >= 512 && cache < 1024, `8 GB machine gets ${cache} MiB`)
  // No room left at all: still enough to come back to a conversation without reading it all again.
  const full = { ...fitModel(m4, small), needBytes: 16 * G }
  assert.equal(promptCacheMiB(full, small), 512)
  // A big Mac keeps llama-server's own ceiling.
  assert.equal(promptCacheMiB(fitModel(m4, mac(64)), mac(64)), 8192)
  // A model that fits on the card leaves the system memory to the cache; one that spills takes its share first.
  const card = nvidia(16, 32)
  assert.equal(promptCacheMiB(fitModel(m4, card), card), 8192)
  const tight = nvidia(8, 16)
  const big = fitModel(model('qwen4-35b-a3b-q4'), tight)
  if (big.level !== 'no') assert.ok(promptCacheMiB(big, tight) < 8192)
  // Nothing to run, no memory figure: no cache rather than a guess.
  assert.equal(promptCacheMiB({ level: 'no', needBytes: 0 }, small), 0)
  assert.equal(promptCacheMiB(fitModel(m4, small), { gpu: { kind: 'none' } }), 0)
})
