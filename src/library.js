// Model files on disk: which models are installed, from which verified blobs, and what deleting one frees.
// models/<id>/manifest.json records, per file, the blob it came from and the file's mtime when we verified it,
// so a file rewritten in place by another app (imports are hard links) is caught before the model starts.
import { existsSync, readFileSync } from 'node:fs'
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { adoptFile, blobPath, ensureBlob, hashFile, modelSources, placeBlob } from './download.js'
import { PLUGIN_DIR } from './paths.js'
import { buildCost, ensureBuiltBlob } from './patch.js'
import { ensureSplitBlob, splitRemaining } from './split.js'
import { validModel } from './remote.js'

export function loadCatalog() {
  return JSON.parse(readFileSync(join(PLUGIN_DIR, 'catalog', 'models.json'), 'utf8')).models
}

/** Family names, makers and one-line descriptions, by the `family` key of a model. */
export function loadFamilies() {
  return JSON.parse(readFileSync(join(PLUGIN_DIR, 'catalog', 'models.json'), 'utf8')).families || {}
}

async function statOf(file) {
  try { return await stat(file) } catch { return null }
}

// Small uncensored builds that are not patches (the 2 GB exception in src/remote.js) come whole from Hugging Face,
// which is throttled per connection in China, so they are fetched as many ranges in parallel.
const isSplit = (m, f) => m.uncensored && !f.base

export class Library {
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

  /** Bytes not yet in the blob store (for display). A file built from an official one counts what it fetches. */
  async missingBytes(m) {
    let n = 0
    for (const f of m.files) {
      if (existsSync(blobPath(this.paths.blobs, f.sha256))) continue
      n += f.base ? (await buildCost(this.paths.blobs, f, { partial: false })).fetch : f.size
    }
    return n
  }

  /** Bytes the download still has to fetch, counting partial files already on disk. */
  async remainingBytes(m) {
    let n = 0
    for (const f of m.files) {
      const blob = blobPath(this.paths.blobs, f.sha256)
      if (existsSync(blob)) continue
      n += f.base ? (await buildCost(this.paths.blobs, f)).fetch
        : isSplit(m, f) ? await splitRemaining(this.paths.blobs, f)
        : f.size - ((await statOf(`${blob}.part`))?.size || 0)
    }
    return n
  }

  /**
   * New disk space the download needs. Usually what it fetches; a file built from an official file the user keeps
   * is a full copy of it, and ranges written over a copy take no new space.
   */
  async roomBytes(m) {
    let n = 0
    for (const f of m.files) {
      const blob = blobPath(this.paths.blobs, f.sha256)
      if (existsSync(blob)) continue
      n += f.base ? (await buildCost(this.paths.blobs, f)).disk
        : isSplit(m, f) ? await splitRemaining(this.paths.blobs, f)
        : f.size - ((await statOf(`${blob}.part`))?.size || 0)
    }
    return n
  }

  /** Blobs used only by this model, i.e. what deleting it gives back. */
  async ownBlobs(m) {
    const isHash = sha => /^[0-9a-f]{64}$/.test(String(sha))
    const mine = new Set(Object.values(await this.manifest(m)).map(e => e.sha).filter(isHash))
    for (const other of this.catalog) {
      if (other.id === m.id) continue
      for (const e of Object.values(await this.manifest(other))) mine.delete(e.sha)
    }
    return [...mine]
  }

  async freedOnDelete(m) {
    let n = 0
    for (const sha of await this.ownBlobs(m)) n += (await statOf(blobPath(this.paths.blobs, sha)))?.size || 0
    return n
  }

  async download(m, job, signal, { ownSources = [] } = {}) {
    job.total = await this.missingBytes(m)
    job.done = job.total - (await this.remainingBytes(m)) // a resumed download starts where it stopped
    const shas = {}
    for (const f of m.files) {
      const o = {
        blobsDir: this.paths.blobs, sha256: f.sha256, size: f.size, sources: modelSources(m.repo, f.path, m.revision, m.source, ownSources), signal,
        onBytes: n => { job.done += n },
        onSource: name => { job.message = name === '核对文件' ? `正在核对 ${basename(f.path)}（大文件需要一两分钟）` : name === '复制官方文件' ? `正在复制官方文件做底子（${basename(f.path)}）` : `正在从${name}下载 ${basename(f.path)}` },
      }
      const blob = f.base ? await ensureBuiltBlob({ ...o, file: f }) : isSplit(m, f) ? await ensureSplitBlob(o) : await ensureBlob(o)
      await placeBlob(blob, this.fileDest(m, f))
      shas[basename(f.path)] = f.sha256
    }
    await this.writeManifest(m, shas)
  }

  /**
   * Use files the user already has: verify against the current and known older uploads, then link them in.
   * `locate(name)` returns where that file is: a folder search, or paths found in other apps (existing.js).
   */
  async import(m, locate, job, signal) {
    job.total = m.files.reduce((a, f) => a + f.size, 0)
    const shas = {}
    for (const f of m.files) {
      const name = basename(f.path)
      const candidate = await locate(name)
      if (!candidate) throw new Error(`文件夹里没有找到 ${name}`)
      job.message = `正在校验 ${name}（大文件需要一两分钟）`
      const sha = await adoptFile(candidate, { blobsDir: this.paths.blobs, sha256s: [f.sha256, ...(f.altSha256 || [])], size: f.size, signal, onBytes: n => { job.done += n } })
      if (!sha) throw new Error(`${name} 和官方文件对不上（大小或校验值不同），没有导入`)
      await placeBlob(blobPath(this.paths.blobs, sha), this.fileDest(m, f))
      shas[name] = sha
    }
    await this.writeManifest(m, shas)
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

  async remove(m) {
    const own = await this.ownBlobs(m)
    await rm(join(this.paths.models, m.id), { recursive: true, force: true })
    for (const sha of own) await rm(blobPath(this.paths.blobs, sha), { force: true })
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
