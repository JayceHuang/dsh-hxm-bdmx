// When DSH shortens a long conversation on our model: a per-model rule put straight into DSH's compaction services.
//
// DSH (compaction-basic) starts at min(window x 0.8, window - reply - headroom) with a headroom of 65536, which is
// below zero on a local window; `modelPolicies` gives one model its own numbers (DSH 0.2.1-alpha.4 and later). That
// setting is out of a plugin's reach the regular way, checked 2026-12-18 on DSH 0.3.0-rc.4: it is not among the
// namespaces of the settings service, and a bundle patch can only replace a whole agent preset (33 plugins became 1).
// The running services read their `config` anew at every check, so the rule is put there. It lives in memory only:
// put again on every model start, and at the start of a turn into any service DSH has built since (an edited preset).
//
// DSH 0.4 starts at min(window x 0.9, window - 32768) instead and checks more (MIN_SUMMARY_TOKENS below); the rule goes
// in the same way, checked 2026-12-31 on 0.4.0-rc.2 and 0.4.1-alpha.1.
//
// Nothing here is a public interface of DSH. Whenever a service cannot take the rule, policyFor() answers false and
// the caller keeps the older way (a larger stated window, statedWindow in link.js).
import { REPLY_TOKENS } from './link.js'

const SERVICE = 'compaction'
/** Where shortening starts, as a share of the real window: what 0.1.10 reached with the stated window. */
const THRESHOLD_RATIO = 0.75
/** Room kept beyond the reply. Small, so the ratio above decides on every window from 65536 up. */
const HEADROOM_TOKENS = 4096
/**
 * How much of the newest conversation stays word for word, in DSH's own count: 4 characters a token. Chinese is about
 * 1.3 characters a token, so the same text counts a third of what it is. DSH's default (16% of the window less the
 * reply, 18K told 122880) then kept 55K of real conversation, found nothing old enough to shorten and ran into the
 * limit: 13 turns of 5K tokens of Chinese on a 65536 window, DSH 0.3.0-rc.4, 2026-12-18, failed from turn 10 on with
 * the stated window of 0.1.10 as well as with this rule and that default. 4096 is at most about 13K real tokens of
 * Chinese, and 4K of English.
 */
const RETAIN_TOKENS = 4096
/**
 * DSH 0.4 does not shorten at all unless this much is left for the summary, and by default asks for 16384: more than
 * the reply our window has room for. It works the default out from maxTokens only for rules it loads itself, so ours has
 * to say it. Seen 2026-12-31 on 0.4.0-rc.2 without it: 65536 window, rule in place, nothing shortened up to 58K.
 * Older versions do not read it. Half the reply, so one large message past the threshold still leaves enough.
 */
const MIN_SUMMARY_TOKENS = 4096

/** The rule for one model on a window of `context` tokens. Null below 65536: see statedWindow for why 32768 is left alone. */
export function policyOf(provider, model, context) {
  if (!(context >= 65536)) return null
  return {
    provider,
    model,
    thresholdRatio: THRESHOLD_RATIO,
    headroomTokens: HEADROOM_TOKENS,
    // The longest summary; unset it would follow the headroom, which a thinking model can use up before it writes one.
    maxTokens: REPLY_TOKENS,
    minSummaryTokens: MIN_SUMMARY_TOKENS,
    retainTokens: RETAIN_TOKENS,
    // DSH 0.4 keeps no messages but quotes the newest ones in the summary, counted the same way (default: 16%).
    quoteTokens: RETAIN_TOKENS,
  }
}

/** Every compaction service DSH runs: one per agent preset (each in its own isolated group), or one at the top. */
function services(ctx) {
  const found = []
  const store = ctx?.reflect?.store
  if (!store) return found
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key]
    if (impl?.name === SERVICE && impl.value) found.push(impl.value)
  }
  return found
}

/** A service that knows per-model rules (older DSH has no `modelPolicies` and is left untouched). */
const takesPolicies = service => Array.isArray(service.config?.modelPolicies)

/** One service's config with our rule replaced (or with `policy` null, taken away). The config is frozen: a new one. */
function withPolicy(config, provider, policy) {
  const others = config.modelPolicies.filter(p => p.provider !== provider)
  return Object.freeze({ ...config, modelPolicies: Object.freeze(policy ? [...others, Object.freeze({ ...policy })] : others) })
}

/**
 * Put (or with `policy` null, take away) our rule in every compaction service: in all of them or in none, since the
 * window stated to DSH is one number and must go with one way of shortening.
 * @returns {boolean} true when DSH now shortens by this rule everywhere, so the real window can be stated.
 */
export function setPolicy(ctx, provider, policy) {
  let all = []
  let before = []
  try {
    all = services(ctx)
    before = all.map(service => service.config)
    const everywhere = all.length > 0 && all.every(takesPolicies)
    for (const service of all.filter(takesPolicies)) service.config = withPolicy(service.config, provider, everywhere ? policy : null)
    return everywhere && Boolean(policy)
  } catch (err) {
    // Half written would be worse than not at all: the services that took the rule would start by it at a window
    // DSH was not told.
    all.forEach((service, i) => { try { service.config = before[i] } catch { /* a service that cannot be written was not changed either */ } })
    ctx?.logger?.('local-model')?.warn?.(`compaction rule not set: ${err.message}`)
    return false
  }
}

/**
 * The rule of the model that is running, kept in force: put by use(), taken away by drop(), and put into every
 * compaction service DSH builds later (a preset that was edited gets a new one, without our rule).
 */
export function compactionRule(ctx, provider) {
  let policy = null
  /** Later services only gain the rule. It is never taken out here: the route already states the real window. */
  const fill = () => {
    if (!policy) return
    try {
      for (const service of services(ctx).filter(takesPolicies)) {
        if (!service.config.modelPolicies.some(p => p.provider === provider && p.model === policy.model)) service.config = withPolicy(service.config, provider, policy)
      }
    } catch (err) {
      ctx?.logger?.('local-model')?.warn?.(`compaction rule not added to a new service: ${err.message}`)
    }
  }
  // DSH tells a top-level plugin nothing when it builds a compaction service inside a preset (checked on 0.3.0-rc.4:
  // five appeared, no 'internal/service' event came), so they are looked over when a turn starts.
  ctx?.on?.('session/event', (_session, event) => {
    if (event?.type === 'turn/start') fill()
  })
  return {
    /** @returns {boolean} whether DSH shortens by our rule now, so the route may state the real window */
    use(model, context) {
      policy = policyOf(provider, model, context)
      const set = setPolicy(ctx, provider, policy)
      // Not set: the route states the larger window, and a rule made for the real one must not arrive later.
      if (!set) policy = null
      return set
    },
    drop() {
      policy = null
      setPolicy(ctx, provider, null)
    },
  }
}
