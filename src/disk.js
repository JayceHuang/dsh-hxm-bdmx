// Whether the disk the plugin's data is on has room for a download or an import.
import { existsSync } from 'node:fs'
import { stat, statfs } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

/** Free space kept back when deciding whether a download fits. */
export const DISK_MARGIN = 2 * 1024 ** 3

/** The folder, or the nearest parent that already exists. */
function existing(dir) {
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}

/** { free, total } bytes of the disk a folder is on, or null when it cannot be read. */
export async function diskSpace(dir) {
  try {
    const s = await statfs(existing(dir))
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }
  } catch {
    return null
  }
}

/** Whether two folders are on one disk, where a file is linked from one into the other instead of copied. */
export async function sameDisk(a, b) {
  const [x, y] = await Promise.all([a, b].map(dir => stat(existing(dir)).catch(() => null)))
  return Boolean(x && y) && x.dev === y.dev
}

/** Bytes an import has to copy: files on the data folder's disk are hard-linked, files on another disk are copied. */
export async function importBytes(root, m, found) {
  const here = (await stat(existing(root)).catch(() => null))?.dev
  let n = 0
  for (const f of m.files) {
    const st = await stat(found.files[basename(f.path)]).catch(() => null)
    if (!st || st.dev !== here) n += f.size
  }
  return n
}

/** Refuse work that needs more disk than is free. An unreadable disk (free === null) is not held against the user. */
export function assertRoom(free, need, verb) {
  if (free !== null && need > 0 && need > free - DISK_MARGIN) {
    throw Object.assign(new Error(`硬盘空间不够：还要${verb}约 ${(need / 1024 ** 3).toFixed(1)}G，剩余约 ${(free / 1024 ** 3).toFixed(1)}G。腾出空间后再试，或者换一个小一点的模型。`), { status: 400 })
  }
}
