// Mirror the folder of uncensored builds into the author's Quark Drive and share it.
//   node scripts/quark-publish.mjs <local folder, one sub-folder per model>
// - Every file goes to 越狱模型/<sub-folder>/ in the drive. That folder gets one link of its own, to give to people;
//   what is added to it later shows under the same link.
// - Every build in catalog/models.json that has no link yet gets one with just the files the plugin takes from there
//   (not those ModelScope has, such as the Qwen4 embedding shard), written into the catalog as `quark`.
// - Only .gguf and .txt files that are complete go up. A folder with 自用 in its name (its licence does not let us pass
//   it on) and what a NAS or a download tool leaves behind stay here.
// Runs where the files are (a NAS will do: it takes Node 20 and this repo's src/, scripts/ and catalog/), started by an
// agent Quark's tool knows, such as Claude Code or Codex. The first run opens a page to sign in; everything goes to
// that account. Safe to run again: what is there already is not uploaded or shared twice, a broken upload goes on.
import { existsSync } from 'node:fs'
import { readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { hashFile } from '../src/download.js'
import { Library } from '../src/library.js'
import { isShare } from '../src/quark.js'
import { QuarkTool } from './quark-tool.mjs'

const ROOT = '越狱模型'
const folder = process.argv[2] && resolve(process.argv[2]) // the tool runs in a folder of its own
if (!folder || !existsSync(folder)) { console.error('usage: node scripts/quark-publish.mjs <local folder, one sub-folder per model>'); process.exit(2) }
const CATALOG = new URL('../catalog/models.json', import.meta.url)
const catalog = JSON.parse(await readFile(CATALOG, 'utf8'))
const lib = new Library({ blobs: '', models: '' }, catalog.models)
const home = process.env.QUARK_HOME || join(homedir(), '.quark-publish')
const quark = new QuarkTool(home)
const say = text => console.log(`${new Date().toTimeString().slice(0, 8)} ${text}`)

/** Upload one file into a folder of the drive, going on with an upload that broke. Resolves with its id there. */
async function upload(file, name, size, parent) {
  for (let tries = 0; ; tries++) {
    const begun = (await quark.run(['upload', 'list'])).list.filter(t => t.fileName === name && t.fileSize === size && t.state !== 'success').pop()
    let shown = 0
    const onLine = (l) => { const p = l.data?.percent; if (l.type === 'progress' && p >= shown + 5) { shown = p; say(`  ${p}%`) } }
    try {
      const r = await quark.run(begun ? ['upload', 'resume', '--record-id', begun.recordId, '--file-path', file] : ['upload', file, '--parent-fid', parent], onLine)
      const fid = await quark.findIn(parent, name, size)
      if (!fid) throw new Error('the upload ended but the file is not in the drive')
      say(r.instantUpload || r.list[0]?.instantUpload ? '  Quark had this file already' : '  uploaded')
      return fid
    } catch (err) {
      if (tries >= 20 || err.signedOut) throw err
      say(`  ${err.message}; trying again`)
      await new Promise(r => setTimeout(r, 15_000))
    }
  }
}

/** 2: with a code, so that the link alone does not turn up in searches. 1: it does not run out. */
async function share(fids, title) {
  const { share_url: url, passcode } = await quark.run(['share', ...fids, '--title', title, '--url-type', '2', '--expired-type', '1'])
  return passcode ? `${url.split('?')[0]}?pwd=${passcode}` : url
}

await quark.install()
await quark.signIn()
const { fid: root } = await quark.run(['create-folder', '--dir-path', ROOT, '--parent-fid', '0'])

const builds = catalog.models.filter(m => m.uncensored)
const known = new Map(builds.flatMap(m => m.files.map(f => [basename(f.path), f])))
/** The files of a build that the plugin fetches from the share. */
const wanted = m => m.files.filter(f => lib.origin(m, f).split).map(f => basename(f.path))
const first = new Set(builds.flatMap(wanted))
const dirsHere = (await readdir(folder, { withFileTypes: true })).filter(d => d.isDirectory() && !/^[.@]|自用/.test(d.name)).map(d => d.name)
const todo = []
for (const dir of ['', ...dirsHere]) {
  for (const f of await readdir(join(folder, dir), { withFileTypes: true })) {
    if (f.isFile() && /^[^.@].*\.(gguf|txt)$/.test(f.name) && !existsSync(join(folder, dir, `${f.name}.aria2`))) todo.push({ dir, name: f.name })
  }
}
for (const t of todo) t.size = (await stat(join(folder, t.dir, t.name))).size
todo.sort((a, b) => first.has(b.name) - first.has(a.name) || a.size - b.size) // what the plugin waits for comes first

// One link for people, made as soon as something is in the folder. It is kept beside the sign-in, so that running this
// again does not make another one.
const kept = join(home, 'folder-link.txt')
const dirs = new Map([['', root]])
const there = new Map() // file name: its id in the drive
for (const [i, t] of todo.entries()) {
  if (!dirs.has(t.dir)) dirs.set(t.dir, (await quark.run(['create-folder', '--dir-path', t.dir, '--parent-fid', root])).fid)
  const file = join(folder, t.dir, t.name)
  let fid = await quark.findIn(dirs.get(t.dir), t.name, t.size)
  if (!fid) {
    const f = known.get(t.name)
    if (f && (f.size !== t.size || (await hashFile(file)) !== f.sha256)) throw new Error(`${file} is not the file the catalog means`)
    say(`${i + 1}/${todo.length} ${t.dir}/${t.name} (${(t.size / 1024 ** 3).toFixed(1)} GB)`)
    fid = await upload(file, t.name, t.size, dirs.get(t.dir))
  }
  there.set(t.name, fid)
  if (!existsSync(kept)) { await writeFile(kept, await share([root], ROOT)); say(`the folder's own link: ${await readFile(kept, 'utf8')}`) }
  for (const m of builds.filter(x => !x.quark)) {
    const names = wanted(m)
    if (!names.every(n => there.has(n))) continue
    m.quark = await share(names.map(n => there.get(n)), m.name)
    if (!isShare(m.quark)) throw new Error(`${m.id}: Quark answered with a link the plugin would not accept`)
    await writeFile(new URL('models.json.tmp', CATALOG), `${JSON.stringify(catalog, null, 2)}\n`)
    await rename(new URL('models.json.tmp', CATALOG), CATALOG)
    say(`${m.id}: its link is in catalog/models.json`)
  }
}
say(`done: ${todo.length} files in ${ROOT}`)
