// The one long-lived process behind the WorkBuddy plugin. WorkBuddy starts a new MCP server for every conversation
// and ends it with the conversation (seen 2026-12-17, 5.13.2), so downloads and the model server cannot live there.
// This process owns them: the same Desk as in DSH, registered in WorkBuddy's models.json instead of DSH settings,
// answering the MCP servers on 127.0.0.1 with a random token. It ends, taking the model with it, once every WorkBuddy
// process that asked for it is gone; the next conversation starts it again and it brings the last model back.
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Desk } from '../src/desk.js'
import { searchRoots } from '../src/existing.js'
import { json } from '../src/http.js'
import { isRunningJob } from '../src/jobs.js'
import { route } from '../src/routes.js'
import { CURRENT } from '../src/update.js'
import { countDaily } from './daily.js'
import { workbuddyLink } from './link.js'

/** WorkBuddy's first turn alone is about 34K tokens (measured 2026-12-10): 64K is the least that leaves room to work. */
export const WB_CONTEXTS = [131072, 65536]
/** What an MCP server may ask for. The DSH page's other routes (self-update from npm, uploads) do not apply here. */
const ALLOWED = new Set(['state', 'log', 'model/download', 'model/import', 'model/pick', 'model/delete', 'model/start', 'model/stop', 'job/cancel', 'settings', 'open-folder'])
const WATCH_MS = 5000

/**
 * Its own variable, not the DSH plugin's LOCAL_MODEL_HOME: the two must never share state.json, the model server
 * record or the files a delete removes.
 */
export function dataRoot(env = process.env) {
  return env.WORKBUDDY_LOCAL_MODEL_HOME || join(homedir(), '.bdmx', 'workbuddy-local-model')
}
export const infoFile = root => join(root, 'daemon.json')

export function alive(pid) {
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

/**
 * Only one daemon per data folder: a lock file holding its pid. A lock left by a dead process is taken over; a stale
 * lock is removed only if it still holds the dead pid, and a lock we created is kept only if it still holds ours, so
 * two daemons racing over one stale lock cannot both end up running.
 */
async function takeLock(file) {
  for (let i = 0; i < 3; i++) {
    try {
      const fh = await open(file, 'wx')
      await fh.writeFile(String(process.pid))
      await fh.close()
      await new Promise(r => setTimeout(r, 300))
      return (await readFile(file, 'utf8').catch(() => '')) === String(process.pid)
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      const text = await readFile(file, 'utf8').catch(() => null)
      const pid = Number(text)
      if (pid > 0 && pid !== process.pid && alive(pid)) return false
      // Empty: another daemon created it a moment ago and has not written its pid yet.
      if (!text && Date.now() - ((await stat(file).catch(() => null))?.mtimeMs ?? 0) < 10_000) return false
      if ((await readFile(file, 'utf8').catch(() => null)) !== text) continue
      await rm(file, { force: true })
    }
  }
  return false
}

export async function runDaemon({ watch = [] } = {}) {
  const root = dataRoot()
  process.env.LOCAL_MODEL_HOME = root // src/paths.js reads it
  await mkdir(root, { recursive: true })
  const lockFile = join(root, 'daemon.lock')
  // A daemon that is shutting down (WorkBuddy was just quit and opened again) holds the lock for up to ~10 s: wait.
  let locked = false
  for (let i = 0; i < 30 && !(locked = await takeLock(lockFile)); i++) await new Promise(r => setTimeout(r, 500))
  if (!locked) { console.log('another daemon is running'); return }

  let desk
  const link = workbuddyLink(join(root, 'workbuddy-entry.json'))
  const dshBlobs = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'local-model', 'blobs')
  desk = new Desk(null, { link, contexts: WB_CONTEXTS, roots: { ...searchRoots(), dsh: [dshBlobs] } })
  await link.read().catch(() => {})
  // Speed results stay on this computer unless the user turns sharing on: WorkBuddy shows no notice asking first. What
  // does leave it by itself is one anonymous count a day (daily.js), until the user switches that off.
  await desk.store.update(cur => (cur.shareBench === true ? {} : { shareBench: false }))

  const token = randomBytes(24).toString('hex')
  const watched = new Set(watch.filter(p => p > 0))
  let closing = false
  const server = createServer(async (req, res) => {
    try {
      if (req.headers['x-token'] !== token) return json(res, 401, { error: 'unauthorized' })
      // A daemon on its way out turns callers away, so they start (or wait for) the next one.
      if (closing) return json(res, 503, { error: 'closing' })
      const url = new URL(req.url, 'http://local')
      const path = url.pathname.replace(/^\/+|\/+$/g, '')
      if (path === 'ping') return json(res, 200, { ok: true, pid: process.pid })
      if (path === 'watch') {
        const pid = Number(url.searchParams.get('pid'))
        if (pid > 0 && alive(pid)) watched.add(pid)
        return json(res, 200, { ok: true })
      }
      // A newer plugin takes over (client.js). Windows has no signal that lets a process end in its own time.
      if (path === 'quit') { json(res, 200, { ok: true }); return void close('a newer version takes over') }
      if (path === 'link') return json(res, 200, await link.read())
      if (!ALLOWED.has(path)) return json(res, 404, { error: '接口不存在' })
      await route(desk, req, res, path, url.searchParams)
    } catch (err) {
      if (res.headersSent) return res.end()
      json(res, err.status || 500, { error: err.message || String(err) })
    }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  const file = infoFile(root)
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ pid: process.pid, port, token, version: CURRENT }), { mode: 0o600 })
  await rename(tmp, file)
  console.log(`${new Date().toISOString()} daemon ${process.pid} on 127.0.0.1:${port}, watching ${[...watched].join(',') || 'nothing'}`)

  const close = async (why) => {
    if (closing) return
    closing = true
    console.log(`${new Date().toISOString()} closing: ${why}`)
    // The entry stays in models.json: WorkBuddy keeps the user's choice, and the next start brings the model back.
    desk.closing = true
    // A start that is cut short is noted like a download that is to start by itself (resumeDownload takes both up again).
    const starting = desk.jobs.list().filter(j => isRunningJob(j) && j.kind === 'start' && !desk.jobs.controllers.get(j.id)?.signal.aborted)
    desk.jobs.stopAll()
    const noted = async () => {
      for (const j of starting) await desk.setPending(j.target, true)
      while (desk.jobs.list().some(isRunningJob)) await new Promise(r => setTimeout(r, 20)) // each writes itself down first
      await desk.store.queue
    }
    await Promise.race([Promise.allSettled([desk.server.stop(), noted()]), new Promise(r => setTimeout(r, 10_000))])
    server.close()
    const rec = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'))
    if (rec.pid === process.pid) await rm(file, { force: true })
    await rm(lockFile, { force: true })
    process.exit(0)
  }
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => { close(s) })
  setInterval(() => {
    for (const pid of watched) if (!alive(pid)) watched.delete(pid)
    if (!watched.size) close('WorkBuddy is gone')
  }, WATCH_MS).unref?.()

  countDaily(desk)
  await resume(desk)
}

/** Bring back what was running or downloading when the daemon last ended. */
async function resume(desk) {
  const { active, pending } = await desk.store.read()
  await desk.syncCatalog(await desk.store.read()).catch(() => {})
  const m = active && desk.lib.catalog.find(x => x.id === active.id)
  try {
    if (m && (await desk.lib.installed(m))) desk.startModel(m.id)
    else if (active) await desk.stopModel()
  } catch (err) {
    console.log(`resume failed: ${err.message}`)
  }
  await desk.resumeDownload(pending).catch(() => {})
}
