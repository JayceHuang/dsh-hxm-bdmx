// dsh-hxm-bdmx host half: registers /local-model/* routes on the DSH web server and owns the model server.
import { Desk } from './desk.js'
import { json } from './http.js'
import { ensureKey } from './link.js'
import { route } from './routes.js'

export const name = 'dsh-hxm-bdmx'
const PREFIX = '/local-model'

/**
 * Who may use /local-model/*: the person this DSH belongs to, from a trusted address, logged in. Returns the status to
 * refuse with, or undefined when the request may pass.
 * DSH up to 0.2.2: the web server hands every request to the route, and connection.requestRejection() checks
 * Host/Origin and login.
 * DSH 0.3.0-rc.1 (seen 2026-12-13) removed that method. Its web server checks the request itself before calling a
 * route registered with auth 'required' and passes who it is as the third argument (`peer`); the built-in routes then
 * only ask for the owner, and so do we. Before this, every request on 0.3.0 was refused and the page said "未授权".
 * (connection.admit() is not an option: it needs the `connection.authentication` service, which 0.2 does not have.)
 * A DSH that offers neither is refused: never serve a request nobody checked.
 */
export function requestRejection(ctx, req, peer) {
  const connection = ctx.get('connection')
  const checks = typeof connection?.requestRejection === 'function'
  if (checks) {
    const rejection = connection.requestRejection({ headers: req.headers })
    if (rejection) return rejection
  }
  // Whenever DSH says who is asking, it has to be the owner, also on a DSH that still has the old method.
  if (!peer) return checks ? undefined : 401
  if (peer.signal?.aborted) return 401
  return peer.principal?.kind === 'owner' ? undefined : 403
}

/** What the page shows for a refused request: the two causes need different actions from the user. */
export function rejectionMessage(status) {
  if (status === 401) return '登录状态过期了。请把这个页面关掉，重新从 DeepSeek Harness 打开'
  if (status === 403) return '这个地址不能用来打开本地模型页面。请在运行 DeepSeek Harness 的这台电脑上，用它给出的地址打开'
  return 'DeepSeek Harness 还没准备好，过几秒点一次重试'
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
        // DSH 0.3 reads this (it is its default, said here so a changed default cannot open the routes); 0.2 ignores it.
        auth: 'required',
        handler: async (req, res, peer) => {
          try {
            const rejection = requestRejection(ctx, req, peer)
            if (rejection) return json(res, rejection, { error: rejectionMessage(rejection) })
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
