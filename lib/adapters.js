/**
 * Provider balance adapters.
 *
 * Every adapter performs read-only GETs on the provider's own API using the API
 * key that DSH already uses for that route. No key is ever logged, cached on
 * disk, or returned to the browser.
 */

import { readSiteMeta, parseTokenUsage } from './newapi-auth.js'

export const PRESET_DEFAULTS = {
  deepseek: 'https://api.deepseek.com',
  openrouter: 'https://openrouter.ai/api/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  moonshot: 'https://api.moonshot.cn/v1',
}

export const PRESET_LABELS = {
  deepseek: 'DeepSeek',
  'deepseek-account': 'DeepSeek 官方账号',
  openrouter: 'OpenRouter',
  siliconflow: 'SiliconFlow',
  moonshot: 'Moonshot / Kimi',
  'openai-billing': 'OpenAI 账单接口',
  litellm: 'LiteLLM',
  'new-api-token': 'New-API 密钥额度',
  'new-api': 'New-API 账号',
  'browser-dom': '网页余额',
  auto: '自动探测',
  custom: '自定义',
}

/** Error with a safe, user-facing message. Never carries response bodies or keys. */
export class BalanceError extends Error {
  /**
   * @param {'http'|'network'|'timeout'|'shape'|'config'} kind
   * @param {string} message
   * @param {number} [status]
   */
  constructor(kind, message, status) {
    super(message)
    this.name = 'BalanceError'
    this.kind = kind
    this.status = status
  }
}

/** Round to micro-units and emit a plain decimal string (avoids 0.30000000000000004). */
export function toDecimalString(value) {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isFinite(n)) return null
  const fixed = (Math.round(n * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, '')
  return fixed === '-0' ? '0' : fixed
}

function toNumber(value, label) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    if (Number.isFinite(n)) return n
  }
  throw new BalanceError('shape', `响应缺少数字字段 ${label}`)
}

function requireObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BalanceError('shape', `响应不是有效的 JSON 对象（${label}）`)
  }
  return value
}

function originOf(baseURL, fallback) {
  const raw = String(baseURL || fallback || '').trim()
  if (!raw) throw new BalanceError('config', '该提供商未配置 baseURL')
  try {
    return new URL(raw).origin
  } catch {
    throw new BalanceError('config', 'baseURL 不是合法 URL')
  }
}

/** Normalize a configured base URL to an OpenAI-style ".../v1" root. */
function v1Root(baseURL) {
  const raw = String(baseURL || '').trim().replace(/\/+$/, '')
  if (!raw) throw new BalanceError('config', '该提供商未配置 baseURL')
  return /\/v\d+$/.test(raw) ? raw : `${raw}/v1`
}

/**
 * Resolve a dot/bracket JSON path (e.g. `data.list[0].currency`).
 * Rejects prototype-pollution segments.
 */
const UNSAFE_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function resolveJsonPath(root, pathExpr) {
  const raw = String(pathExpr ?? '').trim()
  if (!raw) return root
  const parts = raw.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
  let cur = root
  for (const part of parts) {
    if (UNSAFE_PATH_KEYS.has(part)) {
      throw new BalanceError('config', `非法的 JSON 路径段：${part}`)
    }
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) {
      throw new BalanceError('shape', `响应中不存在字段 ${raw}`)
    }
    cur = cur[part]
  }
  return cur
}

/** Minimal expression evaluator for custom providers: + - * / ( ) and JSON paths. */
export function evaluateExpression(expression, root) {
  const src = String(expression ?? '').trim()
  if (!src) throw new BalanceError('config', '自定义余额表达式为空')

  const tokens = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if ('+-*/(),'.includes(ch)) { tokens.push({ t: ch }); i += 1; continue }
    const num = /^\d+(?:\.\d+)?/.exec(src.slice(i))
    if (num) { tokens.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue }
    const id = /^[A-Za-z_$][\w$]*(?:\.[\w$]+|\[\d+\])*/.exec(src.slice(i))
    if (id) {
      let j = i + id[0].length
      while (j < src.length && /\s/.test(src[j])) j += 1
      const isFn = src[j] === '(' && !/[.[]/.test(id[0])
      tokens.push({ t: isFn ? 'fn' : 'path', v: id[0] })
      i += id[0].length
      continue
    }
    throw new BalanceError('config', '余额表达式包含不支持的字符')
  }

  let pos = 0
  const peek = () => tokens[pos]
  const take = (type) => {
    const tok = tokens[pos]
    if (!tok || tok.t !== type) throw new BalanceError('config', '余额表达式语法错误')
    pos += 1
    return tok
  }

  function resolvePath(path) {
    const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.')
    let cur = root
    for (const part of parts) {
      if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) {
        throw new BalanceError('shape', `响应中不存在字段 ${path}`)
      }
      cur = cur[part]
    }
    if (typeof cur === 'number' && Number.isFinite(cur)) return cur
    if (typeof cur === 'string' && cur.trim() !== '' && Number.isFinite(Number(cur))) return Number(cur)
    throw new BalanceError('shape', `字段 ${path} 不是数字`)
  }

  function parseExpr() {
    let left = parseTerm()
    for (;;) {
      const tok = peek()
      if (!tok || (tok.t !== '+' && tok.t !== '-')) return left
      pos += 1
      const right = parseTerm()
      left = tok.t === '+' ? left + right : left - right
    }
  }

  function parseTerm() {
    let left = parseFactor()
    for (;;) {
      const tok = peek()
      if (!tok || (tok.t !== '*' && tok.t !== '/')) return left
      pos += 1
      const right = parseFactor()
      if (tok.t === '/') {
        if (right === 0) throw new BalanceError('shape', '余额表达式除以了零')
        left = left / right
      } else {
        left = left * right
      }
    }
  }

  function parseFactor() {
    const tok = peek()
    if (!tok) throw new BalanceError('config', '余额表达式不完整')
    if (tok.t === '-') { pos += 1; return -parseFactor() }
    if (tok.t === '+') { pos += 1; return parseFactor() }
    if (tok.t === 'num') { pos += 1; return tok.v }
    if (tok.t === 'path') { pos += 1; return resolvePath(tok.v) }
    if (tok.t === '(') {
      pos += 1
      const value = parseExpr()
      take(')')
      return value
    }
    if (tok.t === 'fn') {
      pos += 1
      take('(')
      const args = []
      if (peek() && peek().t !== ')') {
        args.push(parseExpr())
        while (peek() && peek().t === ',') { pos += 1; args.push(parseExpr()) }
      }
      take(')')
      return applyFunction(tok.v, args)
    }
    throw new BalanceError('config', '余额表达式语法错误')
  }

  const result = parseExpr()
  if (pos !== tokens.length) throw new BalanceError('config', '余额表达式存在多余内容')
  if (!Number.isFinite(result)) throw new BalanceError('shape', '余额表达式结果不是有限数字')
  return result
}

function applyFunction(name, args) {
  const nums = args.map((a) => {
    if (!Number.isFinite(a)) throw new BalanceError('shape', '函数参数不是有限数字')
    return a
  })
  switch (name) {
    case 'min': return Math.min(...nums)
    case 'max': return Math.max(...nums)
    case 'abs': return Math.abs(nums[0])
    case 'round': return Math.round(nums[0] * 100) / 100
    default: throw new BalanceError('config', `不支持的函数 ${name}`)
  }
}

async function getJson(url, { apiKey, headers, signal, fetchImpl = fetch, method = 'GET', body, rawHeaders = false }) {
  const finalHeaders = { accept: 'application/json' }
  if (apiKey) finalHeaders.authorization = `Bearer ${apiKey}`
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string' && k) finalHeaders[k] = v
    }
  }
  if (body !== undefined && !Object.keys(finalHeaders).some((k) => k.toLowerCase() === 'content-type')) {
    finalHeaders['content-type'] = 'application/json'
  }
  let res
  const maxAttempts = (method === 'GET' || method === 'HEAD') ? 2 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const init = { method, headers: finalHeaders, signal }
      if (body !== undefined) init.body = body
      res = await fetchImpl(url, init)
      break
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new BalanceError('timeout', '请求超时')
      }
      if (attempt < maxAttempts && !(signal && signal.aborted)) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 350)
          if (signal && typeof signal.addEventListener === 'function') {
            signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          }
        })
        if (signal && signal.aborted) throw new BalanceError('timeout', '请求超时')
        continue
      }
      const rawCode = String((err && err.cause && err.cause.code) || (err && err.code) || '')
      const safeCode = /^[A-Z0-9_]{2,32}$/.test(rawCode) ? rawCode : ''
      throw new BalanceError('network', safeCode ? `网络请求失败（${safeCode}）` : '网络请求失败')
    }
  }
  if (!res.ok) {
    let retryAfterMs = 0
    try {
      const raw = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null
      if (raw) {
        const seconds = Number(raw)
        if (Number.isFinite(seconds) && seconds > 0) retryAfterMs = seconds * 1000
        else {
          const when = Date.parse(raw)
          if (Number.isFinite(when)) retryAfterMs = Math.max(0, when - Date.now())
        }
      }
    } catch { /* ignore malformed Retry-After */ }
    // Drain a bounded amount so keep-alive sockets are reusable; never echo the body.
    try { await res.text() } catch { /* ignore */ }
    const error = new BalanceError('http', `HTTP ${res.status}`, res.status)
    error.retryAfterMs = retryAfterMs
    throw error
  }
  let json
  try {
    json = await res.json()
  } catch {
    throw new BalanceError('shape', '返回内容不是 JSON')
  }
  return json
}

function pickBreakdown(items) {
  return items.filter((item) => item && item.amount !== null && item.amount !== undefined && item.amount !== '')
}

/** @type {Record<string, (ctx: AdapterContext) => Promise<BalanceResult>>} */
export const ADAPTERS = {
  async deepseek({ baseURL, apiKey, headers, signal, fetchImpl }) {
    const url = `${originOf(baseURL, PRESET_DEFAULTS.deepseek)}/user/balance`
    const json = requireObject(await getJson(url, { apiKey, headers, signal, fetchImpl }), 'deepseek')
    const infos = Array.isArray(json.balance_infos) ? json.balance_infos : []
    if (infos.length === 0) throw new BalanceError('shape', '响应中 balance_infos 为空')
    const wallet = infos.find((w) => w && w.currency === 'CNY') ?? infos[0]
    const currency = String(wallet.currency || 'CNY')
    const amount = toDecimalString(toNumber(wallet.total_balance, 'total_balance'))
    return {
      amount,
      currency,
      breakdown: pickBreakdown([
        { label: '充值余额', amount: toDecimalString(wallet.topped_up_balance), currency },
        { label: '赠金余额', amount: toDecimalString(wallet.granted_balance), currency },
      ]),
    }
  },

  async openrouter({ baseURL, apiKey, headers, signal, fetchImpl }) {
    const url = `${originOf(baseURL, PRESET_DEFAULTS.openrouter)}/api/v1/credits`
    const json = requireObject(await getJson(url, { apiKey, headers, signal, fetchImpl }), 'openrouter')
    const data = requireObject(json.data ?? json, 'data')
    const total = toNumber(data.total_credits, 'data.total_credits')
    const used = toNumber(data.total_usage, 'data.total_usage')
    return {
      amount: toDecimalString(total - used),
      currency: 'USD',
      breakdown: pickBreakdown([
        { label: '累计额度', amount: toDecimalString(total), currency: 'USD' },
        { label: '已使用', amount: toDecimalString(used), currency: 'USD' },
      ]),
    }
  },

  async siliconflow({ baseURL, apiKey, headers, signal, fetchImpl }) {
    const url = `${originOf(baseURL, PRESET_DEFAULTS.siliconflow)}/v1/user/info`
    const json = requireObject(await getJson(url, { apiKey, headers, signal, fetchImpl }), 'siliconflow')
    const data = requireObject(json.data ?? json, 'data')
    const wallet = data.totalBalance != null ? data.totalBalance : data.balance
    const breakdown = [
      { label: '充值余额', amount: toDecimalString(data.chargeBalance), currency: 'CNY' },
    ]
    if (data.totalBalance != null && data.balance != null) {
      breakdown.push({ label: '赠金余额', amount: toDecimalString(data.balance), currency: 'CNY' })
    }
    return {
      amount: toDecimalString(toNumber(wallet, 'totalBalance')),
      currency: 'CNY',
      breakdown: pickBreakdown(breakdown),
    }
  },

  async moonshot({ baseURL, apiKey, headers, signal, fetchImpl }) {
    const url = `${originOf(baseURL, PRESET_DEFAULTS.moonshot)}/v1/users/me/balance`
    const json = requireObject(await getJson(url, { apiKey, headers, signal, fetchImpl }), 'moonshot')
    const data = requireObject(json.data ?? json, 'data')
    return {
      amount: toDecimalString(toNumber(data.available_balance, 'available_balance')),
      currency: 'CNY',
      breakdown: pickBreakdown([
        { label: '现金余额', amount: toDecimalString(data.cash_balance), currency: 'CNY' },
        { label: '代金券余额', amount: toDecimalString(data.voucher_balance), currency: 'CNY' },
      ]),
    }
  },

  /** Legacy OpenAI-compatible billing endpoints, supported by many relay gateways. */
  async 'openai-billing'({ baseURL, apiKey, headers, signal, fetchImpl }) {
    const root = v1Root(baseURL)
    let subscription
    let fallbackToGrants = false
    try {
      subscription = requireObject(
        await getJson(`${root}/dashboard/billing/subscription`, { apiKey, headers, signal, fetchImpl }),
        'subscription',
      )
    } catch (err) {
      if (err instanceof BalanceError && (err.status === 404 || err.status === 405 || err.status === 501 || err.kind === 'shape')) {
        fallbackToGrants = true
      } else {
        throw err
      }
    }
    if (fallbackToGrants) {
      const grants = requireObject(
        await getJson(`${root}/dashboard/billing/credit_grants`, { apiKey, headers, signal, fetchImpl }),
        'credit_grants',
      )
      const totalGranted = grants.total_granted != null && Number.isFinite(Number(grants.total_granted)) ? Number(grants.total_granted) : null
      const totalUsed = grants.total_used != null && Number.isFinite(Number(grants.total_used)) ? Number(grants.total_used) : null
      let available
      if (grants.total_available != null && Number.isFinite(Number(grants.total_available))) {
        available = Number(grants.total_available)
      } else if (totalGranted != null && totalUsed != null) {
        available = totalGranted - totalUsed
      } else {
        throw new BalanceError('shape', '响应缺少 total_available 或 total_granted/total_used 字段')
      }
      return {
        amount: toDecimalString(available),
        currency: 'USD',
        breakdown: pickBreakdown([
          { label: '总额度', amount: totalGranted != null ? toDecimalString(totalGranted) : null, currency: 'USD' },
          { label: '已使用', amount: totalUsed != null ? toDecimalString(totalUsed) : null, currency: 'USD' },
        ]),
      }
    }
    const hardLimit = toNumber(subscription.hard_limit_usd, 'hard_limit_usd')
    // One-API / New-API report 1e8 for an unlimited-quota token; it is not a real balance.
    if (hardLimit >= 1e7) throw new BalanceError('unlimited', '该密钥为无限额度，网关未返回真实余额')
    const now = new Date()
    const start = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`
    const endDate = new Date(now.getTime() + 24 * 3600 * 1000)
    const end = endDate.toISOString().slice(0, 10)
    const usage = requireObject(
      await getJson(`${root}/dashboard/billing/usage?start_date=${encodeURIComponent(start)}&end_date=${encodeURIComponent(end)}`, {
        apiKey, headers, signal, fetchImpl,
      }),
      'usage',
    )
    const usedCents = toNumber(usage.total_usage, 'total_usage')
    return {
      amount: toDecimalString(hardLimit - usedCents / 100),
      currency: 'USD',
      breakdown: pickBreakdown([
        { label: '额度上限', amount: toDecimalString(hardLimit), currency: 'USD' },
        { label: '本周期已用', amount: toDecimalString(usedCents / 100), currency: 'USD' },
      ]),
    }
  },

  /** LiteLLM Proxy virtual key balance endpoint (`GET /key/info`). */
  async litellm({ baseURL, apiKey, headers, signal, fetchImpl }) {
    const origin = originOf(baseURL, '')
    const json = requireObject(await getJson(`${origin}/key/info`, { apiKey, headers, signal, fetchImpl }), 'litellm')
    const info = requireObject(json.info ?? json, 'litellm.info')
    const hasMax = info.max_budget != null && Number.isFinite(Number(info.max_budget)) && Number(info.max_budget) > 0
    const hasSpend = info.spend != null && Number.isFinite(Number(info.spend))
    if (hasMax) {
      const maxBudget = Number(info.max_budget)
      const spend = hasSpend ? Number(info.spend) : 0
      return {
        amount: toDecimalString(maxBudget - spend),
        currency: 'USD',
        scope: 'token',
        breakdown: pickBreakdown([
          { label: '预算上限', amount: toDecimalString(maxBudget), currency: 'USD' },
          { label: '已使用', amount: toDecimalString(spend), currency: 'USD' },
        ]),
      }
    }
    if (hasSpend) {
      return {
        amount: toDecimalString(Number(info.spend)),
        currency: 'USD',
        amountKind: 'used',
        scope: 'token',
        unlimited: true,
        note: '该 LiteLLM 密钥未设置预算上限，当前显示累计已用。',
        breakdown: [],
      }
    }
    throw new BalanceError('shape', '响应缺少 max_budget/spend 字段')
  },

  /**
   * Token-level quota authenticated with the inference `sk-` key itself.
   * New-API: GET /api/usage/token/ (trailing-slash route; try both spellings).
   * Zero extra input; unlimited tokens fall back to "used so far".
   */
  async 'new-api-token'({ baseURL, apiKey, headers, signal, fetchImpl, override }) {
    const origin = originOf(baseURL, '')
    const meta = await readSiteMeta(origin, { timeoutMs: 8000, fetchImpl, signal })
    const perUnit = Number(override.quotaPerUnit) > 0 ? Number(override.quotaPerUnit) : meta.quotaPerUnit
    const currency = typeof override.currency === 'string' && override.currency.trim()
      ? override.currency.trim().toUpperCase()
      : meta.currency
    let json = null
    let lastErr = null
    for (const pathname of ['/api/usage/token/', '/api/usage/token']) {
      try {
        json = requireObject(await getJson(`${origin}${pathname}`, { apiKey, headers, signal, fetchImpl }), 'new-api-token')
        break
      } catch (err) {
        lastErr = err
        if (err instanceof BalanceError && err.status === 404) continue
        throw err
      }
    }
    if (!json) throw lastErr || new BalanceError('shape', '无法读取密钥额度接口')
    const parsed = parseTokenUsage(json, { quotaPerUnit: perUnit, currency })
    if (!parsed) throw new BalanceError('shape', '无法解析密钥额度响应')
    const breakdown = (parsed.breakdown || []).map((b) => ({
      label: b.label,
      amount: toDecimalString(b.amount),
      currency: b.currency || parsed.currency,
    }))
    return {
      amount: toDecimalString(parsed.amount),
      currency: parsed.currency,
      amountKind: parsed.amountKind,
      scope: parsed.scope,
      unlimited: parsed.unlimited,
      note: parsed.note,
      breakdown: pickBreakdown(breakdown),
    }
  },

  /**
   * New-API / One-API account balance. These gateways keep the wallet behind
   * the web account's Access Token, not the `sk-` inference key. Configure
   * `apiKeyEnv` to point at the access token and `userId` (or `userIdEnv`) to
   * the numeric uid shown in the site's account page.
   */
  async 'new-api'({ baseURL, apiKey, headers, signal, fetchImpl, override }) {
    const origin = originOf(baseURL, '')
    let userId = String(override.userId ?? '').trim()
    if (!userId && override.userIdEnv) userId = String(process.env[String(override.userIdEnv)] ?? '').trim()
    if (!userId) throw new BalanceError('config', 'new-api 适配器需要配置 userId 或 userIdEnv（即 New-Api-User 请求头）')
    const perUnit = Number(override.quotaPerUnit) > 0 ? Number(override.quotaPerUnit) : 500000
    const currency = typeof override.currency === 'string' && override.currency.trim() ? override.currency.trim().toUpperCase() : 'USD'
    const json = requireObject(
      await getJson(`${origin}/api/user/self`, { apiKey, headers: { ...headers, 'New-Api-User': userId }, signal, fetchImpl }),
      'new-api',
    )
    if (json.success === false) throw new BalanceError('http', '接口返回 success=false（令牌无效或 UID 不匹配）')
    const data = requireObject(json.data ?? json, 'data')
    const quota = toNumber(data.quota, 'data.quota')
    const used = data.used_quota != null ? toDecimalString(Number(data.used_quota) / perUnit) : null
    return {
      amount: toDecimalString(quota / perUnit),
      currency,
      breakdown: pickBreakdown([{ label: '已使用额度', amount: used, currency }]),
    }
  },

  async custom({ baseURL, consoleURL, apiKey, headers, signal, fetchImpl, override }) {
    const rawUrl = String(override.url || '').trim()
    if (!rawUrl) throw new BalanceError('config', '自定义适配器需要配置 url')
    const apiRoot = String(baseURL || '').trim().replace(/\/+$/, '')
    const consoleRoot = String(consoleURL || '').trim().replace(/\/+$/, '')
    const url = rawUrl
      .replaceAll('{baseURL}', apiRoot)
      .replaceAll('{consoleURL}', consoleRoot)
      .replaceAll('{origin}', apiRoot ? originOf(apiRoot) : (consoleRoot ? originOf(consoleRoot) : ''))
    if (!/^https?:\/\//i.test(url)) throw new BalanceError('config', '自定义 url 必须是 http(s) 地址（可写成 https://… 或使用 {baseURL}/{consoleURL}/{origin} 占位符）')

    // Request method + optional body for non-GET balance endpoints.
    const method = String(override.method || 'GET').trim().toUpperCase()
    if (!['GET', 'POST', 'PUT', 'PATCH'].includes(method)) throw new BalanceError('config', '自定义 method 只能是 GET / POST / PUT / PATCH')
    let bodyText
    if (override.body !== undefined && override.body !== null && override.body !== '') {
      bodyText = typeof override.body === 'string' ? override.body : JSON.stringify(override.body)
    } else if (override.bodyData && typeof override.bodyData === 'object') {
      bodyText = JSON.stringify(override.bodyData)
    }

    // Authentication: bearer | header | query | none (defaults to bearer with apiKey).
    const auth = override.auth && typeof override.auth === 'object' ? override.auth : {}
    const authType = String(auth.type || (auth.tokenEnv || auth.token ? 'bearer' : 'bearer')).toLowerCase()
    let token = String(auth.token || '').trim()
    if (!token && auth.tokenEnv) token = String(process.env[String(auth.tokenEnv)] || '').trim()
    if (!token) token = String(apiKey || '').trim()
    const finalUrl = new URL(url)
    const finalHeaders = {}
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) if (typeof v === 'string' && k) finalHeaders[k] = v
    }
    if (bodyText !== undefined && !finalHeaders['content-type'] && !finalHeaders['Content-Type']) {
      finalHeaders['content-type'] = 'application/json'
    }
    if (authType === 'bearer') {
      if (token) finalHeaders.authorization = `Bearer ${token}`
    } else if (authType === 'header') {
      const headerName = String(auth.headerName || auth.name || '').trim()
      if (!headerName) throw new BalanceError('config', 'auth.type=header 需要 headerName')
      if (token) {
        const prefix = String(auth.prefix ?? '')
        finalHeaders[headerName] = prefix.includes('{token}')
          ? prefix.replaceAll('{token}', token)
          : (prefix ? `${prefix}${token}` : token)
      }
    } else if (authType === 'query') {
      const queryName = String(auth.queryName || auth.name || 'key').trim()
      if (token) finalUrl.searchParams.set(queryName, token)
    } else if (authType === 'cookie') {
      const cookieName = String(auth.cookieName || auth.name || '').trim()
      const useRaw = cookieName === '*' || (!cookieName && token.includes('='))
      if (!cookieName && !useRaw) throw new BalanceError('config', 'auth.type=cookie 需要 cookieName')
      const existing = finalHeaders.cookie || finalHeaders.Cookie
      const cookiePair = useRaw ? token : `${cookieName}=${token}`
      if (token) finalHeaders.cookie = existing ? `${existing}; ${cookiePair}` : cookiePair
    } else if (authType !== 'none') {
      throw new BalanceError('config', `未知的 auth.type：${authType}`)
    }

    let json = requireObject(
      await getJson(finalUrl.href, { apiKey: null, headers: finalHeaders, method, body: bodyText, signal, fetchImpl }),
      'custom',
    )
    // Optional `responsePath` navigates into a wrapper before reading the fields.
    if (override.responsePath) {
      json = requireObject(resolveJsonPath(json, override.responsePath), 'custom.responsePath')
    }
    const amountNumber = evaluateExpression(override.amount, json)
    let currency = typeof override.currency === 'string' && override.currency.trim() ? override.currency.trim().toUpperCase() : 'USD'
    if (override.currencyPath) {
      const cur = resolveJsonPath(json, override.currencyPath)
      if (typeof cur === 'string' && cur.trim()) currency = cur.trim().toUpperCase()
    }
    const breakdown = []
    if (Array.isArray(override.breakdown)) {
      for (const item of override.breakdown.slice(0, 8)) {
        if (!item || typeof item !== 'object') continue
        try {
          const value = item.expr != null
            ? evaluateExpression(item.expr, json)
            : evaluateExpression(String(item.path ?? ''), json)
          breakdown.push({
            label: String(item.label || item.path || item.expr || '').slice(0, 40),
            amount: toDecimalString(value),
            currency: typeof item.currency === 'string' && item.currency ? item.currency.toUpperCase() : currency,
          })
        } catch { /* optional rows are skipped when absent */ }
      }
    }
    return { amount: toDecimalString(amountNumber), currency, breakdown }
  },
}

/**
 * Guess a preset from the route id / host. Unknown OpenAI-compatible gateways
 * are probed with the legacy billing endpoints, which many relays implement.
 * @returns {{ preset: string|null, source: 'auto' }}
 */
export function detectPreset(route) {
  const id = String(route.id || '').toLowerCase()
  let host = ''
  try { host = new URL(route.baseURL || '').hostname.toLowerCase() } catch { /* ignore */ }
  const hay = `${id} ${host}`
  if (/openrouter/.test(hay)) return { preset: 'openrouter', source: 'auto' }
  if (/siliconflow/.test(hay)) return { preset: 'siliconflow', source: 'auto' }
  if (/moonshot|kimi/.test(hay)) return { preset: 'moonshot', source: 'auto' }
  if (/deepseek/.test(hay)) return { preset: 'deepseek', source: 'auto' }
  if (route.baseURL) return { preset: 'auto', source: 'auto' }
  return { preset: null, source: 'none' }
}

/**
 * Query one provider route.
 * @param {{ id: string, baseURL?: string, preset?: string|null, presetSource?: string, override?: object }} route
 * @param {{ apiKey?: string|null, timeoutMs: number, signal?: AbortSignal, fetchImpl?: typeof fetch }} options
 */
export async function queryBalance(route, { apiKey, timeoutMs, signal, fetchImpl = fetch }) {
  const override = route.override && typeof route.override === 'object' ? route.override : {}
  const preset = route.preset
  const started = Date.now()

  if (!preset || preset === 'none') {
    return {
      status: 'unsupported', error: '未识别的提供商，无法自动查询余额',
      hint: '在插件配置的 providers 下为该路由指定 preset（auto / deepseek / openrouter / siliconflow / moonshot / openai-billing / new-api-token / new-api / custom）。',
      checkedAt: started, latencyMs: 0,
    }
  }
  const known = ['auto', ...Object.keys(ADAPTERS)]
  if (!known.includes(preset)) {
    return {
      status: 'unsupported', error: `未知的 preset：${preset}`,
      hint: '可选：auto / deepseek / openrouter / siliconflow / moonshot / openai-billing / new-api-token / new-api / custom。',
      checkedAt: started, latencyMs: 0,
    }
  }
  // custom can carry its own credential (auth.type + auth.token), or none at all.
  const customAuth = preset === 'custom' && override.auth && typeof override.auth === 'object' ? override.auth : null
  const customAuthType = customAuth ? String(customAuth.type || '').toLowerCase() : ''
  const customAuthValue = customAuth ? String(customAuth.token || '').trim() : ''
  const customSelfAuth = Boolean(customAuth) && (customAuthType === 'none' || Boolean(customAuthValue))
  const requiresKey = !customSelfAuth
  if (!apiKey && requiresKey) {
    return {
      status: customAuth ? 'unconfigured' : 'unconfigured', error: customAuth ? '自定义适配器缺少凭据' : '未找到可用的 API Key',
      hint: customAuth
        ? '该提供商配置了 auth 但没有令牌：请填写令牌，或把 auth.type 设为 none。'
        : (route.keyRef ? `请先在「设置 → 模型」中为 ${route.keyRef} 填写密钥。` : '该路由没有声明 apiKeyEnv，且未找到环境变量密钥。'),
      checkedAt: started, latencyMs: 0,
    }
  }

  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout
  const requestHeaders = {}
  if (route.requestHeaders && typeof route.requestHeaders === 'object') {
    for (const [k, v] of Object.entries(route.requestHeaders)) if (typeof v === 'string') requestHeaders[k] = v
  }
  if (override.headers && typeof override.headers === 'object') {
    for (const [k, v] of Object.entries(override.headers)) if (typeof v === 'string') requestHeaders[k] = v
  }

  async function runPreset(presetName, autoProbe) {
    const adapter = ADAPTERS[presetName]
    const attemptStarted = Date.now()
    try {
      const result = await adapter({
        baseURL: route.baseURL, consoleURL: route.consoleURL || '', apiKey, headers: requestHeaders, signal: combined, fetchImpl, override,
      })
      if (result.amount === null || result.amount === undefined) throw new BalanceError('shape', '无法解析余额数值')
      return {
        status: 'ok',
        amount: result.amount,
        currency: result.currency,
        amountKind: result.amountKind || 'balance',
        scope: result.scope || 'native',
        unlimited: Boolean(result.unlimited),
        note: result.note || undefined,
        breakdown: result.breakdown ?? [],
        checkedAt: attemptStarted, latencyMs: Date.now() - attemptStarted,
      }
    } catch (err) {
      const latencyMs = Date.now() - attemptStarted
      const checkedAt = attemptStarted
      if (err instanceof BalanceError) {
        if (err.kind === 'unlimited') {
          return {
            status: 'unsupported', error: err.message,
            hint: '该网关对无限额度 Key 不提供余额；可点击「自动登录」获取账户余额，或配置 preset: new-api / custom。',
            checkedAt, latencyMs,
          }
        }
        // Auto-probed relay without a recognizable balance API reads as "unsupported".
        const looksUnsupported = (autoProbe || route.presetSource === 'auto')
          && (err.kind === 'shape' || err.status === 404 || err.status === 405 || err.status === 501)
        if (looksUnsupported) {
          return {
            status: 'unsupported', error: `该端点未提供可识别的余额接口（${err.message}）`,
            hint: autoProbe
              ? '可点击下方「自动登录」查询账户余额，或配置 preset: custom。'
              : '可配置 preset: custom，指向该中转站自己的余额接口与 JSON 表达式。',
            checkedAt, latencyMs,
          }
        }
        return { status: 'error', error: err.message, hint: hintForError(err, presetName), checkedAt, latencyMs, retryAfterMs: err.retryAfterMs || 0 }
      }
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        return { status: 'error', error: '请求超时', hint: hintForError(new BalanceError('timeout', '请求超时'), presetName), checkedAt, latencyMs }
      }
      return { status: 'error', error: '查询失败', hint: hintForError(new BalanceError('network', '查询失败'), presetName), checkedAt, latencyMs }
    }
  }

  if (preset === 'auto') {
    let last = null
    for (const candidate of ['new-api-token', 'openai-billing', 'litellm']) {
      const result = await runPreset(candidate, true)
      if (result.status === 'ok' || result.status === 'error' || result.status === 'unconfigured') return result
      last = result
    }
    return last || {
      status: 'unsupported', error: '未找到可识别的余额接口',
      hint: '可点击下方「自动登录」或「连接控制台」查询账户余额，或配置 preset: custom。',
      checkedAt: started, latencyMs: Date.now() - started,
    }
  }
  return runPreset(preset, false)
}

function hintForError(err, preset) {
  if (err.status === 401 || err.status === 403) return '密钥无效，或访问令牌/UID 不正确，或没有读取余额的权限。'
  if (err.status === 429) return '请求过于频繁，请稍后重试。'
  if (err.kind === 'timeout') return '提供商响应超时，可稍后重试或在插件配置中调大 timeoutMs。'
  if (err.kind === 'network') return '无法连接该提供商，请检查网络或 baseURL。'
  if (err.kind === 'shape' && preset !== 'custom') return '接口返回格式与预期不符，可改用 preset: custom 自定义表达式。'
  return undefined
}
