import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fitModel } from '../src/fit.js'
import { WB_CONTEXTS } from '../wb/daemon.js'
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

test('an uncensored build comes from Quark only when the user said so: the chat passes on the link', async () => {
  const posts = []
  let running
  const model = { id: 'm', name: '千问', overseas: true, quark: 'https://pan.quark.cn/s/0123456789ab?pwd=ab12', quarkNeeds: '要有 5.0G 的空位', missingBytes: 5 * 1024 ** 3, fit: { context: 65536, level: 'ok' } }
  const daemon = {
    get: async () => ({ support: { ok: true }, recommended: 'm', quarkFolder: { dir: 'D:\\Downloads', text: '「下载」文件夹（D:\\Downloads）' }, models: [model] }),
    post: async (path, body) => { posts.push(body.via); return { job: { target: 'm', message: '准备中', kind: 'download', via: running ?? (body.via === 'quark' ? 'quark' : '') } } },
  }
  const told = await callTool(daemon, 'local_model_setup', { from_quark: true })
  assert.ok(told.includes(`${model.quark} `) && told.includes('选「下载」文件夹（D:\\Downloads）') && told.includes('quark_dir') && told.includes(model.quarkNeeds), told)
  assert.match(await callTool(daemon, 'local_model_setup', {}), /从海外的 Hugging Face 下载/)
  // The download from overseas is already running: say so instead of handing out a link nobody waits for.
  running = ''
  assert.match(await callTool(daemon, 'local_model_setup', { from_quark: true }), /已经在从海外下载了.*local_model_cancel/)
  // And the other way round: nothing comes from overseas while it waits for Quark.
  running = 'quark'
  assert.match(await callTool(daemon, 'local_model_setup', {}), /正在等用户从夸克网盘下好，没有从海外下载.*local_model_cancel/)
  running = undefined
  model.quark = ''
  assert.match(await callTool(daemon, 'local_model_setup', { from_quark: true }), /从海外的 Hugging Face 下载/)
  assert.deepEqual(posts, ['quark', 'direct', 'quark', 'direct', 'direct'])
})
