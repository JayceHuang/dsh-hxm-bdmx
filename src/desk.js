// Everything the page can ask for, tied together: hardware + catalog fit, model files, engine, server, DSH link.
// Start, stop and delete run one at a time (this.exclusive), so a delete can never pull files out from under a
// starting server and a stop can never be undone by a start that was still registering.
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { assertRoom, DISK_MARGIN, diskSpace, importBytes, sameDisk } from './disk.js'
import { noteEvent, noteOverflow, noteStartFailure } from './events.js'
import { CONTEXTS, fitModel, hasCard, rankCatalog, vramShortage } from './fit.js'
import { availableBytes, promptCacheMiB, ramShortage } from './memory.js'
import { detectHardware, vramUsedMB } from './hardware.js'
import { Jobs, isRunningJob } from './jobs.js'
import { findIn, Library, loadFamilies, quarkOnly } from './library.js'
import { locateModel, scanExisting, searchRoots } from './existing.js'
import { dshLink } from './link.js'
import { cancelMeasure, cancelSharing, measure, noteFailure, setSharing } from './measure.js'
import { dataRoot, layout } from './paths.js'
import { clientFolder, shareNeeds, typedFolder } from './quark.js'
import { mergeCatalog, RemoteCatalog } from './remote.js'
import { installedServer, installRuntime, RUNTIME_BUILD, systemSupport } from './runtime.js'
import { ModelServer, serverArgs, vcRuntimeError } from './server.js'
import { cleanIdle } from './sleep.js'
import { Store } from './store.js'
import { checkUpdate } from './update.js'

const busyError = msg => Object.assign(new Error(msg), { status: 409 })
const badRequest = msg => Object.assign(new Error(msg), { status: 400 })
/** The settings that are switches, and what the page calls them. */
const SWITCHES = Object.entries({ thinking: '思考模式', makeDefault: '默认模型', showUncensored: '去拒答版', checkUpdates: '检查更新', onlineCatalog: '联网更新', shareBench: '埋点' })
const sleep = ms => new Promise(r => setTimeout(r, ms))

export class Desk {
  /**
   * @param {any} ctx the DSH context (unused by another host)
   * @param {{events?: boolean, link?: ReturnType<typeof dshLink>, contexts?: number[], roots?: any}} [opts]
   *   link: where the running model is registered (DSH settings by default); contexts: the context sizes to try;
   *   roots: where to look for model files other apps already downloaded
   */
  constructor(ctx, { events = false, link, contexts = CONTEXTS, roots } = {}) {
    this.ctx = ctx
    this.events = events // whether the anonymous counts (events.js) are sent: on in DSH, off for anything else
    this.link = link || dshLink(ctx)
    this.contexts = contexts
    this.roots = roots
    /** When this host half was loaded: the page compares it with its own build time to spot a stale host. */
    this.startedAt = Date.now()
    this.paths = layout(dataRoot())
    this.lib = new Library(this.paths)
    /** The catalog this plugin version ships with; lib.catalog is this plus the online list. */
    this.bundled = this.lib.catalog
    this.remote = new RemoteCatalog(join(this.paths.root, 'catalog-cache.json'))
    this.catalogKey = ''
    this.jobs = new Jobs()
    this.store = new Store(this.paths.state)
    this.server = new ModelServer(this.paths.logs, () => { this.onCrash() }, (hit) => { noteOverflow(this, hit) })
    this.lock = Promise.resolve()
  }

  exclusive(fn) {
    const run = this.lock.then(fn)
    this.lock = run.catch(() => {})
    return run
  }

  async freeBytes() {
    const disk = await diskSpace(this.paths.root)
    if (disk) this.diskTotalBytes = disk.total
    return disk && disk.free
  }

  /**
   * Bring lib.catalog up to date: bundled models, plus the online list when it is switched on, plus installed models
   * that neither lists any more. The web is asked in the background at most every few hours; the page never waits.
   */
  async syncCatalog(settings) {
    const online = settings.onlineCatalog !== false
    if (online) {
      await this.remote.load()
      if (this.remote.stale() && !this.closing) this.remote.refresh().catch(() => {})
    }
    const key = online ? (this.remote.payload?.issuedAt || 'bundled') : 'off'
    if (key === this.catalogKey) return
    // Built completely, then published in one step: nothing ever sees a half-made catalog.
    const next = mergeCatalog(this.bundled, online ? this.remote.payload?.models : [])
    const sameFiles = (a, b) => a.files.length === b.files.length && a.files.every((f, i) => f.sha256 === b.files[i].sha256)
    for (const [id, entry] of await this.lib.installedEntries()) {
      const i = next.findIndex(m => m.id === id)
      // Installed but no longer listed: kept, marked as withdrawn, so it can still be started and deleted.
      if (i < 0) next.push({ ...entry, retired: true })
      // Listed with other files than the ones on disk: the installed files stay described by their own entry.
      else if (next[i].online && !sameFiles(next[i], entry)) next[i] = { ...entry, online: true }
    }
    this.lib.catalog = next
    this.catalogKey = key
  }

  /** The catalog has to be rebuilt on the next read (something was installed or deleted, or the setting changed). */
  staleCatalog() {
    this.catalogKey = ''
  }

  /** A model from the online list may need a newer engine than this plugin installs. */
  needsUpdate(m) {
    return (m.minRuntimeBuild || 0) > RUNTIME_BUILD
  }

  /** Uncensored builds stay hidden unless turned on, except one already on disk (so it can still be stopped or deleted). */
  async visibleCatalog(settings) {
    const out = []
    for (const m of this.lib.catalog) if (!m.uncensored || settings.showUncensored || (await this.lib.installed(m))) out.push(m)
    return out
  }

  /** Models already on this computer in another app's folder. Scanned at most once a minute: the page polls state. */
  async existing(refresh = false) {
    if (refresh || !this.scan || Date.now() - this.scan.at > 60_000) this.scan = { at: Date.now(), lookup: await scanExisting(this.roots || searchRoots()) }
    return this.scan.lookup
  }

  async state({ refresh = false } = {}) {
    const hw = await detectHardware({ refresh })
    const lookup = await this.existing(refresh)
    const settings = await this.store.read()
    await this.syncCatalog(settings)
    const freeBytes = await this.freeBytes()
    const support = systemSupport()
    // What is on disk comes first: the recommendation only picks models this disk can take.
    const disk = new Map()
    for (const m of await this.visibleCatalog(settings)) {
      const installed = await this.lib.installed(m)
      const found = installed ? null : locateModel(m, lookup)
      const missingBytes = await this.lib.remainingBytes(m)
      // The same rule the download and import routes apply, so the page never offers what they would refuse.
      const needBytes = installed ? 0 : found ? await importBytes(this.paths.root, m, found) : await this.lib.roomBytes(m, await this.clientLinks(settings, settings.pending?.[m.id]?.via))
      const fitsDisk = freeBytes === null || needBytes === 0 || needBytes <= freeBytes - DISK_MARGIN
      disk.set(m.id, { m, installed, found, missingBytes, fitsDisk })
    }
    // Not offered: a model waiting for a plugin update, and one taken off the list (kept only because it is installed).
    const ranked = rankCatalog([...disk.values()].map(d => ({ ...d.m, unavailable: this.needsUpdate(d.m) || Boolean(d.m.retired) })), hw, m => disk.get(m.id).fitsDisk, settings.context, this.contexts)
    const models = []
    for (const r of ranked.rows) {
      const { installed, found, missingBytes, fitsDisk } = disk.get(r.id)
      models.push({
        id: r.id, name: r.name, family: r.family || '', grade: r.grade || '', quant: r.quant, tagline: r.tagline, tested: r.tested, uncensored: Boolean(r.uncensored), quark: r.quark || '', quarkNeeds: r.quark ? shareNeeds(this.lib.shareBytes(r), this.lib.sharedBytes(r)) : '', fit: r.fit,
        files: r.files.map(f => f.path),
        diskBytes: r.files.reduce((a, f) => a + f.size, 0),
        missingBytes,
        fitsDisk,
        freedOnDelete: await this.lib.freedOnDelete(r, Object.keys(settings.pending || {})),
        installed,
        found: found ? { label: found.label } : null,
        needsUpdate: this.needsUpdate(r), retired: Boolean(r.retired),
        bench: settings.bench?.[r.id] || null, report: settings.reports?.[r.id] || null,
      })
    }
    return {
      hardware: hw, support, models,
      quarkFolder: settings.showUncensored ? await clientFolder(settings.quarkDir) : null, // only these have shares
      settings: { ...settings, apiKey: undefined, installId: undefined, bench: undefined, failures: undefined, reports: undefined, feedback: undefined }, // the key stays on the host
      catalog: { online: settings.onlineCatalog !== false, issuedAt: settings.onlineCatalog !== false ? this.remote.payload?.issuedAt || null : null },
      links: settings.onlineCatalog !== false ? this.remote.payload?.links || [] : [],
      families: { ...loadFamilies(), ...(settings.onlineCatalog !== false ? this.remote.payload?.families : null) },
      measuring: this.benchRun?.modelId || null,
      // Uncensored builds kept off the page because the switch is off (an installed one is listed either way).
      hiddenUncensored: this.lib.catalog.filter(m => m.uncensored).length - models.filter(m => m.uncensored).length,
      // An unsupported computer gets no recommendation: nothing here can start on it.
      recommended: support.ok ? ranked.recommended : null,
      recommendedUncensored: support.ok && settings.showUncensored ? ranked.recommendedUncensored : null,
      ideal: support.ok ? ranked.ideal : null,
      runtime: { build: RUNTIME_BUILD, installed: Boolean(await installedServer(this.paths.runtime)) },
      server: this.server.status(),
      // Set when the card or the memory was crowded at start, for as long as that same server process runs.
      vramShort: this.vramShort && this.vramShort.pid === this.server.status().pid ? { ...this.vramShort, pid: undefined } : null,
      link: this.link.status(),
      jobs: this.jobs.list(),
      freeBytes,
      diskTotalBytes: this.diskTotalBytes || 0, hostStartedAt: this.startedAt,
      dataRoot: this.paths.root,
    }
  }

  installRuntime() {
    return this.jobs.start({ key: 'runtime', kind: 'runtime', label: '安装推理引擎' }, async (job, signal) => {
      await installRuntime({ runtimeRoot: this.paths.runtime, blobsDir: this.paths.blobs, signal, job })
      return '推理引擎已安装'
    })
  }

  /** Checked before any job is created: nothing starts on an unsupported computer or while DSH is closing. */
  assertSupported(m) {
    const support = systemSupport()
    if (!support.ok) throw badRequest(support.reason)
    if (this.closing) throw busyError('DSH 正在关闭')
    if (m && this.needsUpdate(m)) throw badRequest('这个模型需要新版插件才能运行，请先更新插件')
  }

  /** A withdrawn model can be used while it is installed, never fetched again. */
  assertListed(m) {
    if (m.retired) throw badRequest('这个模型已经从列表里撤下，不能再下载或导入')
  }

  /**
   * The engine is a few dozen MB and installs in seconds, so it goes first: a computer that cannot run it (no build
   * for this system, missing VC++ runtime on Windows) finds out before downloading tens of GB of model.
   */
  async prepareEngine(job, signal) {
    let exe = await installedServer(this.paths.runtime)
    if (!exe) {
      job.message = '第一次使用，先安装推理引擎（几十 MB）'
      exe = await installRuntime({ runtimeRoot: this.paths.runtime, blobsDir: this.paths.blobs, signal, job })
      job.done = 0
      job.total = 0
    }
    const vc = vcRuntimeError(dirname(exe))
    if (vc) throw vc
    return exe
  }

  /** Whether files the Quark client downloads get linked into our folder, which takes no room, instead of copied. */
  async clientLinks(settings, via) {
    return via === 'quark' && sameDisk((await clientFolder(settings.quarkDir)).dir, this.paths.root)
  }

  /**
   * autoStart: start the model as soon as the download finishes, even if the page was closed meanwhile.
   * The download is remembered until it finishes or the user cancels it, so a DSH that was closed (or crashed)
   * half way picks it up again on the next start.
   * via 'quark': the user fetches the file with the Quark client and this waits for it (quark.js). The only way for an
   * uncensored build. picked: the user had the file already (pick.js), so this is no download to count.
   */
  async downloadModel(id, { autoStart = false, via = '', picked = false } = {}) {
    const m = this.lib.model(id)
    this.assertSupported(m)
    this.assertListed(m)
    if (via !== 'quark') via = ''
    if (m.uncensored && !via) throw quarkOnly(m)
    return this.jobs.start({ key: `model:${id}`, kind: 'download', label: `${picked ? '导入' : '下载'} ${m.name}`, target: id, autoStart, via }, async (job, signal) => {
      await this.setPending(id, autoStart, via)
      try {
        // Inside the job, so a refusal stays on the page with a retry button (and a resumed download can show it too).
        const settings = await this.store.read()
        assertRoom(await this.freeBytes(), await this.lib.roomBytes(m, await this.clientLinks(settings, via)), '下载')
        await this.prepareEngine(job, signal)
        await this.lib.download(m, job, signal, { folder: via ? async () => clientFolder((await this.store.read()).quarkDir) : null })
        this.closePick(id)
        this.staleCatalog() // if the list dropped this model meanwhile, the next read keeps it as an installed one
        if (!picked) noteEvent(this, 'download', m.id)
      } catch (err) {
        // Cancelled by the user: forget it. Stopped because DSH is closing, or failed: keep it for the next start.
        if (job.userCancelled) await this.clearPending(id)
        throw err
      }
      if (autoStart) this.startAfterCurrent(id).catch(() => {})
      else await this.clearPending(id)
      return autoStart ? `${m.name} 已下载，正在启动` : `${m.name} 已下载`
    })
  }

  /** Each download has its own entry, added and removed in one queued store step, so two downloads never clash. */
  setPending(id, autoStart, via) {
    return this.store.update(cur => ({ pending: { ...cur.pending, [id]: { autoStart, whole: true, ...(via && { via }) } } })) // whole: see dropPatchLeftovers
  }

  clearPending(id) {
    return this.store.update((cur) => {
      const pending = { ...cur.pending }
      delete pending[id]
      return { pending }
    })
  }

  /**
   * Start a model once no other start is running. A start asked for while another model is still loading would be
   * handed that model's job and silently dropped. The pending entry is kept until the start is actually issued, so
   * a DSH closed in between starts the model next time.
   */
  async startAfterCurrent(id) {
    while (this.jobs.active('server') && !this.closing) await sleep(500)
    if (this.closing) return
    // The start is issued before the entry is forgotten: a start that cannot even be issued keeps its place in line.
    try { this.startModel(id) } catch { return }
    await this.clearPending(id)
  }

  /**
   * Import from a folder the user typed, or (no folder) from the files found in another app on this computer. It takes
   * over from a download that is waiting for the Quark client, once every file it needs is known to be there.
   * ready: set by pick.js, for files it has checked and put in the store.
   */
  async importModel(id, dir, { autoStart = false, ready } = {}) {
    const m = this.lib.model(id)
    this.assertSupported(m)
    this.assertListed(m)
    let locate
    let found = null
    if (ready) {
      locate = async () => null
    } else if (typeof dir === 'string' && dir.trim()) {
      locate = name => findIn(dir.trim(), name)
    } else {
      found = locateModel(m, await this.existing(true))
      if (!found) throw Object.assign(new Error('没有在电脑里找到这个模型，请填写模型文件所在的文件夹'), { status: 400 })
      locate = async name => found.files[name] || null
    }
    const before = this.jobs.active(`model:${id}`)
    const over = before?.via === 'quark'
    if (over) {
      const missing = []
      for (const f of m.files) if (!(await locate(basename(f.path))) && !this.lib.has(f)) missing.push(basename(f.path))
      // Only while it does nothing but wait. With the file here, being checked or installed, it goes on by itself.
      if (!before.waiting) return before
      if (missing.length) throw badRequest(`文件夹里没有找到 ${missing.join('、')}，还在等夸克下载`)
      autoStart ||= before.autoStart
      this.jobs.cancel(before.id) // not by the user: until the import is done the download stays on record
      while (isRunningJob(before)) await sleep(20)
    }
    return this.jobs.start({ key: `model:${id}`, kind: 'import', label: `导入 ${m.name}`, target: id, autoStart }, async (job, signal) => {
      try {
        if (found) assertRoom(await this.freeBytes(), await importBytes(this.paths.root, m, found), '复制')
        await this.prepareEngine(job, signal)
        await this.lib.import(m, locate, job, signal, ready)
      } catch (err) {
        if (over && job.userCancelled) await this.clearPending(id) // both given up
        throw err
      }
      this.closePick(id)
      this.staleCatalog()
      await this.clearPending(id)
      if (autoStart) this.startAfterCurrent(id).catch(() => {})
      return autoStart ? `${m.name} 已导入，正在启动` : `${m.name} 已导入`
    })
  }

  /** The model is installed: a window still open for picking its file (pick.js) has nothing left to ask. */
  closePick(id) {
    const pick = this.jobs.active('pick')
    if (pick?.target === id && pick.waiting) this.jobs.cancel(pick.id)
  }

  async deleteModel(id) {
    const m = this.lib.model(id)
    // One that waits for the Quark client, for hours perhaps, writes nothing meanwhile; what it needs stays (pending).
    const writing = () => this.jobs.list().some(j => isRunningJob(j) && !j.waiting && ['download', 'import', 'pick'].includes(j.kind))
    if (this.jobs.list().some(j => isRunningJob(j) && j.target === id)) throw busyError('这个模型正在下载或启动，先取消或等它完成再删除')
    if (writing()) throw busyError('有模型正在下载或导入，它们可能共用文件，等完成后再删除')
    if (this.server.status().modelId === id) await this.stopModel()
    await this.exclusive(async () => {
      // Checked again now that it is our turn: a download that started while we waited may share these files.
      if (writing()) throw busyError('有模型正在下载或导入，它们可能共用文件，等完成后再删除')
      await this.lib.remove(m, Object.keys((await this.store.read()).pending || {}))
      await this.clearPending(id) // a failed download is otherwise begun again on the next start
    })
    this.staleCatalog()
  }

  startModel(id, opts = {}) {
    const m = this.lib.model(id)
    this.assertSupported(m)
    return this.jobs.start({ key: 'server', kind: 'start', label: `启动 ${m.name}`, target: m.id }, (job, signal) => this.runStart(m, opts, job, signal).catch((err) => {
      // Every start that failed on its own is counted, whichever step it failed at; cancelled ones are not.
      if (!signal.aborted && !this.closing) noteFailure(this, m, err).catch(() => {})
      throw err
    }))
  }

  async runStart(m, opts, job, signal) {
    const exe = await this.prepareEngine(job, signal)
    return this.exclusive(async () => {
      if (signal.aborted || this.closing) throw new Error('已取消')
      if (!(await this.lib.installed(m))) throw new Error('模型还没下载完，或者已经被删除了')
      await this.lib.verify(m, { signal, onStatus: s => { job.message = s } })
      const hw = await detectHardware()
      let settings = await this.store.read()
      const fit = fitModel(m, hw, settings.context, this.contexts)
      if (!fit.context) throw new Error(fit.reason)
      if (!settings.apiKey) settings = await this.store.update({ apiKey: randomBytes(24).toString('hex') })
      const makeDefault = opts.makeDefault ?? settings.makeDefault
      const gpuLayers = hw.gpu.kind !== 'apple' && !hasCard(hw) ? 'none' : fit.level === 'slow' || fit.split ? 'auto' : 'all'
      // The port in settings is a preference: when another program holds it, the server takes the next free one.
      const args = layers => port => serverArgs({ modelPath: this.lib.fileDest(m, m.files[0]), alias: m.id, port, context: fit.context, gpuLayers: layers, thinking: settings.thinking || Boolean(m.thinks), apiKey: settings.apiKey, idleMinutes: settings.idleMinutes, cacheMiB: promptCacheMiB(fit, hw), minP: m.minP })
      // Our route stays in DSH while the model loads (after a DSH restart, or when switching models): a message sent
      // meanwhile fails on this computer instead of silently going to a cloud model.
      cancelMeasure(this) // a speed run on the model being replaced gives the server back first
      try {
        // What other programs hold (card or memory), read before ours loads and after the model being replaced is gone.
        this.vramShort = null
        await this.server.stop()
        const short = (hw.gpu.kind === 'nvidia' ? vramShortage(fit, hw, (await vramUsedMB()) * 1024 * 1024) : null) || ramShortage(fit, hw, await availableBytes())
        const start = layers => this.server.start({ exe, args: args(layers), port: settings.port, modelId: m.id, context: fit.context, bytes: m.files.reduce((n, f) => n + f.size, 0), signal, onStatus: s => { job.message = s } })
        // An AMD or Intel card whose driver cannot run the Vulkan build: the CPU still can, as it did before 0.1.2.
        let onCard = true
        const info = await start(gpuLayers).catch(async (err) => {
          if (hw.gpu.kind !== 'other' || gpuLayers === 'none' || signal.aborted || this.closing) throw err
          onCard = false
          noteStartFailure(this, m.id, err)
          await this.server.stop()
          return start('none')
        })
        if (signal.aborted) throw new Error('已取消')
        job.message = `正在接入 ${this.link.host}`
        job.linking = true
        const linked = await this.link.register({ port: info.port, modelId: m.id, name: m.name, context: fit.context }, { makeDefault, apiKey: settings.apiKey, signal })
        // Saved before anything can throw: the rollback below gives the default back from this record, and without
        // it a start cancelled right here would leave DSH with no default model at all.
        // previousDefault is null when the default already was us (restart, model switch): keep the saved one.
        if (linked.isDefault && linked.previousDefault) await this.store.update({ previousDefault: linked.previousDefault })
        if (signal.aborted || this.closing) throw new Error('已取消')
        await this.store.update({ active: { id: m.id } })
        noteEvent(this, 'start', m.id)
        if (short) this.vramShort = { ...short, pid: info.pid }
        // Measure the speed once per model. Not when crowded (card or memory) or after falling back to the CPU: far slower.
        else if (onCard) measure(this, m, info, fit).catch(() => {})
        return linked.defaultError || `${m.name} 已启动，${this.link.host} 里可以用了`
      } catch (err) {
        // Never leave a server holding memory that DSH cannot reach.
        await this.server.stop()
        await this.releaseLink()
        throw err
      }
    })
  }

  async stopModel() {
    for (const j of this.jobs.list()) if ((j.key === 'server' || j.key === 'exam') && isRunningJob(j)) this.jobs.cancel(j.id)
    cancelMeasure(this)
    await this.exclusive(async () => {
      await this.server.stop()
      await this.releaseLink()
      await this.store.update({ active: null })
    })
  }

  /** The server died on its own: take it out of DSH and do not bring it back on the next start. */
  onCrash() {
    this.exclusive(async () => {
      // Queued behind a start that was already under way: that model is up now and the link is its own, not ours.
      if (this.server.running) return
      await this.releaseLink()
      await this.store.update({ active: null })
    }).catch(() => {})
  }

  /** Take our route out of DSH and give the default model back. */
  async releaseLink() {
    const settings = await this.store.read()
    try {
      if (await this.link.unregister(settings.previousDefault)) await this.store.update({ previousDefault: null })
    } catch (err) {
      this.ctx?.logger?.('local-model')?.warn?.(`unregister failed: ${err.message}`)
    }
  }

  async updateSettings(patch) {
    const next = {}
    // Yes or no and nothing else: the text "false" would be read as a yes. All of them before anything is changed.
    for (const [key, name] of SWITCHES) if (patch[key] !== undefined && typeof patch[key] !== 'boolean') throw badRequest(`「${name}」只能是开或关（true 或 false）`)
    if (patch.port !== undefined) {
      const port = Number(patch.port)
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Object.assign(new Error('端口要在 1024 到 65535 之间'), { status: 400 })
      next.port = port
    }
    if (patch.thinking !== undefined) next.thinking = patch.thinking
    if (patch.idleMinutes !== undefined && (next.idleMinutes = cleanIdle(patch.idleMinutes)) === null) throw badRequest('空闲休息的时间不在可选范围里')
    if (patch.context !== undefined && ![0, ...CONTEXTS].includes(next.context = patch.context)) throw badRequest('对话长度不在可选范围里')
    if (patch.makeDefault !== undefined) next.makeDefault = patch.makeDefault
    if (patch.showUncensored !== undefined) next.showUncensored = patch.showUncensored
    if (patch.quarkDir !== undefined) next.quarkDir = await typedFolder(patch.quarkDir)
    if (patch.checkUpdates !== undefined) next.checkUpdates = patch.checkUpdates
    if (patch.onlineCatalog !== undefined) { next.onlineCatalog = patch.onlineCatalog; this.staleCatalog() }
    if (patch.shareBench !== undefined) await setSharing(this, patch.shareBench)
    return this.store.update(next)
  }

  /** On DSH start: bring the last model back, or clean up a stale link if that is no longer possible. */
  async resume() {
    const { active, pending } = await this.store.read()
    await this.syncCatalog(await this.store.read())
    // Once a day at most; never holds up bringing the model back.
    checkUpdate(this).catch(() => {})
    const m = active && this.lib.catalog.find(x => x.id === active.id)
    try {
      if (!active) await this.releaseLink()
      else if (!m || !(await this.lib.installed(m))) await this.stopModel()
      else this.startModel(m.id)
    } finally {
      await this.resumeDownload(pending)
    }
  }

  /** Downloads cut short by closing DSH continue from their partial files. */
  async resumeDownload(pending) {
    await this.lib.dropPatchLeftovers(pending || {})
    for (const [id, entry] of Object.entries(pending || {})) {
      const autoStart = entry?.autoStart === true
      const m = this.lib.catalog.find(x => x.id === id)
      if (!m) await this.clearPending(id)
      // Downloaded, but DSH closed before the promised start: do that now.
      else if (await this.lib.installed(m)) await (autoStart ? this.startAfterCurrent(id) : this.clearPending(id))
      // An uncensored build that an older version was fetching from overseas: from now on this waits for Quark instead.
      else await this.downloadModel(id, { autoStart, via: m.uncensored ? 'quark' : entry?.via }).catch(() => {})
    }
  }

  /** DSH is closing or the plugin is being removed: free the memory and hand DSH its default model back. */
  async shutdown() {
    this.closing = true
    cancelMeasure(this)
    cancelSharing(this)
    this.jobs.stopAll()
    // Settings first, while they still accept writes. DSH refuses them here when it unloads the plugin while it goes on
    // running (handBackLater in host.js does it afterwards) and when it exits itself ("inactive context"): then the
    // default keeps pointing at us and resume() takes it over on the next start.
    await Promise.race([this.releaseLink(), new Promise(r => setTimeout(r, 2000))])
    await this.server.stop()
    // Queue behind a start that may be mid-registration, so our release runs after its rollback.
    const release = this.exclusive(async () => { await this.server.stop(); await this.releaseLink() })
    await Promise.race([release, new Promise(r => setTimeout(r, 3000))])
  }
}
