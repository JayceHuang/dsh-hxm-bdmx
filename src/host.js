// dsh-hxm-bdmx host half: registers /local-model/* routes on the DSH web server and owns the model server.
import { Desk } from './desk.js'
import { json } from './http.js'
import { ensureKey } from './link.js'
import { route } from './routes.js'

export const name = 'dsh-hxm-bdmx'
const PREFIX = '/local-model'

/** The web server does not authenticate plugin routes, so every request checks Host/Origin and login itself. */
export function requestRejection(ctx, req) {
  const connection = ctx.get('connection')
  if (typeof connection?.requestRejection !== 'function') return 403
  return connection.requestRejection({ headers: req.headers })
}

export default {
  inject: ['webServer', 'connection'],
  apply(ctx) {
    ensureKey()
    const desk = new Desk(ctx, { events: true })
    ctx.effect(() => {
      const off = ctx.webServer.register({
        kind: 'prefix',
        path: PREFIX,
        handler: async (req, res) => {
          try {
            const rejection = requestRejection(ctx, req)
            if (rejection) return json(res, rejection, { error: '未授权' })
            const url = new URL(req.url, 'http://local')
            const path = url.pathname.replace(/^.*?\/local-model\/?/, '').replace(/\/+$/, '')
            await route(desk, req, res, path, url.searchParams)
          } catch (err) {
            if (res.headersSent) return res.end()
            json(res, err.status || 500, { error: err.message || String(err) })
          }
        },
      })
      // Settings and the model services finish loading after us; resume once the composition has settled.
      const timer = setTimeout(() => { desk.resume().catch(() => {}) }, 3000)
      return () => {
        clearTimeout(timer)
        off?.()
        return desk.shutdown()
      }
    }, 'dsh-hxm-bdmx: /local-model routes and model server')
  },
}
