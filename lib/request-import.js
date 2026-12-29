/**
 * Turn "Copy as cURL" (bash / cmd / PowerShell), "Copy as fetch", or
 * "Copy as PowerShell" (Invoke-WebRequest / Invoke-RestMethod) from a browser's
 * Network panel into a replayed request plus candidate balance fields.
 *
 * Also provides `parseBalanceText` and `matchBalanceByExample` so callers can
 * reverse-match a human-visible balance (e.g. "¥ 12.35") against captured JSON
 * responses to discover the field path, scale factor, or `total - used` formula.
 *
 * Credentials never travel back to the page: `extractAuth` pulls the token out
 * so the Host can store it in the credential seam, and callers only receive a
 * masked preview.
 */

const DEFAULT_TIMEOUT_MS = 12000
const MAX_BODY_BYTES = 512 * 1024
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'HEAD'])

/** Headers that describe the browser's transport rather than the request. */
const DROPPED_HEADERS = new Set([
  'host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding',
  'upgrade-insecure-requests', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', ':authority', ':method',
  ':path', ':scheme', 'priority', 'dnt', 'te', 'trailer',
])

/** Replay-critical non-auth headers safe to persist with a custom config. */
const EXTRA_HEADER_ALLOWLIST = new Set([
  'content-type', 'x-requested-with', 'x-csrf-token', 'x-xsrf-token',
  'x-org-id', 'x-tenant-id', 'x-project-id', 'x-workspace-id',
  'x-app-id', 'x-client-id', 'origin', 'referer',
])

export class RequestImportError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RequestImportError'
  }
}

/** Detect and unescape Windows cmd.exe "Copy as cURL (cmd)" caret escaping. */
function looksLikeCmdCurl(text) {
  if (!/^curl(\.exe)?\b/i.test(text)) return false
  return /\^["&%|^<>]/.test(text) || /\^\r?\n/.test(text)
}

function unescapeCmdCurl(input) {
  // Collapse caret line continuations first, then unescape caret-escaped chars.
  return input
    .replace(/\^\r?\n\s*/g, ' ')
    .replace(/\^([\s\S])/g, '$1')
}

/** Split a shell-ish command line into tokens, honoring quotes and continuations. */
function tokenize(input) {
  const text = input
    .replace(/\\\r?\n/g, ' ')
    .replace(/`\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
  const tokens = []
  let current = ''
  let quote = ''
  let escaped = false
  for (const ch of text) {
    if (escaped) { current += ch; escaped = false; continue }
    if (ch === '\\' && quote !== "'") { escaped = true; continue }
    if (quote) {
      if (ch === quote) quote = ''
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '\n' || ch === '\r' || ch === '\t' || ch === ' ') {
      if (current) { tokens.push(current); current = '' }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function headerLineToPair(raw) {
  const text = String(raw ?? '')
  const at = text.indexOf(':')
  if (at <= 0) return null
  const name = text.slice(0, at).trim()
  const value = text.slice(at + 1).trim()
  if (!name) return null
  return [name, value]
}

function collectCurl(tokens) {
  const headers = []
  const cookies = []
  let url = ''
  let method = ''
  let body
  let formParts = null
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    const next = tokens[i + 1]
    if (token === 'curl' || token === 'curl.exe') continue
    if (token === '-H' || token === '--header') {
      const pair = headerLineToPair(next)
      if (pair) {
        if (pair[0].toLowerCase() === 'cookie') cookies.push(pair[1])
        else headers.push(pair)
      }
      i += 1
      continue
    }
    if (token.startsWith('--header=')) {
      const pair = headerLineToPair(token.slice('--header='.length))
      if (pair) {
        if (pair[0].toLowerCase() === 'cookie') cookies.push(pair[1])
        else headers.push(pair)
      }
      continue
    }
    if (token.startsWith('-H') && token.length > 2) {
      const pair = headerLineToPair(token.slice(2))
      if (pair) {
        if (pair[0].toLowerCase() === 'cookie') cookies.push(pair[1])
        else headers.push(pair)
      }
      continue
    }
    if (token === '-X' || token === '--request') { method = String(next || '').toUpperCase(); i += 1; continue }
    if (token.startsWith('-X') && token.length > 2) { method = token.slice(2).toUpperCase(); continue }
    if (token.startsWith('--request=')) { method = token.slice('--request='.length).toUpperCase(); continue }
    if (token === '--url') { url = String(next || ''); i += 1; continue }
    if (token.startsWith('--url=')) { url = token.slice('--url='.length); continue }
    if (['-d', '--data', '--data-raw', '--data-binary', '--data-ascii'].includes(token)) { body = String(next ?? ''); i += 1; continue }
    if (token === '--data-urlencode') {
      formParts = formParts || []
      formParts.push(encodeURIComponent(String(next ?? '')).replace(/%3D/i, '='))
      i += 1
      continue
    }
    if (token === '-b' || token === '--cookie') { if (next) cookies.push(String(next)); i += 1; continue }
    if (token === '-A' || token === '--user-agent') { headers.push(['user-agent', String(next ?? '')]); i += 1; continue }
    if (token === '-u' || token === '--user') {
      if (next !== undefined) {
        const b64 = Buffer.from(String(next), 'utf8').toString('base64')
        headers.push(['authorization', `Basic ${b64}`])
      }
      i += 1
      continue
    }
    if (token.startsWith('-')) continue
    if (!url && /^https?:\/\//i.test(token)) url = token
  }
  if (cookies.length > 0) headers.push(['cookie', cookies.join('; ')])
  if (body === undefined && formParts && formParts.length > 0) body = formParts.join('&')
  return { url, method: method || (body !== undefined ? 'POST' : 'GET'), headers, body }
}

function unescapeJsString(raw) {
  return String(raw ?? '')
    .replace(/\\"/g, '"').replace(/\\'/g, "'")
    .replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t')
    .replace(/\\\\/g, '\\')
}

function collectFetch(text) {
  const urlMatch = /fetch\s*\(\s*(['"`])([^'"`]+)\1/.exec(text)
  if (!urlMatch) throw new RequestImportError('无法从 fetch 代码里读到 URL')
  const url = urlMatch[2]
  const headers = []
  const headerBlock = /["']?headers["']?\s*:\s*\{([\s\S]*?)\}/i.exec(text)
  if (headerBlock) {
    for (const m of headerBlock[1].matchAll(/["']?([\w-]+)["']?\s*:\s*([`"'])((?:\\.|(?!\2).)*)\2/g)) {
      headers.push([m[1], unescapeJsString(m[3])])
    }
  }
  let method = ''
  const methodMatch = /["']?method["']?\s*:\s*["']([A-Za-z]+)["']/i.exec(text)
  if (methodMatch) method = methodMatch[1].toUpperCase()
  let body
  const stringifyMatch = /["']?body["']?\s*:\s*JSON\.stringify\s*\(\s*(\{[\s\S]*?\}|\[[\s\S]*?\])\s*\)/i.exec(text)
  if (stringifyMatch) {
    body = stringifyMatch[1].trim()
  } else {
    const bodyMatch = /["']?body["']?\s*:\s*([`"'])((?:\\.|(?!\1)[\s\S])*)\1/.exec(text)
    if (bodyMatch) body = unescapeJsString(bodyMatch[2])
  }
  return { url, method: method || (body !== undefined ? 'POST' : 'GET'), headers, body }
}

function unescapePsString(raw, quote) {
  const s = String(raw ?? '')
  if (quote === "'") return s.replace(/''/g, "'")
  return s.replace(/`"/g, '"').replace(/``/g, '`').replace(/`n/g, '\n').replace(/`r/g, '\r').replace(/`t/g, '\t')
}

function collectPowerShell(text) {
  const joined = text.replace(/`\r?\n/g, ' ')
  const headers = []
  const cookies = []

  // Collect $session.Cookies.Add((New-Object System.Net.Cookie("k", "v", ...)))
  for (const m of joined.matchAll(/System\.Net\.Cookie\s*\(\s*(['"])((?:\\.|(?!\1).)*?)\1\s*,\s*(['"])((?:\\.|(?!\3).)*?)\3/gi)) {
    const name = unescapePsString(m[2], m[1])
    const value = unescapePsString(m[4], m[3])
    if (name) cookies.push(`${name}=${value}`)
  }

  // Extract -Uri "..."
  const uriMatch = /-Uri\s+(?:"((?:`"|""|[^"])*)"|'((?:''|[^'])*)'|(\S+))/i.exec(joined)
  const url = uriMatch
    ? (uriMatch[1] !== undefined ? unescapePsString(uriMatch[1], '"') : (uriMatch[2] !== undefined ? unescapePsString(uriMatch[2], "'") : uriMatch[3]))
    : ''
  if (!url) throw new RequestImportError('无法从 PowerShell 命令里读到 -Uri 地址')

  // Extract -Method "..."
  const methodMatch = /-Method\s+['"]?([A-Za-z]+)['"]?/i.exec(joined)
  const method = methodMatch ? methodMatch[1].toUpperCase() : ''

  // Extract -ContentType "..."
  const ctMatch = /-ContentType\s+(?:"((?:`"|[^"])*)"|'((?:''|[^'])*)'|(\S+))/i.exec(joined)
  if (ctMatch) {
    const ct = ctMatch[1] !== undefined ? unescapePsString(ctMatch[1], '"') : (ctMatch[2] !== undefined ? unescapePsString(ctMatch[2], "'") : ctMatch[3])
    if (ct) headers.push(['content-type', ct])
  }

  // Extract -UserAgent "..."
  const uaMatch = /-UserAgent\s+(?:"((?:`"|[^"])*)"|'((?:''|[^'])*)')/i.exec(joined)
  if (uaMatch) {
    const ua = uaMatch[1] !== undefined ? unescapePsString(uaMatch[1], '"') : unescapePsString(uaMatch[2], "'")
    if (ua) headers.push(['user-agent', ua])
  }

  // Extract -Headers @{ "k" = "v"; ... }
  const headersBlock = /-Headers\s+@\{([\s\S]*?)\}/i.exec(joined)
  if (headersBlock) {
    const block = headersBlock[1]
    const pairRe = /(?:"((?:`"|[^"])*)"|'((?:''|[^'])*)'|([\w-]+))\s*=\s*(?:"((?:`"|[^"])*)"|'((?:''|[^'])*)')/g
    for (const m of block.matchAll(pairRe)) {
      const name = m[1] !== undefined ? unescapePsString(m[1], '"') : (m[2] !== undefined ? unescapePsString(m[2], "'") : m[3])
      const val = m[4] !== undefined ? unescapePsString(m[4], '"') : unescapePsString(m[5], "'")
      if (name) {
        if (name.toLowerCase() === 'cookie') cookies.push(val)
        else headers.push([name, val])
      }
    }
  }

  // Extract -Body '...' or "..."
  let body
  const bodyMatch = /-Body\s+(?:"((?:`"|[^"])*)"|'((?:''|[^'])*)')/i.exec(joined)
  if (bodyMatch) {
    body = bodyMatch[1] !== undefined ? unescapePsString(bodyMatch[1], '"') : unescapePsString(bodyMatch[2], "'")
  }

  if (cookies.length > 0) headers.push(['cookie', cookies.join('; ')])
  return { url, method: method || (body !== undefined ? 'POST' : 'GET'), headers, body }
}

/**
 * Parse a pasted request. Accepts `Copy as cURL` (bash / cmd / PowerShell),
 * `Copy as fetch`, `Copy as PowerShell` (Invoke-WebRequest / Invoke-RestMethod),
 * or a bare URL.
 * @param {string} raw
 * @returns {{ url: string, method: string, headers: Array<[string,string]>, body?: string }}
 */
export function parseRawRequest(raw) {
  const text = String(raw ?? '').trim()
  if (!text) throw new RequestImportError('粘贴内容为空')
  if (/^fetch\s*\(/i.test(text)) {
    const parsed = collectFetch(text)
    if (!parsed.url) throw new RequestImportError('无法从 fetch 代码里读到 URL')
    return parsed
  }
  if (/(\$session\s*=|\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b)/i.test(text)) {
    return collectPowerShell(text)
  }
  if (/^curl(\.exe)?\b/i.test(text) || /^https?:\/\//i.test(text)) {
    if (/^https?:\/\//i.test(text) && !/\s/.test(text)) {
      return { url: text, method: 'GET', headers: [], body: undefined }
    }
    const normalized = looksLikeCmdCurl(text) ? unescapeCmdCurl(text) : text
    const parsed = collectCurl(tokenize(normalized))
    if (!parsed.url) throw new RequestImportError('没有在粘贴内容里找到 http(s) 地址')
    return parsed
  }
  throw new RequestImportError('只支持粘贴 cURL / fetch / PowerShell 命令，或一条完整的 https 地址')
}

/** Whether a host may be contacted with the user's credentials. */
export function isAllowedTarget(url) {
  if (url.protocol === 'https:') return true
  if (url.protocol !== 'http:') return false
  const host = url.hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

/** Remove a credential query parameter from a URL string. */
export function stripQuerySecret(rawUrl, queryName) {
  try {
    const url = new URL(String(rawUrl || ''))
    if (queryName) url.searchParams.delete(queryName)
    return url.href
  } catch {
    return String(rawUrl || '')
  }
}

const SECURITY_COOKIE_RE = /(token|session|auth|key|sid|csrf|xsrf|cf_clearance|jwt|satoken)/i
const AUTH_HEADER_RE = /^(x-api-key|x-auth-token|x-access-token|api-key|x-token|token|satoken|access-token|x-session-token)$/i
const AUTH_QUERY_RE = /^(token|access_token|api_key|apikey|key|auth_token)$/i

/**
 * Pick the credential a pasted request carries, so it can be stored without
 * sending the value back to the page.
 * @returns {{ type: 'bearer'|'header'|'cookie'|'query', name: string, token: string, rawCookie?: string, multiAuthCookie?: boolean, cleanUrl?: string }|null}
 */
export function extractAuth(parsed) {
  const headers = parsed.headers || []
  const find = (name) => {
    const hit = headers.find(([key]) => String(key).toLowerCase() === name)
    return hit ? hit[1] : ''
  }
  const authorization = find('authorization').trim()
  if (authorization) {
    const bearer = /^bearer\s+(.+)$/i.exec(authorization)
    if (bearer) return { type: 'bearer', name: '', token: bearer[1].trim() }
    return { type: 'header', name: 'Authorization', token: authorization }
  }
  const cookie = find('cookie').trim()
  if (cookie) {
    const parts = cookie.split(';').map((part) => part.trim()).filter(Boolean)
    const secCookies = parts.filter((part) => SECURITY_COOKIE_RE.test(part.split('=')[0] || ''))
    const tokenish = parts.find((part) => /token|session|auth|key|sid/i.test(part.split('=')[0] || ''))
    if (tokenish) {
      const at = tokenish.indexOf('=')
      if (at > 0) {
        return {
          type: 'cookie',
          name: tokenish.slice(0, at).trim(),
          token: tokenish.slice(at + 1).trim(),
          rawCookie: cookie,
          multiAuthCookie: secCookies.length >= 2,
        }
      }
    }
    if (parts.length > 0) {
      return {
        type: 'cookie',
        name: '*',
        token: cookie,
        rawCookie: cookie,
        multiAuthCookie: parts.length >= 2,
      }
    }
  }
  const apiKeyHeader = headers.find(([key]) => AUTH_HEADER_RE.test(String(key)))
  if (apiKeyHeader && apiKeyHeader[1]) return { type: 'header', name: apiKeyHeader[0], token: apiKeyHeader[1] }

  if (parsed.url) {
    try {
      const url = new URL(parsed.url)
      for (const [k, v] of url.searchParams.entries()) {
        if (AUTH_QUERY_RE.test(k) && v && v.trim()) {
          return {
            type: 'query',
            name: k,
            token: v.trim(),
            cleanUrl: stripQuerySecret(parsed.url, k),
          }
        }
      }
    } catch { /* ignore invalid URL */ }
  }
  return null
}

/**
 * Extract safe, replay-critical non-auth headers (e.g. x-csrf-token, x-org-id,
 * content-type, origin, referer) so a saved custom config mirrors the browser.
 */
export function extractExtraHeaders(parsed, auth = null) {
  const out = {}
  const authHeaderName = auth && (auth.type === 'header' || auth.type === 'bearer')
    ? String(auth.type === 'bearer' ? 'authorization' : (auth.name || '')).toLowerCase()
    : ''
  let count = 0
  for (const [rawName, rawValue] of parsed?.headers || []) {
    if (count >= 12) break
    const name = String(rawName || '').trim()
    const lower = name.toLowerCase()
    if (!lower || lower === 'authorization' || lower === 'cookie' || lower === authHeaderName) continue
    if (!EXTRA_HEADER_ALLOWLIST.has(lower)) continue
    if (typeof rawValue !== 'string' || !rawValue.trim() || rawValue.length > 1024) continue
    if (/[\r\n]/.test(rawValue)) continue
    out[lower] = rawValue.trim()
    count += 1
  }
  return out
}

/** Replay a parsed request and return its JSON body when it has one. */
export async function replayRequest(parsed, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, fetchImpl = fetch } = {}) {
  let url
  try { url = new URL(parsed.url) } catch { throw new RequestImportError('粘贴的地址不是合法的 URL') }
  if (!isAllowedTarget(url)) throw new RequestImportError('只支持 https 站点（本机地址除外）')
  const method = String(parsed.method || 'GET').toUpperCase()
  if (!ALLOWED_METHODS.has(method)) throw new RequestImportError(`不支持的请求方法：${method}`)

  const headers = { accept: 'application/json' }
  for (const [name, value] of parsed.headers || []) {
    const lower = name.toLowerCase()
    if (DROPPED_HEADERS.has(lower)) continue
    if (typeof value !== 'string') continue
    headers[name] = value
  }
  if (parsed.body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
    headers['content-type'] = 'application/json'
  }

  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs))
  const combined = signal ? (() => { try { return AbortSignal.any([timeout, signal]) } catch { return timeout } })() : timeout
  let res
  try {
    const init = { method, headers, signal: combined, redirect: 'follow' }
    if (parsed.body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = parsed.body
    res = await fetchImpl(url.href, init)
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new RequestImportError('重放请求超时')
    throw new RequestImportError('重放请求失败（网络不可达或证书问题）')
  }
  let text = ''
  try {
    const buffer = await res.text()
    text = buffer.length > MAX_BODY_BYTES ? buffer.slice(0, MAX_BODY_BYTES) : buffer
  } catch { /* body errors are not fatal */ }
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  return {
    url: url.href,
    origin: url.origin,
    method,
    status: res.status,
    ok: res.ok,
    json,
    textPreview: json ? '' : text.slice(0, 200),
  }
}

/** Keys that read as a spendable balance. */
const POSITIVE = /(^|[_\-. ])(balance|quota|credit|credits|remain|remaining|available|wallet|funds|amount|total|cash|money|surplus|left|yuan|point|points|cny|usd)([_\-. ]|$)/i
/** Keys that clearly describe something else than a wallet balance. */
const NEGATIVE = /(used|usage|spent|consum|charge|price|rate|cost|cnt|count|id$|_id|uuid|time|date|expire|limit|status|code|type|name|email|phone|url|link|secret|token|key|password|page|size|num)/i
const TOTAL_KEY_RE = /(total|limit|grant|quota|credit|budget|allowance|max|hard_limit)/i
const USED_KEY_RE = /(used|usage|spent|consum|cost)/i
const POSITIVE_URL_RE = /\/(user|me|account|wallet|balance|billing|credit|credits|profile|info|dashboard|auth\/me|quota|usage)/i
const NEGATIVE_URL_RE = /\/(plan|plans|pricing|price|package|packages|product|products|order|orders|model|models|log|logs|history|recharge|topup|news|notice)/i
const USER_SIBLING_RE = /^(email|username|user_id|userid|uid|nickname|account|display_name|currency)$/i
const SMALL_AMBIGUOUS_INTS = new Set([0, 1, 2, 5, 10, 100])

function looksNumeric(value) {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string' && value.trim() && /^-?\d+(\.\d+)?$/.test(value.trim())) return true
  return false
}

function joinPath(base, key) {
  if (!base) return key
  return `${base}.${key}`
}

function walkLeaves(node, path, depth, out, budget, maxDepth = 5) {
  if (out.length >= budget || depth > maxDepth || node === null || node === undefined) return
  if (Array.isArray(node)) {
    const limit = Math.min(node.length, 6)
    for (let i = 0; i < limit; i += 1) walkLeaves(node[i], `${path}[${i}]`, depth + 1, out, budget, maxDepth)
    return
  }
  if (typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      walkLeaves(value, joinPath(path, key), depth + 1, out, budget, maxDepth)
    }
    return
  }
  if (looksNumeric(node)) out.push({ path, value: node, depth })
}

function findDiffPairs(node, path, depth, out, budget, maxDepth = 5) {
  if (out.length >= budget || depth > maxDepth || node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    const limit = Math.min(node.length, 4)
    for (let i = 0; i < limit; i += 1) findDiffPairs(node[i], `${path}[${i}]`, depth + 1, out, budget, maxDepth)
    return
  }
  const entries = Object.entries(node)
  const totals = []
  const useds = []
  let hasUserSibling = false
  for (const [key, val] of entries) {
    if (USER_SIBLING_RE.test(key)) hasUserSibling = true
    if (looksNumeric(val)) {
      const n = Number(val)
      if (TOTAL_KEY_RE.test(key) && !USED_KEY_RE.test(key)) totals.push({ key, path: joinPath(path, key), num: n })
      if (USED_KEY_RE.test(key)) useds.push({ key, path: joinPath(path, key), num: n })
    }
  }
  for (const t of totals) {
    for (const u of useds) {
      if (t.path === u.path) continue
      out.push({ total: t, used: u, diff: t.num - u.num, depth, hasUserSibling })
      if (out.length >= budget) return
    }
  }
  for (const [key, val] of entries) {
    if (val && typeof val === 'object') findDiffPairs(val, joinPath(path, key), depth + 1, out, budget, maxDepth)
  }
}

/**
 * Parse a human-visible balance string such as "¥ 12.35", "$1,234.50", "12.34 CNY".
 * @returns {{ value: number, decimals: number, currency: string|null, raw: string }|null}
 */
export function parseBalanceText(text) {
  const raw = String(text ?? '').trim()
  if (!raw || raw.length > 80) return null
  let currency = null
  if (/¥|￥|RMB|CNY|人民币|元/i.test(raw)) currency = 'CNY'
  else if (/\$|USD|美元/i.test(raw)) currency = 'USD'
  else if (/€|EUR|欧元/i.test(raw)) currency = 'EUR'
  else if (/£|GBP|英镑/i.test(raw)) currency = 'GBP'
  else if (/HK\$|HKD/i.test(raw)) currency = 'HKD'
  const numMatch = /(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)/.exec(raw)
  if (!numMatch) return null
  const numStr = numMatch[1].replace(/,/g, '')
  const value = Number(numStr)
  if (!Number.isFinite(value)) return null
  const dot = numStr.indexOf('.')
  const decimals = dot >= 0 ? numStr.length - dot - 1 : 0
  return { value, decimals, currency, raw }
}

function matchesExpected(candidate, expected, decimals) {
  if (!Number.isFinite(candidate) || !Number.isFinite(expected)) return { ok: false, exact: false, diff: Infinity }
  const diff = Math.abs(candidate - expected)
  const unit = Math.pow(10, -decimals)
  const exactTol = Math.max(1e-6, unit * 0.01)
  if (diff <= exactTol) return { ok: true, exact: true, diff }
  if (decimals >= 1) {
    const rounded = Number(candidate.toFixed(decimals))
    const factor = Math.pow(10, decimals)
    const truncated = Math.trunc(candidate * factor + (candidate >= 0 ? 1e-9 : -1e-9)) / factor
    if (Math.abs(rounded - expected) <= 1e-6 || Math.abs(truncated - expected) <= 1e-6) {
      return { ok: true, exact: false, diff }
    }
  }
  return { ok: false, exact: false, diff }
}

function walkLeavesWithContext(node, path, depth, out, budget, maxDepth = 6) {
  if (out.length >= budget || depth > maxDepth || node === null || node === undefined) return
  if (Array.isArray(node)) {
    const limit = Math.min(node.length, 6)
    for (let i = 0; i < limit; i += 1) walkLeavesWithContext(node[i], `${path}[${i}]`, depth + 1, out, budget, maxDepth)
    return
  }
  if (typeof node === 'object') {
    const keys = Object.keys(node)
    const hasUserSibling = keys.some((k) => USER_SIBLING_RE.test(k))
    for (const [key, value] of Object.entries(node)) {
      const next = joinPath(path, key)
      if (looksNumeric(value)) {
        out.push({ path: next, key, value, num: Number(value), depth, hasUserSibling })
        if (out.length >= budget) return
      } else if (value && typeof value === 'object') {
        walkLeavesWithContext(value, next, depth + 1, out, budget, maxDepth)
      }
    }
  }
}

function lastKeyOf(path) {
  return String(path || '').split('.').pop().replace(/\[\d+\]$/, '')
}

function urlPathScore(url) {
  let pathname = ''
  try { pathname = new URL(String(url || '')).pathname.toLowerCase() } catch { pathname = String(url || '').toLowerCase() }
  let score = 0
  if (POSITIVE_URL_RE.test(pathname)) score += 25
  if (NEGATIVE_URL_RE.test(pathname)) score -= 35
  return score
}

/**
 * Reverse-match a visible balance string/number (e.g. "¥ 12.35") against one
 * or more captured JSON responses, discovering field path, scale factor, and
 * `total - used` differences.
 */
export function matchBalanceByExample(entriesInput, expectedInput, { limit = 6 } = {}) {
  const parsed = typeof expectedInput === 'object' && expectedInput !== null && Number.isFinite(expectedInput.value)
    ? expectedInput
    : parseBalanceText(expectedInput)
  if (!parsed) return []
  const expected = parsed.value
  const decimals = parsed.decimals ?? 2
  const isAmbiguousSmall = Number.isInteger(expected) && SMALL_AMBIGUOUS_INTS.has(expected)

  const list = Array.isArray(entriesInput) ? entriesInput : (entriesInput ? [entriesInput] : [])
  const fieldScales = [1, 100, 1000, 10000, 100000, 500000, 1000000]
  const diffScales = [1, 100, 1000, 500000]
  const matches = []

  for (let entryIndex = 0; entryIndex < list.length; entryIndex += 1) {
    const entry = list[entryIndex]
    if (!entry || entry.json === null || entry.json === undefined || typeof entry.json !== 'object') continue
    const url = String(entry.url || '')
    const method = String(entry.method || 'GET').toUpperCase()
    const uScore = urlPathScore(url)
    const currencies = findCurrencyCandidates(entry.json, 2)
    const currencyHit = currencies[0] || null
    const leaves = []
    walkLeavesWithContext(entry.json, '', 0, leaves, 600, 6)

    for (const leaf of leaves) {
      const lastKey = lastKeyOf(leaf.path)
      const isPosKey = POSITIVE.test(lastKey)
      const isNegKey = NEGATIVE.test(lastKey)
      if (isAmbiguousSmall && !isPosKey && uScore <= 0) continue

      for (const scale of fieldScales) {
        const computed = leaf.num / scale
        const m = matchesExpected(computed, expected, decimals)
        if (!m.ok) continue
        if (scale > 1 && leaf.num === 0) continue
        let score = 40
        const reasons = []
        if (m.exact) { score += 20; reasons.push('数值精确匹配') }
        else { score += 12; reasons.push('数值四舍五入匹配') }
        if (scale === 1) score += 18
        else if (scale === 100 || scale === 1000 || scale === 500000) { score += 10; reasons.push(`换算 /${scale}`) }
        else { score += 4; reasons.push(`换算 /${scale}`) }
        if (isPosKey) { score += 35; reasons.push('键名像余额') }
        if (isNegKey) score -= 40
        if (leaf.hasUserSibling) { score += 15; reasons.push('位于账户对象内') }
        score += uScore
        if (uScore > 0) reasons.push('接口路径像账户/余额')
        if (leaf.depth <= 2) score += 6
        if (score <= 15) continue
        const expr = scale === 1 ? leaf.path : `${leaf.path} / ${scale}`
        matches.push({
          entryIndex,
          url,
          method,
          expr,
          rawPath: leaf.path,
          scale,
          computedValue: Number(computed.toFixed(6)),
          currency: parsed.currency || (currencyHit ? currencyHit.value : null),
          currencyPath: currencyHit ? currencyHit.path : '',
          score,
          confidence: 'medium',
          reason: reasons.join('、'),
          diff: m.diff,
        })
        break // prefer simplest scale per leaf
      }
    }

    const pairs = []
    findDiffPairs(entry.json, '', 0, pairs, 200, 5)
    for (const pair of pairs) {
      if (pair.total.num < 0 || pair.used.num < 0) continue
      for (const scale of diffScales) {
        const computed = pair.diff / scale
        const m = matchesExpected(computed, expected, decimals)
        if (!m.ok) continue
        if (scale > 1 && pair.diff === 0) continue
        let score = 55
        const reasons = ['差值公式匹配']
        if (m.exact) score += 15
        else score += 8
        if (scale === 1) score += 12
        else { score += 6; reasons.push(`换算 /${scale}`) }
        if (pair.hasUserSibling) score += 12
        score += uScore
        if (score <= 20) continue
        const expr = scale === 1
          ? `${pair.total.path} - ${pair.used.path}`
          : `(${pair.total.path} - ${pair.used.path}) / ${scale}`
        matches.push({
          entryIndex,
          url,
          method,
          expr,
          rawPath: `${pair.total.path} - ${pair.used.path}`,
          scale,
          computedValue: Number(computed.toFixed(6)),
          currency: parsed.currency || (currencyHit ? currencyHit.value : null),
          currencyPath: currencyHit ? currencyHit.path : '',
          score,
          confidence: 'medium',
          reason: reasons.join('、'),
          diff: m.diff,
        })
        break
      }
    }
  }

  matches.sort((a, b) => b.score - a.score || a.scale - b.scale || a.expr.length - b.expr.length)
  const seen = new Set()
  const out = []
  for (const item of matches) {
    const sig = `${item.entryIndex}|${item.expr}`
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push(item)
    if (out.length >= limit) break
  }

  // Assign confidence based on margin over runner-up and small-int ambiguity.
  if (out.length > 0) {
    const top = out[0]
    const runner = out[1]
    const closeRunner = runner && (top.score - runner.score <= 10)
    for (let i = 0; i < out.length; i += 1) {
      const it = out[i]
      if (i === 0 && !isAmbiguousSmall && !closeRunner && it.score >= 85) it.confidence = 'high'
      else if (it.score >= 60 && !(isAmbiguousSmall && closeRunner)) it.confidence = 'medium'
      else it.confidence = 'low'
      delete it.diff
    }
  }
  return out
}

/**
 * Rank numeric fields (plus same-object `total - used` pairs) that plausibly
 * represent a balance.
 * @returns {Array<{ path: string, value: string, score: number, reason: string }>}
 */
export function findBalanceCandidates(json, limit = 8) {
  const leaves = []
  walkLeaves(json, '', 0, leaves, 400)
  const scored = []
  for (const leaf of leaves) {
    const lastKey = lastKeyOf(leaf.path)
    let score = 0
    const reasons = []
    if (POSITIVE.test(lastKey)) { score += 50; reasons.push('键名像余额') }
    if (NEGATIVE.test(lastKey)) { score -= 45 }
    if (leaf.depth <= 2) score += 10
    const numeric = Number(leaf.value)
    if (numeric >= 0 && numeric < 1e8) score += 8
    if (typeof leaf.value === 'string') score += 3
    if (!lastKey) score -= 20
    if (score <= 0) continue
    scored.push({ path: leaf.path, value: String(leaf.value), score, reason: reasons.join('、') })
  }
  const pairs = []
  findDiffPairs(json, '', 0, pairs, 40)
  for (const pair of pairs) {
    if (pair.diff >= 0 && pair.total.num > 0 && pair.total.num < 1e8) {
      const expr = `${pair.total.path} - ${pair.used.path}`
      scored.push({ path: expr, value: String(Number(pair.diff.toFixed(6))), score: 52, reason: '总额减去已用' })
    }
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length)
  const seen = new Set()
  const out = []
  for (const item of scored) {
    if (seen.has(item.path)) continue
    seen.add(item.path)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

/** Currency-looking string fields, used to prefill `currencyPath`. */
export function findCurrencyCandidates(json, limit = 4) {
  const out = []
  const walk = (node, path, depth) => {
    if (out.length >= limit || depth > 4 || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { const first = node[0]; if (first !== undefined) walk(first, `${path}[0]`, depth + 1); return }
    for (const [key, value] of Object.entries(node)) {
      const next = joinPath(path, key)
      if (/currency|coin|unit|money/i.test(key) && typeof value === 'string' && /^[A-Za-z]{3}$/.test(value.trim())) {
        out.push({ path: next, value: value.trim().toUpperCase() })
        continue
      }
      if (value && typeof value === 'object') walk(value, next, depth + 1)
    }
  }
  walk(json, '', 0)
  return out
}
