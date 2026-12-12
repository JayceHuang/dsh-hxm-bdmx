// Detect what this computer can offer a local model: total memory, GPU kind and its memory.
// Apple Silicon shares one memory pool (unified); NVIDIA cards have their own VRAM, read from nvidia-smi; an AMD or
// Intel card on Windows has its memory read from the driver's registry entry; everything else runs on CPU.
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
    // "NVIDIA GB10, [N/A]": no memory of its own. The chip in a DGX Spark shares system memory with the processor.
    else if (/^(.+?),\s*\[N\/A\]\s*$/i.test(line.trim())) gpus.push({ name: line.trim().replace(/,\s*\[N\/A\]\s*$/i, '').trim(), vramBytes: 0, unified: true })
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
  return { rssMB, vramUsedMB: await vramUsedMB() }
}

/** Parse `nvidia-smi --query-gpu=memory.total,memory.used`: used MB of the card with the most memory (the one we plan for). */
export function parseVramUsed(text) {
  let best = null
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(line)
    if (m && (!best || Number(m[1]) > best.total)) best = { total: Number(m[1]), used: Number(m[2]) }
  }
  return best ? best.used : 0
}

/** Memory in use on the NVIDIA card right now, in MB (every program's share, the desktop's included). 0 when unknown. */
export async function vramUsedMB() {
  if (isMac) return 0
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  for (const cmd of isWin ? ['nvidia-smi', `${sysRoot}\\System32\\nvidia-smi.exe`] : ['nvidia-smi']) {
    const r = await runCapture(cmd, ['--query-gpu=memory.total,memory.used', '--format=csv,noheader,nounits'], { timeout: 10_000 })
    if (r.code === 0) return parseVramUsed(r.stdout)
  }
  return 0
}

/** Parse `nvidia-smi --query-gpu=memory.total,power.draw,temperature.gpu`: watts and degrees of the card with the most memory. */
export function parseGpuDraw(text) {
  let best = null
  for (const line of String(text).split(/\r?\n/)) {
    // A laptop card or an old driver may answer "[N/A]" or "[Not Supported]" for one field: that reads as 0 (unknown).
    const m = /^\s*([^,]+?)\s*,\s*([^,]+?)\s*,\s*([^,]+?)\s*$/.exec(line)
    // The total is only used to pick the biggest card; a shared-memory chip answers "[N/A]" for it.
    if (m && /^(\d+|\[N\/A\])$/i.test(m[1]) && (!best || (Number(m[1]) || 0) > best.total)) best = { total: Number(m[1]) || 0, powerW: Number(m[2]) || 0, tempC: Number(m[3]) || 0 }
  }
  return best ? { powerW: Math.round(best.powerW), tempC: Math.round(best.tempC) } : { powerW: 0, tempC: 0 }
}

/**
 * What the NVIDIA card draws right now, in watts, and its temperature. Read while a model writes, it says what a
 * token costs in electricity and whether the card was already hot. Zeros when unknown (no NVIDIA card, or a Mac:
 * macOS gives no power reading without an administrator password).
 */
export async function gpuDraw() {
  if (isMac) return { powerW: 0, tempC: 0 }
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  for (const cmd of isWin ? ['nvidia-smi', `${sysRoot}\\System32\\nvidia-smi.exe`] : ['nvidia-smi']) {
    const r = await runCapture(cmd, ['--query-gpu=memory.total,power.draw,temperature.gpu', '--format=csv,noheader,nounits'], { timeout: 10_000 })
    if (r.code === 0) return parseGpuDraw(r.stdout)
  }
  return { powerW: 0, tempC: 0 }
}

/** Display adapters that are software, not a graphics card: remote-desktop and virtual-screen drivers, the fallback driver. */
const VIRTUAL = /parsec|virtual|basic (display|render)|remote|mirror|indirect|idd|displaylink|citrix|vmware|hyper-v|qxl|teamviewer|todesk|sunlogin|oray|spacedesk|anydesk|gameviewer|rdp/i
/** Below this a card is an integrated one sharing system memory: planned as CPU, as before. */
const MIN_CARD_BYTES = 3 * 1024 ** 3
/**
 * Integrated graphics by name. Their registry size is the shared memory the BIOS hands them, often 4 GB or more, so
 * size alone does not tell them from a card: AMD "Radeon(TM) Graphics", "Radeon 780M", "Vega 8"; every Intel adapter
 * except the Arc cards with a model number (A770, B580, Pro A60).
 */
const INTEGRATED = /radeon(\(tm\))?\s+(graphics|vega|\d{3}m\b)|intel(?!.*\barc(\(tm\))?\s+(pro\s+)?[ab]\d{2,3})/i
/** Whether an adapter (from pickAdapter) is a card with memory of its own that a model can be planned onto. */
export const isCard = a => Boolean(a) && a.vramBytes >= MIN_CARD_BYTES && !INTEGRATED.test(a.name)

/**
 * Parse "name|bytes" lines (one per display adapter, bytes of its own memory, 0 when unknown) and pick the real
 * adapter with the most memory. Null when every adapter is a virtual one, or there is none.
 */
export function pickAdapter(text) {
  let best = null
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^(.+?)\|(\d*)\s*$/.exec(line.trim())
    if (!m || VIRTUAL.test(m[1])) continue
    const a = { name: m[1].trim(), vramBytes: Number(m[2]) || 0 }
    if (!best || a.vramBytes > best.vramBytes) best = a
  }
  return best
}

// Win32_VideoController lists the adapters that are present, but its AdapterRAM stops at 4 GB; the driver's registry
// entry holds the real size (a number, or 8 bytes on some drivers). Entries of cards long removed stay in the
// registry, so only names that are present count.
const ADAPTERS_PS = [
  "$mem = @{}",
  "Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object {",
  "  $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue; $d = [string]$p.DriverDesc; $v = $p.'HardwareInformation.qwMemorySize'; $m = [uint64]0",
  "  try { if ($v -is [byte[]]) { $m = [BitConverter]::ToUInt64($v, 0) } elseif ($v) { $m = [uint64]$v } } catch {}",
  "  if ($d -and $m -gt [uint64]$mem[$d]) { $mem[$d] = $m }",
  "}",
  "Get-CimInstance Win32_VideoController | ForEach-Object { \"$($_.Name)|$([uint64]$mem[[string]$_.Name])\" }",
].join('\n')

/** The graphics card on a computer without NVIDIA: AMD and Intel cards run through Vulkan. Windows only for now. */
async function otherGpu() {
  if (!isWin) return null
  const r = await runCapture('powershell', ['-NoProfile', '-Command', ADAPTERS_PS], { timeout: 20_000 })
  if (r.code === 0 && r.stdout.trim()) return pickAdapter(r.stdout)
  // The registry could not be read: names only, as before.
  const names = await runCapture('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name)|" })'], { timeout: 15_000 })
  return names.code === 0 ? pickAdapter(names.stdout) : null
}

/** SMBIOS memory type codes, as Win32_PhysicalMemory reports them. */
const RAM_TYPES = { 24: 'DDR3', 26: 'DDR4', 29: 'LPDDR3', 30: 'LPDDR4', 34: 'DDR5', 35: 'LPDDR5' }

/**
 * Parse "type|configured MHz|rated MHz|bytes" lines, one per memory module: the generation, the speed it runs at and
 * how many modules. A model that does not fit on the card runs partly from system memory, and how fast that is
 * depends on these. Measured on Win10, 2026-12-12: two lines of "26|2667|2667|17179869184" (2 x 16 GB DDR4-2667).
 */
export function parseRam(text) {
  const mods = String(text).split(/\r?\n/).map(l => /^(\d*)\|(\d*)\|(\d*)\|(\d*)\s*$/.exec(l.trim())).filter(Boolean)
  if (!mods.length) return { type: '', mhz: 0, sticks: 0 }
  // The slowest module sets the pace; a type is only named when every module agrees.
  const types = [...new Set(mods.map(m => RAM_TYPES[Number(m[1])] || ''))]
  const speeds = mods.map(m => Number(m[2]) || Number(m[3]) || 0).filter(n => n > 0 && n < 20000)
  return { type: types.length === 1 ? types[0] : '', mhz: speeds.length ? Math.min(...speeds) : 0, sticks: Math.min(mods.length, 64) }
}

/** Memory modules of a Windows computer; empty elsewhere (Apple memory is known from the chip). */
async function ramSpec() {
  if (!isWin) return parseRam('')
  const r = await runCapture('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_PhysicalMemory | ForEach-Object { "$($_.SMBIOSMemoryType)|$($_.ConfiguredClockSpeed)|$($_.Speed)|$($_.Capacity)" }'], { timeout: 15_000 })
  return parseRam(r.code === 0 ? r.stdout : '')
}

/**
 * @returns {Promise<{os:string, arch:string, cpu:string, ramBytes:number, gpu:{kind:'apple'|'nvidia'|'other'|'none', name:string, vramBytes:number}, backend:'metal'|'vulkan'|'cpu', ram?:{type:string, mhz:number, sticks:number}}>}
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
      value = { os, arch, cpu, ramBytes, gpu: { kind: 'nvidia', name: best.name, vramBytes: best.vramBytes, ...(best.unified ? { unified: true } : {}) }, backend: 'vulkan' }
    } else {
      // vramBytes above 0 means a card of its own that the Vulkan build can use; an integrated one stays on CPU.
      const card = await otherGpu()
      const vramBytes = isCard(card) ? card.vramBytes : 0
      value = { os, arch, cpu, ramBytes, gpu: { kind: card ? 'other' : 'none', name: card?.name || '', vramBytes }, backend: isMac ? 'cpu' : 'vulkan' }
    }
    value.ram = await ramSpec()
  }
  cached = { at: Date.now(), value }
  return value
}
