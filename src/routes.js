// HTTP routes under /local-model/*. Every request is authenticated in host.js before reaching here.
import { spawn } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ARTIFACT_CSP } from './exam-art.js'
import { artifactHtml, recordVerdict, reportPayload, startExam, uploadReport } from './exam.js'
import { httpError, json, readBody } from './http.js'
import { fromHere, pickFile } from './pick.js'
import { sendSuggestion } from './suggest.js'
import { wake } from './sleep.js'
import { applyUpdate, checkUpdate } from './update.js'
import { sharePreview } from './measure.js'
import { startShortage } from './memory.js'
import { isMac, isWin } from './paths.js'

function openFolder(dir) {
  const cmd = isWin ? 'explorer' : isMac ? 'open' : 'xdg-open'
  const child = spawn(cmd, [dir], { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => {})
  child.unref()
}

/** @param {import('./desk.js').Desk} desk */
export async function route(desk, req, res, path, query) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    switch (path) {
      case 'state': return json(res, 200, await desk.state({ refresh: Boolean(query.get('refresh')) }))
      case 'log': {
        const text = await readFile(join(desk.paths.logs, 'server.log'), 'utf8').catch(() => '')
        return json(res, 200, { log: text.slice(-20000) })
      }
      // What the chat's input box asks every few seconds: nothing but whether the model is resting or waking.
      case 'sleep': { const s = desk.server.status(); return json(res, 200, { rest: s.running && s.ready && s.rest !== 'awake' ? s.rest || null : null }) }
      case 'update': return json(res, 200, await checkUpdate(desk, { force: Boolean(query.get('force')) }))
      case 'share/preview': return json(res, 200, { payloads: await sharePreview(desk) })
      case 'exam/artifact': {
        // Model-written code: served as an isolated, offline page (see exam-art.js). The headers are the isolation.
        const html = await artifactHtml(desk, query.get('id'), query.get('task'))
        res.statusCode = 200
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.setHeader('content-security-policy', ARTIFACT_CSP)
        res.setHeader('x-content-type-options', 'nosniff')
        res.setHeader('cache-control', 'no-store')
        return res.end(html)
      }
      case 'exam/preview': return json(res, 200, { payload: await reportPayload(desk, query.get('id')) })
      default: return json(res, 404, { error: '接口不存在' })
    }
  }
  if (req.method !== 'POST') return json(res, 405, { error: '不支持的请求' })
  const body = await readBody(req)
  switch (path) {
    case 'runtime/install': return json(res, 200, { job: desk.installRuntime() })
    case 'model/download': return json(res, 200, { job: await desk.downloadModel(body.id, { autoStart: body.autoStart === true, via: body.via }) })
    case 'model/import': return json(res, 200, { job: await desk.importModel(body.id, body.dir, { autoStart: body.autoStart === true }) })
    case 'model/pick': {
      if (!fromHere(req)) throw httpError(403, '选择窗口只能在装了插件的这台电脑上打开。请在那台电脑上点，或者改用「手动填文件夹」')
      return json(res, 200, { job: pickFile(desk, body.id, { autoStart: body.autoStart === true }) })
    }
    case 'model/delete': await desk.deleteModel(body.id); return json(res, 200, { ok: true })
    case 'model/start': {
      // Asked before starting, unless the user already answered "start anyway" (force).
      const short = body.force === true ? null : await startShortage(desk, body.id)
      if (short) return json(res, 200, { short })
      return json(res, 200, { job: desk.startModel(body.id, typeof body.makeDefault === 'boolean' ? { makeDefault: body.makeDefault } : {}) })
    }
    case 'model/wake': return json(res, 200, await wake(desk))
    case 'model/stop': await desk.stopModel(); return json(res, 200, { ok: true })
    case 'exam/start': return json(res, 200, { job: startExam(desk) })
    case 'exam/verdict': await recordVerdict(desk, body.id, body.task, body.seen); return json(res, 200, { ok: true })
    case 'exam/upload': await uploadReport(desk, body.id); return json(res, 200, { ok: true })
    case 'job/cancel': return json(res, 200, { ok: desk.jobs.cancel(body.id, { byUser: true }) })
    case 'suggest': return json(res, 200, await sendSuggestion(desk, body))
    case 'settings': await desk.updateSettings(body); return json(res, 200, { ok: true })
    case 'update/apply': return json(res, 200, await applyUpdate(desk))
    case 'open-folder': await mkdir(desk.paths.root, { recursive: true }); openFolder(desk.paths.root); return json(res, 200, { ok: true })
    default: return json(res, 404, { error: '接口不存在' })
  }
}
