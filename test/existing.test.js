import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { locateModel, scanExisting, searchRoots } from '../src/existing.js'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)

async function touch(file) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, 'x')
}

test('finds model files in LM Studio, Ollama and the Hugging Face cache', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lm-existing-'))
  try {
    const roots = searchRoots({}, home)
    await touch(join(home, '.lmstudio', 'models', 'unsloth', 'Qwen-GGUF', 'qwen-q4.gguf'))
    await touch(join(home, '.ollama', 'models', 'blobs', `sha256-${B}`))
    await touch(join(home, '.cache', 'huggingface', 'hub', 'models--unsloth--Other', 'blobs', C))
    const lookup = await scanExisting(roots)

    const lm = locateModel({ repo: 'unsloth/Qwen-GGUF', files: [{ path: 'Q4/qwen-q4.gguf', sha256: A }] }, lookup)
    assert.equal(lm.label, 'LM Studio')
    assert.match(lm.files['qwen-q4.gguf'], /\.lmstudio/)

    const ol = locateModel({ repo: 'x/y', files: [{ path: 'renamed.gguf', sha256: B }] }, lookup)
    assert.equal(ol.label, 'Ollama')

    // A shard shared with another repo (Qwen4's per-layer file) is found by hash in that repo's cache.
    const both = locateModel({ repo: 'x/y', files: [{ path: 'a.gguf', sha256: B }, { path: 'shard2.gguf', sha256: C }] }, lookup)
    assert.deepEqual(Object.keys(both.files), ['a.gguf', 'shard2.gguf'])
    assert.match(both.files['shard2.gguf'], /models--unsloth--Other/)

    // An older upload listed in altSha256 still counts.
    assert.ok(locateModel({ repo: 'x/y', files: [{ path: 'z.gguf', sha256: A, altSha256: [B] }] }, lookup))

    // All files or nothing: a half-found model is not offered.
    assert.equal(locateModel({ repo: 'x/y', files: [{ path: 'qwen-q4.gguf', sha256: A }, { path: 'missing.gguf', sha256: A }] }, lookup), null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('nothing installed anywhere finds nothing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lm-existing-'))
  try {
    const lookup = await scanExisting(searchRoots({}, home))
    assert.equal(locateModel({ repo: 'x/y', files: [{ path: 'a.gguf', sha256: A }] }, lookup), null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
