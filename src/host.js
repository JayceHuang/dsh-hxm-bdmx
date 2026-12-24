// dsh-hxm-bdmx host half: registers /local-model/* routes on the DSH web server and owns the model server.
import { Desk } from './desk.js'
import { json } from './http.js'
import { ensureKey, unregisterModel, whenUnlocked } from './link.js'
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

/**
 * DSH updates, switches off and removes plugins inside a "reload transaction", and refuses every settings write that
 * comes from inside one ("HMR transactions cannot be nested"; the same code from 0.2.2-rc.5 to 0.4.0-alpha.1). Node
 * carries that mark into each timer and promise started there, however much later it runs. Seen 2026-12-25: after an
 * update the running model never came back, and after switching off or removing the plugin DSH's default model stayed
 * on a server that was gone. The mark is no public interface: on a DSH without it, fn runs as it would anyway.
 */
const reloadMark = (ctx) => {
  try { return ctx.get('hmr')?.executing } catch { return undefined }
}
export function outsideReload(ctx, fn) {
  const mark = reloadMark(ctx)
  return typeof mark?.exit === 'function' ? mark.exit(fn) : fn()
}

/** The copy of this plugin that runs in this DSH process: an update puts the new version here. */
const RUNNING = Symbol.for('dsh-hxm-bdmx.running')
/**
 * Unloaded while DSH goes on running: give DSH its default model back, unless a new copy of this plugin comes and takes
 * the route over (switched on again, or an update). An update can take a while on a slow connection, and until it is
 * done no message should go to a cloud model instead: then wait much longer, only for the case that it failed.
 * When DSH itself closes there is no reload, and the route stays for the next start.
 */
export function handBackLater(ctx, desk, { updating = false, wait = updating ? 120_000 : 10_000 } = {}) {
  if (!reloadMark(ctx)?.getStore?.()) return
  // Our own context is dead by then. DSH 0.3 keeps the root one under a symbol, 0.2 as a plain property.
  const root = ctx[Symbol.for('cordis.root')] || ctx.root
  const handBack = async () => {
    const { previousDefault } = await desk.store.read()
    await root.get('hmr')?.runExclusive?.(async () => {}) // a reload under way may be the one that brings the new copy
    if (globalThis[RUNNING] === desk && await unregisterModel(root, previousDefault)) await desk.store.update({ previousDefault: null })
  }
  // Nobody is left to catch an error, and an uncaught one ends DSH (seen on 0.2.2): then the default just stays.
  outsideReload(ctx, () => setTimeout(() => { whenUnlocked(handBack).catch(() => {}) }, wait).unref())
}

export default {
  inject: ['webServer', 'connection'],
  apply(ctx) {
    ensureKey()
    const desk = new Desk(ctx, { events: true })
    // DSH's own update button tells what it is doing: "removing" is the step that unloads us. Ours is desk.updating.
    let step = ''
    ctx.on?.('plugin-manager/update-state', (progress) => { step = progress?.step })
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
      globalThis[RUNNING] = desk
      // Settings and the model services finish loading after us; resume once the composition has settled.
      const timer = setTimeout(() => outsideReload(ctx, () => { desk.resume().catch(() => {}) }), 3000)
      return () => {
        clearTimeout(timer)
        off?.()
        const closed = desk.shutdown() // first: whatever happens below, no model server is left behind
        try { handBackLater(ctx, desk, { updating: Boolean(desk.updating) || step === 'removing' }) } catch {}
        return closed
      }
    }, 'dsh-hxm-bdmx: /local-model routes and model server')
  },
}
