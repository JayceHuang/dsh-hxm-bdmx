// 「选择文件」: the user points at a model file wherever it is, instead of typing where that is. What the file is gets
// decided by its size and SHA-256 and never by its name, because Quark adds to a name that is taken. The user's own files
// are only read and linked (or copied) into the file store, never moved or deleted.
import { readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { chooseFile, WHERE } from './choose.js'
import { assertRoom, sameDisk } from './disk.js'
import { blobPath, hashFile, isLocked, storeFile } from './download.js'
import { isMac } from './paths.js'
import { clientFolder, UNDER_WAY } from './quark.js'

const busy = msg => Object.assign(new Error(msg), { status: 409 })
const size = b => (b < 1024 ** 3 ? `${Math.ceil(b / 1024 ** 2)}MB` : `${(b / 1024 ** 3).toFixed(1)}G`)
const stem = f => basename(f.path).replace(/\.gguf$/i, '')
const hashes = f => [f.sha256, ...(f.altSha256 || [])].map(h => h.toLowerCase())

/**
 * Whether the request comes from this computer. The window opens on this screen: somebody looking at the page from
 * another one (DSH can be opened to the network) would not see it, and must not be able to pop windows up here.
 */
export function fromHere(req) {
  const local = /^(127(\.\d{1,3}){3}|localhost|\[::1\])$/
  const from = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '').replace(/^::1$/, '[::1]')
  const host = String(req.headers?.host || '').replace(/:\d+$/, '').toLowerCase()
  return local.test(from) && local.test(host) && !req.headers['x-forwarded-for'] && !req.headers.forwarded
}

/** Why a file that is none of this model's was turned down, as exactly as its size, hash and name allow. */
function wrongFile(lib, m, name, bytes, sha, hide) {
  const all = lib.catalog.flatMap(x => x.files.map(f => ({ x, f })))
  // A build the user has not switched on is on no list: not named, and no row to send them to.
  const elsewhere = x => (hide && x.uncensored) ? `「${name}」不是「${m.name}」的文件，是别人改过的另一个版本。请重新选` : `「${name}」是「${x.name}」的文件，不是「${m.name}」的。请重新选，或者到「${x.name}」那一行去导入它`
  const twin = sha && all.find(({ f }) => hashes(f).includes(sha))
  if (twin) return elsewhere(twin.x)
  if (m.files.some(f => f.size === bytes)) return `「${name}」大小是对的，但内容和原版不一样：可能下载时坏了，也可能是别人改过的版本。请重新下载一次，再选新下好的那个`
  // By name only for want of anything better: it is not whole, or not one we know.
  const begun = ({ f }) => name.startsWith(stem(f)) && bytes < f.size
  const part = m.files.find(f => begun({ f }))
  if (part) return `「${name}」还没下完：完整的有 ${size(part.size)}，现在只有 ${size(bytes)}。等它下完再选；下载已经停了的话，请重新下载`
  const other = all.find(begun)
  if (other) return `看名字，${elsewhere(other.x).replace('。请', '，而且还没下完。请')}`
  const [main] = m.files
  return `「${name}」不是「${m.name}」的文件。要选的那个有 ${size(main.size)}，名字开头是「${stem(main)}」；你选的这个是 ${size(bytes)}`
}

/** The other file of a model in the same folder: { path } of those as big as it, its own name first; begun: still downloading. */
async function sibling(dir, f) {
  const names = (await readdir(dir)).filter(n => n.startsWith(stem(f)) || /\.gguf$/i.test(n)).sort((a, b) => (b === basename(f.path)) - (a === basename(f.path)))
  const paths = []
  for (const n of names) if (/\.gguf$/i.test(n) && (await stat(join(dir, n)).catch(() => null))?.size === f.size) paths.push(join(dir, n))
  return { paths, begun: names.some(n => n.startsWith(stem(f)) && UNDER_WAY.test(n)) }
}

/**
 * Check a picked file, and what else the model needs from the same folder. Answers [{ name, path, sha, size }], or throws
 * what is wrong in words for the user. Nothing is changed on the disk.
 */
export async function checkFiles(lib, m, picked, { job, signal, hide = false }) {
  const hash = path => hashFile(path, { signal, onBytes: (n) => { job.done += n } })
  const name = basename(picked)
  if (UNDER_WAY.test(name)) throw new Error(`「${name}」还没下完。等夸克下完，文件名会变成 .gguf 结尾，那时再选`)
  // A link (the Hugging Face cache is full of them) stands for its file: linking the link would break it.
  const path = await realpath(picked).catch(() => picked)
  const { size: bytes } = await stat(path)
  job.total = bytes
  const known = lib.catalog.some(x => x.files.some(f => f.size === bytes))
  const sha = known ? await hash(path) : ''
  const own = known && m.files.find(f => hashes(f).includes(sha))
  if (!own) throw new Error(wrongFile(lib, m, name, bytes, sha, hide))

  const out = [{ name: basename(own.path), path, sha, size: bytes }]
  const missing = []
  const more = []
  for (const f of m.files) {
    if (f === own || lib.has(f)) continue
    if (m.uncensored && !lib.inShare(m, f) && isLocked(blobPath(lib.paths.blobs, f.sha256))) continue // on its way already
    const { paths, begun } = await sibling(dirname(picked), f)
    if (paths.length) more.push({ f, paths })
    // What a build shares with an official one is fetched from ModelScope, as in any download of it.
    else if (!m.uncensored || lib.inShare(m, f)) missing.push(`${basename(f.path)}${begun ? '（还没下完）' : ''}`)
  }
  if (missing.length) throw new Error(`「${name}」是对的，但「${m.name}」一共有 ${m.files.length} 个文件，同一个文件夹里还缺 ${missing.join('、')}。把它们放在同一个文件夹里再选一次`)
  for (const { f, paths } of more) {
    job.total += f.size
    let hit = null
    for (const p of paths) {
      const before = job.done
      const real = await realpath(p).catch(() => p)
      const got = await hash(real)
      if (hashes(f).includes(got)) { hit = { name: basename(f.path), path: real, sha: got, size: f.size }; break }
      job.done = before
    }
    if (hit) out.push(hit)
    else if (!m.uncensored || lib.inShare(m, f)) throw new Error(`「${name}」是对的，但同一个文件夹里的「${basename(paths[0])}」内容和原版不一样，可能下载时坏了。请重新下载那一个，再选一次`)
  }
  return out
}

/** Reading the file failed: say what to do about it. */
function plain(err, path) {
  if (isMac && (err.code === 'EPERM' || err.code === 'EACCES')) return new Error(`系统不让插件看「${path}」。到「系统设置 > 隐私与安全性 > 文件与文件夹」里允许，再选一次`)
  if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') return new Error(`「${basename(path)}」正被别的软件占着，多半还在下载或者正在杀毒，过一会儿再选`)
  if (err.code === 'ENOENT') return new Error(`「${basename(path)}」不见了，可能刚被移走或改了名字，请重新选`)
  return err
}

async function firstFolder(settings) {
  for (const dir of [settings.pickDir, (await clientFolder(settings.quarkDir)).dir]) if (dir && (await stat(dir).catch(() => null))?.isDirectory()) return dir
  return homedir()
}

/**
 * Open the window for a model and use what the user picks. A job like any other, so the page and WorkBuddy show it, 取消
 * closes the window, and so does shutting down. One at a time: its key is the same for every model.
 * A download that waits for Quark finds the file in the store and goes on by itself, with whatever it was to do after.
 * @param {import('./desk.js').Desk} desk
 */
export function pickFile(desk, id, { autoStart = false, choose = chooseFile } = {}) {
  const m = desk.lib.model(id)
  desk.assertSupported(m)
  desk.assertListed(m)
  const open = desk.jobs.active('pick')
  if (open?.target === id) return open
  if (open) throw busy(`正在给「${desk.lib.model(open.target).name}」选文件，先选完或者点「取消」，再选这个`)
  const fetching = (late) => {
    const job = desk.jobs.active(`model:${id}`)
    if (job && (job.via !== 'quark' || (job.arrived && !late))) throw busy(`「${m.name}」正在下载或安装，不用再选文件。想改用自己的文件，先点「取消」`)
    return job
  }
  fetching()
  const started = desk.jobs.start({ key: 'pick', kind: 'pick', label: '选择文件', target: id }, async (job, signal) => {
    const picked = await choose({ title: `选择「${m.name}」的模型文件（.gguf）`, dir: await firstFolder(await desk.store.read()), signal })
      .catch((err) => { job.noWindow = Boolean(err.noWindow); throw err })
    if (!picked) {
      desk.jobs.cancel(job.id) // closed by the user: as if nothing had happened
      throw new Error('已取消')
    }
    Object.assign(job, { waiting: false, message: `正在核对 ${basename(picked)}（大文件需要一两分钟）` })
    const { showUncensored, pending } = await desk.store.update({ pickDir: dirname(picked) })
    const files = await checkFiles(desk.lib, m, picked, { job, signal, hide: !showUncensored }).catch((err) => { throw plain(err, picked) })
    const copied = []
    for (const f of files) if (!(await sameDisk(dirname(f.path), desk.paths.root))) copied.push(f.size)
    assertRoom(await desk.freeBytes(), copied.reduce((a, b) => a + b, 0), '复制')
    // While this file was looked at, another download may have been begun, or the wait may have found it by itself.
    if (await desk.lib.installed(m)) return '已经装好了'
    fetching(true)
    const onCopy = () => { job.message = '文件在另一个硬盘上，正在复制过来' }
    for (const f of files) await storeFile(f.path, desk.paths.blobs, f.sha, { signal, onCopy }).catch((err) => { throw plain(err, f.path) })
    if (await desk.lib.installed(m)) return '已经装好了'
    const wait = fetching(true)
    autoStart ||= pending?.[id]?.autoStart === true // of a download that has failed meanwhile
    if (wait) Object.assign(wait, { arrived: true }, wait.waiting && { message: '文件选好了，马上装好' })
    // Its own file is in the store now; what the build shares with an official one still comes from ModelScope.
    else if (m.uncensored) await desk.downloadModel(id, { autoStart, via: 'quark', picked: true })
    else await desk.importModel(id, '', { autoStart, ready: Object.fromEntries(files.map(f => [f.name, f.sha])) })
    return '文件核对通过'
  })
  // Now, not when the job gets going: WorkBuddy reads this answer out to the user.
  return Object.assign(started, { waiting: true, message: WHERE[process.platform] || WHERE.linux })
}
