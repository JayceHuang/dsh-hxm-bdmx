// Is there enough free memory right now to start this model?
// fit.js decides from the memory the computer has; this looks at what other programs hold at this moment.
import { execFile } from 'node:child_process'
import { freemem, totalmem } from 'node:os'
import { budgets, fitModel, hasCard, systemReserve } from './fit.js'
import { detectHardware } from './hardware.js'
import { GiB, runCapture } from './paths.js'

/**
 * A shortfall below this says nothing: the weights are a mapped file and idle programs are paged out to make room.
 * Measured 2026-12-17 on Windows with 8 GB of memory, Qwen3.5 4B on the CPU at 32K (planned 4.5 GB):
 *   3.1 to 4.3 GB available (1.4 GB short at worst): 8.5 tokens per second, the same as with more;
 *   2.35 GB available, another program working in 2 GB (2.2 GB short): 5.9, and reading the prompt 10 times slower;
 *   0.96 GB available, another program working in 4 GB (3.5 GB short): 0.2, unusable.
 */
const MEM_SLACK = 2 * GiB

const sysctl = name => new Promise(resolve => execFile('sysctl', ['-n', name], { timeout: 3000 }, (err, out) => resolve(err ? '' : String(out).trim())))

/**
 * Memory the system can hand to a new program now, or null when it cannot be read.
 * Windows and Linux: what the OS calls available (free plus cache it gives back on demand), which is what
 * os.freemem() returns there. macOS: os.freemem() counts only the pages nothing uses, 6.5 of 64 GB on a Mac that then
 * loaded a 28 GB model without trouble, so we take the kernel's own figure (kern.memorystatus_level, percent of
 * memory it can still give out; it fell by 26 points of 32 GB when a 7.5 GB model loaded, M6 Mini, 2026-12-17).
 */
export async function availableBytes({ platform = process.platform, read = sysctl } = {}) {
  if (platform !== 'darwin') return freemem()
  const level = Number(await read('kern.memorystatus_level'))
  return level > 0 && level <= 100 ? (totalmem() * level) / 100 : null
}

/**
 * The part of the model that lives in system memory: all of it without a card or where the graphics side shares
 * system memory (Apple, DGX Spark), only the overflow on a card with memory of its own.
 */
export function ramNeed(fit, hw) {
  if (!fit || fit.level === 'no') return 0
  const shared = hw?.gpu?.kind === 'apple' || hw?.gpu?.unified || !hasCard(hw)
  return shared ? fit.needBytes : Math.max(0, fit.needBytes - budgets(hw).fast)
}

/** llama-server's own ceiling for the prompt cache in memory (its --cache-ram default, MiB). */
const PROMPT_CACHE_MAX_MIB = 8192
/**
 * Kept even on the tightest machine, which reads prompts slowest. Measured 2026-12-19, Qwen3.5 2B, an 8K-token
 * conversation, another request in between (as DSH's title or summary), then the conversation again: with no cache
 * all 8193 tokens were read again (1.7 s here, minutes on a slow CPU); with 512 MiB only 517 (0.14 s). It stays well
 * inside MEM_SLACK, the shortfall measured to cost no speed.
 */
const PROMPT_CACHE_MIN_MIB = 512

/**
 * How much system memory llama-server may fill with earlier conversations, in MiB (--cache-ram). It keeps each prompt
 * it set aside there so that coming back to a conversation (after DSH asked for a title or a summary in between) does
 * not read it all again. Left at its default it grows up to 8 GiB that our memory plan never counted: measured
 * 2026-12-19, Qwen3.5 2B on a Mac, six different 10.5K-token conversations took the server from 1.9 to 2.8 GB, 182 MB
 * each, and with the cache off it stayed at 1.9 GB. So it gets what is left of the memory the model may use.
 */
export function promptCacheMiB(fit, hw) {
  const ram = hw?.ramBytes || 0
  if (!fit || fit.level === 'no' || !ram) return 0
  const shared = hw?.gpu?.kind === 'apple' || hw?.gpu?.unified || !hasCard(hw)
  const room = (shared ? ram - systemReserve(ram) : budgets(hw).spill) - ramNeed(fit, hw)
  return Math.max(PROMPT_CACHE_MIN_MIB, Math.min(PROMPT_CACHE_MAX_MIB, Math.floor(room / (1024 * 1024))))
}

/**
 * How far the memory available now falls short of what the model will take, or null when it is enough.
 * @param {number|null} availBytes from availableBytes(), plus what a model we are about to replace gives back
 */
export function ramShortage(fit, hw, availBytes) {
  const planned = ramNeed(fit, hw)
  if (!(planned > 0) || !(availBytes > 0)) return null
  const short = planned - availBytes
  if (!(short > MEM_SLACK)) return null
  const total = hw.ramBytes || 0
  return { kind: 'ram', usedBytes: Math.round(Math.max(0, total - availBytes)), freeBytes: Math.round(availBytes), plannedBytes: Math.round(planned), shortBytes: Math.round(short) }
}

const COMMIT_PS = 'Get-CimInstance Win32_PerfRawData_PerfOS_Memory | ForEach-Object { "$($_.CommitLimit)|$($_.CommittedBytes)" }'

/**
 * Windows only: how much more memory the system can still promise to programs (memory plus page file, minus what it
 * has promised already), or null when it cannot be read. A program asking for more is refused and exits without a
 * word, even while memory itself is free: a page file switched off or fixed small is the usual cause.
 * Read 2026-12-18 on Windows 11 with 8 GB of memory: "95476940800|13606309888".
 */
export async function commitFreeBytes({ platform = process.platform, run = runCapture } = {}) {
  if (platform !== 'win32') return null
  const r = await run('powershell', ['-NoProfile', '-Command', COMMIT_PS], { timeout: 15_000 })
  const m = /^(\d+)\|(\d+)\s*$/m.exec(r.code === 0 ? r.stdout : '')
  return m && Number(m[1]) > 0 ? Math.max(0, Number(m[1]) - Number(m[2])) : null
}

/**
 * The part of the model that is charged against that promise: what the engine allocates in system memory. Without
 * a card the weights are a mapped file, which is not charged, so only the rest counts; on a card too small for the
 * model the overflow is read into memory (--load-mode none in server.js) and counts whole. What Windows charges for
 * a card's own memory has not been measured and counts as nothing here.
 */
export function commitNeed(model, fit, hw) {
  if (!fit || fit.level === 'no') return 0
  return hasCard(hw) ? ramNeed(fit, hw) : Math.max(0, fit.needBytes - (model?.residentBytes || 0))
}

/** How far the promise falls short of what the model will ask for, or null when it is enough or unknown. */
export function commitShortage(model, fit, hw, freeBytes) {
  const planned = commitNeed(model, fit, hw)
  if (!(planned > 0) || !(freeBytes >= 0) || freeBytes === null || planned <= freeBytes) return null
  return { kind: 'commit', usedBytes: 0, freeBytes: Math.round(freeBytes), plannedBytes: Math.round(planned), shortBytes: Math.round(planned - freeBytes) }
}

/**
 * The check behind the start button: what the page should ask before starting model `id`, or null to go ahead.
 * The model already running gives its memory back when it is replaced, so that counts as available. Any failure to
 * read is "go ahead": this only ever warns. Memory in use is looked at first, then (Windows) what can still be promised.
 */
export async function startShortage(desk, id, { detect = detectHardware, avail = availableBytes, commit = commitFreeBytes } = {}) {
  try {
    // A start that will be refused anyway (unsupported computer, DSH closing) shows its own reason, not this question.
    const model = desk.lib.model(id)
    desk.assertSupported(model)
    const hw = await detect()
    const wanted = (await desk.store.read()).context
    const fit = fitModel(model, hw, wanted, desk.contexts)
    const running = desk.server.status()
    const old = running.running && running.rest !== 'resting' ? desk.lib.model(running.modelId) : null
    const oldFit = old && fitModel(old, hw, running.context)
    const free = await avail()
    const ram = free === null ? null : ramShortage(fit, hw, free + (old ? ramNeed(oldFit, hw) : 0))
    if (ram) return ram
    const promised = await commit()
    return promised === null ? null : commitShortage(model, fit, hw, promised + (old ? commitNeed(old, oldFit, hw) : 0))
  } catch {
    return null
  }
}
