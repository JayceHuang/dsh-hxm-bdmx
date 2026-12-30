// How an MCP server reaches the daemon: read its address from daemon.json, start it when it is not running.
import { spawn } from 'node:child_process'
import { openSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runCapture } from '../src/paths.js'
import { compareVersions, CURRENT } from '../src/update.js'
import { alive, dataRoot, infoFile } from './daemon.js'

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function readInfo(root) {
  try { return JSON.parse(await readFile(infoFile(root), 'utf8')) } catch { return null }
}

/** Whether the daemon in daemon.json answers, and is that process (not another program now on its old port). */
async function ping(info) {
  if (!info?.port || !info?.token) return false
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/ping`, { headers: { 'x-token': info.token }, signal: AbortSignal.timeout(3000) })
    return res.ok && (await res.json()).pid === info.pid
  } catch { return false }
}

/**
 * A daemon of an older plugin version is asked to end the way it ends by itself; the next one resumes what it was doing.
 * Never a newer or equal one, so clients of two versions side by side do not take turns ending each other's.
 */
async function retire(info) {
  const res = await fetch(`http://127.0.0.1:${info.port}/quit`, { method: 'POST', headers: { 'x-token': info.token }, signal: AbortSignal.timeout(3000) }).catch(() => null)
  for (let i = 0; res?.ok && i < 60 && alive(info.pid); i++) await sleep(250)
}

/**
 * The WorkBuddy process that started this MCP server. On Windows the server runs under run-node.cmd, so the direct
 * parent is a cmd.exe that ends with this conversation: look one level further up. (Not measured on Windows yet.)
 */
async function hostPid() {
  if (process.platform !== 'win32') return process.ppid
  const q = pid => runCapture('powershell.exe', ['-NoProfile', '-Command', `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; "$($p.Name)|$($p.ParentProcessId)"`])
  const r = await q(process.ppid)
  const [name, parent] = r.stdout.trim().split('|')
  return /^cmd\.exe$/i.test(name || '') && Number(parent) > 0 ? Number(parent) : process.ppid
}

/** Start the daemon as a process of its own, so it outlives this conversation's MCP server. */
async function spawnDaemon(root, entry, watchPid) {
  await mkdir(join(root, 'logs'), { recursive: true })
  const out = openSync(join(root, 'logs', 'daemon.log'), 'a')
  const child = spawn(process.execPath, [entry, 'daemon', '--watch', String(watchPid)], {
    detached: true, stdio: ['ignore', out, out], windowsHide: true, env: { ...process.env, WORKBUDDY_LOCAL_MODEL_HOME: root },
  })
  child.unref()
}

export class DaemonClient {
  /** @param {string} entry this bundle's path, started again in daemon mode */
  constructor(entry, watchPid = Number(process.env.LOCAL_MODEL_WATCH_PID) || 0) {
    this.entry = entry
    this.watchPid = watchPid // WorkBuddy's process that started this MCP server (tests point it elsewhere)
    this.root = dataRoot()
    this.info = null
  }

  /** Calls made at the same time share one attempt, so they never start two daemons. */
  ensure() {
    this.pending ||= this.connect().finally(() => { this.pending = null })
    return this.pending
  }

  async connect() {
    if (this.info && (await ping(this.info))) return this.info
    this.watchPid ||= await hostPid()
    let info = await this.reach()
    // More than once: a conversation from before the update may start an old one again in the moment there is none.
    for (let i = 0; i < 3 && info.version && compareVersions(info.version, CURRENT) < 0; i++) {
      await retire(info)
      info = await this.reach()
    }
    // Up to 0.1.13 a daemon does not say its version and cannot be asked to end. It ends with WorkBuddy; until then it
    // is not used for anything, because it still downloads uncensored builds from overseas.
    if (!info.version || compareVersions(info.version, CURRENT) < 0) throw new Error('插件已更新，请完全退出 WorkBuddy 再打开')
    this.info = info
    // This WorkBuddy keeps the daemon alive for as long as it runs.
    await this.raw('GET', `watch?pid=${this.watchPid}`).catch(() => {})
    return info
  }

  /** The daemon that answers, whatever its version; started when there is none. */
  async reach() {
    let info = await readInfo(this.root)
    if (await ping(info)) return info
    await spawnDaemon(this.root, this.entry, this.watchPid)
    // A daemon still shutting down holds the lock for a few seconds; the new one waits for it.
    for (let i = 0; i < 120; i++) {
      await sleep(250)
      info = await readInfo(this.root)
      if (await ping(info)) return info
    }
    throw new Error(`本地模型后台没能启动，日志在 ${join(this.root, 'logs', 'daemon.log')}`)
  }

  async raw(method, path, body) {
    const res = await fetch(`http://127.0.0.1:${this.info.port}/${path}`, {
      method,
      headers: { 'x-token': this.info.token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `后台返回 ${res.status}`)
    return data
  }

  async get(path) { await this.ensure(); return this.raw('GET', path) }
  async post(path, body = {}) { await this.ensure(); return this.raw('POST', path, body) }
}
