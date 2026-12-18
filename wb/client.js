// How an MCP server reaches the daemon: read its address from daemon.json, start it when it is not running.
import { spawn } from 'node:child_process'
import { openSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runCapture } from '../src/paths.js'
import { dataRoot, infoFile } from './daemon.js'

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
    let info = await readInfo(this.root)
    if (!(await ping(info))) {
      await spawnDaemon(this.root, this.entry, this.watchPid)
      // A daemon still shutting down holds the lock for a few seconds; the new one waits for it.
      for (let i = 0; i < 120; i++) {
        await sleep(250)
        info = await readInfo(this.root)
        if (await ping(info)) break
      }
      if (!(await ping(info))) throw new Error(`本地模型后台没能启动，日志在 ${join(this.root, 'logs', 'daemon.log')}`)
    }
    this.info = info
    // This WorkBuddy keeps the daemon alive for as long as it runs.
    await this.raw('GET', `watch?pid=${this.watchPid}`).catch(() => {})
    return info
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
