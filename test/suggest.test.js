import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sendSuggestion, suggestPayload } from '../src/suggest.js'

const hw = { os: 'win32', arch: 'x64', cpu: 'Ryzen 7', ramBytes: 32 * 1024 ** 3, backend: 'vulkan', gpu: { kind: 'nvidia', name: 'RTX 4060', vramBytes: 8 * 1024 ** 3 } }
const detect = async () => hw
const ok = () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })

test('a message is refused before anything is sent when the wish or the WeChat ID is missing', async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return ok() }
  await assert.rejects(sendSuggestion({}, { need: '   ', contact: 'muge123' }, { fetchImpl, detect }), /建议/)
  await assert.rejects(sendSuggestion({}, { need: '想要支持新模型', contact: '' }, { fetchImpl, detect }), /微信号或邮箱/)
  await assert.rejects(sendSuggestion({}, { need: '想要支持新模型', contact: ' a ' }, { fetchImpl, detect }), /微信号或邮箱/)
  await assert.rejects(sendSuggestion({}, { need: 'x'.repeat(2001), contact: 'muge123' }, { fetchImpl, detect }), /太长/)
  await assert.rejects(sendSuggestion({}, { need: 123, contact: ['x'] }, { fetchImpl, detect }), /建议/)
  // one character, however many UTF-16 units it takes, is too short
  await assert.rejects(sendSuggestion({}, { need: '想要支持新模型', contact: '\u{1F600}' }, { fetchImpl, detect }), /微信号或邮箱/)
  await assert.rejects(sendSuggestion({}, { need: '想要支持新模型', contact: 'someone@qq' }, { fetchImpl, detect }), /邮箱/)
  assert.equal(calls, 0)
})

test('a message carries what was typed and a short description of the computer, and no install number', async () => {
  const got = []
  const fetchImpl = async (url, init) => { got.push({ url, init, body: JSON.parse(init.body) }); return ok() }
  const desk = { store: { read: async () => ({ installId: 'should-not-leave' }) } }
  assert.deepEqual(await sendSuggestion(desk, { need: '  希望支持千问 4 的 8 位版  ', contact: ' muge123 ' }, { url: 'https://receiver.test/', fetchImpl, detect }), { ok: true })
  assert.equal(got.length, 1)
  assert.equal(got[0].init.redirect, 'error')
  const b = got[0].body
  assert.deepEqual(Object.keys(b).sort(), ['computer', 'contact', 'need', 'plugin', 'v'])
  assert.equal(b.need, '希望支持千问 4 的 8 位版')
  assert.equal(b.contact, 'muge123')
  assert.deepEqual(b.computer, { os: 'win32', arch: 'x64', ramGB: 32, gpuKind: 'nvidia', gpu: 'RTX 4060', vramGB: 8 })
  assert.ok(!JSON.stringify(b).includes('should-not-leave'))
})

test('blanks and invisible characters pasted with a WeChat ID are dropped before sending', async () => {
  const got = []
  const fetchImpl = async (url, init) => { got.push(JSON.parse(init.body)); return ok() }
  await sendSuggestion({}, { need: 'x', contact: '\u200bmu ge\u202e123\u200d ' }, { fetchImpl, detect })
  assert.equal(got[0].contact, 'muge123')
})

test('an email address is taken as the contact just like a WeChat ID', async () => {
  const got = []
  const fetchImpl = async (url, init) => { got.push(JSON.parse(init.body)); return ok() }
  await sendSuggestion({}, { need: 'x', contact: ' someone@qq.com ' }, { fetchImpl, detect })
  assert.equal(got[0].contact, 'someone@qq.com')
})

test('a computer that cannot be read does not stop the message', async () => {
  const got = []
  const fetchImpl = async (url, init) => { got.push(JSON.parse(init.body)); return ok() }
  await sendSuggestion({}, { need: '下载总失败', contact: 'muge123' }, { fetchImpl, detect: async () => { throw new Error('no wmic') } })
  assert.equal(got[0].computer, null)
  assert.equal(suggestPayload({ contact: 'a1', need: 'b', hw: null }).computer, null)
})

test('a refusal, a home page answering 200 and a dead network all say the message did not go', async () => {
  const opts = fetchImpl => ({ fetchImpl, detect })
  const body = { need: '下载总失败', contact: 'muge123' }
  const busy = async () => new Response('{"ok":false,"error":"提交太频繁了，过一会儿再试"}', { status: 429, headers: { 'content-type': 'application/json' } })
  await assert.rejects(sendSuggestion({}, body, opts(busy)), /没有发出去：提交太频繁了/)
  // a refusal the user can do nothing about is not shown in the server's words
  const picky = async () => new Response('{"ok":false,"error":"gpu 不对"}', { status: 400, headers: { 'content-type': 'application/json' } })
  await assert.rejects(sendSuggestion({}, body, opts(picky)), e => /没有发出去/.test(e.message) && !/gpu/.test(e.message))
  // ... and sending the same thing again cannot help, so it is not what the user is told to do
  await assert.rejects(sendSuggestion({}, body, opts(picky)), e => /更新插件/.test(e.message) && !/过一会儿/.test(e.message))
  const broken = async () => new Response('oops', { status: 500 })
  await assert.rejects(sendSuggestion({}, body, opts(broken)), /过一会儿再点一次发送/)
  const homepage = async () => new Response('<html>bdmx</html>', { headers: { 'content-type': 'text/html' } })
  await assert.rejects(sendSuggestion({}, body, opts(homepage)), /没有发出去/)
  const dead = async () => { throw new TypeError('fetch failed') }
  await assert.rejects(sendSuggestion({}, body, opts(dead)), /没连上/)
})
