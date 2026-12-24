// Quark's official command line tool (github.com/quark-clouddrive/quarkclouddrive_offical), for the author's side only:
// it uploads and shares what quark-publish.mjs gives it. It cannot serve the plugin's users: it downloads nothing above
// 50 MB (errno 23018, 2026-12-23).
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const TOOL = {
  entry: 'scripts/quark-drive.cjs',
  url: 'https://pdds.quark.cn/download/stfile/ttzzzutz9tuxtv8vn/quarkclouddrive-1.0.26.zip',
  sha256: '0a9fe8de53007cfa98fe27261c6aaf4dbedbf1452076212e7fdc40266b44eac7',
}
const RUNNER = fileURLToPath(new URL('./quark-run.cjs', import.meta.url))

/** One file out of a zip archive. Its hash was checked before, so the layout can be trusted. */
function unzipEntry(zip, name) {
  const end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1')
  let at = zip.readUInt32LE(end + 16)
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    const nameEnd = at + 46 + zip.readUInt16LE(at + 28)
    if (zip.toString('utf8', at + 46, nameEnd) === name) {
      const local = zip.readUInt32LE(at + 42)
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      const raw = zip.subarray(start, start + zip.readUInt32LE(at + 20))
      return zip.readUInt16LE(at + 10) ? inflateRawSync(raw) : raw
    }
    at = nameEnd + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }
  throw new Error(`${name} is not in the archive`)
}

export class QuarkTool {
  /** @param {string} dir where the tool and the sign-in it keeps live */
  constructor(dir) {
    this.dir = dir
    this.tool = join(dir, ...TOOL.entry.split('/'))
    this.work = join(dir, 'work')
  }

  async install() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 }) // the tool keeps the sign-in in here, readable for all
    await mkdir(this.work, { recursive: true })
    if (existsSync(this.tool)) return
    const zip = Buffer.from(await (await fetch(TOOL.url)).arrayBuffer())
    if (createHash('sha256').update(zip).digest('hex') !== TOOL.sha256) throw new Error('the tool Quark serves is not the one checked here: look at the new version, then change TOOL')
    await mkdir(dirname(this.tool), { recursive: true })
    await writeFile(this.tool, unzipEntry(zip, TOOL.entry))
  }

  /**
   * Run one command. Resolves with the data of its answer (`list`: the items it listed on the way), rejects with the
   * tool's own words. It works only for programs it knows (DSH, Claude Code, Codex, ...), told by their variables.
   */
  run(args, onLine) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [RUNNER, this.tool, ...args], { cwd: this.work, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      const said = [] // one JSON object per line
      let text = ''
      child.stdout.setEncoding('utf8').on('data', (d) => {
        const lines = (text + d).split('\n')
        text = lines.pop()
        for (const l of lines) try { said.push(JSON.parse(l)); onLine?.(said.at(-1)) } catch {}
      })
      child.on('error', reject)
      child.on('close', () => {
        const answer = said.filter(l => l.type === 'result').pop()
        if (answer?.code === 0) return resolve({ ...answer.data, list: said.filter(l => l.type === 'list').map(l => l.data) })
        reject(Object.assign(new Error(answer ? `${args[0]}: ${answer.msg} (${answer.code})` : `${args[0]}: no answer`), { signedOut: answer?.action === 'login' && args[0] !== 'login' }))
      })
    })
  }

  /** Make sure somebody is signed in. Opens a page with a QR code when nobody is; the tool waits one minute for it. */
  async signIn() {
    try { await this.run(['get-user-info']) } catch (err) {
      if (!err.signedOut) throw err
      console.log('scan the QR code in the page that just opened, with Quark on your phone')
      await this.run(['login'])
    }
  }

  /** The id of a file by name and size in one folder of the drive. */
  async findIn(folder, name, size) {
    const { file_path: file } = await this.run(['browse', '--parent-fid', folder, '--all', '--task-dir', this.work])
    const rows = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l))
    for (const f of [file, join(this.work, 'api.jsonl')]) await rm(f, { force: true })
    return rows.find(r => r.filename === name && r.size === size)?.fid || null
  }
}
