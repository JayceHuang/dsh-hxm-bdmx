// Run one llama-server at a time on 127.0.0.1. It belongs to the DSH process: closing DSH frees the memory.
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { setPriority } from 'node:os'
import { dirname, join } from 'node:path'
import { rename, runCapture } from './paths.js'
import { idleArgs, restIn } from './sleep.js'

/**
 * How long a model may take to load before we give up: 10 minutes, and longer for files so large that a slow disk
 * (a USB drive or an old hard disk, taken as 30 MB a second; not measured) cannot have read them by then. An hour at most.
 */
export function loadTimeoutMs(bytes = 0) {
  return Math.min(60 * 60_000, Math.max(10 * 60_000, (bytes / (30 * 1024 ** 2)) * 1000))
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// Servers still running when the DSH process exits (Ctrl+C, SIGTERM) are killed here even if the plugin never got to
// dispose. A closed terminal window or a force-killed DSH skips this; reapOrphan() cleans that up on the next start.
const live = new Set()
process.once('exit', () => { for (const c of live) { try { c.kill() } catch {} } })

function alive(pid) {
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

async function isLlamaServer(pid) {
  const r = process.platform === 'win32'
    ? await runCapture('tasklist', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'])
    : await runCapture('ps', ['-p', String(pid), '-o', 'comm='])
  return r.code === 0 && /llama-server/i.test(r.stdout)
}

/** Windows builds of llama.cpp need the Microsoft Visual C++ runtime, which a fresh Windows may not have. */
export function missingVcRuntime(exeDir, sysRoot = process.env.SystemRoot || 'C:\\Windows') {
  const dlls = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']
  return dlls.filter(d => !existsSync(join(sysRoot, 'System32', d)) && !existsSync(join(exeDir, d)))
}

/** Whether something already listens on 127.0.0.1:port. */
export function portBusy(port) {
  return new Promise((resolve) => {
    const s = createServer()
    s.once('error', () => resolve(true))
    s.once('listening', () => s.close(() => resolve(false)))
    s.listen(port, '127.0.0.1')
  })
}

/** The preferred port, or the next free one after it (another app, or a second DSH, may already use it). 0 when none. */
export async function freePort(preferred, tries = 100) {
  for (let p = preferred; p < preferred + tries && p <= 65535; p++) if (!(await portBusy(p))) return p
  return 0
}

/** Windows only: an error a beginner can act on when the VC++ runtime is missing, else null. */
export function vcRuntimeError(exeDir) {
  if (process.platform !== 'win32') return null
  const missing = missingVcRuntime(exeDir)
  if (!missing.length) return null
  return new Error(`这台电脑缺少微软 VC++ 运行库（${missing.join('、')}），推理引擎启动不了。请下载安装 ${VC_REDIST} ，装完再点一次。`)
}

/** Health of a llama-server: 'ok', 'loading' (503 while the model loads) or 'down'. */
export async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) })
    if (res.ok) return 'ok'
    return res.status === 503 ? 'loading' : 'down'
  } catch {
    return 'down'
  }
}

/**
 * Command-line arguments for llama-server.
 * gpuLayers: 'all' offloads every layer (model fits in GPU memory), 'auto' lets llama.cpp split between GPU and RAM,
 * 'none' runs on the CPU.
 * minP: for a model whose maker advises another value than the engine's 0.05 (the rest is in the model file).
 */
export function serverArgs({ modelPath, alias, port, context, gpuLayers, thinking, apiKey, idleMinutes, cacheMiB, minP }) {
  const args = [
    '--host', '127.0.0.1', '--port', String(port),
    // llama-server answers any web page (CORS *): a key keeps pages in the browser from using the model.
    ...(apiKey ? ['--api-key', apiKey] : []),
    '-m', modelPath, '--alias', alias,
    '-c', String(context), '--parallel', '1', '--jinja', '--flash-attn', 'on', '--metrics',
  ]
  if (gpuLayers === 'all') args.push('-ngl', '999')
  // Split between GPU and RAM: read the weights into memory instead of mapping the file. On a 5070 Ti with Qwen4 Q3
  // this doubled prompt speed (680 -> 1520 tok/s) and left 11 GB more RAM free; generation speed did not change.
  if (gpuLayers === 'auto') args.push('--load-mode', 'none')
  if (gpuLayers === 'none') args.push('-ngl', '0')
  // b12973 warns that enable_thinking through --chat-template-kwargs is deprecated; --reasoning is its replacement.
  if (!thinking) args.push('--reasoning', 'off')
  if (Number.isFinite(minP)) args.push('--min-p', String(minP))
  args.push(...idleArgs(idleMinutes))
  // Memory for earlier conversations (memory.js promptCacheMiB); unset keeps llama-server's 8 GiB default.
  if (Number.isInteger(cacheMiB) && cacheMiB >= 0) args.push('--cache-ram', String(cacheMiB))
  return args
}

/**
 * A request longer than the conversation length, as llama-server logs it:
 * "send_error: task id = 7, error: request (99023 tokens) exceeds the available context size (65536 tokens), ...".
 */
export function overflowIn(line) {
  const m = /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/.exec(line)
  return m ? { promptTokens: Number(m[1]), context: Number(m[2]) } : null
}

export class ModelServer {
  /**
   * @param {string} logDir
   * @param {() => void} [onCrash] called when a ready server exits on its own (crash, killed from outside)
   * @param {(hit:{modelId:string, promptTokens:number, context:number}) => void} [onOverflow] a request was refused for being longer than the context
   */
  constructor(logDir, onCrash, onOverflow) {
    this.logDir = logDir
    this.onCrash = onCrash
    this.onOverflow = onOverflow
    this.child = null
    this.info = null
    this.lastError = ''
    this.pidFile = join(logDir, 'server.json')
  }

  /** A llama-server we started before DSH died without stopping it (closed terminal, force quit): stop it now. */
  async reapOrphan() {
    let rec
    try { rec = JSON.parse(await readFile(this.pidFile, 'utf8')) } catch { return }
    const pid = Number(rec?.pid)
    // Two DSH windows can share one data folder (desktop app and `dsh web`): the other one's server is not an orphan.
    const host = Number(rec?.host)
    if (host > 0 && host !== process.pid && alive(host)) return
    if (pid > 0 && pid !== this.child?.pid && alive(pid) && (await isLlamaServer(pid))) {
      try { process.kill(pid) } catch {}
      for (let i = 0; i < 16 && alive(pid); i++) await sleep(500)
      if (alive(pid)) { try { process.kill(pid, 'SIGKILL') } catch {} }
    }
    await rm(this.pidFile, { force: true })
  }

  async recordPid(pid) {
    const tmp = `${this.pidFile}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify({ pid, host: process.pid }))
    await rename(tmp, this.pidFile)
  }

  /** Remove the record of our own server only: another DSH sharing the folder may have written its own since. */
  async forgetPid(pid) {
    try { if (Number(JSON.parse(await readFile(this.pidFile, 'utf8'))?.pid) !== pid) return } catch { return }
    await rm(this.pidFile, { force: true })
  }

  get running() {
    return Boolean(this.child && this.child.exitCode === null)
  }

  /**
   * Start llama-server and wait until it answers /health.
   * `port` is the preferred port: when it is taken, the next free one is used and reported in the returned info.
   * `args` may be a function of the port actually used.
   * `bytes` is the size of the model files: larger ones are given longer to load.
   * @param {{exe:string, args:string[]|((port:number)=>string[]), port:number, modelId:string, context:number, bytes?:number, signal?:AbortSignal, onStatus?:(s:string)=>void}} o
   */
  async start(o) {
    await this.stop()
    await this.reapOrphan()
    const vc = vcRuntimeError(dirname(o.exe))
    if (vc) throw vc
    const port = await freePort(o.port)
    if (!port) throw new Error(`端口 ${o.port} 和它后面的 100 个端口都被占用了，请在设置里换一个端口`)
    const args = typeof o.args === 'function' ? o.args(port) : o.args
    const logFile = join(this.logDir, 'server.log')
    await mkdir(dirname(logFile), { recursive: true })
    const log = createWriteStream(logFile, { flags: 'w' })
    log.on('error', () => {}) // a full disk or read-only log folder must not take DSH down
    const child = spawn(o.exe, args, { cwd: dirname(o.exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    // Windows hands a child its parent's priority. DSH started from Task Scheduler runs "below normal", and llama-server
    // at that priority read prompts 3.4x slower on a 5070 Ti (291 vs 986 tok/s), so ask for normal priority.
    if (process.platform === 'win32' && child.pid) { try { setPriority(child.pid, 0) } catch {} }
    if (child.pid) { live.add(child); this.recordPid(child.pid).catch(() => {}) }
    let tail = ''
    let spawnError = null
    // One reader per stream, each with its own unfinished line: a chunk can end in the middle of one.
    const keep = () => {
      let partial = ''
      return (d) => {
        log.write(d)
        tail = (tail + d).slice(-4000)
        const lines = (partial + d).split('\n')
        partial = lines.pop().slice(-2000)
        for (const line of lines) {
          const hit = overflowIn(line)
          if (hit) { try { this.onOverflow?.({ modelId: o.modelId, ...hit }) } catch {} }
          const rest = restIn(line)
          if (rest && this.child === child && this.info) this.info.rest = rest
        }
      }
    }
    child.stdout?.on('data', keep())
    child.stderr?.on('data', keep())
    // Without this listener a missing or blocked executable raises an uncaught error in the DSH process.
    child.on('error', (err) => { spawnError = err; log.end() })
    child.on('exit', (code, signal) => {
      live.delete(child)
      this.forgetPid(child.pid).catch(() => {})
      log.end()
      if (this.child !== child) return
      this.lastError = explain(tail, signal, code)
      const wasReady = this.info?.ready
      this.child = null
      this.info = null
      if (wasReady) this.onCrash?.()
    })
    this.child = child
    this.info = { modelId: o.modelId, port, context: o.context, pid: child.pid, startedAt: Date.now(), ready: false }
    this.lastError = ''
    const limit = loadTimeoutMs(o.bytes)
    const deadline = Date.now() + limit
    while (Date.now() < deadline) {
      if (o.signal?.aborted) { await this.stop(); throw new Error('已取消') }
      if (spawnError) {
        this.child = null
        this.info = null
        throw new Error(`推理引擎没能启动（${spawnError.code || spawnError.message}），可以在设置里查看日志，或删除后重新安装`)
      }
      if (child.exitCode !== null || child.signalCode) {
        this.lastError = explain(tail, child.signalCode, child.exitCode)
        this.child = null
        throw new Error(this.lastError)
      }
      const h = await health(port)
      if (h === 'ok') { this.info.ready = true; this.info.loadMs = Date.now() - this.info.startedAt; return this.info }
      // Past two minutes the page says how long it has been, so a slow disk does not look like a hang.
      const mins = Math.floor((Date.now() - this.info.startedAt) / 60_000)
      const doing = h === 'loading' ? '正在把模型读进内存' : '正在启动推理引擎'
      o.onStatus?.(mins < 2 ? doing : `${doing}，已经 ${mins} 分钟（模型大或硬盘慢的时候要多等一会儿）`)
      await new Promise(r => setTimeout(r, 1500))
    }
    await this.stop()
    throw new Error(`模型加载超过 ${Math.round(limit / 60_000)} 分钟，已停止。可以换一个小一点的模型再试；模型放在机械硬盘或移动硬盘上的话，挪到固态硬盘会快很多。`)
  }

  async stop() {
    const child = this.child
    this.child = null
    this.info = null
    if (!child || child.exitCode !== null || child.pid === undefined) return
    child.kill()
    const exited = new Promise(r => child.once('exit', r))
    const timeout = new Promise(r => setTimeout(r, 8000, 'timeout'))
    if ((await Promise.race([exited, timeout])) === 'timeout') child.kill('SIGKILL')
  }

  status() {
    return this.running ? { ...this.info, running: true } : { running: false, error: this.lastError }
  }
}

const VC_REDIST = 'https://aka.ms/vs/17/release/vc_redist.x64.exe'
const BROKEN_ENGINE = `推理引擎的文件不全或损坏（可能被杀毒软件删掉了一部分），启动不了。请在「设置 → 文件位置」点「打开」，删掉里面的 runtime 文件夹，再启动一次（会自动重新安装推理引擎）；还不行就安装微软 VC++ 运行库 ${VC_REDIST} 。`
/**
 * Why Windows ended a program that wrote nothing, by its exit code (an NTSTATUS value). Read before guessing at memory:
 * a missing DLL explained as "not enough memory" sends people closing programs for nothing.
 */
const WIN_EXIT = new Map([
  // A DLL was not found. Seen 2026-12-18 on Windows 11: llama-server.exe alone in a folder exits with 3221225781 and
  // writes nothing. The VC++ runtime is checked before every start, so what is missing is usually the engine's own.
  [0xC0000135, BROKEN_ENGINE],
  [0xC000007B, BROKEN_ENGINE],
  [0xC0000142, BROKEN_ENGINE],
  [0xC000001D, '这台电脑的处理器不支持推理引擎要用的指令（多半是处理器太老），跑不了本地模型。'],
  [0xC0000005, '推理引擎崩溃了。有独立显卡的电脑多半是显卡驱动太旧：请把显卡驱动更新到最新版再试。反复出现就换一个小一点的模型。'],
  [0xC0000409, '推理引擎崩溃了。有独立显卡的电脑多半是显卡驱动太旧：请把显卡驱动更新到最新版再试。反复出现就换一个小一点的模型。'],
  [0xC0000022, '推理引擎被系统或安全软件拦住了，没能运行。请在杀毒软件里把它加入信任，再点一次。'],
  [0xC0000017, '内存和虚拟内存（页面文件）都不够用，模型没能加载。请关掉一些程序，或者在设置里把对话长度调短，或者换一个小一点的模型。'],
  [0xC000012D, '内存和虚拟内存（页面文件）都不够用，模型没能加载。请关掉一些程序，或者在设置里把对话长度调短，或者换一个小一点的模型。'],
])
/** The same on macOS and Linux, where the system ends the program with a signal. */
const SIGNALS = { SIGILL: WIN_EXIT.get(0xC000001D), SIGSEGV: WIN_EXIT.get(0xC0000005) }

/**
 * Turn the end of a crashed server's log into a sentence a beginner can act on.
 * What the log says comes first, then the exit code or signal the system gave, and only then a guess.
 * @param {string} tail
 * @param {string|null} [signal]
 * @param {number|null} [code] Windows reports 0xC0000135 either as that number or as its negative 32-bit twin
 */
export function explain(tail, signal, code) {
  const t = tail.toLowerCase()
  if (t.includes('out of memory') || t.includes('insufficient memory') || t.includes('failed to allocate')) {
    return '内存不够，模型没能加载。请关掉一些程序，或者换一个小一点的模型。'
  }
  if (t.includes('unknown model architecture')) return '推理引擎版本太旧，认不出这个模型。'
  if (t.includes('address already in use')) return '端口被占用了，请在设置里换一个端口。'
  const known = WIN_EXIT.get(Number.isInteger(code) ? code >>> 0 : 0) || SIGNALS[signal]
  if (known) return known
  if (signal) return '模型被意外关掉了（可能是内存不够被系统结束，也可能是被别的程序关掉）。可以重新启动，反复出现就换一个小一点的模型。'
  if (!tail.trim()) return '推理引擎一启动就退出了，没有留下任何信息。Windows 上多半是缺少微软 VC++ 运行库，也可能被杀毒软件拦了。'
  return '推理引擎退出了。可以重新启动；反复出现的话，在「设置 → 查看运行日志」里看看最后几行，或者换一个小一点的模型。'
}
