// HTTP routes under /local-model/*. Every request is authenticated in host.js before reaching here.
import { spawn } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ARTIFACT_CSP } from './exam-art.js'
import { artifactHtml, recordVerdict, reportPayload, startExam, uploadReport } from './exam.js'
import { json, readBody } from './http.js'
import { checkUpdate } from './update.js'
import { decideShare, sharePreview } from './measure.js'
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
      case 'update': return json(res, 200, await checkUpdate(desk, { force: Boolean(query.get('force')) }))
      case 'share/preview': return json(res, 200, { payloads: await sharePreview(desk, query.get('id') || null) })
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
    case 'model/download': return json(res, 200, { job: await desk.downloadModel(body.id, { autoStart: body.autoStart === true }) })
    case 'model/import': return json(res, 200, { job: await desk.importModel(body.id, body.dir, { autoStart: body.autoStart === true }) })
    case 'model/delete': await desk.deleteModel(body.id); return json(res, 200, { ok: true })
    case 'model/start': return json(res, 200, { job: desk.startModel(body.id, typeof body.makeDefault === 'boolean' ? { makeDefault: body.makeDefault } : {}) })
    case 'model/stop': await desk.stopModel(); return json(res, 200, { ok: true })
    case 'exam/start': return json(res, 200, { job: startExam(desk) })
    case 'exam/verdict': await recordVerdict(desk, body.id, body.task, body.seen); return json(res, 200, { ok: true })
    case 'exam/upload': await uploadReport(desk, body.id); return json(res, 200, { ok: true })
    case 'job/cancel': return json(res, 200, { ok: desk.jobs.cancel(body.id, { byUser: true }) })
    case 'share/decide': {
      if (typeof body.upload !== 'boolean' || typeof body.id !== 'string') return json(res, 400, { error: '要说清楚上传还是不上传' })
      const ok = await decideShare(desk, body.id, body.upload, Number.isFinite(body.at) ? body.at : null)
      return ok ? json(res, 200, { ok: true }) : json(res, 502, { error: '上传没有成功：连不上 bdmx.ai。结果还在这台电脑上，下次打开会再问你。' })
    }
    case 'settings': await desk.updateSettings(body); return json(res, 200, { ok: true })
    case 'open-folder': await mkdir(desk.paths.root, { recursive: true }); openFolder(desk.paths.root); return json(res, 200, { ok: true })
    default: return json(res, 404, { error: '接口不存在' })
  }
}
