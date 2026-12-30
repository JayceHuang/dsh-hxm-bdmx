// Quark Drive (夸克网盘), the only way to get an uncensored build (2026-12-30). The author keeps these files in Quark
// shares, except one that ModelScope has too (see origin in library.js). The user downloads with Quark's own client: the page
// opens the share, this waits for the file in the folder the client saves to, and the plugin takes it from there.
// The plugin cannot fetch it by itself. Quark's official tool for AI apps turns down files above 50 MB, for a paying
// account too (errno 23018, "download file size limit[52428800]", 2026-12-23), and the other ways there are pretend to
// be the client with the user's cookies, for which Quark bans accounts.
// What 下载 on the share page does (read in its script and in client 7.7, 2026-12-23): it saves the file into the user's
// own drive, then hands over to the client, which must be signed in to the same account and asks for a folder every time.
// From there on this was tried with the real client on a Mac that day: 2.5 GB at 5 MB/s, running 10 s after the end.
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { GiB, isMac, isWin, runCapture } from './paths.js'

/** What an account that pays nothing can keep. */
const FREE_DRIVE = 10 * GiB
/** Endings of a file the client is still downloading ("name-1a2b3c4d5e6f.gguf.qkdownloading"), or a browser. */
export const UNDER_WAY = /\.(qkdownloading|downloading|crdownload)$/

/** A share, which is the only kind of address the page opens. */
export const isShare = v => typeof v === 'string' && /^https:\/\/pan\.quark\.cn\/s\/[0-9a-zA-Z]{6,40}(\?pwd=[0-9a-zA-Z]{4})?$/.test(v)

/** What fetching this much from a share asks of the user, said before they begin. */
export const shareNeeds = (bytes, rest = 0) => `${rest ? `去夸克下的是主文件，另一个 ${(rest / GiB).toFixed(1)}G 的共用文件由插件自动从魔搭补。` : ''}要先装好夸克网盘的客户端，网页和客户端登录同一个账号。文件会先存进你自己的网盘，要有 ${(bytes / GiB).toFixed(1)}G 的空位：没有会员的网盘一共 10G，${bytes > FREE_DRIVE ? '放不下这个模型。' : '放得下，但下载会被夸克限速。'}`

let asked
/** The system's Downloads folder. Windows is asked for it: many people have moved theirs off the C: disk. */
async function downloads() {
  const usual = join(homedir(), 'Downloads')
  if (!isWin) return usual
  asked ??= runCapture('powershell', ['-NoProfile', '-Command', "[Console]::OutputEncoding=[Text.Encoding]::UTF8;(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path"])
  return (await asked).stdout.trim() || usual
}

/**
 * The folder the user is to pick when the client asks, and what to call it: what they told us, else Downloads, which
 * Finder and Explorer show under its Chinese name.
 */
export async function clientFolder(told) {
  const usual = await downloads()
  const dir = told || usual
  return { dir, text: dir === usual ? `「下载」文件夹（${dir}）` : `「${dir}」` }
}

/** The folder in what a user typed: Windows copies a path with quotes around it, and it may be the file's own path. */
export async function typedFolder(text) {
  const path = String(text).trim().replace(/^"(.*)"$/, '$1')
  const st = await stat(path).catch(() => null)
  if (st?.isDirectory()) return path
  if (st?.isFile()) return dirname(path)
  throw Object.assign(new Error('没有这个文件夹。在夸克客户端里看一下它把文件下到了哪里，把那个文件夹填进来'), { status: 400 })
}

/** The files in a folder and one level below (a share of several files arrives as a folder). */
async function filesIn(dir) {
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, e.name)
    if (e.isFile()) out.push({ name: e.name, path })
    else if (e.isDirectory()) for (const x of await readdir(path, { withFileTypes: true }).catch(() => [])) if (x.isFile()) out.push({ name: x.name, path: join(path, x.name) })
  }
  return out
}

function unreadable(dir, err) {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return `电脑上没有「${dir}」这个文件夹，请改成夸克存文件的那个`
  if (isMac && (err.code === 'EPERM' || err.code === 'EACCES')) return `系统不让插件看「${dir}」。到「系统设置 > 隐私与安全性 > 文件与文件夹」里允许，会自动接着等`
  return `打不开「${dir}」这个文件夹（${err.code}）`
}

/**
 * Wait until the client has finished a file, however long that takes, and have take(path) fetch it. take answers with
 * nothing when the file turns out to be another one: it is left alone and the wait goes on.
 * folder() is asked on every look, because the user may correct the folder meanwhile. here() tells that the file has come
 * another way: the user picked it (pick.js).
 * @param {{folder:()=>Promise<{dir:string, text:string}>, name:string, size:number, signal:AbortSignal, take:(path:string)=>Promise<any>, here?:()=>boolean, onStatus?:(text:string)=>void, everyMs?:number}} o
 */
export async function fromClient({ folder, name, size, signal, take, here = () => false, onStatus = () => {}, everyMs = 3000 }) {
  const dot = name.lastIndexOf('.')
  const wrong = new Set()
  let last = new Map()
  for (;;) {
    if (here()) return true
    const { dir, text } = await folder()
    let say = `在夸克网页里点「下载」按钮，夸克问存到哪里时，选${text}`
    const files = (await filesIn(dir).catch((err) => { say = unreadable(dir, err); return [] })).filter(f => f.name.startsWith(name.slice(0, dot)))
    let coming = files.some(f => UNDER_WAY.test(f.name))
    // A name that is taken gets something added: "name-1a2b3c4d5e6f.gguf" by the client, "name(1).gguf" by a browser.
    const now = new Map()
    for (const f of files.filter(x => x.name.endsWith(name.slice(dot)))) {
      const st = await stat(f.path).catch(() => null)
      if (st?.size === size) now.set(`${st.mtimeMs} ${f.path}`, f.path)
    }
    for (const [look, path] of now) {
      if (wrong.has(look)) { say = `「${path}」和原版对不上，没有用它。请在夸克网页里重新点一次「下载」`; continue }
      coming = true
      if (!last.has(look)) continue // may still be being written: taken when the next look finds it unchanged
      try {
        const got = await take(path)
        if (got) return got
        wrong.add(look)
      } catch (err) {
        if (err.code !== 'EBUSY') throw err // Windows, while another program is still writing it
      }
    }
    last = now
    onStatus(coming ? '夸克客户端正在下载，下完会自动接着装' : say)
    await sleep(everyMs, null, { signal })
  }
}
