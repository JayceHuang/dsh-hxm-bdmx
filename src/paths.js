// Where everything lives. Plugin data sits under $DSH_HOME/local-model unless LOCAL_MODEL_HOME overrides it
// (useful on Windows when the user name contains characters some tools dislike, or to put models on a bigger disk).
import { spawn } from 'node:child_process'
import { rename as fsRename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const isWin = process.platform === 'win32'
export const isMac = process.platform === 'darwin'
export const GiB = 1024 ** 3

export function dshHome(env = process.env) {
  return env.DSH_HOME || join(homedir(), '.dsh')
}

export function dataRoot(env = process.env) {
  return env.LOCAL_MODEL_HOME || join(dshHome(env), 'local-model')
}

/** Layout under the data root. */
export function layout(root) {
  return {
    root,
    blobs: join(root, 'blobs'),
    models: join(root, 'models'),
    runtime: join(root, 'runtime'),
    logs: join(root, 'logs'),
    state: join(root, 'state.json'),
  }
}

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY'])

/**
 * fs.rename that waits out another program holding the file on Windows: an antivirus scan of a file or folder that
 * was just written (a downloaded model, the unpacked engine) makes the rename fail with EPERM, EACCES or EBUSY for a
 * few seconds. graceful-fs (npm) retries the same way, for up to a minute. Elsewhere it is plain fs.rename.
 */
export async function rename(from, to, { platform = process.platform, op = fsRename, limitMs = 30_000, wait = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let delay = 50
  let waited = 0
  for (;;) {
    try {
      return await op(from, to)
    } catch (err) {
      if (platform !== 'win32' || !BUSY.has(err?.code) || waited >= limitMs) throw err
      await wait(delay)
      waited += delay
      delay = Math.min(delay * 2, 1000)
    }
  }
}

/**
 * Run a command and capture stdout. Resolves { code, stdout, stderr }; never rejects on a non-zero exit.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{timeout?: number, cwd?: string}} [opts]
 */
export function runCapture(cmd, args, opts = {}) {
  return new Promise((resolveRun) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true })
    } catch (err) {
      resolveRun({ code: -1, stdout, stderr: String(err) })
      return
    }
    const timer = setTimeout(() => child.kill(), opts.timeout ?? 15_000)
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', err => { clearTimeout(timer); resolveRun({ code: -1, stdout, stderr: String(err) }) })
    child.on('close', code => { clearTimeout(timer); resolveRun({ code: code ?? -1, stdout, stderr }) })
  })
}
