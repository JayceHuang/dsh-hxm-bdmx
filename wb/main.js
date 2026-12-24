// Entry of the WorkBuddy plugin bundle (workbuddy/dist/wb.mjs).
//   wb.mjs           MCP server over stdio, started by WorkBuddy for each conversation
//   wb.mjs daemon    the long-lived process that owns downloads and the model server (see daemon.js)
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { DaemonClient } from './client.js'
import { runDaemon } from './daemon.js'
import { callTool, TOOLS } from './tools.js'

const VERSION = typeof __WB_VERSION__ === 'string' ? __WB_VERSION__ : 'dev'

function serveMcp() {
  const daemon = new DaemonClient(fileURLToPath(import.meta.url))
  // Started now, so the last model is loading while the user types (a conversation starts this server right away).
  daemon.ensure().catch(err => process.stderr.write(`${err.message}\n`))
  const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`)
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

  async function handle(msg) {
    const { id, method, params } = msg
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'local-model', version: VERSION },
          instructions: '本地模型：在这台电脑上下载、启动开源大模型（千问、面壁等），并加到 WorkBuddy 的模型列表。这些是工具，不是命令行命令：看不到时先用 ToolSearch 搜 local_model 加载，再直接调用。',
        })
      case 'tools/list':
        return reply(id, { tools: TOOLS })
      case 'tools/call':
        try {
          const text = await callTool(daemon, params?.name, params?.arguments || {})
          return reply(id, { content: [{ type: 'text', text }] })
        } catch (err) {
          return reply(id, { content: [{ type: 'text', text: `出错了：${err.message}` }], isError: true })
        }
      case 'ping':
        return reply(id, {})
      default:
        if (id !== undefined && id !== null) return fail(id, -32601, `Method not found: ${method}`)
    }
  }

  createInterface({ input: process.stdin }).on('line', (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    handle(msg).catch(err => { if (msg.id !== undefined) fail(msg.id, -32603, err.message) })
  })
  process.stdin.on('end', () => process.exit(0))
}

const args = process.argv.slice(2)
if (args[0] === 'daemon') {
  const i = args.indexOf('--watch')
  runDaemon({ watch: i >= 0 ? [Number(args[i + 1])] : [] }).catch((err) => { console.error(err); process.exit(1) })
} else {
  serveMcp()
}
