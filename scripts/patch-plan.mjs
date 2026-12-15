// Publisher tool: the byte ranges that turn an official GGUF into a community build of it (catalog `base.ranges`).
//   node scripts/patch-plan.mjs <base> <target> [tensor-list.txt]
// <base> and <target> are local files or https URLs (read with HTTP Range). The two headers must be byte-identical
// (same tensors, types and offsets), otherwise the target is not a patch of the base and the script stops.
// With two local files every tensor is compared. With a URL, name the changed tensors in a file, one per line (the
// list builders publish, e.g. NOTICE.txt): only the final SHA-256 check proves such a list, so download the result
// once (the plugin does it, or patch by hand) and confirm the hash before publishing the entry.
import { open, readFile } from 'node:fs/promises'

const [basePath, targetPath, listFile] = process.argv.slice(2)
if (!basePath || !targetPath) {
  console.log('usage: patch-plan.mjs <base> <target> [tensor-list.txt]')
  process.exit(1)
}

const isUrl = s => /^https:\/\//.test(s)

async function readAt(src, offset, len) {
  if (isUrl(src)) {
    const res = await fetch(src, { headers: { range: `bytes=${offset}-${offset + len - 1}` }, redirect: 'follow' })
    if (res.status !== 206) throw new Error(`${src}: HTTP ${res.status}, range not supported`)
    return Buffer.from(await res.arrayBuffer())
  }
  const fh = await open(src, 'r')
  try {
    const buf = Buffer.alloc(len)
    const { bytesRead } = await fh.read(buf, 0, len, offset)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

async function sizeOf(src) {
  if (isUrl(src)) {
    const res = await fetch(src, { headers: { range: 'bytes=0-0' }, redirect: 'follow' })
    await res.body?.cancel()
    return Number(String(res.headers.get('content-range')).split('/')[1])
  }
  const fh = await open(src, 'r')
  try { return (await fh.stat()).size } finally { await fh.close() }
}

/** Parse a GGUF header; returns null when `buf` is too short to hold all of it. */
function parseHeader(buf) {
  let o = 0
  const need = n => { if (o + n > buf.length) throw new RangeError('short') }
  const u32 = () => { need(4); const v = buf.readUInt32LE(o); o += 4; return v }
  const u64 = () => { need(8); const v = Number(buf.readBigUInt64LE(o)); o += 8; return v }
  const str = () => { const n = u64(); need(n); const v = buf.toString('utf8', o, o + n); o += n; return v }
  const fixed = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }
  const value = t => {
    if (fixed[t]) { need(fixed[t]); const at = o; o += fixed[t]; return t === 4 || t === 5 ? buf.readUInt32LE(at) : t === 10 || t === 11 ? Number(buf.readBigUInt64LE(at)) : null }
    if (t === 8) return str()
    if (t === 9) { const at = u32(); const n = u64(); for (let i = 0; i < n; i++) value(at); return null }
    throw new Error(`unknown GGUF value type ${t}`)
  }
  try {
    if (buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('not a GGUF file')
    o = 4
    u32()
    const nTensors = u64()
    const nKv = u64()
    let alignment = 32
    for (let i = 0; i < nKv; i++) {
      const key = str()
      const v = value(u32())
      if (key === 'general.alignment') alignment = v
    }
    const tensors = []
    for (let i = 0; i < nTensors; i++) {
      const name = str()
      const dims = u32()
      for (let d = 0; d < dims; d++) u64()
      u32()
      tensors.push({ name, offset: u64() })
    }
    return { headerBytes: o, dataStart: Math.ceil(o / alignment) * alignment, tensors }
  } catch (err) {
    if (err instanceof RangeError) return null
    throw err
  }
}

async function header(src) {
  for (let len = 16 << 20; ; len *= 2) {
    const buf = await readAt(src, 0, len)
    const h = parseHeader(buf)
    if (h) return { ...h, raw: buf.subarray(0, h.headerBytes) }
    if (buf.length < len) throw new Error(`${src}: header runs past the end of the file`)
  }
}

const [hb, ht] = await Promise.all([header(basePath), header(targetPath)])
const size = await sizeOf(targetPath)
if (size !== await sizeOf(basePath)) throw new Error('the two files differ in size: not a patch')
if (!hb.raw.equals(ht.raw)) throw new Error('the two headers differ: not a patch of this base')

// Each tensor runs to the next one's offset; the last one to the end of the file.
const sorted = [...ht.tensors].sort((a, b) => a.offset - b.offset)
if (new Set(ht.tensors.map(t => t.name)).size !== ht.tensors.length) throw new Error('duplicate tensor names: cannot tell which bytes belong to which')
const spans = new Map(sorted.map((t, i) => [t.name, [ht.dataStart + t.offset, (i + 1 < sorted.length ? sorted[i + 1].offset + ht.dataStart : size) - (ht.dataStart + t.offset)]]))

let changed
if (listFile) {
  changed = [...new Set((await readFile(listFile, 'utf8')).split('\n').map(l => l.trim()).filter(l => spans.has(l)))]
  if (!changed.length) throw new Error('no tensor in the list is in this file')
} else {
  if (isUrl(basePath) || isUrl(targetPath)) throw new Error('comparing tensors needs two local files; pass a tensor list for URLs')
  // The padding between the header and the first tensor belongs to no tensor: it must match too.
  const pad = [hb.headerBytes, ht.dataStart - hb.headerBytes]
  if (pad[1] > 0 && !(await readAt(basePath, ...pad)).equals(await readAt(targetPath, ...pad))) throw new Error('the padding after the header differs: not a patch')
  changed = []
  for (const [name, [offset, len]] of spans) {
    const [a, b] = await Promise.all([readAt(basePath, offset, len), readAt(targetPath, offset, len)])
    if (!a.equals(b)) changed.push(name)
  }
}

const ranges = changed.map(n => spans.get(n)).sort((a, b) => a[0] - b[0])
const bytes = ranges.reduce((a, r) => a + r[1], 0)
console.error(`${changed.length} tensor(s), ${(bytes / 1e6).toFixed(1)} MB of ${(size / 1e9).toFixed(1)} GB`)
console.log(JSON.stringify(ranges))
