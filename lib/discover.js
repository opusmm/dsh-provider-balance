/**
 * Discover model-provider routes from DSH's own configuration.
 *
 * Sources, in increasing precedence:
 *   1. @deepseek-ai/dsh-llm-pi-ai  `providers` dictionary (synced Config)
 *   2. @deepseek-ai/dsh-llm-pi-ai/provider rows in the active profile
 *   3. routes registered on the `llm` service (names only)
 *   4. this plugin's own `config.providers` dictionary (overrides / extra entries)
 *
 * Only public, non-secret fields leave this module. API keys are resolved
 * separately through the credentials service at query time.
 */

import { detectPreset, PRESET_DEFAULTS } from './adapters.js'

const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'
const PI_AI_PROVIDER_ROW = '@deepseek-ai/dsh-llm-pi-ai/provider'
const DEEPSEEK_ADAPTER_ROW = '@deepseek-ai/dsh-llm-deepseek'

const clampInt = (value, fallback, min, max) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    refreshIntervalSec: clampInt(c.refreshIntervalSec, 60, 5, 3600),
    cacheTtlSec: clampInt(c.cacheTtlSec, 45, 0, 600),
    timeoutMs: clampInt(c.timeoutMs, 10000, 1000, 30000),
    dockChip: c.dockChip !== false,
    providers: isPlainObject(c.providers) ? c.providers : {},
  }
}

export function publicConfig(config) {
  return {
    refreshIntervalSec: config.refreshIntervalSec,
    dockChip: config.dockChip,
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function safe(fn, fallback) {
  try {
    const value = fn()
    return value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

function str(v) {
  return typeof v === 'string' ? v.trim() : ''
}

/** Adapter-facing fields a provider profile may carry directly. */
const BALANCE_FIELDS = [
  'preset', 'adapter', 'url', 'amount', 'currency', 'currencyPath', 'responsePath',
  'method', 'body', 'auth', 'headers', 'breakdown', 'userId', 'userIdEnv',
  'quotaPerUnit', 'consoleURL', 'pageUrl', 'selector', 'anchorText', 'domCacheTtlSec',
]

/** Copy only the balance-adapter fields of one provider profile. */
function balanceFieldsOf(profile) {
  const out = {}
  if (!isPlainObject(profile)) return out
  for (const key of BALANCE_FIELDS) {
    if (profile[key] !== undefined && profile[key] !== null) out[key] = profile[key]
  }
  return out
}

/** Read pi-ai's volatile `providers` dictionary from the synced Config. */
export function readPiAiDictionary(ctx) {
  const synced = safe(() => ctx.get('config')?.resolveConfigByPackage(PI_AI), undefined)
  const ref = synced?.providers
  if (!ref) return {}
  let value
  if (typeof ref.get === 'function') {
    value = safe(() => ref.get(), undefined)
  } else if (typeof ref.snapshot === 'function') {
    const snapshot = safe(() => ref.snapshot(), undefined)
    value = snapshot?.value ?? snapshot
  } else {
    value = ref
  }
  return isPlainObject(value) ? value : {}
}

/** Read effective configs of addressable profile rows; tolerant of missing configEditor. */
export function readConfigRows(ctx) {
  const editor = safe(() => ctx.get('configEditor'), undefined)
  if (!editor) return []
  const configuration = safe(() => editor.configuration(), undefined)
  if (Array.isArray(configuration)) {
    return configuration.map((row) => {
      const override = isPlainObject(row?.override) && Object.keys(row.override).length > 0 ? row.override : null
      const inherited = isPlainObject(row?.inherited) ? row.inherited : {}
      return {
        id: str(row?.entry?.options?.id),
        name: str(row?.entry?.options?.name ?? row?.entry?.name),
        config: override ?? inherited,
      }
    })
  }
  const entries = safe(() => editor.entries(), [])
  return (Array.isArray(entries) ? entries : []).map((entry) => ({
    id: str(entry?.options?.id),
    name: str(entry?.options?.name ?? entry?.name),
    config: isPlainObject(entry?.options?.config) ? entry.options.config : (isPlainObject(entry?.config) ? entry.config : {}),
  }))
}

/**
 * Build the normalized provider route list.
 * @returns {Array<ReturnType<typeof normalizeRoute>>}
 */
export function discoverRoutes(ctx, config) {
  const profiles = new Map()
  const registered = new Map()

  // 1. pi-ai providers dictionary
  for (const [id, profile] of Object.entries(readPiAiDictionary(ctx))) {
    if (id && isPlainObject(profile)) profiles.set(id, { ...profile })
  }

  // 2. provider rows + the direct DeepSeek adapter row
  let deepseekOfficial = null
  for (const row of readConfigRows(ctx)) {
    if (!isPlainObject(row.config)) continue
    if (row.name === PI_AI && isPlainObject(row.config.providers)) {
      // Fallback when the synced Config reference is unavailable: the adapter
      // row still carries the same `providers` dictionary.
      for (const [id, profile] of Object.entries(row.config.providers)) {
        if (id && isPlainObject(profile)) profiles.set(id, { ...(profiles.get(id) ?? {}), ...profile })
      }
    } else if (row.name === PI_AI_PROVIDER_ROW && str(row.config.provider)) {
      const { provider, ...profile } = row.config
      profiles.set(str(provider), { ...(profiles.get(str(provider)) ?? {}), ...profile })
    } else if (row.name === DEEPSEEK_ADAPTER_ROW) {
      // Only surface the direct adapter when the profile actually configures it.
      if ('apiKeyEnv' in row.config || 'baseURL' in row.config) deepseekOfficial = { ...row.config }
    }
  }

  // 3. registered routes (names only). The official DeepSeek account route is
  //    excluded: its balance is the built-in Settings → Account card's job.
  const infos = safe(() => ctx.get('llm')?.listProviders?.() ?? [], [])
  for (const info of Array.isArray(infos) ? infos : []) {
    const id = info && str(info.id)
    if (!id) continue
    registered.set(id, { name: str(info.name) })
    if (!profiles.has(id)) profiles.set(id, {})
  }
  // The signed-in DeepSeek account keeps its wallet in DSH's own account service;
  // expose it even when the deepseek-account model route itself is not enabled.
  if (safe(() => ctx.get('deepseekAccount'), undefined) && !profiles.has('deepseek-account')) {
    profiles.set('deepseek-account', {})
  }

  // 4. manual providers / overrides from plugin config
  for (const [id, override] of Object.entries(config.providers)) {
    if (id && isPlainObject(override)) {
      profiles.set(id, { ...(profiles.get(id) ?? {}), ...override })
    }
  }

  // Route-name → catalog directory default (display name, default baseURL, native auth env)
  const directory = safe(() => ctx.get('llm')?.listConfigurableProviders?.() ?? [], [])
  const dirById = new Map()
  for (const entry of Array.isArray(directory) ? directory : []) {
    if (entry && str(entry.provider)) dirById.set(str(entry.provider), entry)
  }

  if (deepseekOfficial && !profiles.has('deepseek-official')) profiles.set('deepseek-official', deepseekOfficial)

  const routes = []
  for (const [id, profile] of profiles.entries()) {
    const dir = dirById.get(id)
    const reg = registered.get(id)
    // Balance settings may also arrive through the models dictionary (for example
    // an operator row that carries `preset` / `url` / `auth`), so keep a whitelist
    // of adapter fields from the profile and layer the plugin config on top.
    const override = { ...balanceFieldsOf(profile), ...(isPlainObject(config.providers[id]) ? config.providers[id] : {}) }
    const isAccountRoute = id === 'deepseek-account'
    const displayName = str(profile.displayName) || str(dir?.displayName) || str(reg?.name) || (isAccountRoute ? 'DeepSeek 官方账号' : id)
    let baseURL = str(profile.baseURL) || str(dir?.defaultBaseURL) || ''
    const consoleURL = str(profile.consoleURL) || str(override.consoleURL) || ''

    // Preset resolution: special account route → explicit preset/adapter override → auto detection.
    let preset = null
    let presetSource = 'none'
    const explicit = str(profile.preset || profile.adapter).toLowerCase()
    if (explicit) {
      preset = explicit
      presetSource = 'config'
    } else if (isAccountRoute) {
      preset = 'deepseek-account'
      presetSource = 'account'
    } else {
      const detected = detectPreset({ id, baseURL })
      preset = detected.preset
      presetSource = detected.source
    }
    if (!baseURL && preset && PRESET_DEFAULTS[preset]) baseURL = PRESET_DEFAULTS[preset]

    // Credential references: override first, then route profile, then native auth env names.
    const nativeAuthEnvRaw = Array.isArray(dir?.nativeAuth?.env) ? dir.nativeAuth.env.filter((e) => typeof e === 'string') : []
    const nativeAuthEnv = isAccountRoute ? [] : nativeAuthEnvRaw
    const apiKeyEnv = isAccountRoute ? '' : str(profile.apiKeyEnv)

    // Only New-API style relay presets can use the site-account login form.
    const loginSupported = ['auto', 'openai-billing', 'litellm', 'new-api', 'new-api-token'].includes(preset || '')
    const consoleCaptureSupported = !isAccountRoute

    // Request headers: route headers + override headers (values never leave the host).
    const requestHeaders = {}
    if (isPlainObject(profile.headers)) {
      for (const [k, v] of Object.entries(profile.headers)) if (typeof v === 'string') requestHeaders[k] = v
    }

    routes.push({
      id,
      displayName,
      baseURL,
      consoleURL,
      api: str(profile.api),
      modelsCount: Array.isArray(profile.models) ? profile.models.length : 0,
      apiKeyEnv,
      nativeAuthEnv,
      keyRef: apiKeyEnv || nativeAuthEnv[0] || '',
      preset,
      presetSource,
      loginSupported,
      consoleCaptureSupported,
      requestHeaders,
      override,
      overrideKeys: Object.keys(override).filter((k) => !['apiKeyEnv'].includes(k)),
    })
  }

  // Current provider first, then configured order.
  return routes
}

/** Resolve the first usable API key reference for one route. Never logs the value. */
export async function resolveApiKey(ctx, route) {
  const refs = []
  const add = (ref) => { if (typeof ref === 'string' && ref.trim() && !refs.includes(ref.trim())) refs.push(ref.trim()) }
  add(route.override?.apiKeyEnv)
  add(route.apiKeyEnv)
  for (const ref of route.nativeAuthEnv ?? []) add(ref)
  const credentials = safe(() => ctx.get('credentials'), undefined) ?? ctx.credentials
  for (const ref of refs) {
    const resolved = await safeAsync(() => credentials?.resolve?.(ref), undefined)
    const value = typeof resolved === 'string' ? resolved : resolved?.value
    if (typeof value === 'string' && value.trim()) return { key: value.trim(), ref }
  }
  return { key: null, ref: refs[0] ?? null }
}

async function safeAsync(fn, fallback) {
  try {
    const value = await fn()
    return value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

/** Current default model selection if available. */
export function readCurrentSelection(ctx) {
  const sel = safe(() => ctx.get('agentDefaultModel')?.currentSelection?.(), undefined)
  if (!sel || !str(sel.provider)) return null
  return {
    provider: str(sel.provider),
    model: str(sel.model),
    reasoningEffort: str(sel.reasoningEffort) || undefined,
  }
}
