/**
 * dsh-provider-balance — Host half.
 *
 * Exposes a single loopback/authenticated JSON route for the Client half:
 *   POST /provider-balance/rpc  { method: 'snapshot' | 'refresh', payload?: {} }
 *
 * The route reads configured provider routes from DSH, resolves their API keys
 * through the credentials seam, queries each provider's balance endpoint with a
 * short timeout, and caches the result in memory. Keys never leave the Host.
 */

import { randomUUID } from 'node:crypto'
import {
  normalizeConfig, publicConfig, discoverRoutes, resolveApiKey, readCurrentSelection,
} from './lib/discover.js'
import { queryBalance, PRESET_LABELS, toDecimalString } from './lib/adapters.js'
import { normalizeSiteOrigin, readSiteMeta, probeSiteProtocol, loginWithPassword, fetchSelf } from './lib/newapi-auth.js'
import {
  parseRawRequest, extractAuth, extractExtraHeaders, replayRequest,
  findBalanceCandidates, findCurrencyCandidates, matchBalanceByExample,
  stripQuerySecret, RequestImportError,
} from './lib/request-import.js'
import { BrowserLoginSession, resolveBrowserExecutable } from './lib/browser-login.js'
import {
  BrowserCaptureSession, queryBrowserDomBalance, profileDirFor, hasSavedProfile, clearSavedProfile,
} from './lib/browser-capture.js'

export const name = 'dsh-provider-balance'
export const inject = ['webServer', 'credentials']

const ROUTE = '/provider-balance/rpc'
const BODY_LIMIT = 64 * 1024
const VERSION = '0.4.0'

/** A failure whose message is safe to show in the settings UI. */
class RpcError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RpcError'
    this.code = code
  }
}

/** Credential reference name used for a provider's New-API access token. */
export function newApiTokenRef(providerId) {
  return 'PROVIDER_BALANCE_' + String(providerId).toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_TOKEN'
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const cache = new Map()
  const runtime = new Map()
  const inflight = new Map()
  const browserSessions = new Map()
  const captureSessions = new Map()
  const lifetime = new AbortController()
  const MIN_FORCE_INTERVAL_MS = 6000
  const MIN_DOM_FORCE_INTERVAL_MS = 15000
  const MIN_DOM_CACHE_TTL_MS = 300000
  const MAX_BACKOFF_MS = 300000
  let domQueue = Promise.resolve()

  function enqueueDomTask(fn) {
    const run = domQueue.then(() => fn(), () => fn())
    domQueue = run.catch(() => {})
    return run
  }

  ctx.effect(() => () => {
    lifetime.abort()
    for (const rec of browserSessions.values()) {
      try { rec.session.close() } catch { /* ignore */ }
    }
    browserSessions.clear()
    for (const rec of captureSessions.values()) {
      try { rec.session.close({ keepProfile: false }) } catch { /* ignore */ }
    }
    captureSessions.clear()
  }, 'provider-balance: inflight requests and browser sessions')

  function sanitizeExtraHeaders(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const out = {}
    let count = 0
    for (const [k, v] of Object.entries(raw)) {
      if (count >= 16) break
      const name = String(k || '').trim()
      const lower = name.toLowerCase()
      if (!name || !/^[A-Za-z0-9-]+$/.test(name)) continue
      if (lower === 'authorization' || lower === 'cookie') continue
      if (typeof v !== 'string' || !v.trim() || v.length > 1024 || /[\r\n]/.test(v)) continue
      out[name] = v.trim()
      count += 1
    }
    return count > 0 ? out : undefined
  }

  /** Non-secret snapshot of a route's custom / browser-dom config for UI echo. */
  function publicRouteConfig(route) {
    const ov = route && route.override && typeof route.override === 'object' ? route.override : {}
    if (route.preset === 'custom') {
      const auth = ov.auth && typeof ov.auth === 'object' ? ov.auth : {}
      const authType = String(auth.type || 'bearer').toLowerCase()
      const authName = String(auth.name || auth.headerName || auth.queryName || auth.cookieName || '')
      const headersCount = ov.headers && typeof ov.headers === 'object' ? Object.keys(ov.headers).length : 0
      return {
        customConfig: {
          url: typeof ov.url === 'string' ? ov.url : '',
          consoleURL: sanitizeBaseURL(route.consoleURL || ov.consoleURL || ''),
          method: String(ov.method || 'GET').toUpperCase(),
          amount: typeof ov.amount === 'string' ? ov.amount : (ov.amount != null ? String(ov.amount) : ''),
          currency: typeof ov.currency === 'string' && ov.currency.trim() ? ov.currency.trim().toUpperCase() : 'USD',
          currencyPath: typeof ov.currencyPath === 'string' ? ov.currencyPath : '',
          responsePath: typeof ov.responsePath === 'string' ? ov.responsePath : '',
          authType,
          authName,
          hasToken: Boolean((auth.tokenEnv && String(auth.tokenEnv).trim()) || (auth.token && String(auth.token).trim())),
          body: typeof ov.body === 'string' ? ov.body : (ov.body && typeof ov.body === 'object' ? JSON.stringify(ov.body) : ''),
          headersCount,
        },
      }
    }
    if (route.preset === 'browser-dom') {
      return {
        domConfig: {
          pageUrl: sanitizeBaseURL(ov.pageUrl || route.consoleURL || ''),
          selector: typeof ov.selector === 'string' ? ov.selector : '',
          anchorText: typeof ov.anchorText === 'string' ? ov.anchorText : '',
          currency: typeof ov.currency === 'string' && ov.currency.trim() ? ov.currency.trim().toUpperCase() : 'USD',
          hasProfile: hasSavedProfile(route.id),
        },
      }
    }
    return {}
  }

  function staleView(state, errorText, retryAt) {
    const good = state && state.lastGood
    if (!good) return null
    return {
      ...good,
      cached: true,
      stale: true,
      staleSince: good.checkedAt,
      lastError: errorText || '',
      retryAt: retryAt || undefined,
    }
  }

  function isTransientError(result) {
    if (!result || result.status !== 'error') return false
    const error = String(result.error || '')
    if (Number(result.retryAfterMs) > 0) return true
    if (/^HTTP (429|5\d\d)$/.test(error)) return true
    return error === '请求超时' || error === '查询失败' || error.startsWith('网络请求失败')
  }

  /**
   * Wallet of the DeepSeek Platform account that is already signed in inside DSH
   * (the same data the built-in Settings → Account page shows). No extra login
   * or API key is involved; the account service holds the grant.
   */
  async function queryDeepSeekAccountBalance() {
    const started = Date.now()
    const account = ctx.get('deepseekAccount')
    if (!account || typeof account.getBalance !== 'function') {
      return { status: 'unconfigured', error: 'DeepSeek 账号服务不可用', hint: '请确认 DSH 的内置账号服务已启用。', checkedAt: started, latencyMs: 0 }
    }
    const meta = {
      version: String(process.env.DSH_CLIENT_VERSION || '0.3.0'),
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }
    try {
      const balance = await account.getBalance(meta)
      const latencyMs = Date.now() - started
      if (balance === null) {
        return {
          status: 'unconfigured', error: '尚未登录 DeepSeek 官方账号',
          hint: '请到「设置 → 账户」登录 DeepSeek 官方账号（platform.deepseek.com），登录后这里会自动显示账号余额。',
          checkedAt: started, latencyMs,
        }
      }
      if (!balance || balance.status !== 'ready') {
        return {
          status: 'error', error: 'DeepSeek 账号余额查询失败',
          hint: '请到「设置 → 账户」检查登录状态或稍后重试。',
          checkedAt: started, latencyMs,
        }
      }
      const recharge = Array.isArray(balance.value) ? balance.value : []
      const bonus = Array.isArray(balance.bonusWallets) ? balance.bonusWallets : []
      const all = [...recharge, ...bonus].filter((w) => w && (typeof w.balance === 'string' || typeof w.balance === 'number') && Number.isFinite(Number(w.balance)))
      if (all.length === 0) {
        return { status: 'ok', amount: '0', currency: 'CNY', amountKind: 'balance', scope: 'account', breakdown: [], checkedAt: started, latencyMs }
      }
      const currency = all[0].currency || 'CNY'
      const same = all.filter((w) => (w.currency || 'CNY') === currency)
      const total = same.reduce((sum, w) => sum + Number(w.balance), 0)
      const breakdown = []
      for (const w of recharge) {
        if (w && (w.currency || 'CNY') === currency) breakdown.push({ label: '充值余额', amount: String(w.balance), currency })
      }
      for (const w of bonus) {
        if (w && (w.currency || 'CNY') === currency) breakdown.push({ label: '赠金余额', amount: String(w.balance), currency })
      }
      return {
        status: 'ok', amount: toDecimalString(total), currency, amountKind: 'balance', scope: 'account',
        breakdown, checkedAt: started, latencyMs,
      }
    } catch (err) {
      return {
        status: 'error', error: 'DeepSeek 账号余额查询失败',
        hint: '请到「设置 → 账户」检查登录状态或稍后重试。',
        checkedAt: started, latencyMs: Date.now() - started,
      }
    }
  }

  /**
   * A custom adapter may authenticate with its own token reference
   * (`auth.tokenEnv`). Resolve that reference from DSH's credential store and
   * inject the value into an override copy — credentials are not environment
   * variables, so the adapter itself cannot look them up.
   */
  async function resolveAuthSecrets(route) {
    const override = route.override
    const auth = override && typeof override === 'object' ? override.auth : null
    if (!auth || typeof auth !== 'object') return route
    const tokenEnv = typeof auth.tokenEnv === 'string' ? auth.tokenEnv.trim() : ''
    if (!tokenEnv) return route
    if (typeof auth.token === 'string' && auth.token.trim()) return route
    const credentials = ctx.get('credentials') ?? ctx.credentials
    if (!credentials) return route
    let value
    try {
      if (typeof credentials.resolve === 'function') {
        const resolved = await credentials.resolve(tokenEnv)
        value = resolved && typeof resolved === 'object' ? resolved.value : resolved
      }
      if (!value && typeof credentials.get === 'function') value = await credentials.get(tokenEnv)
    } catch { value = undefined }
    if (typeof value !== 'string' || !value) return route
    return { ...route, override: { ...override, auth: { ...auth, token: value } } }
  }

  async function evaluate(route, force) {
    const id = route.id
    const now = Date.now()
    const hit = cache.get(id)
    const state = runtime.get(id)

    // Cooling down after 429 / timeout / network / 5xx: never hit the provider again
    // until the window passes. Serve the last good balance (marked stale) when possible.
    if (state && state.cooldownUntil > now) {
      if (hit && hit.value) return { ...hit.value, cached: true, retryAt: state.cooldownUntil }
      const stale = staleView(state, state.lastError, state.cooldownUntil)
      if (stale) return stale
    }
    const isDomPreset = route.preset === 'browser-dom'
    const domTtlSec = Number(route.override && route.override.domCacheTtlSec)
    const effectiveCacheTtlMs = isDomPreset
      ? (Number.isFinite(domTtlSec) && domTtlSec >= 0 ? domTtlSec * 1000 : Math.max(config.cacheTtlSec * 1000, MIN_DOM_CACHE_TTL_MS))
      : config.cacheTtlSec * 1000
    const effectiveForceIntervalMs = isDomPreset ? MIN_DOM_FORCE_INTERVAL_MS : MIN_FORCE_INTERVAL_MS

    if (!force && hit && now - hit.at < effectiveCacheTtlMs) {
      return { ...hit.value, cached: true }
    }
    // Rapid manual refreshes / provider switches share the recent result instead of
    // hammering the provider; snapshots after a save burst are coalesced the same way.
    if (force && state && state.lastFetchAt && now - state.lastFetchAt < effectiveForceIntervalMs && hit) {
      return { ...hit.value, cached: true }
    }
    if (inflight.has(id)) return inflight.get(id)

    const task = (async () => {
      let key = null
      let keyRef = route.keyRef || ''
      let result
      if (route.preset === 'deepseek-account') {
        result = await queryDeepSeekAccountBalance()
      } else if (route.preset === 'browser-dom') {
        const exe = resolveBrowserExecutable()
        const ov = route.override && typeof route.override === 'object' ? route.override : {}
        result = await enqueueDomTask(() => queryBrowserDomBalance({
          exe: exe && exe.source !== 'default-unsupported' ? exe.path : null,
          profileDir: profileDirFor(route.id),
          pageUrl: ov.pageUrl || route.consoleURL || route.baseURL || '',
          selector: ov.selector || '',
          anchorText: ov.anchorText || '',
          currency: ov.currency || 'USD',
          timeoutMs: Math.max(config.timeoutMs, 15000),
          signal: lifetime.signal,
        }))
      } else {
        try {
          const resolved = await resolveApiKey(ctx, route)
          key = resolved.key
          keyRef = resolved.ref || keyRef
        } catch {
          // Missing credential service or resolution failure reads as "unconfigured".
        }
        const queryRoute = route.preset === 'custom' ? await resolveAuthSecrets(route) : route
        result = await queryBalance(
          { ...queryRoute, keyRef },
          { apiKey: key, timeoutMs: config.timeoutMs, signal: lifetime.signal },
        )
        // DeepSeek's official API-key route shares its brand with the signed-in
        // platform account. Try the conventional DEEPSEEK_API_KEY reference once
        // when the route's own reference resolved to nothing (or its key was
        // rejected), then fall back to the account wallet DSH already holds.
        if (route.id === 'deepseek-official') {
          const rejected = result.status === 'error'
            && (/^HTTP (401|403)/.test(String(result.error || '')) || /密钥无效/.test(String(result.hint || '')))
          if ((result.status === 'unconfigured' || rejected) && keyRef !== 'DEEPSEEK_API_KEY') {
            // `override` carries the configured apiKeyEnv; replace it so the
            // conventional DEEPSEEK_API_KEY reference is actually queried.
            const fallbackRoute = {
              ...route,
              apiKeyEnv: 'DEEPSEEK_API_KEY',
              nativeAuthEnv: [],
              keyRef: 'DEEPSEEK_API_KEY',
              override: { ...(route.override || {}), apiKeyEnv: 'DEEPSEEK_API_KEY' },
            }
            const resolved = await resolveApiKey(ctx, fallbackRoute)
            if (resolved.key) {
              key = resolved.key
              keyRef = 'DEEPSEEK_API_KEY'
              result = await queryBalance(
                { ...route, keyRef },
                { apiKey: key, timeoutMs: config.timeoutMs, signal: lifetime.signal },
              )
            }
          }
              if (result.status === 'unconfigured') {
            const accountResult = await queryDeepSeekAccountBalance()
            if (accountResult.status === 'ok') {
              accountResult.note = '该官方 API Key 路由未配置密钥，当前显示的是 DSH 中已登录的 DeepSeek 平台账号余额（platform.deepseek.com）。'
              result = accountResult
            } else if (accountResult.status === 'unconfigured') {
              result = {
                ...result,
                hint: '请在「设置 → 模型」为 DeepSeek API Key 填写密钥；或到「设置 → 账户」登录 DeepSeek 官方账号（platform.deepseek.com）后直接查看账号余额。',
              }
            }
          }
        }
      }
      const finished = Date.now()
      const state = runtime.get(id) || { lastFetchAt: 0, fails: 0, cooldownUntil: 0, lastGood: null, lastError: '' }
      state.lastFetchAt = finished
      let value = {
        id: route.id,
        name: route.displayName,
        baseURL: sanitizeBaseURL(route.baseURL),
        consoleURL: sanitizeBaseURL(route.consoleURL || ''),
        host: hostOf(route.baseURL),
        api: route.api || '',
        modelsCount: route.modelsCount || 0,
        preset: route.preset || null,
        presetLabel: route.preset ? (PRESET_LABELS[route.preset] || route.preset) : '',
        presetSource: route.presetSource || 'none',
        adapterSource: route.override && (route.override.preset || route.override.adapter) ? 'config' : (route.presetSource || 'none'),
        loginSupported: Boolean(route.loginSupported),
        consoleCaptureSupported: route.consoleCaptureSupported !== false,
        keyConfigured: Boolean(key),
        keyRef: keyRef || '',
        cached: false,
        ...publicRouteConfig(route),
        ...result,
      }

      if (result.status === 'ok') {
        state.fails = 0
        state.cooldownUntil = 0
        state.lastError = ''
        state.lastGood = value
        runtime.set(id, state)
        cache.set(id, { at: finished, value })
        return value
      }

      if (isTransientError(result) || (result.status === 'error' && (route.preset === 'deepseek-account' || route.preset === 'browser-dom') && result.error !== '控制台登录状态已过期')) {
        state.fails += 1
        const retryAfter = Number(result.retryAfterMs) > 0 ? Number(result.retryAfterMs) : 0
        const backoff = retryAfter > 0
          ? Math.min(MAX_BACKOFF_MS, Math.max(5000, retryAfter))
          : Math.min(MAX_BACKOFF_MS, 15000 * Math.pow(2, Math.min(4, state.fails - 1)))
        state.cooldownUntil = finished + backoff
        state.lastError = result.error || ''
        runtime.set(id, state)
        if (state.lastGood) {
          const stale = staleView(state, state.lastError, state.cooldownUntil)
          cache.set(id, { at: finished, value: stale })
          return stale
        }
        value = { ...value, retryAt: state.cooldownUntil }
        cache.set(id, { at: finished, value })
        return value
      }

      // Non-transient failures (auth rejected, unsupported endpoint) surface as-is.
      state.fails = 0
      state.cooldownUntil = 0
      state.lastError = result.error || ''
      runtime.set(id, state)
      cache.set(id, { at: finished, value })
      return value
    })().finally(() => {
      if (inflight.get(id) === task) inflight.delete(id)
    })
    inflight.set(id, task)
    return task
  }

  async function snapshot(force) {
    let routes = []
    try {
      routes = discoverRoutes(ctx, config)
    } catch {
      routes = []
    }
    const ids = new Set(routes.map((r) => r.id))
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id)
    for (const id of runtime.keys()) if (!ids.has(id)) runtime.delete(id)

    const providers = await Promise.all(routes.map(async (route) => {
      try {
        return await evaluate(route, force)
      } catch (err) {
        if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
          return baseView(route, { status: 'error', error: '查询超时', checkedAt: Date.now(), latencyMs: 0 })
        }
        return baseView(route, { status: 'error', error: '查询失败', checkedAt: Date.now(), latencyMs: 0 })
      }
    }))

    let current = null
    try { current = readCurrentSelection(ctx) } catch { current = null }

    return {
      version: VERSION,
      current,
      providers,
      updatedAt: Date.now(),
      config: publicConfig(config),
    }
  }

  function baseView(route, rest) {
    return {
      id: route.id,
      name: route.displayName,
      baseURL: sanitizeBaseURL(route.baseURL),
      consoleURL: sanitizeBaseURL(route.consoleURL || ''),
      host: hostOf(route.baseURL),
      api: route.api || '',
      modelsCount: route.modelsCount || 0,
      preset: route.preset || null,
      presetLabel: route.preset ? (PRESET_LABELS[route.preset] || route.preset) : '',
      presetSource: route.presetSource || 'none',
      adapterSource: route.override && (route.override.preset || route.override.adapter) ? 'config' : (route.presetSource || 'none'),
      loginSupported: Boolean(route.loginSupported),
      consoleCaptureSupported: route.consoleCaptureSupported !== false,
      keyConfigured: false,
      keyRef: route.keyRef || '',
      cached: false,
      ...publicRouteConfig(route),
      ...rest,
    }
  }

  function cleanProviderId(payload) {
    const providerId = typeof payload?.providerId === 'string' ? payload.providerId.trim() : ''
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(providerId)) throw new RpcError('bad-request', '提供商 ID 无效')
    return providerId
  }

  function ensureRoute(providerId) {
    const route = discoverRoutes(ctx, config).find((r) => r.id === providerId)
    if (!route) throw new RpcError('not-found', '未找到该提供商路由')
    return route
  }

  function siteOriginOf(payload) {
    try {
      return normalizeSiteOrigin(payload?.siteURL)
    } catch (err) {
      throw new RpcError('bad-request', err && err.message ? err.message : '站点网址格式不正确')
    }
  }

  /**
   * Persist a New-API credential + route mapping. The token goes to DSH's
   * credential store; config only records the reference name, UID and quota meta.
   */
  async function persistNewApiAuth(providerId, token, userId, opts = {}) {
    const credentials = ctx.get('credentials') ?? ctx.credentials
    if (!credentials || typeof credentials.set !== 'function') {
      throw new RpcError('unavailable', '当前环境不支持保存凭据')
    }
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber && ctx.fiber.entry
    if (!editor || typeof editor.edit !== 'function' || !entry) {
      throw new RpcError('unavailable', '当前环境不支持写入插件配置，请改用 cordis.patch.yml 手动配置')
    }
    const ref = newApiTokenRef(providerId)
    try {
      await credentials.set(ref, token)
    } catch (err) {
      console.error('[dsh-provider-balance] credential save failed:', err && err.message ? err.message : err)
      throw new RpcError('save-failed', '访问令牌保存失败')
    }
    const perUnit = Number(opts.quotaPerUnit) > 0 ? Number(opts.quotaPerUnit) : 500000
    const currency = typeof opts.currency === 'string' && opts.currency.trim() ? opts.currency.trim().toUpperCase() : 'USD'
    let saved = false
    try {
      await editor.edit(entry, (current) => {
        const config = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
        const providers = config.providers && typeof config.providers === 'object' && !Array.isArray(config.providers) ? config.providers : {}
        const existing = providers[providerId] && typeof providers[providerId] === 'object' && !Array.isArray(providers[providerId]) ? providers[providerId] : {}
        saved = true
        const next = { ...existing, preset: 'new-api', apiKeyEnv: ref, userId: String(userId), quotaPerUnit: perUnit, currency }
        if (opts.baseURL) next.baseURL = opts.baseURL
        return {
          ...config,
          providers: {
            ...providers,
            [providerId]: next,
          },
        }
      })
    } catch (err) {
      console.error('[dsh-provider-balance] config save failed:', err && err.message ? err.message : err)
      throw new RpcError('save-failed', '插件配置写入失败（详情见 Host 日志）')
    }
    if (!saved) throw new RpcError('save-failed', '插件配置未写入')
    cache.delete(providerId)
    runtime.delete(providerId)
    return ref
  }

  /**
   * Manual mode: store a New-API system access token + UID entered by the user.
   */
  async function saveNewApiConfig(payload) {
    const providerId = cleanProviderId(payload)
    const token = typeof payload?.accessToken === 'string' ? payload.accessToken.trim() : ''
    if (!token) throw new RpcError('bad-request', '请填写站点「系统访问令牌」')
    if (token.length > 4096 || /[\r\n]/.test(token)) throw new RpcError('bad-request', '访问令牌格式不正确')
    const userId = typeof payload?.userId === 'string' ? payload.userId.trim() : String(payload?.userId ?? '').trim()
    if (!/^\d{1,20}$/.test(userId)) throw new RpcError('bad-request', '请填写纯数字的账号 UID')
    const quotaPerUnit = Number(payload?.quotaPerUnit)
    const perUnit = Number.isFinite(quotaPerUnit) && quotaPerUnit > 0 ? quotaPerUnit : 500000
    const currency = typeof payload?.currency === 'string' && payload.currency.trim() ? payload.currency.trim().toUpperCase() : 'USD'
    const keyRef = await persistNewApiAuth(providerId, token, userId, { quotaPerUnit: perUnit, currency })
    return { providerId, keyRef }
  }

  /**
   * Automatic mode, step 1: plain username/password HTTP login. When the site
   * requires captcha / 2FA / OAuth / encrypted login, returns `manual_required`
   * so the Client can open the interactive browser fallback.
   */
  async function autoLoginNewApi(payload) {
    const providerId = cleanProviderId(payload)
    const origin = siteOriginOf(payload)
    const username = typeof payload?.username === 'string' ? payload.username.trim() : ''
    const password = typeof payload?.password === 'string' ? payload.password : ''
    if (!username || !password) throw new RpcError('bad-request', '请填写站点账号和密码')
    ensureRoute(providerId)

    const opts = { timeoutMs: Math.min(config.timeoutMs, 12000), signal: lifetime.signal }
    const meta = await readSiteMeta(origin, opts)
    const outcome = await loginWithPassword(origin, username, password, meta, opts)
    if (outcome.status !== 'ok') {
      return { status: outcome.status, message: outcome.message || '' }
    }
    const keyRef = await persistNewApiAuth(providerId, outcome.token, outcome.uid, {
      quotaPerUnit: meta.quotaPerUnit, currency: meta.currency, baseURL: origin,
    })
    return {
      status: 'ok', providerId, keyRef, durable: outcome.durable !== false,
      quotaPerUnit: meta.quotaPerUnit, currency: meta.currency,
      message: outcome.durable === false ? '已登录，但站点未返回长期令牌，余额可能过一段时间后失效' : '',
    }
  }

  /**
   * Classify a site before showing a login form: New-API family consoles expose
   * `/api/status` (or a JSON `/api/user/self`), while bespoke consoles such as
   * `console.example.com` answer with a plain 404 page and need the custom-endpoint form.
   * `isNewApi: null` means the site was unreachable, so the Client keeps its
   * current panel instead of guessing.
   */
  async function probeSite(payload) {
    const origin = siteOriginOf(payload)
    const probed = await probeSiteProtocol(origin, {
      timeoutMs: Math.min(config.timeoutMs, 8000),
      signal: lifetime.signal,
    })
    return probed
  }

  /**
   * Automatic mode, step 2: open a temporary Chromium-family browser window on
   * the site login page. The Client polls `pollBrowserLogin` until the page
   * yields a validated token + UID.
   */
  async function startBrowserLogin(payload) {
    const providerId = cleanProviderId(payload)
    const origin = siteOriginOf(payload)
    ensureRoute(providerId)
    if (typeof WebSocket === 'undefined') {
      throw new RpcError('unavailable', '当前运行环境不支持浏览器自动登录，请改用手动填写访问令牌')
    }
    const exe = resolveBrowserExecutable()
    if (!exe || exe.source === 'default-unsupported') {
      throw new RpcError('unavailable', '未找到可自动控制的 Chromium 系浏览器（Edge / Chrome / Brave 等）。请安装 Edge 或 Chrome 后重试，或改用手动填写访问令牌。')
    }
    for (const [id, rec] of Array.from(browserSessions.entries())) {
      try { await rec.session.close() } catch { /* ignore */ }
      browserSessions.delete(id)
    }
    let session
    try {
      session = await BrowserLoginSession.start({ exe: exe.path, origin, timeoutMs: 5 * 60 * 1000 })
    } catch (err) {
      throw new RpcError('unavailable', '无法启动浏览器窗口，请改用手动填写访问令牌')
    }
    const sessionId = randomUUID()
    browserSessions.set(sessionId, { session, providerId, origin, createdAt: Date.now() })
    return { sessionId, origin, browser: exe.source }
  }

  async function pollBrowserLogin(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const rec = browserSessions.get(sessionId)
    if (!rec) return { status: 'expired', message: '登录会话已失效，请重新开始' }
    let outcome
    try {
      outcome = await rec.session.poll()
    } catch {
      outcome = { status: 'failed', message: '浏览器会话异常' }
    }
    if (outcome.status === 'pending') return { status: 'pending' }
    if (outcome.status !== 'candidate') {
      try { await rec.session.close() } catch { /* ignore */ }
      browserSessions.delete(sessionId)
      return { status: outcome.status, message: outcome.message || '' }
    }
    const cand = outcome.candidate
    const opts = { timeoutMs: Math.min(config.timeoutMs, 12000), signal: lifetime.signal }
    const self = await fetchSelf(rec.origin, cand.token, cand.uid, opts)
    if (!self) return { status: 'pending' }
    try {
      const meta = await readSiteMeta(rec.origin, opts)
      try { await rec.session.close() } catch { /* ignore */ }
      browserSessions.delete(sessionId)
      const keyRef = await persistNewApiAuth(rec.providerId, cand.token, cand.uid, {
        quotaPerUnit: meta.quotaPerUnit, currency: meta.currency, baseURL: rec.origin,
      })
      return {
        status: 'ok', providerId: rec.providerId, keyRef, durable: cand.durable !== false,
        message: cand.durable === false ? '已登录，但站点未返回长期令牌，余额可能过一段时间后失效' : '',
      }
    } catch (err) {
      try { await rec.session.close() } catch { /* ignore */ }
      browserSessions.delete(sessionId)
      return { status: 'failed', message: err instanceof RpcError ? err.message : '保存登录凭据失败' }
    }
  }

  async function cancelBrowserLogin(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const rec = browserSessions.get(sessionId)
    if (rec) {
      try { await rec.session.close() } catch { /* ignore */ }
      browserSessions.delete(sessionId)
    }
    return { status: 'cancelled' }
  }

  /** Force-refresh exactly one provider route (used when the session switches provider). */
  async function refreshOne(payload) {
    const providerId = typeof payload?.providerId === 'string' ? payload.providerId : ''
    if (!providerId) throw new RpcError('bad-request', '缺少 providerId')
    const routes = discoverRoutes(ctx, config)
    const route = routes.find((r) => r.id === providerId)
    if (!route) throw new RpcError('not-found', '未找到该提供商路由')
    // `force` still respects the Host's short minimum interval and error cooldown.
    const provider = await evaluate(route, true)
    return { provider }
  }

  /**
   * Import a request copied out of the browser's Network panel.
   *
   * The user pastes `Copy as cURL` / `Copy as fetch` text; the Host replays it
   * with the credential it carries, stores that credential in the credential
   * seam, and ranks the numeric response fields that look like a wallet
   * balance. Nothing but a masked preview and scored field paths goes back to
   * the page, and the token is never echoed.
   */
  async function importRequest(payload) {
    const providerId = cleanProviderId(payload)
    const raw = typeof payload?.raw === 'string' ? payload.raw : ''
    const expectedBalance = typeof payload?.expectedBalance === 'string' ? payload.expectedBalance.trim() : ''
    if (!raw.trim()) throw new RpcError('bad-request', '请粘贴浏览器里复制的请求（Copy as cURL / fetch / PowerShell）')
    if (raw.length > 32 * 1024) throw new RpcError('bad-request', '粘贴内容过长（上限 32KB）')

    let parsed
    try {
      parsed = parseRawRequest(raw)
    } catch (err) {
      if (err instanceof RequestImportError) throw new RpcError('bad-request', err.message)
      throw new RpcError('bad-request', '无法解析粘贴的内容')
    }

    let tokenRef = ''
    let auth = null
    try {
      auth = extractAuth(parsed)
    } catch { auth = null }
    const useRawCookie = Boolean(auth && auth.type === 'cookie' && (auth.multiAuthCookie || auth.name === '*'))
    const secretToStore = auth ? (useRawCookie ? (auth.rawCookie || auth.token) : auth.token) : ''
    const effectiveAuthName = auth ? (useRawCookie ? '*' : (auth.name || '')) : ''
    const extraHeaders = extractExtraHeaders(parsed, auth)
    const safeBody = typeof parsed.body === 'string' ? parsed.body.slice(0, 4096) : ''

    if (auth && secretToStore) {
      const credentials = ctx.get('credentials') ?? ctx.credentials
      if (credentials && typeof credentials.set === 'function') {
        const ref = `PROVIDER_BALANCE_CUSTOM_${providerId.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`
        try {
          await credentials.set(ref, secretToStore)
          tokenRef = ref
        } catch (err) {
          console.error('[dsh-provider-balance] credential save failed:', err && err.message ? err.message : err)
        }
      }
    }

    const cleanUrl = auth && auth.type === 'query' && auth.cleanUrl ? auth.cleanUrl : parsed.url

    let replayed
    try {
      replayed = await replayRequest(parsed, {
        timeoutMs: Math.min(config.timeoutMs + 2000, 15000),
        signal: lifetime.signal,
      })
    } catch (err) {
      const message = err instanceof RequestImportError ? err.message : '重放请求失败'
      return {
        providerId,
        url: cleanUrl,
        origin: (() => { try { return new URL(cleanUrl).origin } catch { return '' } })(),
        method: parsed.method,
        body: safeBody,
        extraHeaders,
        authType: auth ? auth.type : 'none',
        authName: effectiveAuthName,
        tokenRef,
        tokenMasked: secretToStore ? `••••${String(secretToStore).slice(-4)}` : '',
        status: 0,
        ok: false,
        candidates: [],
        currencies: [],
        matchedByExample: [],
        message,
      }
    }

    const candidates = replayed.json ? findBalanceCandidates(replayed.json) : []
    const currencies = replayed.json ? findCurrencyCandidates(replayed.json) : []
    const matchedByExample = replayed.json && expectedBalance
      ? matchBalanceByExample({ url: cleanUrl, method: replayed.method || parsed.method, json: replayed.json }, expectedBalance)
      : []
    let message = ''
    if (!replayed.ok) message = `该请求返回 HTTP ${replayed.status}，可能令牌已过期；请重新登录控制台后再复制一次。`
    else if (!replayed.json) message = '响应不是 JSON，换一条返回 JSON 的请求试试。'
    else if (expectedBalance && matchedByExample.length === 0) message = '响应里没有匹配到你输入的余额数字，请检查数值或换一条请求。'
    else if (candidates.length === 0 && matchedByExample.length === 0) message = '这条响应里没找到像余额的数字字段，换一条请求试试。'

    const finalUrl = auth && auth.type === 'query'
      ? stripQuerySecret(replayed.url || cleanUrl, auth.name)
      : (replayed.url || cleanUrl)

    return {
      providerId,
      url: finalUrl,
      origin: replayed.origin || '',
      method: replayed.method || parsed.method,
      body: safeBody,
      extraHeaders,
      authType: auth ? auth.type : 'none',
      authName: effectiveAuthName,
      tokenRef,
      tokenMasked: secretToStore ? `••••${String(secretToStore).slice(-4)}` : '',
      status: replayed.status,
      ok: replayed.ok,
      json: Boolean(replayed.json),
      candidates,
      currencies,
      matchedByExample,
      message,
    }
  }

  /**
   * Dry-run test a custom balance adapter without persisting any config.
   */
  async function testCustomConfig(payload) {
    const providerId = cleanProviderId(payload)
    const rawUrl = typeof payload?.url === 'string' ? payload.url.trim() : ''
    if (!rawUrl) throw new RpcError('bad-request', '请填写余额接口地址')
    if (!/^https?:\/\/|^\{(baseURL|consoleURL|origin)\}/i.test(rawUrl)) {
      throw new RpcError('bad-request', '余额接口地址必须是 http(s) 地址，或以 {baseURL}/{consoleURL}/{origin} 开头')
    }
    const amount = typeof payload?.amount === 'string' ? payload.amount.trim() : String(payload?.amount ?? '').trim()
    if (!amount) throw new RpcError('bad-request', '请填写余额字段表达式')
    const method = String(payload?.method || 'GET').trim().toUpperCase()
    if (!['GET', 'POST', 'PUT', 'PATCH'].includes(method)) throw new RpcError('bad-request', '请求方法只能是 GET / POST / PUT / PATCH')
    const authType = String(payload?.authType || 'bearer').trim().toLowerCase()
    if (!['bearer', 'header', 'query', 'cookie', 'none'].includes(authType)) throw new RpcError('bad-request', '不支持的认证方式')
    const authName = String(payload?.authName || '').trim()
    if (authType === 'header' && !authName) throw new RpcError('bad-request', '请填写请求头名称')
    if (authType === 'cookie' && !authName) throw new RpcError('bad-request', '请填写 Cookie 名称（多段 Cookie 请填 *）')

    const existingRoute = discoverRoutes(ctx, config).find((r) => r.id === providerId)
    const token = typeof payload?.token === 'string' ? payload.token.trim() : ''
    const incomingRef = typeof payload?.tokenRef === 'string' ? payload.tokenRef.trim() : ''
    const existingTokenEnv = existingRoute?.override?.auth?.tokenEnv || ''
    const tokenRef = (incomingRef && /^PROVIDER_BALANCE_CUSTOM_[A-Z0-9_]+$/.test(incomingRef))
      ? incomingRef
      : (!token && existingTokenEnv ? existingTokenEnv : '')

    const auth = { type: authType }
    if (authType === 'header' || authType === 'cookie') auth.name = authName
    if (authType === 'query' && authName) auth.name = authName
    if (token) auth.token = token
    else if (tokenRef) auth.tokenEnv = tokenRef

    const extraHeaders = sanitizeExtraHeaders(payload?.headers) || existingRoute?.override?.headers || undefined
    let body
    if (payload?.body !== undefined && payload.body !== null && payload.body !== '') {
      body = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body)
    }

    const baseRoute = {
      id: providerId,
      baseURL: typeof payload?.baseURL === 'string' && payload.baseURL.trim() ? payload.baseURL.trim() : (existingRoute?.baseURL || ''),
      consoleURL: typeof payload?.consoleURL === 'string' && payload.consoleURL.trim() ? payload.consoleURL.trim() : (existingRoute?.consoleURL || ''),
      apiKeyEnv: existingRoute?.apiKeyEnv || '',
      nativeAuthEnv: existingRoute?.nativeAuthEnv || [],
      keyRef: existingRoute?.keyRef || '',
      preset: 'custom',
      presetSource: 'config',
      requestHeaders: existingRoute?.requestHeaders || {},
      override: {
        preset: 'custom',
        url: rawUrl,
        amount,
        method,
        currency: typeof payload?.currency === 'string' && payload.currency.trim() ? payload.currency.trim().toUpperCase() : 'USD',
        ...(payload?.currencyPath ? { currencyPath: String(payload.currencyPath).trim() } : {}),
        ...(payload?.responsePath ? { responsePath: String(payload.responsePath).trim() } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(extraHeaders ? { headers: extraHeaders } : {}),
        auth: authType === 'none' ? { type: 'none' } : auth,
      },
    }

    let apiKey = null
    if (existingRoute) {
      try {
        const resolved = await resolveApiKey(ctx, existingRoute)
        apiKey = resolved.key
      } catch { /* ignore */ }
    }
    const hydrated = await resolveAuthSecrets(baseRoute)
    const result = await queryBalance(hydrated, { apiKey, timeoutMs: config.timeoutMs, signal: lifetime.signal })
    return {
      ok: result.status === 'ok',
      status: result.status,
      amount: result.amount ?? null,
      currency: result.currency ?? null,
      breakdown: result.breakdown ?? [],
      error: result.error || '',
      hint: result.hint || '',
      latencyMs: result.latencyMs || 0,
    }
  }

  /**
   * Save a custom (non-New-API) balance adapter for any route. The token, when
   * supplied, goes to DSH's credential store; the route config only records the
   * reference name and non-secret endpoint / expression fields.
   */
  async function saveCustomConfig(payload) {
    const providerId = cleanProviderId(payload)
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber && ctx.fiber.entry
    if (!editor || typeof editor.edit !== 'function' || !entry) {
      throw new RpcError('unavailable', '当前环境不支持写入插件配置，请改用 cordis.patch.yml 手动配置')
    }
    const rawUrl = typeof payload?.url === 'string' ? payload.url.trim() : ''
    if (!rawUrl) throw new RpcError('bad-request', '请填写余额接口地址')
    if (!/^https?:\/\/|^\{(baseURL|consoleURL|origin)\}/i.test(rawUrl)) {
      throw new RpcError('bad-request', '余额接口地址必须是 http(s) 地址，或以 {baseURL}/{consoleURL}/{origin} 开头')
    }
    const amount = typeof payload?.amount === 'string' ? payload.amount.trim() : String(payload?.amount ?? '').trim()
    if (!amount) throw new RpcError('bad-request', '请填写余额字段表达式')
    const method = String(payload?.method || 'GET').trim().toUpperCase()
    if (!['GET', 'POST', 'PUT', 'PATCH'].includes(method)) throw new RpcError('bad-request', '请求方法只能是 GET / POST / PUT / PATCH')
    const authType = String(payload?.authType || 'bearer').trim().toLowerCase()
    if (!['bearer', 'header', 'query', 'cookie', 'none'].includes(authType)) throw new RpcError('bad-request', '不支持的认证方式')
    if ((authType === 'header' || authType === 'cookie') && !String(payload?.authName || '').trim()) {
      throw new RpcError('bad-request', authType === 'header' ? '请填写请求头名称' : '请填写 Cookie 名称（多段 Cookie 请填 *）')
    }
    const token = typeof payload?.token === 'string' ? payload.token.trim() : ''
    // A token imported from a pasted request is already in the credential store
    // under this provider's ref, so the page never has to carry the value.
    const incomingRef = typeof payload?.tokenRef === 'string' ? payload.tokenRef.trim() : ''
    let tokenRef = ''
    if (incomingRef && /^PROVIDER_BALANCE_CUSTOM_[A-Z0-9_]+$/.test(incomingRef)) {
      tokenRef = incomingRef
    } else if (token) {
      if (token.length > 8192 || /[\r\n]/.test(token)) throw new RpcError('bad-request', '凭据格式不正确')
      const credentials = ctx.get('credentials') ?? ctx.credentials
      if (!credentials || typeof credentials.set !== 'function') throw new RpcError('unavailable', '当前环境不支持保存凭据')
      tokenRef = `PROVIDER_BALANCE_CUSTOM_${providerId.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`
      try {
        await credentials.set(tokenRef, token)
      } catch (err) {
        console.error('[dsh-provider-balance] credential save failed:', err && err.message ? err.message : err)
        throw new RpcError('save-failed', '凭据保存失败')
      }
    }
    const currency = typeof payload?.currency === 'string' && payload.currency.trim() ? payload.currency.trim().toUpperCase() : 'USD'
    const currencyPath = typeof payload?.currencyPath === 'string' && payload.currencyPath.trim() ? payload.currencyPath.trim() : ''
    const responsePath = typeof payload?.responsePath === 'string' && payload.responsePath.trim() ? payload.responsePath.trim() : ''
    const extraHeaders = sanitizeExtraHeaders(payload?.headers)
    let body
    if (payload?.body !== undefined && payload.body !== null && payload.body !== '') {
      if (typeof payload.body === 'string') body = payload.body
      else body = JSON.stringify(payload.body)
    }
    const baseURL = typeof payload?.baseURL === 'string' && payload.baseURL.trim() ? payload.baseURL.trim() : ''
    const consoleURL = typeof payload?.consoleURL === 'string' && payload.consoleURL.trim() ? payload.consoleURL.trim() : ''
    let saved = false
    let finalTokenRef = tokenRef
    try {
      await editor.edit(entry, (current) => {
        const cfg = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
        const providers = cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers) ? cfg.providers : {}
        const existing = providers[providerId] && typeof providers[providerId] === 'object' && !Array.isArray(providers[providerId]) ? providers[providerId] : {}
        const preservedRef = !tokenRef && existing.auth && typeof existing.auth.tokenEnv === 'string' ? existing.auth.tokenEnv : ''
        const resolvedRef = tokenRef || preservedRef
        finalTokenRef = resolvedRef
        const next = { ...existing, preset: 'custom', url: rawUrl, amount, method, currency }
        delete next.pageUrl
        delete next.selector
        delete next.anchorText
        const auth = { type: authType }
        if (authType === 'header' || authType === 'cookie') auth.name = String(payload.authName || '').trim()
        if (authType === 'query' && String(payload.authName || '').trim()) auth.name = String(payload.authName).trim()
        if (resolvedRef) auth.tokenEnv = resolvedRef
        if (authType !== 'none') next.auth = auth
        else next.auth = { type: 'none' }
        if (currencyPath) next.currencyPath = currencyPath
        else delete next.currencyPath
        if (responsePath) next.responsePath = responsePath
        else delete next.responsePath
        if (body !== undefined) next.body = body
        else delete next.body
        if (extraHeaders) next.headers = extraHeaders
        else if (payload && Object.prototype.hasOwnProperty.call(payload, 'headers')) delete next.headers
        if (baseURL) next.baseURL = baseURL
        if (consoleURL) next.consoleURL = consoleURL
        saved = true
        return {
          ...cfg,
          providers: {
            ...providers,
            [providerId]: next,
          },
        }
      })
    } catch (err) {
      console.error('[dsh-provider-balance] config save failed:', err && err.message ? err.message : err)
      throw new RpcError('save-failed', '插件配置写入失败（详情见 Host 日志）')
    }
    if (!saved) throw new RpcError('save-failed', '插件配置未写入')
    cache.delete(providerId)
    runtime.delete(providerId)
    return { providerId, tokenRef: finalTokenRef || '', preset: 'custom' }
  }

  /**
   * Remove a provider's manual override (custom / browser-dom / new-api) and
   * clear any saved browser profile so the route returns to auto-detection.
   */
  async function resetProviderConfig(payload) {
    const providerId = cleanProviderId(payload)
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber && ctx.fiber.entry
    if (!editor || typeof editor.edit !== 'function' || !entry) {
      throw new RpcError('unavailable', '当前环境不支持写入插件配置')
    }
    try {
      await editor.edit(entry, (current) => {
        const cfg = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
        const providers = cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers) ? { ...cfg.providers } : {}
        delete providers[providerId]
        return { ...cfg, providers }
      })
    } catch (err) {
      console.error('[dsh-provider-balance] config reset failed:', err && err.message ? err.message : err)
      throw new RpcError('save-failed', '重置插件配置失败')
    }
    clearSavedProfile(providerId)
    cache.delete(providerId)
    runtime.delete(providerId)
    return { providerId, reset: true }
  }

  /**
   * Universal non-New-API browser capture: launch Chromium with picker overlay
   * + CDP Network capture.
   */
  async function startConsoleCapture(payload) {
    const providerId = cleanProviderId(payload)
    const rawUrl = typeof payload?.siteURL === 'string' && payload.siteURL.trim()
      ? payload.siteURL.trim()
      : (typeof payload?.url === 'string' ? payload.url.trim() : '')
    if (!rawUrl) throw new RpcError('bad-request', '请填写控制台网址')
    if (typeof WebSocket === 'undefined') {
      throw new RpcError('unavailable', '当前运行环境不支持浏览器自动捕获，请改用粘贴请求或手动配置')
    }
    const exe = resolveBrowserExecutable()
    if (!exe || exe.source === 'default-unsupported') {
      throw new RpcError('unavailable', '未找到可自动控制的 Chromium 系浏览器（Edge / Chrome / Brave 等）。请安装 Edge 或 Chrome 后重试。')
    }
    for (const [id, rec] of Array.from(captureSessions.entries())) {
      try { await rec.session.close({ keepProfile: false }) } catch { /* ignore */ }
      captureSessions.delete(id)
    }
    let session
    try {
      session = await BrowserCaptureSession.start({
        exe: exe.path,
        url: rawUrl,
        providerId,
        timeoutMs: 5 * 60 * 1000,
      })
    } catch (err) {
      throw new RpcError('unavailable', err && err.message ? err.message : '无法启动浏览器窗口')
    }
    const sessionId = randomUUID()
    captureSessions.set(sessionId, { session, providerId, url: session.url, resolved: null, createdAt: Date.now() })
    return { sessionId, url: session.url, browser: exe.source }
  }

  async function pollConsoleCapture(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const rec = captureSessions.get(sessionId)
    if (!rec) return { status: 'expired', message: '捕获会话已失效，请重新开始' }
    let outcome
    try {
      outcome = await rec.session.poll()
    } catch {
      outcome = { status: 'failed', message: '浏览器会话异常' }
    }
    if (outcome.status !== 'pending' && outcome.status !== 'picked') {
      try { await rec.session.close({ keepProfile: false }) } catch { /* ignore */ }
      captureSessions.delete(sessionId)
    }
    return outcome
  }

  async function resolveConsoleCapture(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const rec = captureSessions.get(sessionId)
    if (!rec) throw new RpcError('not-found', '捕获会话已失效，请重新打开控制台')
    const expectedText = typeof payload?.expectedText === 'string' ? payload.expectedText.trim() : ''
    if (!expectedText) throw new RpcError('bad-request', '请输入页面上看到的余额数字')
    const resolved = await rec.session.resolveByText(expectedText, { timeoutMs: Math.min(config.timeoutMs, 10000) })
    rec.resolved = resolved
    const sanitizeCandidate = (c, index) => ({
      index,
      url: sanitizeBaseURL(c.url),
      pathname: (() => { try { return new URL(c.url).pathname } catch { return c.url } })(),
      method: c.method,
      expr: c.expr,
      verifiedAmount: c.verifiedAmount,
      verifiedCurrency: c.verifiedCurrency,
      confidence: c.confidence,
      reason: c.reason,
    })
    return {
      mode: resolved.mode,
      verifiedAmount: resolved.verifiedAmount || null,
      verifiedCurrency: resolved.verifiedCurrency || null,
      sourcePath: resolved.sourceUrl ? (() => { try { return new URL(resolved.sourceUrl).pathname } catch { return '' } })() : '',
      expr: resolved.expr || '',
      candidates: Array.isArray(resolved.candidates) ? resolved.candidates.map(sanitizeCandidate) : [],
      hasDomFallback: Boolean(resolved.domConfig || resolved.domFallback),
      domPreview: resolved.domConfig
        ? { pageUrl: sanitizeBaseURL(resolved.domConfig.pageUrl), currency: resolved.domConfig.currency }
        : (resolved.domFallback ? { pageUrl: sanitizeBaseURL(resolved.domFallback.pageUrl), currency: resolved.domFallback.currency } : null),
      capturedCount: resolved.capturedCount || 0,
      message: resolved.message || '',
    }
  }

  async function commitConsoleCapture(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const rec = captureSessions.get(sessionId)
    if (!rec || !rec.resolved) throw new RpcError('not-found', '没有可保存的识别结果，请先识别并验证余额')
    const res = rec.resolved
    const requestedMode = typeof payload?.mode === 'string' ? payload.mode : res.mode
    const providerId = rec.providerId

    if (requestedMode === 'http' || (requestedMode === 'ambiguous' && Array.isArray(res.candidates) && res.candidates.length > 0)) {
      const idx = Number.isInteger(payload?.candidateIndex) ? payload.candidateIndex : 0
      const chosen = (Array.isArray(res.candidates) && res.candidates[idx]) || res.chosen
      if (!chosen || !chosen.publicConfig) throw new RpcError('bad-request', '所选接口候选无效')
      const pub = chosen.publicConfig
      const saved = await saveCustomConfig({
        providerId,
        url: pub.url,
        consoleURL: (() => { try { return new URL(rec.session.currentUrl || rec.url).origin } catch { return '' } })(),
        method: pub.method,
        amount: pub.amount,
        currency: pub.currency,
        currencyPath: pub.currencyPath,
        body: pub.body,
        headers: pub.headers,
        authType: pub.authType,
        authName: pub.authName,
        token: chosen._secretToken || '',
      })
      try { await rec.session.close({ keepProfile: false }) } catch { /* ignore */ }
      captureSessions.delete(sessionId)
      return {
        ok: true,
        mode: 'http',
        providerId,
        tokenRef: saved.tokenRef,
        amount: chosen.verifiedAmount,
        currency: chosen.verifiedCurrency,
      }
    }

    if (requestedMode === 'dom') {
      const domCfg = res.domConfig || res.domFallback
      if (!domCfg || !domCfg.pageUrl) throw new RpcError('bad-request', '没有可用的网页余额定位信息')
      const editor = ctx.get('configEditor')
      const entry = ctx.fiber && ctx.fiber.entry
      if (!editor || typeof editor.edit !== 'function' || !entry) {
        throw new RpcError('unavailable', '当前环境不支持写入插件配置')
      }
      const targetProfile = profileDirFor(providerId)
      await rec.session.promoteProfileTo(targetProfile)
      captureSessions.delete(sessionId)
      const consoleOrigin = (() => { try { return new URL(domCfg.pageUrl).origin } catch { return '' } })()
      try {
        await editor.edit(entry, (current) => {
          const cfg = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
          const providers = cfg.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers) ? cfg.providers : {}
          const existing = providers[providerId] && typeof providers[providerId] === 'object' && !Array.isArray(providers[providerId]) ? providers[providerId] : {}
          const next = {
            ...existing,
            preset: 'browser-dom',
            pageUrl: domCfg.pageUrl,
            consoleURL: consoleOrigin || existing.consoleURL || '',
            selector: domCfg.selector || '',
            anchorText: domCfg.anchorText || '',
            currency: domCfg.currency || 'USD',
          }
          delete next.url
          delete next.amount
          delete next.auth
          return { ...cfg, providers: { ...providers, [providerId]: next } }
        })
      } catch (err) {
        console.error('[dsh-provider-balance] browser-dom config save failed:', err && err.message ? err.message : err)
        throw new RpcError('save-failed', '插件配置写入失败')
      }
      cache.delete(providerId)
      runtime.delete(providerId)
      return {
        ok: true,
        mode: 'dom',
        providerId,
        amount: res.verifiedAmount || null,
        currency: domCfg.currency || 'USD',
      }
    }

    throw new RpcError('bad-request', '不支持的保存模式')
  }

  async function cancelConsoleCapture(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
    const rec = captureSessions.get(sessionId)
    if (rec) {
      try { await rec.session.close({ keepProfile: false }) } catch { /* ignore */ }
      captureSessions.delete(sessionId)
    }
    return { status: 'cancelled' }
  }

  async function clearBrowserProfile(payload) {
    const providerId = cleanProviderId(payload)
    clearSavedProfile(providerId)
    cache.delete(providerId)
    runtime.delete(providerId)
    return { providerId, cleared: true }
  }

  const methods = {
    async snapshot(payload) { return snapshot(Boolean(payload && payload.force)) },
    async refresh() { return snapshot(true) },
    refreshOne,
    async ping() { return { ok: true, version: VERSION } },
    saveNewApiConfig,
    saveCustomConfig,
    saveProviderConfig: saveCustomConfig,
    testCustomConfig,
    resetProviderConfig,
    probeSite,
    importRequest,
    autoLoginNewApi,
    startBrowserLogin,
    pollBrowserLogin,
    cancelBrowserLogin,
    startConsoleCapture,
    pollConsoleCapture,
    resolveConsoleCapture,
    commitConsoleCapture,
    cancelConsoleCapture,
    clearBrowserProfile,
  }

  async function handler(req, res, peer) {
    try {
      if (peer && peer.principal && peer.principal.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (!peer) {
        const connection = ctx.get('connection')
        if (connection && typeof connection.requestRejection === 'function') {
          let rejection
          try { rejection = connection.requestRejection.call(connection, req) } catch { rejection = 403 }
          if (rejection !== undefined) {
            res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
        }
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      let body
      try {
        body = await readJsonBody(req, BODY_LIMIT)
      } catch (err) {
        const status = err && err.code === 'TOO_LARGE' ? 413 : 400
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(status === 413 ? 'payload too large' : 'invalid JSON')
        return
      }
      const method = body && typeof body.method === 'string' ? body.method : ''
      if (!Object.prototype.hasOwnProperty.call(methods, method)) {
        sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'unknown method' } })
        return
      }
      const payload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload : {}
      const value = await methods[method](payload)
      sendJson(res, 200, { ok: true, value })
    } catch (err) {
      if (err instanceof RpcError) {
        if (!res.headersSent) sendJson(res, 400, { ok: false, error: { code: err.code, message: err.message } })
        return
      }
      console.error('[dsh-provider-balance] rpc failed:', err && err.message ? err.message : err)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'internal', message: 'internal error' } })
      else { try { res.end() } catch { /* ignore */ } }
    }
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE,
      auth: 'required',
      handler,
    })
    return () => { try { dispose?.() } catch { /* already removed */ } }
  }, 'provider-balance: rpc route')
}

function sendJson(res, status, value) {
  const text = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    let done = false
    const chunks = []
    const fail = (err) => { if (done) return; done = true; reject(err) }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        const err = new Error('payload too large')
        err.code = 'TOO_LARGE'
        fail(err)
        try { req.destroy() } catch { /* ignore */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        const value = text ? JSON.parse(text) : {}
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
        resolve(value)
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', (err) => { fail(err) })
    req.on('aborted', () => { fail(new Error('aborted')) })
  })
}

function sanitizeBaseURL(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

function hostOf(raw) {
  try { return new URL(String(raw || '')).host } catch { return '' }
}
