// Register the running local model in DeepSeek Harness, the same way the Models settings page adds a
// "custom model API": a llm-pi-ai provider route pointing at our llama-server, optionally made the default model.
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

/** The provider route written into llm-pi-ai settings. */
export function providerRoute({ port, modelId, name, context }) {
  return {
    displayName: '本地模型',
    api: 'openai-completions',
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKeyEnv: KEY_ENV,
    models: [{ id: modelId, name, contextWindow: context, maxTokens: 8192, reasoningEfforts: false }],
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
