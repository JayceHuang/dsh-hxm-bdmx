// Detect what this computer can offer a local model: total memory, GPU kind and its memory.
// Apple Silicon shares one memory pool (unified); NVIDIA cards have their own VRAM; everything else runs on CPU
// (the Vulkan build may still use an AMD/Intel GPU, but we cannot read its memory reliably, so we plan for CPU).
import { cpus, platform, totalmem } from 'node:os'
import { isMac, isWin, runCapture } from './paths.js'

const TTL = 10 * 60_000
let cached = null

/** Parse `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits` output (MiB). */
export function parseNvidiaSmi(text) {
  const gpus = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(.+?),\s*(\d+)\s*$/.exec(line.trim())
    if (m) gpus.push({ name: m[1].trim(), vramBytes: Number(m[2]) * 1024 * 1024 })
  }
  return gpus
}

async function nvidia() {
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const candidates = isWin ? ['nvidia-smi', `${sysRoot}\\System32\\nvidia-smi.exe`] : ['nvidia-smi']
  for (const cmd of candidates) {
    const r = await runCapture(cmd, ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { timeout: 10_000 })
    if (r.code === 0) {
      const gpus = parseNvidiaSmi(r.stdout)
      if (gpus.length) return gpus
    }
  }
  return []
}

async function macChip() {
  const r = await runCapture('sysctl', ['-n', 'machdep.cpu.brand_string'])
  return r.code === 0 ? r.stdout.trim() : cpus()[0]?.model || 'Mac'
}

/** Apple GPU cores: same chip name, different memory bandwidth (an M3 Max has 30 or 40 cores). 0 when unknown. */
async function appleGpuCores() {
  const r = await runCapture('ioreg', ['-rc', 'AGXAccelerator', '-d1'], { timeout: 5000 })
  const m = /"gpu-core-count"\s*=\s*(\d+)/.exec(r.stdout || '')
  return m ? Number(m[1]) : 0
}

/** Whether a laptop is running on battery (it then slows down): true, false, or null when unknown or no battery. */
export async function onBattery() {
  if (isMac) {
    const r = await runCapture('pmset', ['-g', 'batt'], { timeout: 5000 })
    return r.code !== 0 ? null : r.stdout.includes("'Battery Power'") ? true : r.stdout.includes("'AC Power'") ? false : null
  }
  if (isWin) {
    // BatteryStatus 1 means discharging; no battery at all prints nothing.
    const r = await runCapture('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_Battery | Select-Object -First 1 -ExpandProperty BatteryStatus)'], { timeout: 15_000 })
    const v = r.code === 0 ? r.stdout.trim() : ''
    return v === '' ? null : v === '1'
  }
  return null
}

/**
 * Memory a running model really uses, in MB: the server process's resident memory, and on NVIDIA the card's used
 * memory (the whole card, including the desktop's share). 0 when it cannot be read.
 */
export async function memoryInUse(pid) {
  let rssMB = 0
  if (isWin) {
    const r = await runCapture('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${Number(pid)}).WorkingSet64`], { timeout: 15_000 })
    rssMB = Math.round(Number(r.stdout.trim()) / 1024 ** 2) || 0
  } else {
    const r = await runCapture('ps', ['-o', 'rss=', '-p', String(Number(pid))], { timeout: 5000 })
    rssMB = Math.round(Number(r.stdout.trim()) / 1024) || 0
  }
  let vramUsedMB = 0
  if (!isMac) {
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    for (const cmd of isWin ? ['nvidia-smi', `${sysRoot}\\System32\\nvidia-smi.exe`] : ['nvidia-smi']) {
      const r = await runCapture(cmd, ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { timeout: 10_000 })
      if (r.code === 0) { vramUsedMB = Math.max(0, ...r.stdout.split(/\r?\n/).map(Number).filter(Number.isFinite)); break }
    }
  }
  return { rssMB, vramUsedMB }
}

async function otherGpuName() {
  if (!isWin) return ''
  const r = await runCapture('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController | Select-Object -First 1 -ExpandProperty Name)'], { timeout: 15_000 })
  return r.code === 0 ? r.stdout.trim() : ''
}

/**
 * @returns {Promise<{os:string, arch:string, cpu:string, ramBytes:number, gpu:{kind:'apple'|'nvidia'|'other'|'none', name:string, vramBytes:number}, backend:'metal'|'vulkan'|'cpu'}>}
 */
export async function detectHardware({ refresh = false } = {}) {
  if (cached && !refresh && Date.now() - cached.at < TTL) return cached.value
  const os = platform()
  const arch = process.arch
  const ramBytes = totalmem()
  let value
  if (isMac && arch === 'arm64') {
    const chip = await macChip()
    value = { os, arch, cpu: chip, ramBytes, gpu: { kind: 'apple', name: chip, vramBytes: 0, cores: await appleGpuCores() }, backend: 'metal' }
  } else {
    const cpu = cpus()[0]?.model?.trim() || ''
    const gpus = isMac ? [] : await nvidia()
    if (gpus.length) {
      const best = gpus.reduce((a, b) => (b.vramBytes > a.vramBytes ? b : a))
      value = { os, arch, cpu, ramBytes, gpu: { kind: 'nvidia', name: best.name, vramBytes: best.vramBytes }, backend: 'vulkan' }
    } else {
      const name = await otherGpuName()
      value = { os, arch, cpu, ramBytes, gpu: { kind: name ? 'other' : 'none', name, vramBytes: 0 }, backend: isMac ? 'cpu' : 'vulkan' }
    }
  }
  cached = { at: Date.now(), value }
  return value
}
