// "提建议": a wish or a complaint the user types, with a WeChat ID or an email address so the publisher can write back. It goes to bdmx.ai
// only when the user presses send, whatever the reporting switches say: it is a message, not telemetry.
// This is the one thing the plugin sends that names a person, so it carries no install number and no monthly number:
// nothing in it points at the anonymous speed results and counts of this computer.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { accepted, computerInfo } from './bench.js'
import { detectHardware } from './hardware.js'
import { PLUGIN_DIR } from './paths.js'

export const SUGGEST_URL = 'https://bdmx.ai/api/local-model/suggest'
export const SUGGEST_VERSION = 1
export const NEED_MAX = 2000
/**
 * How to reach the user: a WeChat ID or an email address, whichever they prefer to give. Blanks and invisible
 * characters are dropped first: copied from a WeChat profile an ID often carries a zero-width space, which the site
 * would refuse while the user sees nothing wrong.
 */
export const cleanContact = v => (typeof v === 'string' ? v.replace(/[\s\p{C}]/gu, '') : '')
const EMAIL = /^[^@]+@[^@]+\.[^@]+$/
/** Null when fine, else what to tell the user. Anything with an @ is meant as an email address. */
export function contactProblem(contact) {
  if (!/^.{2,80}$/u.test(contact)) return '请填写微信号或邮箱，方便我们联系你'
  if (contact.includes('@') && !EMAIL.test(contact)) return '邮箱好像没写全，请检查一下'
  return null
}

const PLUGIN_VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version
const fail = (message, status) => Object.assign(new Error(message), { status })

/** Everything one message sends, and nothing else. The computer is described so the wish can be read in context. */
export function suggestPayload({ contact, need, hw }) {
  const c = hw ? computerInfo(hw) : null
  return {
    v: SUGGEST_VERSION, plugin: PLUGIN_VERSION, contact, need,
    computer: c ? { os: c.os, arch: c.arch, ramGB: c.ramGB, gpuKind: c.gpuKind, gpu: c.gpu, vramGB: c.vramGB } : null,
  }
}

/**
 * Check what was typed and send it. Throws with a sentence the page can show; the page keeps the text, so the user
 * can press send again.
 */
export async function sendSuggestion(desk, body, { url, fetchImpl = fetch, detect = detectHardware } = {}) {
  const need = typeof body?.need === 'string' ? body.need.trim() : ''
  const contact = cleanContact(body?.contact)
  if (!need) throw fail('请写一下你的建议', 400)
  if (need.length > NEED_MAX) throw fail(`内容太长了，请控制在 ${NEED_MAX} 字以内`, 400)
  const problem = contactProblem(contact)
  if (problem) throw fail(problem, 400)
  const hw = await detect().catch(() => null)
  let res
  try {
    res = await fetchImpl(url || desk?.suggestUrl || SUGGEST_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(suggestPayload({ contact, need, hw })),
      redirect: 'error', signal: AbortSignal.timeout(10000),
    })
  } catch {
    throw fail('没连上 bdmx.ai，你写的内容还在，过一会儿再点一次发送', 502)
  }
  // 429 comes with a sentence written for the user ("提交太频繁了"). Any other refusal is about something the user
  // cannot change (a field of the computer description), so it gets a plain sentence instead of the server's words.
  const answer = res.status === 429 ? await res.clone().json().catch(() => null) : null
  if (await accepted(res)) return { ok: true }
  const why = typeof answer?.error === 'string' ? answer.error.slice(0, 60) : ''
  if (why) throw fail(`没有发出去：${why}`, 502)
  // The site said no to what was sent (4xx): sending the same again cannot help, a newer plugin may.
  if (res.status >= 400 && res.status < 500) throw fail('没有发出去，网站没有收下这条内容。你写的内容还在，先复制一份，更新插件后再发；还不行就到 bdmx.ai 的交流群里告诉我们', 502)
  throw fail('没有发出去，你写的内容还在，过一会儿再点一次发送', 502)
}
