import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Library, loadCatalog } from '../src/library.js'
import { adoptFile, ensureBlob, modelSources } from '../src/download.js'
import { budgets, estimateBytes, fitModel, hasCard, rankCatalog, systemReserve, vramShortage } from '../src/fit.js'
import { computerInfo, offloadOf } from '../src/bench.js'
import { isCard, parseNvidiaSmi, parseRam, parseVramUsed, pickAdapter } from '../src/hardware.js'
import { compactionRule, policyOf, setPolicy } from '../src/compact.js'
import { providerRoute, statedWindow } from '../src/link.js'
import { assetFor, ASSETS } from '../src/runtime.js'
import { serverArgs } from '../src/server.js'

const G = 1024 ** 3
const mac = ram => ({ ramBytes: ram * G, gpu: { kind: 'apple', vramBytes: 0 } })
const nv = (vram, ram) => ({ ramBytes: ram * G, gpu: { kind: 'nvidia', vramBytes: vram * G } })
const catalog = loadCatalog()

test('catalog entries are complete and hashes look right', () => {
  const ids = new Set()
  for (const m of catalog) {
    assert.ok(!ids.has(m.id), `duplicate ${m.id}`)
    ids.add(m.id)
    assert.ok(m.name && m.tagline && m.repo && m.rank > 0)
    assert.match(m.revision, /^[0-9a-f]{40}$/, `${m.id}: pin a ModelScope commit`)
    if (m.source !== 'hf') assert.match(m.hfRevision, /^[0-9a-f]{40}$/, `${m.id}: pin the Hugging Face commit too`)
    assert.ok(m.residentBytes > 0 && m.kvBytesPerToken > 0)
    for (const f of m.files) {
      assert.match(f.sha256, /^[0-9a-f]{64}$/)
      assert.ok(f.size > 0)
    }
    const resident = m.files.filter(f => !f.onDemand).reduce((a, f) => a + f.size, 0)
    assert.equal(resident, m.residentBytes, `${m.id}: residentBytes should equal the non on-demand files`)
  }
})

test('recommendations follow memory size on Apple Silicon', () => {
  assert.equal(rankCatalog(catalog, mac(8)).recommended, 'qwen3.5-4b-q4')
  assert.equal(rankCatalog(catalog, mac(16)).recommended, 'qwen3.5-9b-q4')
  assert.equal(rankCatalog(catalog, mac(64)).recommended, 'qwen4-35b-a3b-q4')
  const q4 = catalog.find(m => m.id === 'qwen4-35b-a3b-q4')
  assert.equal(fitModel(q4, mac(16)).level, 'no')
  assert.equal(fitModel(q4, mac(64)).level, 'smooth')
  // 131072 only with room to spare: 27.8 GB of the 48 GB a 64 GB Mac gives the model, but not 9B on a 16 GB Mac.
  assert.equal(fitModel(q4, mac(64)).context, 131072)
  assert.equal(fitModel(q4, mac(48)).context, 65536)
  assert.equal(fitModel(catalog.find(m => m.id === 'qwen3.5-9b-q4'), mac(16)).context, 65536)
})

test('NVIDIA: models larger than VRAM spill into RAM and are marked slow', () => {
  const q4 = catalog.find(m => m.id === 'qwen4-35b-a3b-q4')
  assert.equal(fitModel(q4, nv(8, 32)).level, 'slow')
  assert.equal(fitModel(q4, nv(8, 16)).level, 'no')
  const small = catalog.find(m => m.id === 'qwen3.5-4b-q4')
  assert.equal(fitModel(small, nv(8, 32)).level, 'smooth')
})

test('NVIDIA: a sparse model slightly over the card counts as usable, a dense one does not', () => {
  // RTX 5070 Ti 16 GB with 32 GB of memory, as nvidia-smi reports it (16303 MiB): measured 67 tokens per second.
  const card = { ramBytes: 32 * G, gpu: { kind: 'nvidia', name: 'RTX 5070 Ti', vramBytes: 16303 * 1024 * 1024 } }
  const iq2 = fitModel(catalog.find(m => m.id === 'qwen4-35b-a3b-iq2m'), card)
  assert.equal(iq2.level, 'ok')
  assert.equal(iq2.split, true, 'it still spills, so llama.cpp must place the layers')
  assert.ok(iq2.budgetBytes > budgets(card).fast, 'the meter is drawn against card plus memory')
  const q3 = fitModel(catalog.find(m => m.id === 'qwen4-35b-a3b-q3'), card)
  assert.equal(q3.level, 'slow', 'far over the card stays slow')
  assert.equal(q3.split, true)
  const dense = fitModel(catalog.find(m => m.id === 'qwen3.8-27b-iq4xs'), card)
  assert.equal(dense.level, 'slow', 'no measurement for dense models: unchanged')
  const small = fitModel(catalog.find(m => m.id === 'qwen3.5-9b-q4'), card)
  assert.equal(small.level, 'smooth')
  assert.equal(small.split, false)
  assert.equal(rankCatalog(catalog, card).recommended, 'qwen3.5-9b-q4', 'the recommendation stays a model that fits whole')
  // Only the measured overflow counts: on a 24 GB card the 4-bit build is about 3 GB over, which nobody has measured.
  const card24 = { ramBytes: 64 * G, gpu: { kind: 'nvidia', name: 'RTX 4090', vramBytes: 24564 * 1024 * 1024 } }
  assert.equal(fitModel(catalog.find(m => m.id === 'qwen4-35b-a3b-q4'), card24).level, 'slow')
  const card20 = { ramBytes: 64 * G, gpu: { kind: 'nvidia', name: 'x', vramBytes: 20480 * 1024 * 1024 } }
  // The 3-bit build on a 20 GB card: 1.88 GB over at 64K is past what was measured, so it gets the 32K context, 1.1 GB over.
  const q3on20 = fitModel(catalog.find(m => m.id === 'qwen4-35b-a3b-q3'), card20)
  assert.deepEqual([q3on20.level, q3on20.context, q3on20.split], ['ok', 32768, true])
  // A model that fits whole at the smaller context never trades that for a bigger context that spills.
  for (const mib of [17500, 18000, 21800, 22300, 27000, 27600]) {
    const c = { ramBytes: 64 * G, gpu: { kind: 'nvidia', name: 'x', vramBytes: mib * 1024 * 1024 } }
    for (const m of catalog.filter(x => x.sparse)) {
      const f = fitModel(m, c)
      const floorNeed = estimateBytes(m, 32768)
      if (floorNeed <= budgets(c).fast) assert.equal(f.split, false, `${m.id} on ${mib} MiB`)
    }
  }
  // Apple and CPU-only computers are not touched by the sparse rule.
  assert.equal(fitModel(catalog.find(m => m.id === 'qwen4-35b-a3b-iq2m'), mac(16)).split, false)
})

test('NVIDIA: a crowded card is reported before the model loads', () => {
  const card = { ramBytes: 32 * G, gpu: { kind: 'nvidia', name: 'RTX 5070 Ti', vramBytes: 16303 * 1024 * 1024 } }
  const iq2 = fitModel(catalog.find(m => m.id === 'qwen4-35b-a3b-iq2m'), card)
  const M = 1024 * 1024
  assert.equal(vramShortage(iq2, card, 700 * M), null, 'a normal desktop')
  assert.equal(vramShortage(iq2, card, 2500 * M), null, 'a browser playing video on top is within the slack')
  const crowded = vramShortage(iq2, card, 8005 * M)
  assert.ok(crowded && crowded.shortBytes > 6 * G && crowded.freeBytes < 9 * G)
  const small = fitModel(catalog.find(m => m.id === 'qwen3.5-4b-q4'), card)
  assert.equal(vramShortage(small, card, 8005 * M), null, 'a small model still fits beside it')
  assert.equal(vramShortage(iq2, card, 0), null, 'unknown usage says nothing')
  assert.equal(vramShortage(iq2, mac(64), 8005 * M), null)
  // Two cards: the usage read is the big card's, not the busiest one's.
  assert.equal(parseVramUsed('24564, 600\r\n8192, 7900\r\n'), 600)
  assert.equal(parseVramUsed('16303, 8005\n'), 8005)
  assert.equal(parseVramUsed('not available'), 0)
  assert.equal(offloadOf(card, iq2), 'partial', 'a split model is reported as partly offloaded whatever its label')
})

test('CPU only machines never get smooth', () => {
  const { rows } = rankCatalog(catalog, { ramBytes: 32 * G, gpu: { kind: 'none' } })
  assert.ok(rows.every(r => r.fit.level === 'slow' || r.fit.level === 'no'))
})

test('system reserve stays between 3 and 6 GB', () => {
  assert.equal(systemReserve(8 * G), 3 * G)
  assert.equal(systemReserve(16 * G), 4 * G)
  assert.equal(systemReserve(128 * G), 6 * G)
  assert.ok(budgets(mac(8)).fast > 4 * G)
})

test('nvidia-smi output parsing', () => {
  const gpus = parseNvidiaSmi('NVIDIA GeForce RTX 5070 Ti, 16303\r\nNVIDIA GeForce RTX 3060, 12288\n')
  assert.equal(gpus.length, 2)
  assert.equal(gpus[0].name, 'NVIDIA GeForce RTX 5070 Ti')
  assert.equal(gpus[0].vramBytes, 16303 * 1024 * 1024)
  assert.deepEqual(parseNvidiaSmi('NVIDIA-SMI has failed'), [])
})

test('server arguments', () => {
  const a = serverArgs({ modelPath: '/m.gguf', alias: 'x', port: 18080, context: 65536, gpuLayers: 'all', thinking: false })
  assert.ok(!a.includes('--cache-ram'), 'no figure: llama-server keeps its default')
  assert.deepEqual(serverArgs({ modelPath: '/m.gguf', alias: 'x', port: 1, context: 32768, gpuLayers: 'none', cacheMiB: 0 }).slice(-2), ['--cache-ram', '0'])
  // What a maker advises, for a model whose entry says so; the others keep the engine's own.
  const said = serverArgs({ modelPath: '/m.gguf', alias: 'x', port: 1, context: 32768, gpuLayers: 'all', thinking: true, minP: 0 })
  assert.equal(said[said.indexOf('--min-p') + 1], '0')
  assert.ok(!said.includes('--reasoning') && !a.includes('--min-p'))
  assert.ok(a.includes('-ngl') && a.includes('999'))
  assert.equal(a[a.indexOf('--host') + 1], '127.0.0.1')
  assert.equal(a[a.indexOf('--reasoning') + 1], 'off')
  assert.ok(!a.includes('--chat-template-kwargs'), 'the deprecated way of turning thinking off is gone')
  const b = serverArgs({ modelPath: '/m.gguf', alias: 'x', port: 1, context: 16384, gpuLayers: 'auto', thinking: true })
  assert.ok(!b.includes('-ngl') && !b.includes('--reasoning'))
  assert.equal(b[b.indexOf('--load-mode') + 1], 'none')
  assert.ok(!a.includes('--load-mode'), 'a model that fits on the GPU keeps the default loading')
})

test('provider route matches what llm-pi-ai expects', () => {
  const r = providerRoute({ port: 18080, modelId: 'qwen4-35b-a3b-q4', name: 'n', context: 65536 })
  assert.equal(r.api, 'openai-completions')
  assert.equal(r.baseURL, 'http://127.0.0.1:18080/v1')
  assert.equal(r.apiKeyEnv, 'DSH_LOCAL_MODEL_KEY')
  // DSH cuts a reply after this long without a piece of it; reading a long prompt on a slow machine takes minutes.
  assert.ok(r.streamIdleTimeoutMs >= 20 * 60_000 && r.streamIdleTimeoutMs <= 2 ** 31 - 1)
  // DSH starts shortening a conversation at min(window x 0.8, window - 8192 - 65536): told the real 65536 that is
  // below zero and it never does (2026-12-17, DSH 0.3.0-rc.3: turn 10 of 13 failed with CONTEXT_WINDOW_EXCEEDED).
  const dshStartsAt = w => Math.floor(Math.min(w * 0.8, w - r.models[0].maxTokens - 65536))
  assert.equal(r.models[0].contextWindow, 122880)
  assert.equal(dshStartsAt(r.models[0].contextWindow), 49152)
  assert.equal(dshStartsAt(statedWindow(131072)), 98304)
  // After shortening, DSH's own 19K of instructions, a summary (4096 is generous) and what it keeps word for word (16% of
  // window minus reply) must be back under the point where it starts, or it would shorten again at once.
  for (const real of [65536, 131072]) assert.ok((statedWindow(real) - 8192) * 0.16 + 19000 + 4096 < dshStartsAt(statedWindow(real)))
  assert.equal(statedWindow(32768), 32768)
})

/** A DSH with compaction services as 0.3.0-rc.4 holds them: frozen config, one service per agent preset. */
function dshWith(configs) {
  const store = { [Symbol('other')]: { name: 'llm', value: {} } }
  const services = configs.map(config => ({ config: Object.freeze(config) }))
  for (const value of services) store[Symbol('compaction')] = { name: 'compaction', value }
  const listeners = []
  return { ctx: { reflect: { store }, on: (name, fn) => listeners.push([name, fn]) }, services, store, turnStarts: () => listeners.forEach(([n, fn]) => n === 'session/event' && fn({}, { type: 'turn/start' })) }
}

test('DSH is given its own rule for our model, and then the real window', () => {
  const policy = policyOf('local-model', 'qwen4-35b-a3b-q4', 65536)
  // Starts where the stated window did: at 75% of the real window.
  const startsAt = (w, reply) => Math.floor(Math.min(w * policy.thresholdRatio, w - reply - policy.headroomTokens))
  assert.equal(startsAt(65536, 8192), 49152)
  // What is kept word for word is counted by DSH at 4 characters a token, and Chinese is about 1.3: three times as
  // much stays as the number says. With DSH's 25K of instructions and tools (0.3.0-rc.4), a summary and the next
  // message of 5K it must still be under the starting point, or DSH would shorten again at every turn.
  assert.ok(25000 + policy.retainTokens * 3.2 + 4096 + 5000 < 49152)
  const big = policyOf('local-model', 'm', 131072)
  assert.equal(Math.floor(Math.min(131072 * big.thresholdRatio, 131072 - 8192 - big.headroomTokens)), 98304)
  assert.equal(policyOf('local-model', 'm', 32768), null)

  const other = Object.freeze({ provider: 'someone-else', model: 'x', headroomTokens: 1 })
  const dsh = dshWith([{ headroomTokens: 65536, modelPolicies: Object.freeze([]) }, { headroomTokens: 65536, modelPolicies: Object.freeze([other]) }])
  const rule = compactionRule(dsh.ctx, 'local-model')
  assert.equal(rule.use('qwen4-35b-a3b-q4', 65536), true)
  assert.deepEqual(dsh.services[0].config.modelPolicies, [policy])
  assert.deepEqual(dsh.services[1].config.modelPolicies, [other, policy])
  assert.equal(dsh.services[0].config.headroomTokens, 65536)
  // Another model takes the place of the first: never two rules of ours.
  assert.equal(rule.use('qwen4-35b-a3b-q3', 131072), true)
  assert.deepEqual(dsh.services[1].config.modelPolicies.map(p => p.model), ['x', 'qwen4-35b-a3b-q3'])
  // DSH builds another service (an edited preset): it gets the rule too.
  const late = { config: Object.freeze({ modelPolicies: Object.freeze([]) }) }
  dsh.store[Symbol('compaction')] = { name: 'compaction', value: late }
  dsh.turnStarts()
  assert.equal(late.config.modelPolicies[0].model, 'qwen4-35b-a3b-q3')
  rule.drop()
  assert.deepEqual(dsh.services[1].config.modelPolicies, [other])
  assert.deepEqual(late.config.modelPolicies, [])
  assert.equal(providerRoute({ port: 1, modelId: 'm', name: 'n', context: 65536, real: true }).models[0].contextWindow, 65536)
})

test('our rule passes the check DSH 0.4 makes before it shortens anything', () => {
  // resolveCompactSpec and fittedOutputCap of dsh-compaction-basic 0.4.0-rc.2 (the same in 0.4.1-alpha.1). A rule that
  // says no minSummaryTokens gets 16384 there, and one that fails is only a line in the log: nothing is ever shortened.
  const room = (p, window, input) => Math.min(p.maxTokens, Math.floor((window - input) - Math.min(32768, (window - input) / 4)))
  for (const window of [65536, 131072]) {
    const p = policyOf('local-model', 'm', window)
    const at = Math.floor(Math.min(window * p.thresholdRatio, window - p.headroomTokens))
    assert.ok(p.minSummaryTokens <= p.maxTokens)
    assert.ok(room(p, window, at) >= p.minSummaryTokens, `${window}`)
    assert.ok(room(p, window, at + 8000) >= p.minSummaryTokens, `${window}: also when one message of 8K tokens went past the threshold`)
    assert.ok(p.quoteTokens < window * 0.16, 'less than it would quote by itself')
  }
})

test('a compaction service DSH builds later never costs the rule already in force', () => {
  const dsh = dshWith([{ modelPolicies: Object.freeze([]) }])
  const rule = compactionRule(dsh.ctx, 'local-model')
  assert.equal(rule.use('m', 65536), true)
  // One that is not ready yet (no config), and one that knows no per-model rules.
  const unready = {}
  dsh.store[Symbol('compaction')] = { name: 'compaction', value: unready }
  dsh.store[Symbol('compaction')] = { name: 'compaction', value: { config: Object.freeze({ headroomTokens: 65536 }) } }
  dsh.turnStarts()
  assert.equal(dsh.services[0].config.modelPolicies[0].model, 'm')
  // Ready by the next turn: it gets the rule then. A service that lost the rule gets it back the same way.
  unready.config = Object.freeze({ modelPolicies: Object.freeze([]) })
  dsh.services[0].config = Object.freeze({ modelPolicies: Object.freeze([]) })
  dsh.turnStarts()
  assert.equal(unready.config.modelPolicies[0].model, 'm')
  assert.equal(dsh.services[0].config.modelPolicies[0].model, 'm')
  // After the model stopped, nothing is added any more.
  rule.drop()
  const afterStop = { config: Object.freeze({ modelPolicies: Object.freeze([]) }) }
  dsh.store[Symbol('compaction')] = { name: 'compaction', value: afterStop }
  dsh.turnStarts()
  assert.deepEqual(afterStop.config.modelPolicies, [])
})

test('a rule that cannot be written everywhere is written nowhere, and nothing throws', () => {
  const dsh = dshWith([{ modelPolicies: Object.freeze([]) }])
  const first = dsh.services[0]
  const original = first.config
  // The second service refuses the write.
  const stubborn = {}
  Object.defineProperty(stubborn, 'config', { get: () => original, set: () => { throw new Error('read only') } })
  dsh.store[Symbol('compaction')] = { name: 'compaction', value: stubborn }
  assert.equal(compactionRule(dsh.ctx, 'local-model').use('m', 65536), false)
  assert.equal(first.config, original)
  // A DSH whose service table cannot be read at all.
  const broken = { get reflect() { throw new Error('gone') } }
  assert.equal(compactionRule(broken, 'local-model').use('m', 65536), false)
  assert.doesNotThrow(() => compactionRule(broken, 'local-model').drop())
})

test('where DSH cannot take the rule, the stated window stays', () => {
  // 32768 has no rule; no compaction service at all; an older DSH whose service has no per-model rules.
  assert.equal(compactionRule(dshWith([{ modelPolicies: [] }]).ctx, 'local-model').use('m', 32768), false)
  assert.equal(compactionRule({}, 'local-model').use('m', 65536), false)
  assert.equal(setPolicy(dshWith([]).ctx, 'local-model', policyOf('local-model', 'm', 65536)), false)
  const mixed = dshWith([{ modelPolicies: Object.freeze([]) }, { headroomTokens: 65536 }])
  assert.equal(compactionRule(mixed.ctx, 'local-model').use('m', 65536), false)
  assert.deepEqual(mixed.services[0].config.modelPolicies, [])
  assert.equal(providerRoute({ port: 1, modelId: 'm', name: 'n', context: 65536 }).models[0].contextWindow, 122880)
})

test('sources: ModelScope first, paths encoded per segment', () => {
  const s = modelSources('unsloth/Qwen4-35B-A3B-GGUF', 'UD-Q4_K_XL/a b.gguf', 'abc123')
  assert.match(s[0].url, /^https:\/\/modelscope\.cn\/models\/unsloth\/Qwen4-35B-A3B-GGUF\/resolve\/abc123\/UD-Q4_K_XL\/a%20b\.gguf$/)
  assert.deepEqual(s.slice(1).map(x => x.url.split('/resolve/')[1]), ['main/UD-Q4_K_XL/a%20b.gguf', 'main/UD-Q4_K_XL/a%20b.gguf'], 'an entry without hfRevision still has its fallbacks')
  const q4 = catalog.find(m => m.id === 'qwen4-35b-a3b-q4')
  const [ms, ...hf] = new Library({}, catalog).origin(q4, q4.files[0]).sources
  assert.ok(ms.url.includes(`/resolve/${q4.revision}/`))
  assert.ok(hf.length === 2 && hf.every(x => x.url.includes(`/resolve/${q4.hfRevision}/`)), 'the fallbacks are pinned to the Hugging Face commit')
})

test('sources: HF-only repos use the mirror first, both pinned to the revision', () => {
  const s = modelSources('huihui-ai/X-GGUF', 'a.gguf', 'c4b902', 'hf')
  assert.deepEqual(s.map(x => x.url), ['https://hf-mirror.com/huihui-ai/X-GGUF/resolve/c4b902/a.gguf', 'https://huggingface.co/huihui-ai/X-GGUF/resolve/c4b902/a.gguf'])
})

test('uncensored builds never outrank their official counterpart', () => {
  for (const m of catalog.filter(x => x.uncensored)) {
    assert.equal(m.source, 'hf', `${m.id}: uncensored builds come from Hugging Face`)
    assert.match(m.revision, /^[0-9a-f]{40}$/)
    const official = catalog.filter(x => !x.uncensored && x.family === m.family && x.residentBytes <= m.residentBytes * 1.2)
    assert.ok(official.some(o => o.rank > m.rank), `${m.id}: an official model of similar size should rank higher`)
  }
  for (const gbs of [8, 16, 32, 64]) assert.ok(!catalog.find(m => m.id === rankCatalog(catalog, mac(gbs)).recommended).uncensored)
})

test('runtime assets exist for the supported platforms', () => {
  assert.ok(assetFor('darwin', 'arm64'))
  assert.ok(assetFor('win32', 'x64'))
  assert.equal(assetFor('darwin', 'x64'), null)
  for (const a of Object.values(ASSETS)) assert.match(a.sha256, /^[0-9a-f]{64}$/)
})

test('download resumes, verifies, falls back to the next source, and adopts local files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-test-'))
  const body = Buffer.alloc(3 * 1024 * 1024, 7)
  const sha = createHash('sha256').update(body).digest('hex')
  let hits = 0
  const srv = createServer((req, res) => {
    hits++
    if (req.url === '/bad') { res.statusCode = 500; return res.end() }
    const m = /bytes=(\d+)-/.exec(req.headers.range || '')
    const start = m ? Number(m[1]) : 0
    res.statusCode = m ? 206 : 200
    if (m) res.setHeader('content-range', `bytes ${start}-${body.length - 1}/${body.length}`)
    res.end(body.subarray(start))
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  try {
    const blobs = join(dir, 'blobs')
    // A partial file from an earlier interrupted download.
    const { mkdir } = await import('node:fs/promises')
    await mkdir(blobs, { recursive: true })
    await writeFile(join(blobs, `${sha}.part`), body.subarray(0, 1024 * 1024))
    const ac = new AbortController()
    let got = 0
    const out = await ensureBlob({ blobsDir: blobs, sha256: sha, size: body.length, signal: ac.signal, sources: [{ name: 'bad', url: `${base}/bad` }, { name: 'ok', url: `${base}/ok` }], onBytes: n => { got += n } })
    assert.equal((await stat(out)).size, body.length)
    assert.equal(got, body.length - 1024 * 1024, 'only the missing part is downloaded')
    assert.ok(hits >= 2)
    // Adopting a local copy with the right hash works; a wrong one is refused.
    const local = join(dir, 'local.gguf')
    await writeFile(local, body)
    const blobs2 = join(dir, 'blobs2')
    assert.equal(await adoptFile(local, { blobsDir: blobs2, sha256s: ['0'.repeat(64), sha], size: body.length, signal: ac.signal }), sha)
    assert.deepEqual(await readFile(join(blobs2, sha)), body)
    await writeFile(local, Buffer.alloc(body.length, 1))
    assert.equal(await adoptFile(local, { blobsDir: join(dir, 'blobs3'), sha256s: [sha], size: body.length, signal: ac.signal }), null)
    // A source that serves a different upload of the same size is tried once, not re-downloaded every round.
    hits = 0
    const wrong = createHash('sha256').update(Buffer.alloc(body.length, 9)).digest('hex')
    await assert.rejects(
      ensureBlob({ blobsDir: join(dir, 'blobs4'), sha256: wrong, size: body.length, signal: ac.signal, sources: [{ name: 'a', url: `${base}/a` }, { name: 'b', url: `${base}/b` }] }),
      /上游被更新/,
    )
    assert.equal(hits, 2)
  } finally {
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('review fixes: key on the server, plain network errors, no 16K, light pick when slow, VC++ check', async () => {
  const { plainNetError } = await import('../src/download.js')
  const { missingVcRuntime, serverArgs: args } = await import('../src/server.js')
  const a = args({ modelPath: '/m', alias: 'x', port: 1, context: 32768, gpuLayers: 'all', thinking: false, apiKey: 'k1' })
  assert.equal(a[a.indexOf('--api-key') + 1], 'k1')
  assert.match(plainNetError(new Error('fetch failed')), /连不上/)
  assert.match(plainNetError(Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } })), /连不上/)
  assert.match(plainNetError(new Error('HTTP 404')), /失效/)
  const G = 1024 ** 3
  for (const m of catalog) assert.ok(fitModel(m, mac(8)).context >= 32768)
  const cpuRec = rankCatalog(catalog, { ramBytes: 32 * G, gpu: { kind: 'none' } }).recommended
  assert.equal(cpuRec, 'qwen3.5-4b-q4', 'CPU-only machines get the lightest model, not the biggest that squeezes in')
  const dir = await mkdtemp(join(tmpdir(), 'lm-vc-'))
  try {
    assert.equal(missingVcRuntime(dir, dir).length, 3)
    await writeFile(join(dir, 'vcruntime140.dll'), 'x')
    assert.deepEqual(missingVcRuntime(dir, dir), ['vcruntime140_1.dll', 'msvcp140.dll'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a source that crawls is dropped for the next one, and the download resumes from the partial file', async () => {
  const body = Buffer.alloc(200_000, 7)
  const sha = createHash('sha256').update(body).digest('hex')
  const ranges = []
  const srv = createServer((req, res) => {
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0)
    ranges.push(`${req.url}@${start}`)
    res.writeHead(start ? 206 : 200, { 'content-length': body.length - start, ...(start ? { 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` } : {}) })
    if (req.url === '/fast') return res.end(body.subarray(start))
    let at = start // the slow mirror drips 1 KB every 50 ms
    const t = setInterval(() => { if (at >= body.length || res.destroyed) { clearInterval(t); return res.end() } res.write(body.subarray(at, at + 1024)); at += 1024 }, 50)
    res.on('close', () => clearInterval(t))
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const dir = await mkdtemp(join(tmpdir(), 'lm-slow-'))
  try {
    const out = await ensureBlob({ blobsDir: dir, sha256: sha, size: body.length, signal: new AbortController().signal, slow: { windowMs: 400, minBytes: 50_000 },
      sources: [{ name: 'slow', url: `${base}/slow` }, { name: 'fast', url: `${base}/fast` }] })
    assert.equal(createHash('sha256').update(await readFile(out)).digest('hex'), sha)
    assert.equal(ranges[0], '/slow@0')
    assert.match(ranges[1], /^\/fast@[1-9]\d*$/, 'the fast source continues where the slow one stopped')
  } finally {
    srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('uncensored builds get their own pick, and never take the main one', () => {
  for (const ram of [8, 16, 32, 64]) {
    const r = rankCatalog(catalog, mac(ram))
    assert.equal(catalog.find(m => m.id === r.recommended).uncensored || false, false, `${ram}G: the recommendation is an official build`)
    // Where no uncensored build fits there is no second pick, rather than an official one in its place.
    if (r.recommendedUncensored) assert.equal(catalog.find(m => m.id === r.recommendedUncensored).uncensored, true, `${ram}G: the second pick is an uncensored build`)
  }
  assert.equal(rankCatalog(catalog, mac(64)).recommendedUncensored, 'qwen4-35b-a3b-q4-heretic')
  // The sizes between 2B and 35B were off the list from 0.1.9 to 0.1.12; computers of 8 to 24 GB had only the 2B then.
  assert.deepEqual([8, 16, 24].map(ram => rankCatalog(catalog, mac(ram)).recommendedUncensored), ['qwen3.5-4b-unc', 'qwen3.5-9b-unc', 'qwen3.5-9b-unc'])
  assert.equal(rankCatalog(catalog, mac(64), m => m.id !== 'qwen4-35b-a3b-q4-heretic').recommendedUncensored, 'qwen4-35b-a3b-q3-heretic', 'the disk rule applies to it too')
  assert.equal(rankCatalog(catalog.filter(m => !m.uncensored), mac(64)).recommendedUncensored, null)
})

test('an AMD or Intel card is found past virtual adapters and planned like a card; an integrated one stays on CPU', () => {
  const G = 1024 ** 3
  // A remote-desktop driver listed first used to be taken for the graphics card.
  assert.deepEqual(pickAdapter('Parsec Virtual Display Adapter|0\r\nAMD Radeon RX 7900 XT|21458059264\r\nIntel(R) UHD Graphics 770|1073741824\r\n'), { name: 'AMD Radeon RX 7900 XT', vramBytes: 21458059264 })
  assert.equal(pickAdapter('Parsec Virtual Display Adapter|\nMicrosoft Basic Display Adapter|0\n'), null, 'only software adapters: no card')
  assert.deepEqual(pickAdapter('Intel(R) Iris(R) Xe Graphics|\n'), { name: 'Intel(R) Iris(R) Xe Graphics', vramBytes: 0 }, 'a name without a size still names the adapter')
  assert.equal(pickAdapter(''), null)
  // Integrated graphics report the shared memory the BIOS gives them, often past any size threshold: told by name.
  for (const name of ['AMD Radeon RX 7900 XT', 'Radeon RX 580 Series', 'AMD Radeon RX 6600M', 'Intel(R) Arc(TM) A770 Graphics', 'Intel(R) Arc(TM) B580 Graphics']) assert.equal(isCard({ name, vramBytes: 8 * G }), true, name)
  for (const name of ['AMD Radeon(TM) Graphics', 'AMD Radeon(TM) 780M Graphics', 'AMD Radeon(TM) Vega 8 Graphics', 'Intel(R) UHD Graphics 770', 'Intel(R) Iris(R) Xe Graphics', 'Intel(R) Arc(TM) Graphics']) assert.equal(isCard({ name, vramBytes: 8 * G }), false, name)
  assert.equal(isCard({ name: 'AMD Radeon RX 550', vramBytes: 2 * G }), false, 'too small to plan a model onto')
  assert.equal(isCard(null), false)

  const amd = { ramBytes: 32 * G, gpu: { kind: 'other', name: 'AMD Radeon RX 7900 XT', vramBytes: 20 * G } }
  const igpu = { ramBytes: 32 * G, gpu: { kind: 'other', name: 'Intel(R) UHD Graphics 770', vramBytes: 0 } }
  assert.equal(hasCard(amd), true)
  assert.equal(hasCard(igpu), false)
  assert.equal(hasCard({ ramBytes: 16 * G, gpu: { kind: 'apple' } }), false, 'Apple memory is shared, not a card')
  const same = { ramBytes: 32 * G, gpu: { kind: 'nvidia', name: 'x', vramBytes: 20 * G } }
  assert.equal(budgets(amd).fast, budgets(same).fast, 'the same room as an NVIDIA card of that size')
  assert.equal(budgets(igpu).fast, 0)
  const m9 = catalog.find(m => m.id === 'qwen3.5-9b-q4')
  assert.equal(fitModel(m9, amd).level, 'smooth')
  assert.equal(offloadOf(amd, fitModel(m9, amd)), 'full')
  assert.equal(offloadOf(igpu, fitModel(m9, igpu)), 'cpu')
  // Larger than the card: split between card and memory, as on NVIDIA. The measured sparse rule stays NVIDIA-only.
  const q4 = catalog.find(m => m.id === 'qwen4-35b-a3b-q4')
  assert.equal(fitModel(q4, amd).split, true)
  assert.equal(offloadOf(amd, fitModel(q4, amd)), 'partial')
  const iq2 = catalog.find(m => m.id === 'qwen4-35b-a3b-iq2m')
  const amd16 = { ramBytes: 32 * G, gpu: { kind: 'other', name: 'AMD Radeon RX 7800 XT', vramBytes: 16 * G } }
  assert.equal(fitModel(iq2, amd16).level, 'slow', 'not measured on an AMD card')
  assert.equal(fitModel(iq2, { ...amd16, gpu: { ...amd16.gpu, kind: 'nvidia' } }).level, 'ok')
})

test('memory modules: generation, running speed and count, as read on Windows', () => {
  // Read on Win10 with two 16 GB DDR4 modules, 2026-12-12.
  assert.deepEqual(parseRam('26|2667|2667|17179869184\r\n26|2667|2667|17179869184\r\n'), { type: 'DDR4', mhz: 2667, sticks: 2 })
  assert.deepEqual(parseRam('34|5600|6000|34359738368\n34|5600|6000|34359738368\n'), { type: 'DDR5', mhz: 5600, sticks: 2 }, 'the speed it runs at, not the rated one')
  assert.deepEqual(parseRam('34||6000|1\n'), { type: 'DDR5', mhz: 6000, sticks: 1 }, 'older systems report only the rated speed')
  assert.deepEqual(parseRam('26|2400|2400|1\n34|4800|4800|1\n'), { type: '', mhz: 2400, sticks: 2 }, 'mixed or unknown types are not guessed')
  assert.deepEqual(parseRam('0|0|0|1\n'), { type: '', mhz: 0, sticks: 1 })
  assert.deepEqual(parseRam(''), { type: '', mhz: 0, sticks: 0 })
  assert.deepEqual(parseRam('some error text'), { type: '', mhz: 0, sticks: 0 })
  assert.equal(parseRam('34|4800|4800|1\n'.repeat(70)).sticks, 64, 'a big server stays inside what the website accepts')
  // What is shared: the three fields, and blanks where the computer has none (macOS, Linux, an older cached reading).
  const pc = { os: 'win32', arch: 'x64', cpu: 'c', ramBytes: 32 * 1024 ** 3, gpu: { kind: 'nvidia', name: 'g', vramBytes: 0 }, ram: parseRam('26|2667|2667|1\n26|2667|2667|1\n') }
  const shared = computerInfo(pc)
  assert.deepEqual([shared.ramType, shared.ramMHz, shared.ramSticks], ['DDR4', 2667, 2])
  const mac = computerInfo({ ...pc, ram: undefined })
  assert.deepEqual([mac.ramType, mac.ramMHz, mac.ramSticks], ['', 0, 0])
})

test('the MiniCPM5 models are there to choose, and take nobody\'s recommendation', () => {
  const m15 = catalog.find(m => m.id === 'minicpm5-15b-q4'), m2 = catalog.find(m => m.id === 'minicpm5-2b-q4')
  // Without thinking both lost files they had to rename or sort out (the 15B in 5 of 29 runs, the 2B in 3 of 12); with
  // it neither did (15 and 18 runs; DSH on a 64 GB MacBook, 2026-12-24). So they always think.
  for (const m of [m15, m2]) assert.deepEqual([m.thinks, m.minP], [true, 0])
  // 9B does everyday jobs as well as the 15B, in 3 GB less.
  for (const hw of [mac(16), mac(24), nv(12, 32), nv(16, 32)]) assert.equal(rankCatalog(catalog, hw).recommended, 'qwen3.5-9b-q4')
  assert.equal(fitModel(m15, mac(16)).level, 'ok')
  assert.equal(fitModel(m15, mac(24)).level, 'smooth')
  // The 2B runs smoothly on an 8 GB MacBook, where 4B only just does, but gets more jobs wrong (5 of 24, 4B 4 of 30).
  assert.ok(m2.chatOnly)
  assert.equal(fitModel(m2, mac(8)).level, 'smooth')
  assert.equal(rankCatalog(catalog, mac(8)).recommended, 'qwen3.5-4b-q4')
  // Both come from the maker, who names them for llama.cpp b12847 on; b12973 is the build they were tried with. The
  // memory of a talk as that build reports it (-v, 65536 context): 1792 and 2688 MiB, and no state besides.
  for (const [m, mib] of [[m15, 1792], [m2, 2688]]) {
    assert.match(m.repo, /^OpenBMB\//)
    assert.equal(m.minRuntimeBuild, 12973)
    assert.equal(m.kvBytesPerToken * 65536, mib * 1024 * 1024)
  }
})

test('Qwen3.5 2B is listed but recommended only where nothing else can run', () => {
  const two = catalog.find(m => m.id === 'qwen3.5-2b-q4')
  const twoUnc = catalog.find(m => m.id === 'qwen3.5-2b-unc')
  assert.ok(two.chatOnly && twoUnc.chatOnly && twoUnc.uncensored)
  // An 8 GB MacBook runs 2B smoothly and 4B only just: 4B stays the pick, it can do the work (measured 2026-12-13:
  // asked to write a short text and save it, 4B did, 2B asked the request back or answered without saving).
  const m8 = rankCatalog(catalog, mac(8))
  assert.equal(m8.rows.find(r => r.id === 'qwen3.5-2b-q4').fit.level, 'smooth')
  assert.equal(m8.recommended, 'qwen3.5-4b-q4')
  // CPU only: the lightest of the models that can do the work, not 2B.
  assert.equal(rankCatalog(catalog, { ramBytes: 32 * G, gpu: { kind: 'none' } }).recommended, 'qwen3.5-4b-q4')
  // Where 4B cannot run at all, 2B is better than nothing.
  const tiny = rankCatalog(catalog, { ramBytes: 6 * G, gpu: { kind: 'none' } })
  assert.equal(tiny.rows.find(r => r.id === 'qwen3.5-4b-q4').fit.level, 'no')
  assert.equal(tiny.recommended, 'qwen3.5-2b-q4')
  assert.equal(tiny.recommendedUncensored, 'qwen3.5-2b-unc')
  // The memory figures as llama.cpp b12973 reports them for this file (-v, 65536 context): KV 768 MiB, state 19.27 MiB.
  assert.equal(two.kvBytesPerToken * 65536, 768 * 1024 * 1024)
  assert.equal(two.fixedStateBytes, 18 * 1024 * 1024 + 1327104)
})
