import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkUpdate, compareVersions, CURRENT, fetchLatest } from '../src/update.js'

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
  const answers = { bdmx: { ok: true, latest: null }, npm: null }
  const fetchImpl = async (url) => {
    asked.push(url)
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
