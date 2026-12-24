// Runs Quark's own command line tool (quark-tool.mjs starts this file: quark-run.cjs <tool> <arguments>) and passes on
// as an error what it does not listen for: a connection that ends quietly in the middle of an answer. Without that it
// waits for ever (1.0.26, 2026-12-23).
const http = require('node:http')
const https = require('node:https')

for (const m of [http, https]) {
  const request = m.request
  m.request = function (...a) {
    const req = request.apply(this, a)
    req.on('response', (res) => {
      res.on('close', () => { if (!res.complete) req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })) })
    })
    return req
  }
}
const [tool, ...args] = process.argv.slice(2)
process.argv = [process.argv[0], tool, ...args]
require(tool)
