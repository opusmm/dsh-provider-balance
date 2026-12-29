import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseRawRequest, extractAuth, extractExtraHeaders, stripQuerySecret,
  parseBalanceText, matchBalanceByExample,
} from '../lib/request-import.js'

test('parseRawRequest handles Windows Copy as cURL (cmd) caret escapes', () => {
  const cmd = `curl ^"https://console.example.com/api/wallet?a=1^&b=2^" ^\r\n  -H ^"authorization: Bearer cmd-tok-99^" ^\r\n  -H ^"x-csrf-token: csrf-abc^"`
  const parsed = parseRawRequest(cmd)
  assert.equal(parsed.url, 'https://console.example.com/api/wallet?a=1&b=2')
  assert.equal(parsed.method, 'GET')
  const auth = extractAuth(parsed)
  assert.equal(auth.type, 'bearer')
  assert.equal(auth.token, 'cmd-tok-99')
  const extra = extractExtraHeaders(parsed, auth)
  assert.deepEqual(extra, { 'x-csrf-token': 'csrf-abc' })
})

test('parseRawRequest handles Windows Copy as PowerShell with WebRequestSession cookies', () => {
  const ps = `$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$session.Cookies.Add((New-Object System.Net.Cookie("sid", "s-123", "/", "console.example.com")))
$session.Cookies.Add((New-Object System.Net.Cookie("csrf", "c-456", "/", "console.example.com")))
Invoke-WebRequest -UseBasicParsing -Uri "https://console.example.com/api/balance" -Method "POST" -WebSession $session -Headers @{
  "x-org-id" = "org-7"
  "content-type" = "application/json"
} -Body '{"includeBonus":true}'`
  const parsed = parseRawRequest(ps)
  assert.equal(parsed.url, 'https://console.example.com/api/balance')
  assert.equal(parsed.method, 'POST')
  assert.equal(parsed.body, '{"includeBonus":true}')
  const auth = extractAuth(parsed)
  assert.equal(auth.type, 'cookie')
  assert.equal(auth.multiAuthCookie, true)
  assert.equal(auth.rawCookie, 'sid=s-123; csrf=c-456')
  const extra = extractExtraHeaders(parsed, auth)
  assert.deepEqual(extra, { 'x-org-id': 'org-7', 'content-type': 'application/json' })
})

test('extractAuth detects query secret and stripQuerySecret removes it', () => {
  const parsed = parseRawRequest('https://console.example.com/api/me?foo=1&api_key=secret-xyz')
  const auth = extractAuth(parsed)
  assert.equal(auth.type, 'query')
  assert.equal(auth.name, 'api_key')
  assert.equal(auth.token, 'secret-xyz')
  assert.equal(auth.cleanUrl, 'https://console.example.com/api/me?foo=1')
  assert.equal(stripQuerySecret(parsed.url, 'api_key'), 'https://console.example.com/api/me?foo=1')
})

test('parseBalanceText handles currency symbols, commas and decimals', () => {
  assert.deepEqual(parseBalanceText('¥ 12.35'), { value: 12.35, decimals: 2, currency: 'CNY', raw: '¥ 12.35' })
  assert.deepEqual(parseBalanceText('$1,234.50'), { value: 1234.5, decimals: 2, currency: 'USD', raw: '$1,234.50' })
  assert.deepEqual(parseBalanceText('0.5234 EUR'), { value: 0.5234, decimals: 4, currency: 'EUR', raw: '0.5234 EUR' })
  assert.equal(parseBalanceText('no number here'), null)
})

test('matchBalanceByExample finds exact, rounded, scaled and diff expressions', () => {
  // Rounded match
  const r1 = matchBalanceByExample(
    { url: 'https://x.example/api/v1/user/balance', json: { data: { balance: 12.3456, currency: 'CNY' } } },
    '¥12.35',
  )
  assert.equal(r1[0].expr, 'data.balance')
  assert.equal(r1[0].currency, 'CNY')
  assert.equal(r1[0].confidence, 'high')

  // Scaled cents match (/100)
  const r2 = matchBalanceByExample(
    { url: 'https://x.example/api/wallet', json: { data: { balance_cents: 4285, currency: 'CNY' } } },
    '¥42.85',
  )
  assert.equal(r2[0].expr, 'data.balance_cents / 100')
  assert.equal(r2[0].scale, 100)

  // Scaled New-API quota unit (/500000)
  const r3 = matchBalanceByExample(
    { url: 'https://x.example/api/user/self', json: { data: { quota: 6175000 } } },
    '$12.35',
  )
  assert.equal(r3[0].expr, 'data.quota / 500000')
  assert.equal(r3[0].scale, 500000)

  // Diff formula match (total - used)
  const r4 = matchBalanceByExample(
    { url: 'https://x.example/api/billing/info', json: { total_credits: 50, total_usage: 17.65 } },
    '32.35',
  )
  assert.equal(r4[0].expr, 'total_credits - total_usage')
})

test('matchBalanceByExample disambiguates small integers using key semantics and URL path', () => {
  const entries = [
    { url: 'https://x.example/api/pricing', json: { code: 0, page: 1, plans: [{ price: 10 }] } },
    { url: 'https://x.example/api/user/wallet', json: { code: 0, email: 'a@b.com', balance: 10 } },
  ]
  const res = matchBalanceByExample(entries, '10')
  assert.ok(res.length >= 1)
  assert.equal(res[0].url, 'https://x.example/api/user/wallet')
  assert.equal(res[0].expr, 'balance')
  assert.equal(res.some((m) => m.expr === 'page' || m.expr === 'code'), false)
})
