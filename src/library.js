// Model files on disk: which models are installed, from which verified blobs, and what deleting one frees.
// models/<id>/manifest.json records, per file, the blob it came from and the file's mtime when we verified it,
// so a file rewritten in place by another app (imports are hard links) is caught before the model starts.
import { existsSync, readFileSync } from 'node:fs'
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { adoptFile, blobPath, ensureBlob, hashFile, isLocked, modelSources, placeBlob } from './download.js'
import { PLUGIN_DIR, rename } from './paths.js'
import { fromClient } from './quark.js'
import { ensureSplitBlob, splitCost } from './split.js'
import { validModel } from './remote.js'

export function loadCatalog() {
  return JSON.parse(readFileSync(join(PLUGIN_DIR, 'catalog', 'models.json'), 'utf8')).models
}

/** Family names, makers and one-line descriptions, by the `family` key of a model. */
export function loadFamilies() {
  return JSON.parse(readFileSync(join(PLUGIN_DIR, 'catalog', 'models.json'), 'utf8')).families || {}
}

/** Endings of the files an unfinished download keeps beside where the finished one goes. */
const PARTIAL = ['.part', '.split', '.split.done', '.copy']

async function statOf(file) {
  try { return await stat(file) } catch { return null }
}

/** Said to whoever asks for an uncensored build any other way, such as a page left open since an older version. */
export const quarkOnly = m => Object.assign(new Error(`${m.name} 只能从夸克网盘下载，插件不再从海外下。请刷新「本地模型」页面，再点一次「下载并启动」，按提示在夸克里下载`), { status: 400 })

export class Library {
  /** How often to look for the file the Quark client downloads (the tests look faster). */
  lookEveryMs = 3000

  constructor(paths, catalog = loadCatalog()) {
    this.paths = paths
    this.catalog = catalog
  }

  model(id) {
    const m = this.catalog.find(x => x.id === id)
    if (!m) throw Object.assign(new Error('没有这个模型'), { status: 404 })
    return m
  }

  fileDest(m, f) {
    return join(this.paths.models, m.id, basename(f.path))
  }

  async manifest(m) {
    try { return JSON.parse(await readFile(join(this.paths.models, m.id, 'manifest.json'), 'utf8')).files || {} } catch { return {} }
  }

  async writeManifest(m, shas) {
    const files = {}
    for (const f of m.files) {
      const name = basename(f.path)
      files[name] = { sha: shas[name], mtimeMs: (await stat(this.fileDest(m, f))).mtimeMs }
    }
    const dir = join(this.paths.models, m.id)
    await writeFile(join(dir, 'manifest.json.tmp'), JSON.stringify({ files, entry: m }, null, 2))
    await rename(join(dir, 'manifest.json.tmp'), join(dir, 'manifest.json'))
  }

  async installed(m) {
    if (!existsSync(join(this.paths.models, m.id, 'manifest.json'))) return false
    for (const f of m.files) if ((await statOf(this.fileDest(m, f)))?.size !== f.size) return false
    return true
  }

  /**
   * The catalog entry each installed model was installed from, by id. The files on disk belong to that entry, not
   * to whatever the online list says today. Entries are held to the same rules as any catalog entry.
   */
  async installedEntries() {
    const out = new Map()
    let dirs = []
    try { dirs = await readdir(this.paths.models, { withFileTypes: true }) } catch { return out }
    for (const d of dirs) {
      if (!d.isDirectory()) continue
      try {
        const entry = JSON.parse(await readFile(join(this.paths.models, d.name, 'manifest.json'), 'utf8')).entry
        if (entry?.id === d.name && validModel(entry)) out.set(d.name, entry)
      } catch {}
    }
    return out
  }

  /**
   * Where a file is fetched from, and whether in parallel pieces (split.js), which is how files only Hugging Face has
   * get here. An uncensored build is never fetched from overseas (2026-12-30): its own files come from its Quark share
   * and have no address here; one it shares byte for byte with an official model in the list (the Qwen4 embedding
   * shard, 11.5 GB) comes from ModelScope, and only from there.
   */
  origin(m, f) {
    if (m.uncensored) {
      for (const x of this.catalog) {
        const same = !x.uncensored && x.source !== 'hf' && x.files.find(y => y.sha256 === f.sha256)
        if (same) return { split: false, sources: [modelSources(x.repo, same.path, x.revision)[0]] }
      }
      return { split: false, sources: [] }
    }
    return { split: m.source === 'hf', sources: modelSources(m.repo, f.path, m.revision, m.source, m.hfRevision) }
  }

  /** What a file still costs, counting a partial one already on disk: bytes to fetch, and new disk space. */
  async cost(m, f) {
    const blob = blobPath(this.paths.blobs, f.sha256)
    if (existsSync(blob)) return { fetch: 0, disk: 0 }
    if (this.inShare(m, f)) return { fetch: f.size, disk: f.size } // what an older plugin fetched from overseas is of no use
    if (this.origin(m, f).split) return splitCost(this.paths.blobs, f)
    const left = f.size - ((await statOf(`${blob}.part`))?.size || 0)
    return { fetch: left, disk: left }
  }

  /** Whether a file is in the blob store: finished, for this model or another one that has it too. */
  has(f) {
    return existsSync(blobPath(this.paths.blobs, f.sha256))
  }

  /** Bytes not yet in the blob store (for display). */
  missingBytes(m) {
    return m.files.reduce((n, f) => n + (existsSync(blobPath(this.paths.blobs, f.sha256)) ? 0 : f.size), 0)
  }

  /** Bytes the download still has to fetch. */
  async remainingBytes(m) {
    let n = 0
    for (const f of m.files) n += (await this.cost(m, f)).fetch
    return n
  }

  /** New disk space the download needs. linked: the Quark client saves its files on the same disk, so they are linked. */
  async roomBytes(m, linked = false) {
    let n = 0
    for (const f of m.files) if (!linked || !this.inShare(m, f)) n += (await this.cost(m, f)).disk
    return n
  }

  /**
   * Plugins 0.1.9 to 0.1.12 made the large uncensored builds by patching a copy of the official file. What an
   * unfinished run left behind (up to 25 GB) helps nobody any more: the copy, and the part of the official file
   * fetched for it. `pending` tells such a run by its entry, which lacks the `whole` mark this version sets. The part
   * stays when the official model is waiting to be downloaded too.
   */
  async dropPatchLeftovers(pending) {
    const drop = (await readdir(this.paths.blobs).catch(() => [])).filter(n => /^[0-9a-f]{64}\.patch(\.tmp)?$/.test(n))
    for (const [id, from] of [['qwen4-35b-a3b-q4-heretic', 'qwen4-35b-a3b-q4'], ['qwen4-35b-a3b-q3-heretic', 'qwen4-35b-a3b-q3']]) {
      const official = this.catalog.find(m => m.id === from)
      if (official && pending[id] && !pending[id].whole && !pending[from]) drop.push(`${official.files[0].sha256}.part`)
    }
    for (const n of drop) await rm(join(this.paths.blobs, n), { force: true }).catch(() => {})
  }

  /**
   * What only this model has a use for: its finished files, whether it is installed or its download got no further,
   * and unfinished ones. `waiting` are the models whose downloads are to go on (state.json `pending`): what they share
   * with this one stays, like what an installed model uses.
   */
  async ownFiles(m, waiting = []) {
    const named = Object.values(await this.manifest(m)).map(e => String(e.sha)).filter(sha => /^[0-9a-f]{64}$/.test(sha))
    const found = []
    // Linked from somewhere else too (the copy in Downloads, another app's folder): deleting ours gives nothing back.
    const bytes = (st, sha) => (st.nlink > (named.includes(sha) ? 2 : 1) ? 0 : st.blocks * 512)
    for (const sha of new Set([...named, ...m.files.map(f => f.sha256)])) {
      const blob = blobPath(this.paths.blobs, sha)
      for (const end of ['', ...PARTIAL]) {
        const st = await statOf(blob + end)
        if (st && !isLocked(blob)) found.push({ sha, path: blob + end, bytes: bytes(st, sha) })
      }
    }
    if (!found.length) return found
    const others = new Set()
    for (const x of this.catalog) {
      if (x.id === m.id) continue
      for (const e of Object.values(await this.manifest(x))) others.add(e.sha)
      if (waiting.includes(x.id)) for (const f of x.files) others.add(f.sha256)
    }
    return found.filter(f => !others.has(f.sha))
  }

  /** Disk space deleting the model gives back, or giving up its unfinished download. */
  async freedOnDelete(m, waiting) {
    return (await this.ownFiles(m, waiting)).reduce((n, f) => n + f.bytes, 0)
  }

  /** Whether the author's Quark share of a build has this file: only what ModelScope does not have is in there. */
  inShare(m, f) {
    return Boolean(m.uncensored) && !this.origin(m, f).sources.length
  }

  /** What fetching a build from its share puts into the user's own drive. */
  shareBytes(m) {
    return m.files.reduce((n, f) => n + (this.inShare(m, f) ? f.size : 0), 0)
  }

  /** What such a build takes from ModelScope by itself: the rest. */
  sharedBytes(m) {
    return m.files.reduce((n, f) => n + f.size, 0) - this.shareBytes(m)
  }

  /** folder: set when the user fetches with the Quark client; answers with where it saves to (clientFolder in quark.js). */
  async download(m, job, signal, { folder = null } = {}) {
    const byClient = f => this.inShare(m, f) && !existsSync(blobPath(this.paths.blobs, f.sha256))
    const [late, now] = [m.files.filter(byClient), m.files.filter(f => !byClient(f))]
    if (late.length && !folder) throw quarkOnly(m)
    if (!late.length) job.arrived = true
    job.total = this.missingBytes({ files: now })
    job.done = job.total - (await this.remainingBytes({ ...m, files: now })) // a resumed download starts where it stopped
    const shas = {}
    for (const f of now) {
      const { split, sources } = this.origin(m, f)
      const o = {
        blobsDir: this.paths.blobs, sha256: f.sha256, size: f.size, sources, signal,
        onBytes: n => { job.done += n },
        onSource: name => { job.message = name === '核对文件' ? `正在核对 ${basename(f.path)}（大文件需要一两分钟）` : `正在从${name}下载 ${basename(f.path)}` },
        onStatus: (s) => { job.message = s },
      }
      const blob = await (split ? ensureSplitBlob : ensureBlob)(o)
      await placeBlob(blob, this.fileDest(m, f))
      shas[basename(f.path)] = f.sha256
    }
    for (const f of late) {
      await this.takeFromClient(f, job, signal, folder)
      await placeBlob(blobPath(this.paths.blobs, f.sha256), this.fileDest(m, f))
      shas[basename(f.path)] = f.sha256
    }
    await this.writeManifest(m, shas)
    await this.dropPartials(late)
  }

  /** Wait for the Quark client to finish a file, check it like any other, and take it over (its own copy stays). */
  async takeFromClient(f, job, signal, folder) {
    const here = () => this.has(f)
    if (here()) return // picked by the user while the shared file was being fetched
    const name = basename(f.path)
    const step = arrived => Object.assign(job, { waiting: !arrived, arrived, done: 0, total: arrived ? f.size : 0 })
    const take = async (file) => {
      step(true)
      job.message = `正在核对 ${name}（大文件需要一两分钟）`
      let ours = null
      try {
        ours = await adoptFile(file, {
          blobsDir: this.paths.blobs, sha256s: [f.sha256], size: f.size, signal,
          onBytes: n => { job.done += n },
          onCopy: () => { job.message = '夸克存在另一个硬盘上，正在复制过来' },
        })
      } finally {
        if (!ours) step(false)
      }
      return ours
    }
    step(false)
    await fromClient({ folder, name, size: f.size, signal, take, here, everyMs: this.lookEveryMs, onStatus: (s) => { job.message = s } }).finally(() => { job.waiting = false })
  }

  /** What unfinished downloads of these files left, once the files came another way. One still running keeps its own. */
  async dropPartials(files) {
    for (const f of files) {
      const blob = blobPath(this.paths.blobs, f.sha256)
      if (!isLocked(blob)) for (const end of PARTIAL) await rm(blob + end, { force: true })
    }
  }

  /**
   * Use files the user already has: verify against the current and known older uploads, then link them in.
   * `locate(name)` returns where that file is: a folder search, or paths found in other apps (existing.js).
   * `ready`: the hashes, by name, of files that were checked and put in the store a moment ago (pick.js).
   */
  async import(m, locate, job, signal, ready = {}) {
    job.total = m.files.reduce((a, f) => a + f.size, 0)
    const shas = {}
    for (const f of m.files) {
      const name = basename(f.path)
      if (ready[name]) {
        await placeBlob(blobPath(this.paths.blobs, ready[name]), this.fileDest(m, f))
        shas[name] = ready[name]
        job.done += f.size
        continue
      }
      const candidate = await locate(name)
      // The file a Qwen4 build shares with the official one is not in its Quark share: ours will do, once checked.
      if (!candidate && this.has(f)) {
        job.message = `正在校验 ${name}（大文件需要一两分钟）`
        if ((await hashFile(blobPath(this.paths.blobs, f.sha256), { signal, onBytes: n => { job.done += n } })) !== f.sha256) throw new Error(`${name} 被其他软件改动了，内容和原来对不上，没有导入`)
        await placeBlob(blobPath(this.paths.blobs, f.sha256), this.fileDest(m, f))
        shas[name] = f.sha256
        continue
      }
      if (!candidate) throw new Error(`文件夹里没有找到 ${name}`)
      job.message = `正在校验 ${name}（大文件需要一两分钟）`
      const sha = await adoptFile(candidate, { blobsDir: this.paths.blobs, sha256s: [f.sha256, ...(f.altSha256 || [])], size: f.size, signal, onBytes: n => { job.done += n } })
      if (!sha) throw new Error(`${name} 和官方文件对不上（大小或校验值不同），没有导入`)
      await placeBlob(blobPath(this.paths.blobs, sha), this.fileDest(m, f))
      shas[name] = sha
    }
    await this.writeManifest(m, shas)
    await this.dropPartials(m.files)
  }

  /** Re-hash any file whose mtime changed since we verified it. Throws when the content is no longer ours. */
  async verify(m, { signal, onStatus } = {}) {
    const entries = await this.manifest(m)
    let changed = false
    for (const f of m.files) {
      const name = basename(f.path)
      const st = await statOf(this.fileDest(m, f))
      const entry = entries[name]
      if (!st || !entry || st.size !== f.size) throw new Error('模型文件不完整，请删除后重新下载')
      if (st.mtimeMs === entry.mtimeMs) continue
      onStatus?.(`${name} 被其他软件改动过，正在重新核对`)
      if ((await hashFile(this.fileDest(m, f), { signal })) !== entry.sha) throw new Error(`${name} 被其他软件改动了，内容和原来对不上。请删除这个模型后重新下载或导入。`)
      changed = true
    }
    if (changed) await this.writeManifest(m, Object.fromEntries(Object.entries(entries).map(([k, e]) => [k, e.sha])))
  }

  /** Delete an installed model, or what its unfinished download has on disk. */
  async remove(m, waiting) {
    const own = await this.ownFiles(m, waiting)
    await rm(join(this.paths.models, m.id), { recursive: true, force: true })
    for (const f of own) await rm(f.path, { force: true })
  }
}

/** Look for a file by name in a folder and one level of subfolders. */
export async function findIn(dir, name) {
  if (existsSync(join(dir, name))) return join(dir, name)
  let entries = []
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return null }
  for (const e of entries) if (e.isDirectory() && existsSync(join(dir, e.name, name))) return join(dir, e.name, name)
  return null
}
