// Find catalog model files the user already downloaded with another app, so they can be used without downloading.
// Ollama and the Hugging Face cache store files under their SHA-256, so a catalog hash points straight at them;
// LM Studio and the ModelScope cache keep the original file name. Matches are only candidates: import re-hashes them.
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

export function searchRoots(env = process.env, home = homedir()) {
  return {
    lmstudio: [join(home, '.lmstudio', 'models'), join(home, '.cache', 'lm-studio', 'models')],
    ollama: [env.OLLAMA_MODELS || join(home, '.ollama', 'models')],
    hf: [env.HF_HUB_CACHE || join(env.HF_HOME || join(home, '.cache', 'huggingface'), 'hub')],
    modelscope: [env.MODELSCOPE_CACHE ? join(env.MODELSCOPE_CACHE, 'hub') : join(home, '.cache', 'modelscope', 'hub')],
  }
}

export const SOURCE_LABEL = { lmstudio: 'LM Studio', ollama: 'Ollama', hf: 'Hugging Face 缓存', modelscope: '魔搭缓存', dsh: 'DSH 本地模型插件' }

async function subdirs(dir) {
  try { return (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => join(dir, e.name)) } catch { return [] }
}

/** Every file name in a tree, up to `depth` folders down (LM Studio keeps models/<publisher>/<repo>/<file>). */
async function fileIndex(root, depth) {
  const out = new Map()
  const walk = async (dir, d) => {
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isFile() && !out.has(e.name)) out.set(e.name, join(dir, e.name))
      else if (e.isDirectory() && d > 0) await walk(join(dir, e.name), d - 1)
    }
  }
  await walk(root, depth)
  return out
}

/** Build a lookup over all roots once; returns (file) => { path, source } | null. */
export async function scanExisting(roots = searchRoots()) {
  const byName = []
  for (const root of roots.lmstudio) byName.push({ source: 'lmstudio', index: await fileIndex(root, 3) })
  const hfBlobDirs = []
  for (const root of roots.hf) for (const repo of await subdirs(root)) if (basename(repo).startsWith('models--')) hfBlobDirs.push(join(repo, 'blobs'))
  return (file, repo) => {
    for (const sha of [file.sha256, ...(file.altSha256 || [])]) {
      for (const root of roots.ollama) {
        const p = join(root, 'blobs', `sha256-${sha}`)
        if (existsSync(p)) return { path: p, source: 'ollama' }
      }
      for (const dir of hfBlobDirs) {
        const p = join(dir, sha)
        if (existsSync(p)) return { path: p, source: 'hf' }
      }
      // Another copy of this plugin (the DSH one, seen from WorkBuddy) keeps finished files under their hash.
      for (const dir of roots.dsh || []) {
        const p = join(dir, String(sha).toLowerCase())
        if (/^[0-9a-f]{64}$/i.test(String(sha)) && existsSync(p)) return { path: p, source: 'dsh' }
      }
    }
    for (const root of roots.modelscope) {
      for (const p of [join(root, 'models', repo, file.path), join(root, repo, file.path)]) if (existsSync(p)) return { path: p, source: 'modelscope' }
    }
    const name = basename(file.path)
    for (const { source, index } of byName) if (index.has(name)) return { path: index.get(name), source }
    return null
  }
}

/** For one model: the path of every file if all of them were found, plus where most of them came from. */
export function locateModel(m, lookup) {
  const files = {}
  const sources = []
  for (const f of m.files) {
    const hit = lookup(f, m.repo)
    if (!hit) return null
    files[basename(f.path)] = hit.path
    sources.push(hit.source)
  }
  const main = sources[0]
  return { files, source: main, label: SOURCE_LABEL[main] }
}
