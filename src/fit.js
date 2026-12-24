// Decide which catalog models this computer can run and how well.
// The memory model follows the approach of ODS model selection (Osmantic ODS, Apache-2.0): weights that must be
// resident + KV cache for the chosen context + recurrent state + a compute overhead, compared with a memory budget.
import { GiB } from './paths.js'

/**
 * Contexts we try, largest first. DSH itself sends 16-19K tokens of instructions and tools on the first turn (measured 2026-12-17 on 0.3.0-rc.3), so 16K
 * left a beginner room for barely one pasted document before replies were cut off: 32K is the floor.
 */
export const CONTEXTS = [131072, 65536, 32768]
/**
 * 131072 is only for a computer with room to spare: it must fit in this share of the memory the model may use.
 * It doubles what a conversation keeps word for word before DSH shortens it (98K instead of 49K, see statedWindow in
 * link.js), but the memory is taken from everything else on the computer, and 65536 already works without errors.
 * Measured 2026-12-17, M5 Pro 64 GB, Qwen4 35B, resident size of llama-server in GiB: 26.6 at 65536 (53K in use),
 * 28.2 and 29.9 in two runs at 131072 (106K and 58K in use). estimateBytes says 26.3 and 27.8.
 */
const ROOMY_SHARE = 0.6
const LEVEL_ORDER = { smooth: 3, ok: 2, slow: 1, no: 0 }
export const LEVEL_LABEL = { smooth: '流畅', ok: '能跑', slow: '能跑但慢', no: '跑不动' }

/** Bytes a model needs in memory at a given context. */
export function estimateBytes(model, context) {
  const resident = model.residentBytes
  const kv = model.kvBytesPerToken * context
  const overhead = 0.8 * GiB + 0.04 * resident
  return resident + kv + (model.fixedStateBytes || 0) + overhead
}

/** A graphics card with memory of its own that we know the size of: NVIDIA, or an AMD/Intel card (kind 'other'). */
export const hasCard = hw => hw?.gpu?.kind === 'nvidia' || (hw?.gpu?.kind === 'other' && hw.gpu.vramBytes > 0)

/**
 * Memory the model may use on this machine.
 * Apple Silicon: macOS lets the GPU wire about 2/3 of memory (3/4 above 36 GB), and the rest of the system still
 * needs room (DSH, a browser, the OS), so we take the smaller of that limit and total minus a system reserve.
 */
export function budgets(hw) {
  const ram = hw.ramBytes
  const reserve = systemReserve(ram)
  if (hw.gpu.kind === 'apple') {
    const gpuLimit = ram * (ram > 36 * GiB ? 0.75 : 0.67)
    return { kind: 'apple', fast: Math.min(gpuLimit, ram - reserve), spill: 0 }
  }
  if (hw.gpu.kind === 'nvidia' && hw.gpu.unified) {
    // DGX Spark and other GB10 machines: the graphics side uses system memory. NVIDIA lists about 119 of 128 GB for it.
    return { kind: 'unified', fast: Math.min(ram * 0.93, ram - reserve), spill: 0 }
  }
  if (hasCard(hw)) {
    return { kind: hw.gpu.kind === 'nvidia' ? 'nvidia' : 'card', fast: Math.max(0, hw.gpu.vramBytes - 0.8 * GiB), spill: Math.max(0, ram - reserve - 2 * GiB) * 0.8 }
  }
  return { kind: 'cpu', fast: 0, spill: Math.max(0, ram - reserve) }
}

/** Memory kept back for everything else: a quarter of RAM, between 3 and 6 GB. */
export function systemReserve(ram) {
  return Math.min(6 * GiB, Math.max(3 * GiB, ram * 0.25))
}

/**
 * How far past the card's memory a sparse model (catalog `sparse`: a mixture of experts that touches a fraction of its
 * weights per token) may reach and still count as "能跑". Measured on an RTX 5070 Ti 16 GB, 2026-12-11: Qwen4 35B-A3B
 * IQ2_M is planned 1.8 GB over the card and wrote 67 tokens per second. Nothing larger has been measured, and no
 * dense model has, so both keep "能跑但慢".
 */
const SPARSE_SPILL = 1.85 * GiB

/** Classify one requirement against the budgets. */
export function level(needBytes, b, sparse = false) {
  if (b.fast > 0) {
    if (needBytes <= b.fast * 0.85) return 'smooth'
    if (needBytes <= b.fast) return 'ok'
    if (sparse && b.kind === 'nvidia' && needBytes <= Math.min(b.fast + SPARSE_SPILL, b.fast + b.spill)) return 'ok'
  }
  // A card: llama.cpp fits what it can on it and keeps the rest in system memory. CPU only: all in memory.
  if (needBytes <= b.fast + b.spill) return 'slow'
  return 'no'
}

const gb = bytes => Math.round((bytes / GiB) * 10) / 10

/**
 * Fit one model: the largest context that keeps the best level reachable at the smallest context we try.
 * `allowed` is the host's list of contexts, largest first (WorkBuddy sends far more on its first turn than DSH).
 */
export function fitModel(model, hw, wanted = 0, allowed = CONTEXTS) {
  const b = budgets(hw)
  const max = model.contextMax || 131072
  const usable = allowed.filter(c => c <= max)
  // A model whose longest conversation is shorter than the host needs: not runnable here at all.
  if (!usable.length) {
    const reason = `这个模型最多只能记住 ${Math.round(max / 1024)}K，这里至少要 ${Math.round(allowed[allowed.length - 1] / 1024)}K`
    return { level: 'no', label: LEVEL_LABEL.no, context: 0, split: false, needBytes: 0, budgetBytes: 0, reason }
  }
  // `wanted`: the conversation length the user fixed in settings. It is taken as is, so the level may come out lower.
  const contexts = usable.includes(wanted) ? [wanted] : usable.filter(c => c <= 65536 || estimateBytes(model, c) <= b.fast * ROOMY_SHARE)
  const floor = contexts[contexts.length - 1]
  const sparse = Boolean(model.sparse)
  const best = level(estimateBytes(model, floor), b, sparse)
  // The largest context at that level, but never one that spills when the smallest fits on the card whole.
  const whole = estimateBytes(model, floor) <= b.fast
  const context = contexts.find(c => level(estimateBytes(model, c), b, sparse) === best && (!whole || estimateBytes(model, c) <= b.fast)) ?? floor
  const need = estimateBytes(model, context)
  // split: part of the model lives in system memory (a card only). llama.cpp must then place the layers itself.
  const split = b.fast > 0 && b.spill > 0 && best !== 'no' && need > b.fast
  const available = b.fast + (split ? b.spill : 0)
  const reason = best === 'no'
    ? `${contexts.length === 1 && contexts[0] === wanted ? `对话长度固定成 ${wanted / 1024}K 时需要约` : '至少需要约'} ${gb(estimateBytes(model, floor))}G，这台电脑最多能给模型约 ${gb(b.fast + b.spill)}G`
    : `需要约 ${gb(need)}G，这台电脑能给模型约 ${gb(available)}G`
  // budgetBytes: the memory this model is measured against (GPU memory, plus system memory when it has to spill).
  return { level: best, label: LEVEL_LABEL[best], context, split, needBytes: Math.round(need), budgetBytes: Math.round(b.fast + (split || best === 'slow' || best === 'no' ? b.spill : 0)), reason }
}

/**
 * A shortfall below this says nothing. A desktop with a browser playing video holds 1.5 to 2.5 GB, and where between
 * that and the measured 8 GB the speed starts to fall has not been measured.
 */
const VRAM_SLACK = 2 * GiB

/**
 * NVIDIA only: how much of the card this model was planned to use that other programs hold right now.
 * Measured on an RTX 5070 Ti, 2026-12-11: with 8 GB held by another program, Qwen4 35B-A3B IQ2_M still started but
 * wrote 6 tokens per second instead of 67. Null when there is enough room, or nothing to compare.
 * @param {{needBytes:number}} fit
 * @param {any} hw
 * @param {number} usedBytes memory in use on the card before the model loads
 */
export function vramShortage(fit, hw, usedBytes) {
  if (hw?.gpu?.kind !== 'nvidia' || !(usedBytes > 0)) return null
  const b = budgets(hw)
  const planned = Math.min(fit.needBytes, b.fast)
  const free = Math.max(0, hw.gpu.vramBytes - usedBytes)
  const short = planned - free
  if (!(short > VRAM_SLACK)) return null
  return { usedBytes: Math.round(usedBytes), freeBytes: Math.round(free), plannedBytes: Math.round(planned), shortBytes: Math.round(short) }
}

/**
 * Fit every model and pick one recommendation: the highest-ranked model at the best level available.
 * `fitsDisk(model)` says whether the model can be put on this disk (already there, or enough free space to download
 * it). `ideal` is the pick when disk space is ignored, so the page can say what a fuller disk is keeping away.
 * @param {any[]} models
 * @param {any} hw
 * @param {(m:any) => boolean} [fitsDisk]
 * @param {number} [wanted] conversation length fixed in settings, 0 for automatic
 * @param {number[]} [contexts]
 */
export function rankCatalog(models, hw, fitsDisk = () => true, wanted = 0, contexts = CONTEXTS) {
  const rows = models.map(m => ({ ...m, fit: fitModel(m, hw, wanted, contexts) }))
  // The recommendation is an official build. The community "uncensored" builds get a pick of their own, made the
  // same way among themselves; whether it is shown is up to the caller (only once the user has turned them on).
  // When nothing fits in fast memory, every candidate runs on CPU or spills, and the first reply already takes a
  // minute on the smallest model: recommend the lightest instead of the best.
  // A chatOnly model (catalog: measured to get DSH's own work wrong, Qwen3.5 2B on 2026-12-13; MiniCPM5 2B more
  // often than Qwen3.5 4B, 2026-12-24) is picked only when nothing else can run: a model that runs tightly but can do
  // the work beats one that runs well and cannot.
  const pickAmong = (usable, uncensored, chatOnly) => {
    for (const lv of ['smooth', 'ok', 'slow']) {
      const pool = rows.filter(r => r.fit.level === lv && Boolean(r.uncensored) === uncensored && Boolean(r.chatOnly) === chatOnly && !r.unavailable && usable(r))
      if (!pool.length) continue
      return lv === 'slow'
        ? pool.reduce((a, c) => (c.fit.needBytes < a.fit.needBytes ? c : a)).id
        : pool.reduce((a, c) => (c.rank > a.rank ? c : a)).id
    }
    return null
  }
  const pick = (usable, uncensored = false) => pickAmong(usable, uncensored, false) ?? pickAmong(usable, uncensored, true)
  const ideal = pick(() => true)
  const recommended = pick(fitsDisk)
  const recommendedUncensored = pick(fitsDisk, true)
  rows.sort((a, c) => (LEVEL_ORDER[c.fit.level] - LEVEL_ORDER[a.fit.level]) || (c.rank - a.rank))
  return { rows, recommended, ideal, recommendedUncensored }
}
