/**
 * New-API / One-API authentication helpers.
 *
 * Three small operations used by the automatic-login flow:
 *   - readSiteMeta(): public /api/status (login capabilities + quota unit/currency)
 *   - loginWithPassword(): POST /api/user/login, then optionally mint a durable
 *     management token through GET /api/user/token
 *   - fetchSelf(): validate a Bearer access token + New-Api-User UID and read quota
 *
 * Passwords and tokens passed through this module are never logged or echoed in
 * error messages.
 */

const DEFAULT_QUOTA_PER_UNIT = 500000

export class NewApiAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'NewApiAuthError'
  }
}

/** Normalize a user-typed relay address to its origin; HTTPS only (loopback may be HTTP). */
export function normalizeSiteOrigin(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new NewApiAuthError('请填写站点网址')
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`
  let url
  try {
    url = new URL(withScheme)
  } catch {
    throw new NewApiAuthError('站点网址格式不正确')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new NewApiAuthError('站点网址必须是 http(s) 地址')
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase()
    if (!(host === 'localhost' || host === '127.0.0.1' || host === '::1')) {
      throw new NewApiAuthError('登录会发送账号密码，仅支持 https 站点（本机地址除外）')
    }
  }
  return url.origin
}

function timeoutSignal(timeoutMs, parent) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!parent) return timeout
  try { return AbortSignal.any([timeout, parent]) } catch { return timeout }
}

/** Fetch JSON with an upper bound on the response body; never echoes bodies into errors. */
async function requestJson(url, { method = 'GET', headers, body, timeoutMs = 12000, signal, fetchImpl = fetch } = {}) {
  const init = { method, headers: { accept: 'application/json', ...(headers || {}) }, signal: timeoutSignal(timeoutMs, signal) }
  if (body !== undefined) {
    init.body = body
    init.headers['content-type'] = 'application/json'
  }
  let res
  try {
    res = await fetchImpl(url, init)
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return { ok: false, status: 0, error: 'timeout' }
    return { ok: false, status: 0, error: 'network' }
  }
  let json = null
  try {
    const text = await res.text()
    if (text && text.length <= 2 * 1024 * 1024) {
      try { json = JSON.parse(text) } catch { json = null }
    }
  } catch { /* ignore body errors */ }
  return { ok: res.ok, status: res.status, json, error: res.ok ? null : `HTTP ${res.status}` }
}

function positiveNumber(value, fallback) {
  const n = typeof value === 'string' ? Number(value.trim()) : value
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : fallback
}

function currencyOf(value, fallback = 'USD') {
  const s = String(value ?? '').trim().toUpperCase()
  return /^[A-Z]{3}$/.test(s) ? s : fallback
}

/** Read public site metadata. Never throws: unavailable metadata falls back to New-API defaults. */
export async function readSiteMeta(origin, opts = {}) {
  const fallback = {
    quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
    currency: 'USD',
    passwordLoginEnabled: true,
    turnstileCheck: false,
    passwordEncryption: false,
  }
  try {
    const res = await requestJson(`${origin}/api/status`, opts)
    if (!res.ok || !res.json || typeof res.json !== 'object') return fallback
    const data = res.json.data && typeof res.json.data === 'object' ? res.json.data : res.json
    const displayType = String(data.quota_display_type ?? '').trim().toUpperCase()
    return {
      quotaPerUnit: positiveNumber(data.quota_per_unit, DEFAULT_QUOTA_PER_UNIT),
      currency: displayType === 'USD' || displayType === 'CNY' ? displayType : 'USD',
      passwordLoginEnabled: data.password_login_enabled !== false,
      turnstileCheck: Boolean(data.turnstile_check),
      passwordEncryption: Boolean(data.password_login_encryption_enabled),
      systemName: typeof data.system_name === 'string' ? data.system_name.slice(0, 80) : '',
    }
  } catch {
    return fallback
  }
}

/**
 * Marker fields New-API / One-API / VoAPI-style consoles return from the public
 * `/api/status` endpoint. Presence of any one of them identifies the gateway
 * family; plain 404 pages and unrelated SPA back ends do not carry them.
 */
const NEWAPI_STATUS_FIELDS = [
  'quota_per_unit', 'quota_display_type', 'system_name', 'password_login_enabled',
  'turnstile_check', 'password_login_encryption_enabled', 'chat_link', 'start_time',
]

function looksLikeNewApiStatus(json) {
  if (!json || typeof json !== 'object') return null
  const data = json.data && typeof json.data === 'object' ? json.data : json
  const hits = NEWAPI_STATUS_FIELDS.filter((key) => Object.prototype.hasOwnProperty.call(data, key))
  if (hits.length === 0) return null
  const version = typeof data.version === 'string' ? data.version.trim() : ''
  const systemName = typeof data.system_name === 'string' ? data.system_name.trim().slice(0, 80) : ''
  const displayType = String(data.quota_display_type ?? '').trim().toUpperCase()
  return {
    version,
    systemName,
    quotaPerUnit: positiveNumber(data.quota_per_unit, DEFAULT_QUOTA_PER_UNIT),
    currency: displayType === 'USD' || displayType === 'CNY' ? displayType : 'USD',
    passwordLoginEnabled: data.password_login_enabled !== false,
    turnstileCheck: Boolean(data.turnstile_check),
  }
}

/**
 * Ask a site what it is. Never throws.
 *
 * Returns `isNewApi`:
 *  - `true`  — the public status endpoint (or the unauthenticated `/api/user/self`
 *              JSON shape) carries New-API family markers;
 *  - `false` — the site answered but showed none of them (e.g. a plain 404 text
 *              page from a custom SPA console the way `console.example.com` does);
 *  - `null`  — the site could not be reached or timed out, so no conclusion can
 *              be drawn and the caller should keep its default behavior.
 *
 * @param {string} origin normalized origin, e.g. https://relay.example.com
 * @returns {Promise<{ origin: string, isNewApi: boolean|null, status: number,
 *   systemName: string, version: string, quotaPerUnit: number, currency: string,
 *   passwordLoginEnabled: boolean, turnstileCheck: boolean,
 *   reason: 'status'|'user-self'|'not-newapi'|'unreachable' }>}
 */
export async function probeSiteProtocol(origin, opts = {}) {
  const base = {
    origin,
    isNewApi: null,
    status: 0,
    systemName: '',
    version: '',
    quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
    currency: 'USD',
    passwordLoginEnabled: true,
    turnstileCheck: false,
    reason: 'unreachable',
  }
  const status = await requestJson(`${origin}/api/status`, { timeoutMs: 8000, ...opts })
  base.status = status.status || 0
  if (status.status === 0) return base
  const shape = looksLikeNewApiStatus(status.json)
  if (shape) {
    return { ...base, ...shape, isNewApi: true, reason: 'status' }
  }
  // `/api/status` missing or unrelated: New-API family still answers
  // `/api/user/self` with JSON ({success:false, message:…}) instead of a text page.
  const self = await requestJson(`${origin}/api/user/self`, { timeoutMs: 8000, ...opts })
  base.status = self.status || base.status
  if (self.json && typeof self.json === 'object' && !Array.isArray(self.json)
    && ('success' in self.json || 'message' in self.json)) {
    return { ...base, isNewApi: true, reason: 'user-self' }
  }
  return { ...base, isNewApi: false, reason: self.status === 0 ? 'unreachable' : 'not-newapi' }
}

/** Pull token + numeric UID out of both legacy and AuthBundle login responses. */
export function parseLoginResponse(json) {
  if (!json || typeof json !== 'object' || json.success === false) return null
  const data = json.data && typeof json.data === 'object' ? json.data : json
  const user = data.user && typeof data.user === 'object' ? data.user : data
  const tokenCandidates = [data.access_token, data.accessToken, data.token, user.access_token, data.session && data.session.access_token]
  const token = tokenCandidates.find((v) => typeof v === 'string' && v.trim().length >= 8)
  const uidRaw = user.id ?? data.user_id ?? data.uid
  const uid = uidRaw !== undefined && uidRaw !== null && /^\d{1,20}$/.test(String(uidRaw).trim()) ? String(uidRaw).trim() : null
  if (!token || !uid) return null
  const modern = Boolean(
    (data.user && typeof data.user === 'object' && (data.access_expires_at || data.token_type || data.session))
    || data.access_expires_at,
  )
  return { token: token.trim(), uid, modern }
}

/** Validate a token + UID against GET /api/user/self. Returns the user payload or null. */
export async function fetchSelf(origin, token, uid, opts = {}) {
  try {
    const res = await requestJson(`${origin}/api/user/self`, {
      ...opts,
      headers: {
        authorization: `Bearer ${token}`,
        'New-Api-User': String(uid),
        ...(opts.headers || {}),
      },
    })
    if (!res.ok || !res.json || res.json.success === false) return null
    const data = res.json.data && typeof res.json.data === 'object' ? res.json.data : res.json
    const quota = Number(data.quota)
    if (!Number.isFinite(quota)) return null
    return { quota, usedQuota: Number.isFinite(Number(data.used_quota)) ? Number(data.used_quota) : null, data }
  } catch {
    return null
  }
}

/** Mint (or regenerate) the durable management access token using a logged-in Bearer. */
export async function mintManagementToken(origin, bearer, uid, opts = {}) {
  try {
    const res = await requestJson(`${origin}/api/user/token`, {
      ...opts,
      headers: {
        authorization: `Bearer ${bearer}`,
        'New-Api-User': String(uid),
        ...(opts.headers || {}),
      },
    })
    if (!res.ok || !res.json || res.json.success === false) return null
    const data = res.json.data
    if (typeof data === 'string' && data.trim().length >= 8) return data.trim()
    if (data && typeof data === 'object') {
      const token = [data.token, data.access_token, data.accessToken].find((v) => typeof v === 'string' && v.trim().length >= 8)
      if (token) return token.trim()
    }
    return null
  } catch {
    return null
  }
}

function verificationWord(text) {
  return /验证|captcha|turnstile|2fa|two[-\s]?factor|otp|authenticator|verification|验证码|人机|滑块/i.test(String(text || ''))
}

function credentialWord(text) {
  return /密码|password|账号|用户名|用户不存在|invalid|incorrect|wrong|credentials|登录失败/i.test(String(text || ''))
}

/**
 * Try a plain username/password login. Returns:
 *   { status: 'ok', token, uid, durable, quota }
 *   { status: 'manual_required', message }  -> open the interactive browser fallback
 *   { status: 'failed', message }           -> wrong credentials or unreachable site
 */
export async function loginWithPassword(origin, username, password, meta = {}, opts = {}) {
  if (meta.passwordLoginEnabled === false) return { status: 'manual_required', message: '站点已关闭密码登录，请在弹出的浏览器里用其他方式登录' }
  if (meta.turnstileCheck === true) return { status: 'manual_required', message: '站点启用了人机验证，请在弹出的浏览器里完成登录' }
  if (meta.passwordEncryption === true) return { status: 'manual_required', message: '站点启用了加密登录，请在弹出的浏览器里完成登录' }

  const res = await requestJson(`${origin}/api/user/login`, {
    ...opts,
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
  if (!res.ok) {
    if (res.status === 404 || res.status === 405) return { status: 'manual_required', message: '站点登录接口不受支持，请在弹出的浏览器里登录' }
    if (res.error === 'network' || res.error === 'timeout') return { status: 'failed', message: '无法访问该站点，请检查网址或网络' }
    if (res.status === 429) return { status: 'manual_required', message: '站点要求额外验证，请在弹出的浏览器里登录' }
    return { status: 'failed', message: `登录接口返回 HTTP ${res.status}` }
  }
  if (!res.json || typeof res.json !== 'object') return { status: 'failed', message: '登录接口返回的不是 JSON，站点可能不是 New-API 系' }
  if (res.json.success === false) {
    const message = typeof res.json.message === 'string' ? res.json.message.trim().slice(0, 200) : ''
    const require2fa = res.json.data && typeof res.json.data === 'object' && (res.json.data.require_2fa || res.json.data.require2FA)
    if (require2fa || verificationWord(message) || verificationWord(JSON.stringify(res.json.data ?? {}))) {
      return { status: 'manual_required', message: message || '需要额外验证' }
    }
    if (credentialWord(message)) return { status: 'failed', message: message || '账号或密码不正确' }
    return { status: 'manual_required', message: message || '站点要求额外验证' }
  }

  const parsed = parseLoginResponse(res.json)
  if (!parsed) return { status: 'manual_required', message: '登录流程需要额外步骤，请在弹出的浏览器里完成' }

  let token = parsed.token
  let durable = !parsed.modern
  if (parsed.modern) {
    const pat = await mintManagementToken(origin, token, parsed.uid, opts)
    if (pat) { token = pat; durable = true }
  }
  const self = await fetchSelf(origin, token, parsed.uid, opts)
  if (!self) {
    // A modern short-lived token that cannot be upgraded or validated: fall back to browser.
    return { status: 'manual_required', message: '登录后无法读取账户信息，请在弹出的浏览器里登录' }
  }
  return { status: 'ok', token, uid: parsed.uid, durable, quota: self.quota }
}

/** Parse `GET /api/usage/token/` payloads (legacy flat body or newer `{ success, data }`). */
export function parseTokenUsage(json, meta = {}) {
  if (!json || typeof json !== 'object' || json.success === false) return null
  const data = json.data && typeof json.data === 'object' ? json.data : json
  const perUnit = positiveNumber(meta.quotaPerUnit, DEFAULT_QUOTA_PER_UNIT)
  const display = data.display && typeof data.display === 'object' ? data.display : null
  const unit = currencyOf(display && display.unit, currencyOf(meta.currency, 'USD'))
  const unlimited = data.unlimited_quota === true
  const num = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
    return null
  }
  const usedRaw = num(data.total_used)
  const grantedRaw = num(data.total_granted)
  const availableRaw = num(data.total_available)

  const account = (() => {
    const uq = data.user_quota
    if (!uq || typeof uq !== 'object') return null
    const raw = num(uq.total_available) ?? num(uq.available) ?? num(uq.quota) ?? num(uq.remaining)
    return raw === null ? null : { raw }
  })()

  const used = display && num(display.used) !== null ? num(display.used) : (usedRaw !== null ? usedRaw / perUnit : null)
  const granted = display && num(display.total) !== null ? num(display.total) : (grantedRaw !== null ? grantedRaw / perUnit : null)
  const tokenRemaining = display && num(display.remaining) !== null && !unlimited
    ? num(display.remaining)
    : (availableRaw !== null ? availableRaw / perUnit : null)

  if (account) {
    const amount = num(account.raw) !== null ? account.raw / perUnit : null
    return {
      amountKind: 'balance',
      scope: 'account',
      amount,
      currency: unit,
      unlimited: false,
      breakdown: [
        used !== null ? { label: '本密钥累计已用', amount: used, currency: unit } : null,
      ].filter(Boolean),
    }
  }
  if (unlimited) {
    if (used === null) return null
    return {
      amountKind: 'used',
      scope: 'token_unlimited',
      amount: used,
      currency: unit,
      unlimited: true,
      note: '该密钥为无限额度，站点未返回账户余额；仅显示累计已用，可点击下方自动登录获取账户余额。',
      breakdown: [
        granted !== null ? { label: '密钥累计额度', amount: granted, currency: unit } : null,
        { label: '累计已用', amount: used, currency: unit },
      ].filter(Boolean),
    }
  }
  if (tokenRemaining === null) return null
  return {
    amountKind: 'balance',
    scope: 'token',
    amount: tokenRemaining,
    currency: unit,
    unlimited: false,
    breakdown: [
      granted !== null ? { label: '密钥总额度', amount: granted, currency: unit } : null,
      used !== null ? { label: '累计已用', amount: used, currency: unit } : null,
    ].filter(Boolean),
  }
}
