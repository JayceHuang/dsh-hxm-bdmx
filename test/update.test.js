import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventFields, noteEvent, noteOverflow } from '../src/events.js'
import { overflowIn } from '../src/server.js'
import { applyUpdate, checkUpdate, compareVersions, CURRENT, fetchLatest } from '../src/update.js'

test('compares plain versions; pre-releases and junk never count as newer', () => {
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1)
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1)
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0)
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1)
  assert.equal(compareVersions('0.3.0-rc.1', '0.1.0'), 0)
  assert.equal(compareVersions(undefined, '0.1.0'), 0)
})

test('falls back to the next registry and reads the notes', async () => {
  const asked = []
  const fetchImpl = async url => {
    asked.push(url)
    if (url.startsWith('https://a/')) throw new Error('offline')
    return { ok: true, json: async () => ({ version: '9.0.0', updateNotes: '更快了' }) }
  }
  assert.deepEqual(await fetchLatest('@bdmx/x', { registries: ['https://a/', 'https://b/'], fetchImpl }), { version: '9.0.0', notes: '更快了' })
  assert.deepEqual(asked, ['https://a/@bdmx%2Fx/latest', 'https://b/@bdmx%2Fx/latest'])
  assert.equal(await fetchLatest('x', { registries: ['https://a/'], fetchImpl }), null)
})

function fakeDesk(state) {
  return { store: { value: { ...state }, read() { return this.value }, update(p) { this.value = { ...this.value, ...(typeof p === 'function' ? p(this.value) : p) }; return this.value } } }
}

test('asks npm at most once a day, stays quiet on failure, and respects the switch', async () => {
  let calls = 0
  const newer = async () => { calls++; return { version: '99.0.0', notes: 'n' } }
  const desk = fakeDesk({ checkUpdates: true, updateCheck: null })
  const first = await checkUpdate(desk, { now: 1000, fetchLatestImpl: newer })
  assert.equal(first.latest, '99.0.0'); assert.equal(first.current, CURRENT); assert.equal(calls, 1)
  await checkUpdate(desk, { now: 1000 + 60_000, fetchLatestImpl: newer })
  assert.equal(calls, 1, 'cached within a day')
  await checkUpdate(desk, { now: 1000 + 25 * 3600_000, fetchLatestImpl: newer })
  assert.equal(calls, 2, 'asked again after a day')

  const same = await checkUpdate(fakeDesk({}), { fetchLatestImpl: async () => ({ version: CURRENT, notes: '' }) })
  assert.equal(same.latest, null)

  const downDesk = fakeDesk({})
  let tries = 0
  const offline = async () => { tries++; return null }
  const down = await checkUpdate(downDesk, { force: true, now: 0, fetchLatestImpl: offline })
  assert.equal(down.failed, true); assert.equal(down.latest, null)
  await checkUpdate(downDesk, { now: 30 * 60_000, fetchLatestImpl: offline })
  assert.equal(tries, 1, 'a failure is not retried on every open')
  await checkUpdate(downDesk, { now: 61 * 60_000, fetchLatestImpl: offline })
  assert.equal(tries, 2, 'retried after an hour')

  const off = fakeDesk({ checkUpdates: false })
  const r = await checkUpdate(off, { fetchLatestImpl: newer })
  assert.equal(r.enabled, false); assert.equal(r.latest, null); assert.equal(calls, 2)
  assert.equal((await checkUpdate(off, { force: true, fetchLatestImpl: newer })).latest, '99.0.0', 'the button works even when switched off')
})

test('the check asks bdmx.ai first with the counting fields, and falls back to npm when it does not answer', async () => {
  const asked = []
  const channels = []
  const answers = { bdmx: { ok: true, latest: null }, npm: null }
  const fetchImpl = async (url, { headers }) => {
    asked.push(url)
    channels.push(headers['x-bdmx-channel'])
    if (url.startsWith('https://v/')) return answers.bdmx ? { ok: true, json: async () => answers.bdmx } : { ok: true, json: async () => { throw new Error('html') } }
    return answers.npm ? { ok: true, json: async () => answers.npm } : { ok: false, json: async () => ({}) }
  }
  const ping = { id: 'abc', v: '0.1.0', os: 'darwin', arch: 'arm64', backend: 'metal' }
  assert.deepEqual(await fetchLatest('p', { ping, versionUrl: 'https://v/', registries: ['https://n/'], fetchImpl }), { version: null, notes: '' }, 'nothing published anywhere is an answer')
  assert.match(asked[0], /^https:\/\/v\/\?id=abc&v=0\.1\.0&os=darwin&arch=arm64&backend=metal$/)
  assert.equal(asked[1], 'https://n/p/latest', 'npm gets only the package name')
  answers.npm = { version: '9.9.9', updateNotes: 'n' }
  assert.deepEqual(await fetchLatest('p', { ping, versionUrl: 'https://v/', registries: ['https://n/'], fetchImpl }), { version: '9.9.9', notes: 'n' }, 'a stale empty answer from bdmx.ai does not hide npm')
  answers.bdmx = null
  assert.deepEqual(await fetchLatest('p', { ping, versionUrl: 'https://v/', registries: ['https://n/'], fetchImpl }), { version: '9.9.9', notes: 'n' })
  await fetchLatest('p', { registries: ['https://n/'], versionUrl: 'https://v/', fetchImpl })
  assert.equal(asked.at(-1), 'https://n/p/latest', 'no ping, no request to bdmx.ai')
  assert.deepEqual(channels, asked.map(url => (url.startsWith('https://v/') ? 'dsh' : undefined)), 'npm is not told which plugin asks')
})

test('the counting number changes every month and is not sent when checking is off', async () => {
  const seen = []
  const impl = async (name, { ping }) => { seen.push(ping); return { version: '0.0.1', notes: '' } }
  const desk = fakeDesk({})
  await checkUpdate(desk, { now: Date.UTC(2026, 11, 10), fetchLatestImpl: impl })
  await checkUpdate(desk, { force: true, now: Date.UTC(2026, 11, 20), fetchLatestImpl: impl })
  await checkUpdate(desk, { force: true, now: Date.UTC(2027, 0, 2), fetchLatestImpl: impl })
  assert.equal(seen[0].id, seen[1].id, 'same month, same number')
  assert.notEqual(seen[1].id, seen[2].id, 'a new month, a new number')
  assert.deepEqual(Object.keys(seen[0]).sort(), ['arch', 'backend', 'id', 'os', 'v'])
  const off = fakeDesk({ checkUpdates: false })
  await checkUpdate(off, { fetchLatestImpl: impl })
  assert.equal(seen.length, 3)
  // DSH starting and the page opening at once: one request, not two.
  const both = fakeDesk({})
  await Promise.all([checkUpdate(both, { now: 5, fetchLatestImpl: impl }), checkUpdate(both, { now: 5, fetchLatestImpl: impl })])
  assert.equal(seen.length, 4)
})

test('switched off while the hardware is being read: nothing about this computer is sent any more', async () => {
  const pings = []
  const impl = async (name, { ping }) => { pings.push(ping); return { version: '0.0.1', notes: '' } }
  const turning = () => {
    const desk = fakeDesk({})
    const { update } = desk.store
    desk.store.update = function (p) { const s = update.call(this, p); this.value = { ...s, checkUpdates: false }; return s } // the number is made after the hardware is read
    return desk
  }
  assert.equal((await checkUpdate(turning(), { fetchLatestImpl: impl })).enabled, false)
  assert.deepEqual(pings, [])
  assert.equal((await checkUpdate(turning(), { force: true, fetchLatestImpl: impl })).enabled, false, 'the page must not show it on again')
  assert.deepEqual(pings, [null], 'the button still looks, at npm only')
})

test('the update button asks DSH to install the newest version, and says so when it cannot', async () => {
  const newer = async () => ({ current: CURRENT, latest: '99.0.0', notes: '' })
  const calls = []
  const manager = result => ({ updateBundle: async (name, version) => { calls.push([name, version]); return result } })
  const desk = service => ({ ...fakeDesk({}), ctx: { get: name => (name === 'pluginManager' ? service : null) } })
  assert.deepEqual(await applyUpdate(desk(manager({ from: CURRENT, to: '99.0.0', step: 'install', result: { changed: true, application: 'applied', stage: 'install', target: 'p' } })), { check: newer }), { from: CURRENT, to: '99.0.0', restart: false })
  assert.deepEqual(calls[0], ['dsh-hxm-bdmx', '99.0.0'])
  assert.equal((await applyUpdate(desk(manager({ step: 'install', result: { application: 'restart-required' } })), { check: newer })).restart, true)
  await assert.rejects(applyUpdate(desk(manager({ step: 'check', result: { application: 'failed', error: { code: 'incompatible-version' } } })), { check: newer }), /没有成功（incompatible-version）/)
  await assert.rejects(applyUpdate(desk(manager({ step: 'install', result: { application: 'failed', error: { code: 'x', diagnostic: 'pnpm exited 1' } } })), { check: newer }), /pnpm exited 1/)
  await assert.rejects(applyUpdate(desk(null), { check: newer }), /不支持在这里更新/, 'an older DSH without the service: the manual steps')
  await assert.rejects(applyUpdate(desk(manager({})), { check: async () => ({ current: CURRENT, latest: null }) }), /已经是最新/)
  await assert.rejects(applyUpdate(desk(manager({})), { check: async () => ({ current: CURRENT, latest: null, failed: true }) }), /没连上/)
})

test('counts of download and start carry no more than the listed fields, and stop with the update switch', async () => {
  const asked = []
  const channels = []
  const fetchImpl = async (url, { headers }) => { asked.push(new URL(url)); channels.push(headers['x-bdmx-channel']); return { ok: true } }
  const on = { ...fakeDesk({}), events: true }
  assert.equal(await noteEvent(on, 'start_failed', 'qwen3.5-4b-q4', 'out_of_memory', { url: 'https://e/', fetchImpl, now: Date.UTC(2026, 11, 12) }), true)
  const q = Object.fromEntries(asked[0].searchParams)
  assert.deepEqual(Object.keys(q).sort(), ['arch', 'backend', 'ev', 'gpu', 'id', 'kind', 'model', 'os', 'v'])
  assert.deepEqual(channels, ['dsh'])
  assert.equal(q.ev, 'start_failed')
  assert.equal(q.kind, 'out_of_memory')
  assert.equal(q.model, 'qwen3.5-4b-q4')
  assert.equal(q.v, CURRENT)
  assert.equal(q.id, on.store.value.pingId, 'the same monthly number as the update check')
  assert.equal((await eventFields(on, 'start', 'm', 'out_of_memory')).kind, '', 'a kind only goes with a failure')
  assert.equal(await noteEvent({ ...fakeDesk({ checkUpdates: false }), events: true }, 'start', 'm', '', { fetchImpl }), false)
  assert.equal(await noteEvent(fakeDesk({}), 'start', 'm', '', { fetchImpl }), false, 'a Desk built outside DSH (tests, scripts) sends nothing')
  assert.equal(await noteEvent({ ...fakeDesk({}), events: true, closing: true }, 'start', 'm', '', { fetchImpl }), false)
  assert.equal(asked.length, 1)
  assert.equal(await noteEvent(on, 'download', 'm', '', { fetchImpl: async () => { throw new Error('offline') } }), false, 'never throws')
})

test('a request longer than the conversation length is recognised in the server log, remembered and counted', async () => {
  // The line as llama-server b12973 logged it on 2026-12-12.
  assert.deepEqual(overflowIn('209.17.752.767 E srv    send_error: task id = 32153, error: request (99023 tokens) exceeds the available context size (65536 tokens), try increasing it'), { promptTokens: 99023, context: 65536 })
  assert.equal(overflowIn('0.55.491.395 I slot print_timing: id  0 | task 2 |       total time =   36716.46 ms / 19253 tokens'), null)
  assert.equal(overflowIn(''), null)
  const asked = []
  const fetchImpl = async (url) => { asked.push(new URL(url)); return { ok: true } }
  const day1 = Date.UTC(2026, 11, 12, 3), day2 = Date.UTC(2026, 11, 13, 3)
  const desk = { ...fakeDesk({}), events: true }
  await noteOverflow(desk, { modelId: 'qwen3.5-4b-q4', promptTokens: 65556, context: 65536 }, { fetchImpl, now: day1 })
  // A client retrying in a loop: the page shows the latest, the count goes out once per model and day.
  await noteOverflow(desk, { modelId: 'qwen3.5-4b-q4', promptTokens: 70000, context: 65536 }, { fetchImpl, now: day1 + 5000 })
  assert.deepEqual(desk.store.value.overflow, { at: day1 + 5000, modelId: 'qwen3.5-4b-q4', promptTokens: 70000, context: 65536 })
  assert.equal(asked.length, 1)
  assert.equal(asked[0].searchParams.get('ev'), 'overflow')
  assert.equal(asked[0].searchParams.get('model'), 'qwen3.5-4b-q4')
  assert.equal(asked[0].searchParams.get('kind'), '', 'how long the request was is not sent')
  await noteOverflow(desk, { modelId: 'qwen3.5-9b-q4', promptTokens: 9, context: 8 }, { fetchImpl, now: day1 + 9000 })
  await noteOverflow(desk, { modelId: 'qwen3.5-9b-q4', promptTokens: 9, context: 8 }, { fetchImpl, now: day2 })
  assert.equal(asked.length, 3, 'another model, and another day, count again')
  // Counting switched off: still remembered for the page, nothing sent.
  const off = { ...fakeDesk({ checkUpdates: false }), events: true }
  await noteOverflow(off, { modelId: 'm', promptTokens: 9, context: 8 }, { fetchImpl })
  assert.equal(off.store.value.overflow.modelId, 'm')
  assert.equal(asked.length, 3)
  // A log chunk can end mid-line and Windows ends lines with CRLF: the line is still read whole.
  assert.deepEqual(overflowIn('E srv send_error: task id = 1, error: request (70000 tokens) exceeds the available context size (32768 tokens), try increasing it\r'), { promptTokens: 70000, context: 32768 })
})
