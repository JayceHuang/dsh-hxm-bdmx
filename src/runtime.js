// The inference engine: an official llama.cpp release, pinned by build number and SHA-256.
// b12973 is the build we ran Qwen4 (qwen4exp architecture) on; older builds cannot load it.
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { blobPath, ensureBlob } from './download.js'
import { isWin, rename, runCapture } from './paths.js'

export const RUNTIME_BUILD = 12973
const TAG = `b${RUNTIME_BUILD}`

/** One asset per platform. Windows and Linux use the Vulkan build: one small download that works on NVIDIA, AMD and Intel GPUs. */
export const ASSETS = {
  'darwin-arm64': { file: `llama-${TAG}-bin-macos-arm64.tar.gz`, size: 17065928, sha256: '532a020383a8f6a6431a5ea84bf8c65e5cfa8e6be6a89d1f6ef40d5a283b366e', backend: 'metal' },
  'win32-x64': { file: `llama-${TAG}-bin-win-vulkan-x64.zip`, size: 38599366, sha256: '773341304d3cec928b746586ecc2d7d08a8a03e12dbaef13bc01b5353b1de87e', backend: 'vulkan' },
  'linux-x64': { file: `llama-${TAG}-bin-ubuntu-vulkan-x64.tar.gz`, size: 36501538, sha256: 'aadbc4fdc0ea7fea4ed613768fa225f8fe2742b6d85c3cfb8363a8748b2297fa', backend: 'vulkan' },
  'linux-arm64': { file: `llama-${TAG}-bin-ubuntu-vulkan-arm64.tar.gz`, size: 29300770, sha256: '8ec919d3c2cb9ea3d4e9809d5121db68707c516f265f5a99f7ed91eab38bafcb', backend: 'vulkan' },
}

export function assetFor(platform = process.platform, arch = process.arch) {
  return ASSETS[`${platform}-${arch}`] || null
}

/**
 * A community ModelScope repo re-uploads every llama.cpp release and later deletes old ones from its latest tree, so it
 * is pinned to the commit that still holds our build: 27-44 MB/s in China (2026-12-09), against 13 KB/s from GitHub and
 * 94 KB/s from gh-proxy.com the same evening. All four files matched the official SHA-256s in ASSETS.
 */
const MS_MIRROR = { repo: 'modelmoree/llama.cpp-releases', commit: 'f6f7dc0187fea4006d8262a967888cb8b510998e' }

export function runtimeSources(file) {
  const url = `https://github.com/ggml-org/llama.cpp/releases/download/${TAG}/${file}`
  return [
    { name: '魔搭', url: `https://modelscope.cn/models/${MS_MIRROR.repo}/resolve/${MS_MIRROR.commit}/llama.cpp/${TAG}/${file}` },
    { name: 'GitHub 加速', url: `https://gh-proxy.com/${url}` },
    { name: 'GitHub', url },
  ]
}

/** Whether the engine exists for this computer, checked before anything is downloaded. */
export function systemSupport(platform = process.platform, arch = process.arch) {
  if (assetFor(platform, arch)) return { ok: true, reason: '' }
  if (platform === 'darwin') return { ok: false, reason: '这台 Mac 用的是 Intel 芯片，本地模型只支持苹果芯片（M 系列）的 Mac。可以继续用 DSH 的在线模型。' }
  return { ok: false, reason: `本地模型暂不支持这个系统（${platform}-${arch}）。目前支持苹果芯片的 Mac、64 位 Windows 和 Linux。可以继续用 DSH 的在线模型。` }
}

export function runtimeDir(runtimeRoot) {
  return join(runtimeRoot, TAG)
}

async function findFile(dir, name) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const hit = await findFile(full, name)
      if (hit) return hit
    } else if (entry.name === name) {
      return full
    }
  }
  return null
}

const SERVER_EXE = isWin ? 'llama-server.exe' : 'llama-server'

/** Path of the installed llama-server, or null. */
export async function installedServer(runtimeRoot) {
  const dir = runtimeDir(runtimeRoot)
  if (!existsSync(dir)) return null
  return findFile(dir, SERVER_EXE)
}

/**
 * Unpack an archive. Windows: the system bsdtar reads zip, but a GNU tar from Git can shadow it on PATH,
 * so call System32\\tar.exe directly and fall back to PowerShell's Expand-Archive.
 */
async function unpack(archive, dest) {
  if (!isWin) return runCapture('tar', ['-xf', archive, '-C', dest], { timeout: 300_000 })
  const sysTar = join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'tar.exe')
  const r = await runCapture(sysTar, ['-xf', archive, '-C', dest], { timeout: 300_000 })
  if (r.code === 0) return r
  const zip = `${archive}.zip`
  await copyFile(archive, zip)
  try {
    return await runCapture('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`], { timeout: 300_000 })
  } finally {
    await rm(zip, { force: true })
  }
}

let installing = null

/**
 * Download, verify and unpack the engine. Only one install runs at a time; a second caller shares it.
 * @param {{runtimeRoot:string, blobsDir:string, signal:AbortSignal, job:any}} o
 */
export function installRuntime(o) {
  if (!installing) installing = doInstall(o).finally(() => { installing = null })
  return installing
}

async function doInstall({ runtimeRoot, blobsDir, signal, job }) {
  const existing = await installedServer(runtimeRoot)
  if (existing) return existing
  const asset = assetFor()
  if (!asset) throw new Error(systemSupport().reason)
  job.total = asset.size
  // A resumed install starts where it stopped, so a part thrown away later is taken off a count that included it.
  job.done = (await stat(`${blobPath(blobsDir, asset.sha256)}.part`).catch(() => null))?.size || 0
  const blob = await ensureBlob({
    blobsDir, sha256: asset.sha256, size: asset.size, sources: runtimeSources(asset.file), signal,
    onBytes: n => { job.done += n },
    onSource: name => { job.message = name === '核对文件' ? '正在核对已下载的部分' : `正在从${name}下载推理引擎` },
  })
  job.message = '正在解压'
  const dir = runtimeDir(runtimeRoot)
  const tmp = `${dir}.tmp`
  await rm(tmp, { recursive: true, force: true })
  await mkdir(tmp, { recursive: true })
  const r = await unpack(blob, tmp)
  if (r.code !== 0) throw new Error(`解压推理引擎失败：${r.stderr.trim().slice(0, 200)}`)
  await rm(dir, { recursive: true, force: true })
  await rename(tmp, dir)
  const server = await installedServer(runtimeRoot)
  if (!server) throw new Error('解压后没有找到 llama-server，安装包可能不完整')
  return server
}
