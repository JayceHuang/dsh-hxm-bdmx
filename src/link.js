// Register the running local model in DeepSeek Harness, the same way the Models settings page adds a
// "custom model API": a llm-pi-ai provider route pointing at our llama-server, optionally made the default model.
import { compactionRule } from './compact.js'

export const PROVIDER = 'local-model'
export const KEY_ENV = 'DSH_LOCAL_MODEL_KEY'
const PI_AI = 'llm-pi-ai'
const DEFAULT_MODEL = 'agent-default-model'

/** llm-pi-ai refuses routes without a credential; llama-server does not check it, so any value works. */
export function ensureKey(env = process.env, key) {
  if (key) env[KEY_ENV] = key
  else if (!env[KEY_ENV]) env[KEY_ENV] = 'local'
}

/**
 * The environment of the plugin process does not reach the model call (DSH resolves credentials through its
 * credentials service), so store the placeholder there, as the Models settings page does for a typed key.
 */
async function ensureStoredKey(ctx, key) {
  const credentials = ctx.get('credentials')
  if (!credentials) return
  if (key) return credentials.set(KEY_ENV, key)
  const info = await credentials.describe(KEY_ENV)
  if (!info?.configured) await credentials.set(KEY_ENV, 'local')
}

/** Longest reply DSH asks for; it reserves this much of the window. */
export const REPLY_TOKENS = 8192
/** Room DSH's compaction keeps free for its own summary on top of the reply, whatever the window (its default). */
const DSH_HEADROOM = 65536

/**
 * The window we tell DSH, which is larger than the one llama-server really has.
 * DSH shortens a long conversation by itself (a summary replaces the older part) once it passes
 * min(window x 0.8, window - reply - 65536). That rule is made for online models with huge windows: told the real
 * 65536 it comes out below zero, DSH logs a warning and never shortens anything ahead of time. The conversation grows
 * until llama-server refuses it; the one rescue DSH then tries sends the whole history for a summary, which no longer
 * fits either. So we state the window that makes the rule start at 75% of the real one.
 * Measured 2026-12-17 on DSH 0.3.0-rc.3 (0.2.2-rc.5 has the same rule in its source), Qwen4 35B, llama-server at
 * 65536, 13 turns of about 5K tokens:
 *   told 65536: nothing shortened, turn 10 failed with CONTEXT_WINDOW_EXCEEDED;
 *   told 122880: shortened at 49K (twice, about a minute each), all 13 turns answered, never above 53.3K.
 * Should DSH fix its rule, the worst case is the old behaviour: it would again only react after a refusal.
 * Since 2026-12-18 this is the fallback: where DSH takes a rule for our model (compact.js) the real window is stated.
 * 32768 stays as it is: DSH keeps 16% of what it was told as recent messages, about 14K here, and its own
 * instructions take about 19K, so a shortened conversation would still not fit.
 */
export function statedWindow(context) {
  return context >= 65536 ? Math.floor(context * 0.75) + REPLY_TOKENS + DSH_HEADROOM : context
}

/**
 * How long DSH waits for the next piece of a reply before it cuts the request (its own default is 5 minutes).
 * While llama-server reads a long prompt it only sends keep-alive comments, which DSH does not count: measured
 * 2026-12-19, 26K tokens took 170 s on 4 CPU threads, so a slower machine passes 5 minutes and every turn is cut
 * and resent. A retry does carry on from what was read (cache_n 12288 of 24K), but each cut costs a round trip and
 * the retries run out. Older DSH builds ignore the field.
 */
export const STREAM_IDLE_MS = 30 * 60_000

/** The provider route written into llm-pi-ai settings. `real`: DSH shortens by our own rule, state the window as it is. */
export function providerRoute({ port, modelId, name, context, real = false }) {
  return {
    displayName: '本地模型',
    api: 'openai-completions',
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKeyEnv: KEY_ENV,
    streamIdleTimeoutMs: STREAM_IDLE_MS,
    models: [{ id: modelId, name, contextWindow: real ? context : statedWindow(context), maxTokens: REPLY_TOKENS, reasoningEfforts: false }],
  }
}

function settingsOf(ctx) {
  const settings = ctx.get('settings')
  if (!settings) throw new Error('这个版本的 DSH 没有开放设置接口，请在「设置 → 模型」里手动添加自定义模型 API')
  return settings
}

function describe(settings, ns) {
  return settings.describe({ redactSecrets: true }).find(d => d.ns === ns) || null
}

/**
 * Does `write` again for as long as DSH keeps its settings locked: the whole time another plugin is being installed,
 * updated or removed. A write gives up after 2 seconds then ("timed out waiting for the writer lock", 0.2.2 and 0.3).
 */
export async function whenUnlocked(write, { signal, tries = 30, pause = 2000 } = {}) {
  for (;;) {
    try { return await write() } catch (err) {
      if (--tries <= 0 || !/writer lock/.test(err?.message)) throw err
      await new Promise((resolve) => { setTimeout(resolve, pause).unref() }) // must not keep a closing DSH alive
      if (signal?.aborted) throw err
    }
  }
}

/**
 * Write the route; optionally make it the default model for new conversations.
 * @returns {Promise<{registered:boolean, isDefault:boolean, previousDefault?:any, defaultError?:string}>}
 */
export async function registerModel(ctx, route, { makeDefault, apiKey }) {
  ensureKey(process.env, apiKey)
  await ensureStoredKey(ctx, apiKey)
  const settings = settingsOf(ctx)
  const pi = describe(settings, PI_AI)
  if (!pi) throw new Error('DSH 里没有找到 llm-pi-ai 模块，无法添加自定义模型')
  await settings.mutate(PI_AI, [{ op: 'set', path: ['providers', PROVIDER], value: route }], pi.revision)
  if (!makeDefault) return { registered: true, isDefault: false }
  const modelId = route.models[0].id
  try {
    const dm = describe(settings, DEFAULT_MODEL)
    if (!dm) throw new Error('没有找到默认模型设置')
    const previous = dm.value?.provider === PROVIDER ? null : { ...(dm.value || {}) }
    // Drop any reasoningEffort left by the previous default (e.g. "high" for DeepSeek): our route declares no
    // reasoning levels, and DSH rejects every turn with UNSUPPORTED_REASONING_EFFORT if one is set.
    await settings.mutate(DEFAULT_MODEL, [
      { op: 'set', path: ['provider'], value: PROVIDER },
      { op: 'set', path: ['model'], value: modelId },
      { op: 'unset', path: ['reasoningEffort'] },
    ], dm.revision)
    return { registered: true, isDefault: true, previousDefault: previous }
  } catch (err) {
    return { registered: true, isDefault: false, defaultError: `已添加，但没能设成默认模型（${err.message}）。可以在对话框的模型选择里选「本地模型」。` }
  }
}

/**
 * Remove our route. If we are the default model, give the default back: the saved previous one, or no default at
 * all, so DSH never keeps pointing at a provider that no longer exists.
 * @returns {Promise<boolean>} whether the default model was handed back
 */
export async function unregisterModel(ctx, previousDefault) {
  const settings = ctx.get('settings')
  if (!settings) return false
  let restored = false
  const dm = describe(settings, DEFAULT_MODEL)
  if (dm?.value?.provider === PROVIDER) {
    const prev = previousDefault?.provider ? previousDefault : null
    const ops = prev
      ? [
          { op: 'set', path: ['provider'], value: prev.provider },
          { op: 'set', path: ['model'], value: prev.model },
          prev.reasoningEffort ? { op: 'set', path: ['reasoningEffort'], value: prev.reasoningEffort } : { op: 'unset', path: ['reasoningEffort'] },
        ]
      : [{ op: 'unset', path: ['provider'] }, { op: 'unset', path: ['model'] }, { op: 'unset', path: ['reasoningEffort'] }]
    await settings.mutate(DEFAULT_MODEL, ops, dm.revision)
    restored = true
  }
  const pi = describe(settings, PI_AI)
  if (pi?.value?.providers?.[PROVIDER]) await settings.mutate(PI_AI, [{ op: 'unset', path: ['providers', PROVIDER] }], pi.revision)
  return restored
}

/** What DSH currently knows about us. */
export function linkStatus(ctx) {
  const settings = ctx.get('settings')
  if (!settings) return { available: false }
  const route = describe(settings, PI_AI)?.value?.providers?.[PROVIDER] || null
  const dm = describe(settings, DEFAULT_MODEL)?.value || {}
  return {
    available: true,
    registered: Boolean(route),
    modelId: route?.models?.[0]?.id || null,
    baseURL: route?.baseURL || null,
    isDefault: dm.provider === PROVIDER,
  }
}

/**
 * The host link Desk uses: how the running model is made available to the app around it. Another host (WorkBuddy)
 * passes its own object with the same shape.
 */
export function dshLink(ctx) {
  // DSH shortens long conversations by our own rule where it takes one; only then is the real window stated.
  const compaction = compactionRule(ctx, PROVIDER)
  return {
    host: 'DSH',
    status: () => linkStatus(ctx),
    register: (info, opts) => whenUnlocked(() => registerModel(ctx, providerRoute({ ...info, real: compaction.use(info.modelId, info.context) }), opts), { signal: opts.signal }),
    unregister: previousDefault => {
      compaction.drop()
      return unregisterModel(ctx, previousDefault)
    },
  }
}
