// Long-running work (downloads, engine install, imports) runs as jobs the page can poll and cancel.
import { randomUUID } from 'node:crypto'

const KEEP_FINISHED = 20

export const isRunningJob = job => job?.status === 'running'

export class Jobs {
  constructor() {
    /** @type {Map<string, any>} */
    this.jobs = new Map()
    /** @type {Map<string, AbortController>} */
    this.controllers = new Map()
  }

  /**
   * Start a job unless one with the same key is already running.
   * @param {{key:string, kind:string, label:string, target?:string, autoStart?:boolean, via?:string}} meta
   * @param {(job:any, signal:AbortSignal) => Promise<string|void>} run resolves with an optional final message
   */
  start(meta, run) {
    const existing = this.active(meta.key)
    if (existing) return existing
    const job = {
      id: randomUUID(), key: meta.key, kind: meta.kind, label: meta.label, target: meta.target || '',
      // autoStart: the model starts by itself when this job is done. linking: the server is up and DSH is being told.
      // via: the way the user picked for a download, so a retry takes the same one. waiting: for the user, not at work.
      // arrived: the file the user fetches is here and being checked, so the page need not say how to fetch it any more.
      autoStart: Boolean(meta.autoStart), linking: false, via: meta.via || '', waiting: false, arrived: false,
      status: 'running', message: '准备中', done: 0, total: 0, speed: 0, error: '', startedAt: Date.now(), endedAt: 0,
    }
    const controller = new AbortController()
    this.jobs.set(job.id, job)
    this.controllers.set(job.id, controller)
    Promise.resolve()
      .then(() => run(job, controller.signal))
      .then((msg) => { job.status = 'done'; job.message = msg || '完成' })
      .catch((err) => {
        if (controller.signal.aborted) { job.status = 'cancelled'; job.message = '已取消' } else { job.status = 'error'; job.error = err?.message || String(err) }
      })
      .finally(() => { job.endedAt = Date.now(); this.controllers.delete(job.id); this.prune() })
    return job
  }

  active(key) {
    for (const job of this.jobs.values()) if (job.key === key && job.status === 'running') return job
    return null
  }

  /** byUser: the person pressed cancel, as opposed to DSH closing; a cancelled download is then not resumed. */
  cancel(id, { byUser = false } = {}) {
    const c = this.controllers.get(id)
    if (!c) return false
    if (byUser) this.jobs.get(id).userCancelled = true
    c.abort()
    return true
  }

  stopAll() {
    for (const c of this.controllers.values()) c.abort()
  }

  list() {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  prune() {
    const finished = this.list().filter(j => j.status !== 'running')
    for (const j of finished.slice(KEEP_FINISHED)) this.jobs.delete(j.id)
  }
}
