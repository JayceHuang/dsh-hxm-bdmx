// Register the running local model in WorkBuddy: an entry in ~/.workbuddy/models.json, the file behind
// "设置 → 模型 → 自定义模型". WorkBuddy reads it again when it changes, no restart needed (measured 2026-12-10, 5.12.3).
// Fields as WorkBuddy's own custom-model form writes them (seen in models.json, 5.13.2).
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Where our entries point. */
const LOCAL = 'http://127.0.0.1:'
/** Room kept for the answer: WorkBuddy sends at most maxInputTokens, and the server holds input plus output. */
export const MAX_OUTPUT = 8192

export function modelsFile(env = process.env) {
  return join(env.WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy'), 'models.json')
}

async function readList(file) {
  let text
  try { text = await readFile(file, 'utf8') } catch (err) { if (err.code === 'ENOENT') return []; throw err }
  if (!text.trim()) return []
  const list = JSON.parse(text) // a damaged file is not overwritten: the user's other models are in it
  if (!Array.isArray(list)) throw new Error('WorkBuddy 的 models.json 格式不认识，没有改动它')
  return list
}

/**
 * Read, change, write back through a temporary file, so WorkBuddy never reads half a file. The file holds every
 * model's API key: the new one keeps the old one's permissions (owner-only for a new file).
 * WorkBuddy takes no lock on it, so a model the user saves in the few milliseconds between our read and write would
 * be lost; nothing on our side can rule that out.
 */
async function edit(file, change) {
  const list = await readList(file)
  const next = change(list)
  if (next === list) return
  await mkdir(dirname(file), { recursive: true })
  const mode = ((await stat(file).catch(() => null))?.mode ?? 0o600) & 0o777
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode })
  await chmod(tmp, mode) // writeFile's mode is reduced by the umask
  await rename(tmp, file)
}

async function readRecord(file) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return null }
}

/** Only the entry we wrote ourselves is ours: the same id and the same address, as remembered in the record file. */
const same = rec => e => Boolean(rec) && e && typeof e === 'object' && e.id === rec.id && e.url === rec.url

/** The entry WorkBuddy gets for a running model. */
export function entryFor({ port, modelId, name, context }, apiKey) {
  return {
    id: modelId,
    name: `本地模型 · ${name}`,
    vendor: 'Custom',
    url: `${LOCAL}${port}/v1/chat/completions`,
    apiKey: apiKey || 'local',
    supportsToolCall: true,
    supportsImages: false,
    supportsReasoning: false,
    useCustomProtocol: false,
    maxInputTokens: context - MAX_OUTPUT,
    maxOutputTokens: MAX_OUTPUT,
  }
}

/**
 * The link object Desk uses (see dshLink in src/link.js).
 * @param {string} recordFile where we remember the entry we wrote, so it is replaced or removed and nothing else is
 */
export function workbuddyLink(recordFile, file = modelsFile()) {
  let last = { registered: false }
  return {
    host: 'WorkBuddy',
    file,
    status: () => last,
    async register(info, { apiKey } = {}) {
      const entry = entryFor(info, apiKey)
      const prev = await readRecord(recordFile)
      // Remembered before the write: if we die in between, the next start still knows which entry is ours.
      await writeFile(recordFile, JSON.stringify({ id: entry.id, url: entry.url, prev: prev ? { id: prev.id, url: prev.url } : null }))
      await edit(file, list => [...list.filter(e => !same(prev)(e) && !same(entry)(e)), entry])
      last = { available: true, registered: true, modelId: entry.id, name: entry.name, baseURL: entry.url }
      return { registered: true, isDefault: false }
    },
    async unregister() {
      const rec = await readRecord(recordFile)
      await edit(file, (list) => {
        const kept = list.filter(e => !same(rec)(e) && !same(rec?.prev)(e))
        return kept.length === list.length ? list : kept
      })
      await rm(recordFile, { force: true })
      last = { available: true, registered: false }
      return false
    },
    /** What the file says now (the user may have removed our entry by hand). */
    async read() {
      const rec = await readRecord(recordFile)
      const entry = (await readList(file)).find(same(rec))
      last = entry ? { available: true, registered: true, modelId: entry.id, name: entry.name, baseURL: entry.url } : { available: true, registered: false }
      return last
    },
  }
}
