import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_STATE, Store } from '../src/store.js'

async function file(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'state.json')
}
const mine = { active: { id: 'm' }, pending: { x: { autoStart: true } }, checkUpdates: false }

test('no file yet: the defaults', async t => {
  assert.deepEqual(await new Store(await file(t)).read(), DEFAULT_STATE)
})

test('a file that cannot be read is not taken for an empty one: nothing is written over it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const f = await file(t)
  await writeFile(f, JSON.stringify(mine))
  await chmod(f, 0)
  const store = new Store(f)
  await assert.rejects(store.read(), /读不了插件的设置文件/)
  await assert.rejects(store.update({ port: 1 }), /读不了插件的设置文件/)
  await chmod(f, 0o600)
  assert.deepEqual(JSON.parse(await readFile(f, 'utf8')), mine)
  assert.deepEqual(await store.update({ port: 2 }), { ...DEFAULT_STATE, ...mine, port: 2 }, 'and it works again once the file does')
})

test('a file held for a moment is waited for', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const f = await file(t)
  await writeFile(f, JSON.stringify(mine))
  await chmod(f, 0)
  setTimeout(() => chmod(f, 0o600), 250)
  assert.deepEqual(await new Store(f).read(), { ...DEFAULT_STATE, ...mine })
})

test('a damaged file begins anew, with the sending switched off', async t => {
  for (const text of ['', '{"checkUpdates":fal', 'null', '[]']) {
    const f = await file(t)
    await writeFile(f, text)
    assert.deepEqual(await new Store(f).read(), { ...DEFAULT_STATE, checkUpdates: false, shareBench: false }, text)
  }
})
