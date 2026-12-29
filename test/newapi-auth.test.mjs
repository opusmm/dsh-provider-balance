import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  normalizeSiteOrigin, readSiteMeta, parseLoginResponse, loginWithPassword, parseTokenUsage, fetchSelf,
} from '../lib/newapi-auth.js'

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve) => {
    let text = ''
    req.on('data', (chunk) => { text += chunk })
    req.on('end', () => resolve(text))
  })
}

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try { return await fn(origin) } finally { await new Promise((resolve) => server.close(resolve)) }
}

test('normalizeSiteOrigin: https default, path stripped, plain http only for loopback', () => {
  assert.equal(normalizeSiteOrigin('https://relay.example.com/v1/chat?x=1'), 'https://relay.example.com')
  assert.equal(normalizeSiteOrigin('relay.example.com'), 'https://relay.example.com')
  assert.equal(normalizeSiteOrigin('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080')
  assert.throws(() => normalizeSiteOrigin('http://example.com'), /仅支持 https/)
  assert.throws(() => normalizeSiteOrigin(''), /请填写站点网址/)
  assert.throws(() => normalizeSiteOrigin('ftp://example.com'), /http\(s\)|格式/)
})

test('readSiteMeta reads quota unit, currency and login flags', async () => {
  await withServer((req, res) => {
    if (req.url === '/api/status') {
      return sendJson(res, 200, { success: true, data: { quota_per_unit: 500000, quota_display_type: 'USD', password_login_enabled: true, turnstile_check: true, system_name: 'Demo' } })
    }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const meta = await readSiteMeta(origin)
    assert.equal(meta.quotaPerUnit, 500000)
    assert.equal(meta.currency, 'USD')
    assert.equal(meta.turnstileCheck, true)
    assert.equal(meta.passwordLoginEnabled, true)
  })
})

test('readSiteMeta falls back to safe defaults when status is missing', async () => {
  await withServer((req, res) => sendJson(res, 404, {}), async (origin) => {
    const meta = await readSiteMeta(origin)
    assert.equal(meta.quotaPerUnit, 500000)
    assert.equal(meta.currency, 'USD')
    assert.equal(meta.turnstileCheck, false)
  })
})

test('loginWithPassword: legacy flat response → token validated with /api/user/self', async () => {
  let sawBody = null
  await withServer(async (req, res) => {
    if (req.url === '/api/user/login' && req.method === 'POST') {
      sawBody = JSON.parse(await readBody(req))
      return sendJson(res, 200, { success: true, message: '登录成功', data: { access_token: 'legacy-token-abc', id: 42 } })
    }
    if (req.url === '/api/user/self') {
      if (req.headers.authorization === 'Bearer legacy-token-abc' && req.headers['new-api-user'] === '42') {
        return sendJson(res, 200, { success: true, data: { quota: 2500000, used_quota: 500000 } })
      }
      return sendJson(res, 401, { success: false })
    }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const r = await loginWithPassword(origin, 'alice', 'secret-pass', { passwordLoginEnabled: true, turnstileCheck: false, passwordEncryption: false })
    assert.equal(r.status, 'ok')
    assert.equal(r.token, 'legacy-token-abc')
    assert.equal(r.uid, '42')
    assert.equal(r.durable, true)
    assert.equal(r.quota, 2500000)
    assert.deepEqual(sawBody, { username: 'alice', password: 'secret-pass' })
  })
})

test('loginWithPassword: modern AuthBundle is upgraded to a durable management token', async () => {
  await withServer(async (req, res) => {
    if (req.url === '/api/user/login' && req.method === 'POST') {
      await readBody(req)
      return sendJson(res, 200, { success: true, data: { access_token: 'short-token-abc', token_type: 'Bearer', access_expires_at: 999, user: { id: 7, username: 'bob' }, session: { sid: 's' } } })
    }
    if (req.url === '/api/user/token') {
      if (req.headers.authorization === 'Bearer short-token-abc' && req.headers['new-api-user'] === '7') {
        return sendJson(res, 200, { success: true, data: 'pat-token-xyz-123' })
      }
      return sendJson(res, 401, { success: false })
    }
    if (req.url === '/api/user/self') {
      if (req.headers.authorization === 'Bearer pat-token-xyz-123' && req.headers['new-api-user'] === '7') {
        return sendJson(res, 200, { success: true, data: { quota: 5000000 } })
      }
      return sendJson(res, 401, { success: false })
    }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const r = await loginWithPassword(origin, 'bob', 'pw', {})
    assert.equal(r.status, 'ok')
    assert.equal(r.token, 'pat-token-xyz-123')
    assert.equal(r.uid, '7')
    assert.equal(r.durable, true)
    assert.equal(r.quota, 5000000)
  })
})

test('loginWithPassword: modern bundle without a mintable PAT keeps the short token and marks it non-durable', async () => {
  await withServer(async (req, res) => {
    if (req.url === '/api/user/login') {
      await readBody(req)
      return sendJson(res, 200, { success: true, data: { access_token: 'short-token-only', token_type: 'Bearer', access_expires_at: 1, user: { id: 8 } } })
    }
    if (req.url === '/api/user/token') return sendJson(res, 403, { success: false })
    if (req.url === '/api/user/self') {
      return req.headers.authorization === 'Bearer short-token-only'
        ? sendJson(res, 200, { success: true, data: { quota: 100 } })
        : sendJson(res, 401, { success: false })
    }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const r = await loginWithPassword(origin, 'carol', 'pw', {})
    assert.equal(r.status, 'ok')
    assert.equal(r.token, 'short-token-only')
    assert.equal(r.durable, false)
  })
})

test('loginWithPassword: wrong credentials → failed with provider message', async () => {
  await withServer(async (req, res) => {
    if (req.url === '/api/user/login') {
      await readBody(req)
      return sendJson(res, 200, { success: false, message: '用户名或密码错误' })
    }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const r = await loginWithPassword(origin, 'alice', 'wrong', {})
    assert.equal(r.status, 'failed')
    assert.match(r.message, /密码错误/)
  })
})

test('loginWithPassword: captcha / 2FA / disabled password login route to manual_required', async () => {
  let loginHits = 0
  await withServer(async (req, res) => {
    if (req.url === '/api/user/login') {
      loginHits += 1
      await readBody(req)
      return sendJson(res, 200, { success: true, data: { require_2fa: true } })
    }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const a = await loginWithPassword(origin, 'alice', 'pw', { turnstileCheck: true })
    assert.equal(a.status, 'manual_required')
    assert.equal(loginHits, 0)
    const b = await loginWithPassword(origin, 'alice', 'pw', { passwordLoginEnabled: false })
    assert.equal(b.status, 'manual_required')
    assert.equal(loginHits, 0)
    const c = await loginWithPassword(origin, 'alice', 'pw', {})
    assert.equal(c.status, 'manual_required')
    assert.equal(loginHits, 1)
  })
})

test('parseLoginResponse tolerates both shapes and rejects garbage', () => {
  assert.deepEqual(parseLoginResponse({ success: true, data: { token: 'abcdefgh-token', user: { id: 3 } } }), { token: 'abcdefgh-token', uid: '3', modern: false })
  assert.deepEqual(
    parseLoginResponse({ success: true, data: { access_token: 'short-token-abc', token_type: 'Bearer', user: { id: 7 } } }),
    { token: 'short-token-abc', uid: '7', modern: true },
  )
  assert.equal(parseLoginResponse({ success: false, message: 'nope' }), null)
  assert.equal(parseLoginResponse({ success: true, data: { access_token: 'x' } }), null)
})

test('fetchSelf validates headers and returns null on rejected tokens', async () => {
  await withServer((req, res) => {
    if (req.headers.authorization === 'Bearer good-token-123' && req.headers['new-api-user'] === '9') {
      return sendJson(res, 200, { success: true, data: { quota: '123.5' } })
    }
    return sendJson(res, 401, { success: false })
  }, async (origin) => {
    assert.equal((await fetchSelf(origin, 'good-token-123', '9')).quota, 123.5)
    assert.equal(await fetchSelf(origin, 'bad-token-123', '9'), null)
    assert.equal(await fetchSelf(origin, 'good-token-123', '10'), null)
  })
})

test('parseTokenUsage: legacy flat finite, unlimited, display block and user_quota', () => {
  const finite = parseTokenUsage({ object: 'token_usage', total_granted: 5000000, total_used: 1000000, total_available: 4000000, unlimited_quota: false }, { quotaPerUnit: 500000, currency: 'USD' })
  assert.equal(finite.amount, 8)
  assert.equal(finite.scope, 'token')
  assert.equal(finite.amountKind, 'balance')
  assert.equal(finite.unlimited, false)

  const unlimited = parseTokenUsage({ object: 'token_usage', total_granted: 9000000, total_used: 3000000, total_available: -87919, unlimited_quota: true }, { quotaPerUnit: 500000, currency: 'USD' })
  assert.equal(unlimited.amount, 6)
  assert.equal(unlimited.amountKind, 'used')
  assert.equal(unlimited.scope, 'token_unlimited')
  assert.equal(unlimited.unlimited, true)

  const display = parseTokenUsage({ success: true, data: { unlimited_quota: false, display: { remaining: 45.2, total: 484.2, used: 439, unit: 'CNY' } } }, { quotaPerUnit: 500000, currency: 'USD' })
  assert.equal(display.amount, 45.2)
  assert.equal(display.currency, 'CNY')
  assert.equal(display.scope, 'token')

  const account = parseTokenUsage({ success: true, data: { unlimited_quota: false, total_used: 500000, user_quota: { total_available: 7500000 } } }, { quotaPerUnit: 500000, currency: 'USD' })
  assert.equal(account.amount, 15)
  assert.equal(account.scope, 'account')
  assert.equal(account.amountKind, 'balance')

  assert.equal(parseTokenUsage({ success: false }, {}), null)
  assert.equal(parseTokenUsage({ foo: 'bar' }, {}), null)
})
