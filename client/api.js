// Talk to the host half (/local-model/*). Paths are relative so they work under any DSH base URL.
const BASE = 'local-model/'

async function handle(res) {
  const data = await res.json().catch(() => ({}))
  // status: so a caller can tell an answer that says no from a reply that never came.
  if (!res.ok) throw Object.assign(new Error(data.error || `请求失败（${res.status}）`), { status: res.status })
  return data
}

export function get(path, params) {
  const qs = params ? `?${new URLSearchParams(params)}` : ''
  return fetch(BASE + path + qs).then(handle)
}

export function post(path, body) {
  return fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then(handle)
}

export const GB = 1024 ** 3
/** Sizes under 1 GB in MB: the 36 MB engine download read "0.0G / 0.0G". */
export const gb = bytes => bytes < GB ? `${Math.round(bytes / 1024 ** 2)}MB` : `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1)}G`
export const isRunning = job => job && job.status === 'running'
/** One sentence for a failed job. Download errors already start with "下载失败", so the label is not repeated. */
export const jobError = job => (job.error.startsWith('下载失败') ? job.error : `${job.label}没有成功：${job.error}`)
