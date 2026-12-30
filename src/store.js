// Small persisted state: chosen port, thinking mode, and which model should start with DSH.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { rename } from './paths.js'

export const DEFAULT_STATE = {
  port: 18080,
  thinking: false,
  /** Minutes without a request before the model is unloaded to give its memory back (it loads again on the next message). 0: never. */
  idleMinutes: 15,
  /** Conversation length fixed by the user in tokens (one of CONTEXTS in fit.js); 0 lets the plugin choose. */
  context: 0,
  /** Make the local model DSH's default model when it starts. */
  makeDefault: true,
  /** List the community "uncensored" (abliterated) builds. Off by default. */
  showUncensored: false,
  /** Random key llama-server requires, so web pages cannot use the local model. Created on first start. */
  apiKey: null,
  /** Model to bring back up when DSH starts; null when the user stopped it. */
  active: null,
  /** The folder the user's Quark client saves to; '' for the usual one. */
  quarkDir: '',
  /** The folder of the last file the user picked (pick.js): the window opens there next time. */
  pickDir: '',
  /** Downloads that have not finished, by model id ({ [id]: { autoStart, whole, via } }): picked up again when DSH starts. */
  pending: {},
  /** Refresh the model list from the web (a signed file; nothing about this computer is sent). */
  onlineCatalog: true,
  /** Speed measured on this computer, by model id. */
  bench: {},
  /** The last start that failed, by model id ({ kind, at }). */
  failures: {},
  /** The latest check-up report of each model, by model id. */
  reports: {},
  /** The last request that was longer than the conversation length ({ at, modelId, promptTokens, context }). */
  overflow: null,
  /** Share speed results anonymously: on unless false (null: the switch was never touched). */
  shareBench: null,
  /** Random number that keeps one computer from being counted twice. Made with the first result sent; forgotten when sharing goes off. */
  installId: null,
  /** Look for a newer plugin version, at most once a day (update.js). In WorkBuddy: send the daily count (wb/daily.js). */
  checkUpdates: true,
  /** The last answer about the latest version ({ at, version, notes }). */
  updateCheck: null,
  /** The last day the WorkBuddy plugin sent its count, or tried to ("2026-12-31", China time). */
  countedDay: null,
  /** Random number sent with the update check, replaced every calendar month (pingMonth, "2026-12"). */
  pingId: null,
  pingMonth: null,
  /** DSH's default model before we replaced it ({} when none was set). */
  previousDefault: null,
}

export class Store {
  constructor(file) {
    this.file = file
    this.value = null
    this.queue = Promise.resolve()
  }

  /**
   * What the file holds, null when there is none. Any other failure (held by an antivirus scan, say) is tried again for
   * a moment and then passed on: taken for "nothing saved", the next change would write over all the user has.
   */
  async text() {
    for (let i = 0; ; i++) {
      try {
        return await readFile(this.file, 'utf8')
      } catch (err) {
        if (err.code === 'ENOENT') return null
        if (i >= 10) throw new Error(`读不了插件的设置文件（${err.code}），可能被别的软件占着，过一会儿再试：${this.file}`)
        await new Promise(r => setTimeout(r, 100))
      }
    }
  }

  async read() {
    if (this.value) return this.value
    const text = await this.text()
    let saved = {}
    if (text !== null) {
      try { saved = JSON.parse(text) } catch { saved = null }
      // Damaged: begun anew, but whether the user had switched the sending off is not known any more, so it is off.
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = { checkUpdates: false, shareBench: false }
    }
    this.value ??= { ...DEFAULT_STATE, ...saved } // a change may have been saved while this was reading
    return this.value
  }

  /**
   * Writes are queued so two quick saves (port, then thinking) never overwrite each other.
   * `patch` may be a function of the current value, for changes that depend on it (adding one pending download).
   */
  update(patch) {
    const run = this.queue.then(async () => {
      const current = await this.read()
      const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) }
      await mkdir(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(next, null, 2))
      await rename(tmp, this.file)
      this.value = next
      return next
    })
    this.queue = run.catch(() => {})
    return run
  }
}
