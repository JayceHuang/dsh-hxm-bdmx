import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureBlob } from '../src/download.js'
import { Library } from '../src/library.js'
import { dshLink, registerModel, unregisterModel, PROVIDER } from '../src/link.js'
import { layout, rename } from '../src/paths.js'
import { ModelServer } from '../src/server.js'
import { Store } from '../src/store.js'

test('a missing engine executable fails the start instead of crashing the host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-srv-'))
  const server = new ModelServer(join(dir, 'logs'))
  await assert.rejects(server.start({ exe: join(dir, 'nope', 'llama-server'), args: [], port: 18999, modelId: 'x', context: 4096 }), /推理引擎没能启动/)
  assert.equal(server.status().running, false)
  await rm(dir, { recursive: true, force: true })
})

test('two jobs needing the same file download it once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-dl-'))
  const body = Buffer.alloc(2 * 1024 * 1024, 3)
  const sha = createHash('sha256').update(body).digest('hex')
  let hits = 0
  const srv = createServer((req, res) => { hits++; setTimeout(() => res.end(body), 50) })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const o = { blobsDir: join(dir, 'b'), sha256: sha, size: body.length, signal: new AbortController().signal, sources: [{ name: 's', url: `http://127.0.0.1:${srv.address().port}/f` }] }
  const [a, b] = await Promise.all([ensureBlob(o), ensureBlob(o)])
  assert.equal(a, b)
  assert.equal(hits, 1)
  srv.close()
  await rm(dir, { recursive: true, force: true })
})

test('settings saved back to back keep both values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-st-'))
  const store = new Store(join(dir, 'state.json'))
  await Promise.all([store.update({ port: 19000 }), store.update({ thinking: true })])
  const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
  assert.equal(saved.port, 19000)
  assert.equal(saved.thinking, true)
  await rm(dir, { recursive: true, force: true })
})

test('a model file changed by another app is caught before start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-lib-'))
  const paths = layout(dir)
  const body = Buffer.alloc(1024, 5)
  const sha = createHash('sha256').update(body).digest('hex')
  const m = { id: 'm', files: [{ path: 'a.gguf', size: body.length, sha256: sha }] }
  const lib = new Library(paths, [m])
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(paths.models, 'm'), { recursive: true })
  await writeFile(lib.fileDest(m, m.files[0]), body)
  await lib.writeManifest(m, { 'a.gguf': sha })
  assert.equal(await lib.installed(m), true)
  await lib.verify(m)
  // Same size, new content, new mtime.
  await writeFile(lib.fileDest(m, m.files[0]), Buffer.alloc(1024, 6))
  await utimes(lib.fileDest(m, m.files[0]), new Date(), new Date(Date.now() + 5000))
  await assert.rejects(lib.verify(m), /被其他软件改动/)
  await rm(dir, { recursive: true, force: true })
})

/** A stand-in for DSH's settings service that applies path ops to plain objects. */
function fakeCtx(initialDefault) {
  const docs = { 'llm-pi-ai': { providers: {} }, 'agent-default-model': { ...initialDefault } }
  const rev = { 'llm-pi-ai': 1, 'agent-default-model': 1 }
  const settings = {
    describe: () => Object.keys(docs).map(ns => ({ ns, value: structuredClone(docs[ns]), revision: rev[ns] })),
    async mutate(ns, ops) {
      for (const op of ops) {
        let o = docs[ns]
        for (const k of op.path.slice(0, -1)) o = o[k] ??= {}
        const last = op.path.at(-1)
        if (op.op === 'set') o[last] = op.value; else delete o[last]
      }
      rev[ns]++
    },
    async update(ns, patch) { Object.assign(docs[ns], patch); rev[ns]++ },
  }
  const stored = {}
  const credentials = { describe: async ref => ({ configured: ref in stored }), set: async (ref, v) => { stored[ref] = v } }
  return { docs, stored, ctx: { get: name => ({ settings, credentials })[name] } }
}

const route = { displayName: '本地模型', models: [{ id: 'q' }] }

test('becoming the default drops the old reasoning effort, and stopping restores it', async () => {
  const { docs, stored, ctx } = fakeCtx({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
  const r = await registerModel(ctx, route, { makeDefault: true })
  assert.equal(stored.DSH_LOCAL_MODEL_KEY, 'local')
  assert.deepEqual(docs['agent-default-model'], { provider: PROVIDER, model: 'q' })
  assert.ok(docs['llm-pi-ai'].providers[PROVIDER])
  assert.equal(await unregisterModel(ctx, r.previousDefault), true)
  assert.deepEqual(docs['agent-default-model'], { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
  assert.equal(docs['llm-pi-ai'].providers[PROVIDER], undefined)
})

test('with no default before, stopping leaves no default pointing at us', async () => {
  const { docs, ctx } = fakeCtx({})
  const r = await registerModel(ctx, route, { makeDefault: true })
  await unregisterModel(ctx, r.previousDefault)
  assert.deepEqual(docs['agent-default-model'], {})
})

test('the DSH link states the real window only where DSH took our rule, and takes the rule back on stop', async () => {
  const info = { port: 18080, modelId: 'q', name: 'Q', context: 65536 }
  const window = docs => docs['llm-pi-ai'].providers[PROVIDER].models[0].contextWindow
  // DSH 0.3.0-rc.4 as seen 2026-12-18: the compaction service is in the service table with per-model rules.
  const service = { config: Object.freeze({ headroomTokens: 65536, modelPolicies: Object.freeze([]) }) }
  const withRule = fakeCtx({})
  withRule.ctx.reflect = { store: { [Symbol('compaction')]: { name: 'compaction', value: service } } }
  const link = dshLink(withRule.ctx)
  await link.register(info, { makeDefault: false })
  assert.equal(window(withRule.docs), 65536)
  assert.deepEqual(service.config.modelPolicies.map(p => [p.provider, p.model]), [[PROVIDER, 'q']])
  await link.unregister(null)
  assert.deepEqual(service.config.modelPolicies, [])
  // No such service: the larger stated window, as before.
  const without = fakeCtx({})
  await dshLink(without.ctx).register(info, { makeDefault: false })
  assert.equal(window(without.docs), 122880)
})

test('a partial file left from another upload is restarted once instead of failing the source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-part-'))
  const body = Buffer.alloc(1024 * 1024, 4)
  const sha = createHash('sha256').update(body).digest('hex')
  const srv = createServer((req, res) => {
    const m = /bytes=(\d+)-/.exec(req.headers.range || '')
    res.statusCode = m ? 206 : 200
    if (m) res.setHeader('content-range', `bytes ${m[1]}-${body.length - 1}/${body.length}`)
    res.end(body.subarray(m ? Number(m[1]) : 0))
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const blobs = join(dir, 'b')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(blobs, { recursive: true })
  await writeFile(join(blobs, `${sha}.part`), Buffer.alloc(4096, 9)) // stale bytes from an older upload
  const out = await ensureBlob({ blobsDir: blobs, sha256: sha, size: body.length, signal: new AbortController().signal, sources: [{ name: 'only', url: `http://127.0.0.1:${srv.address().port}/f` }] })
  assert.deepEqual(await readFile(out), body)
  srv.close()
  await rm(dir, { recursive: true, force: true })
})

test('import checks the user file even when a blob with that hash is already cached', async () => {
  const { adoptFile } = await import('../src/download.js')
  const dir = await mkdtemp(join(tmpdir(), 'lm-imp-'))
  const body = Buffer.alloc(2048, 1)
  const sha = createHash('sha256').update(body).digest('hex')
  const file = join(dir, 'm.gguf')
  await writeFile(file, body)
  const blobs = join(dir, 'b')
  const signal = new AbortController().signal
  assert.equal(await adoptFile(file, { blobsDir: blobs, sha256s: [sha], size: body.length, signal }), sha)
  // Another app rewrites the file in place (same inode, so the cached blob changes too).
  await writeFile(file, Buffer.alloc(2048, 2))
  assert.equal(await adoptFile(file, { blobsDir: blobs, sha256s: [sha], size: body.length, signal }), null)
  await rm(dir, { recursive: true, force: true })
})

test('requests are checked on DSH 0.2 (requestRejection) and on DSH 0.3 (the admitted owner), and refused when neither exists', async () => {
  const { requestRejection, rejectionMessage } = await import('../src/host.js')
  const ctx = connection => ({ get: name => (name === 'connection' ? connection : null) })
  const req = { headers: { host: '127.0.0.1:3098' } }
  const owner = { principal: { kind: 'owner' }, signal: { aborted: false } }
  // DSH 0.2.2: the old method decides, whatever else is passed.
  let seen
  assert.equal(requestRejection(ctx({ requestRejection: (r) => { seen = r; return undefined } }), req), undefined)
  assert.deepEqual(seen, { headers: req.headers })
  assert.equal(requestRejection(ctx({ requestRejection: () => 401 }), req, owner), 401)
  // A DSH with both: passing the old check is not enough for someone who is not the owner.
  assert.equal(requestRejection(ctx({ requestRejection: () => undefined }), req, { principal: { kind: 'share-viewer' }, signal: { aborted: false } }), 403)
  assert.equal(requestRejection(ctx({ requestRejection: () => undefined }), req, owner), undefined)
  // DSH 0.3.0-rc.1 (2026-12-13): the method is gone (only admit() is left, which we must not call), the web server
  // passes the admitted peer. Before this fix every request got 403 and the page said 未授权.
  const v3 = ctx({ admit: () => { throw new Error('cannot get property "connection.authentication" without inject') } })
  assert.equal(requestRejection(v3, req, owner), undefined)
  assert.equal(requestRejection(v3, req, { principal: { kind: 'remote' }, signal: { aborted: false } }), 403, 'only the owner')
  assert.equal(requestRejection(v3, req, { principal: { kind: 'owner' }, signal: { aborted: true } }), 401, 'a login that has ended')
  assert.equal(requestRejection(v3, req, {}), 403)
  // Nobody checked the request: refused.
  assert.equal(requestRejection(v3, req), 401)
  assert.equal(requestRejection(ctx(null), req), 401)
  assert.match(rejectionMessage(401), /登录状态过期/)
  assert.match(rejectionMessage(403), /这台电脑上/)
  assert.match(rejectionMessage(503), /重试/)
})

test('the package says it runs on the DSH versions it was made to run on', async () => {
  // DSH reads engines.dsh before installing or loading a plugin (dsh-app-boot/src/plugin-compatibility.ts in
  // 0.3.0-rc.1: semver.satisfies with includePrerelease). 0.1.6 ran on 0.3.0-rc.1 but still said "<0.3.0", which
  // 0.3.0 itself does not satisfy. Checked against DSH's own semver on 2026-12-13: this range accepts 0.2.2-rc.5,
  // 0.3.0-rc.1 and 0.3.0. The bounds are spelled out here so that changing them is a decision, not an accident.
  const { readFile } = await import('node:fs/promises')
  const range = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).engines.dsh
  const m = /^>=(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)? <(\d+)\.(\d+)\.(\d+)$/.exec(range)
  assert.ok(m, `engines.dsh is a simple from-to range: ${range}`)
  const [lowMinor, highMinor] = [Number(m[2]), Number(m[5])]
  assert.equal(m[1], '0')
  assert.equal(m[4], '0')
  assert.ok(lowMinor <= 2, '0.2.x, the current release, is in')
  assert.ok(highMinor >= 4, '0.3.x is in, including 0.3.0 itself')
  assert.equal(highMinor, 4, 'not promised for 0.4 and later, which nobody has run it on')
})

test('on Windows a rename waits out an antivirus scan holding the file, and gives up on real errors', async () => {
  const busy = code => Object.assign(new Error(code), { code })
  const waits = []
  const wait = async ms => { waits.push(ms) }
  // Held three times, then let go: the rename goes through.
  let tries = 0
  await rename('a', 'b', { platform: 'win32', wait, op: async () => { if (++tries <= 3) throw busy('EPERM') } })
  assert.equal(tries, 4)
  assert.deepEqual(waits, [50, 100, 200])
  // Held for good: it gives up after the limit with the original error.
  await assert.rejects(rename('a', 'b', { platform: 'win32', wait, limitMs: 1000, op: async () => { throw busy('EBUSY') } }), /EBUSY/)
  // Another error, or another system: no waiting at all.
  waits.length = 0
  await assert.rejects(rename('a', 'b', { platform: 'win32', wait, op: async () => { throw busy('ENOENT') } }), /ENOENT/)
  await assert.rejects(rename('a', 'b', { platform: 'darwin', wait, op: async () => { throw busy('EPERM') } }), /EPERM/)
  assert.deepEqual(waits, [])
})
