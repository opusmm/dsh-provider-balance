import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

let server
let base
let hits = { deepseek: 0, openrouter: 0 }

before(async () => {
  server = http.createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.url === '/api/status') {
      return json(200, { success: true, data: { quota_per_unit: 500000, quota_display_type: 'USD', password_login_enabled: true, turnstile_check: false } })
    }
    if (req.url === '/api/user/login' && req.method === 'POST') {
      let text = ''
      for await (const chunk of req) text += chunk
      let body = {}
      try { body = JSON.parse(text) } catch { /* ignore */ }
      if (body.username === 'alice' && body.password === 'pw') {
        return json(200, { success: true, data: { access_token: 'pat-auto-token-123', id: 77 } })
      }
      if (body.username === 'captcha') {
        return json(200, { success: false, message: '请输入验证码完成人机验证' })
      }
      return json(200, { success: false, message: '用户名或密码错误' })
    }
    if (req.url === '/api/user/self') {
      if (req.headers.authorization === 'Bearer pat-auto-token-123' && req.headers['new-api-user'] === '77') {
        return json(200, { success: true, data: { quota: 1000000, used_quota: 0 } })
      }
      return json(401, { success: false })
    }
    if (req.headers.authorization === 'Bearer sk-myrelay-secret' && req.url === '/user/balance') {
      hits.deepseek += 1
      return json(200, { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '66.6', granted_balance: '6.6', topped_up_balance: '60' }] })
    }
    if (req.headers.authorization === 'Bearer sk-or-secret' && req.url === '/api/v1/credits') {
      hits.openrouter += 1
      return json(200, { data: { total_credits: 10, total_usage: 2.5 } })
    }
    return json(401, { error: 'unauthorized' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
})

function makeCtx() {
  const providers = {
    myrelay: { displayName: '示例API中转站', baseURL: `${base}/v1`, apiKeyEnv: 'MYRELAY_TEST_KEY', api: 'openai-completions', models: [{ id: 'm1' }] },
    openrouter: { apiKeyEnv: 'OPENROUTER_TEST_KEY' },
  }
  let route = null
  const disposers = []
  const store = { credentials: {}, savedConfig: null }
  const ctx = {
    webServer: { register(r) { route = r; return () => { route = null } } },
    fiber: { entry: { id: 'provider-balance', name: 'dsh-provider-balance' } },
    credentials: {
      resolve: async (ref) => ({
        MYRELAY_TEST_KEY: { value: 'sk-myrelay-secret' },
        OPENROUTER_TEST_KEY: { value: 'sk-or-secret' },
      }[ref]),
      set: async (ref, value) => { store.credentials[ref] = value },
    },
    get(name) {
      if (name === 'config') return { resolveConfigByPackage: (pkg) => pkg === '@deepseek-ai/dsh-llm-pi-ai' ? { providers: { get: () => providers } } : undefined }
      if (name === 'configEditor') return {
        edit: async (entry, change) => { store.savedConfig = change({ refreshIntervalSec: 30, providers: {} }) },
      }
      if (name === 'llm') return {
        listConfigurableProviders: () => [
          { provider: 'openrouter', displayName: 'OpenRouter', defaultBaseURL: `${base}/api/v1`, nativeAuth: { env: ['OPENROUTER_API_KEY'] } },
          { provider: 'myrelay', displayName: 'MyRelay', nativeAuth: { env: [] } },
        ],
        listProviders: () => [{ id: 'myrelay', name: '示例API中转站' }, { id: 'openrouter', name: 'OpenRouter' }],
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'myrelay', model: 'm1' }) }
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    on() { return () => {} },
  }
  return { ctx, getRoute: () => route, store, dispose: () => { for (const d of disposers.splice(0)) d() } }
}

function call(route, { method = 'POST', body, peer = { principal: { kind: 'owner' } } } = {}) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
    req.method = method
    req.headers = {}
    const res = {
      headersSent: false, status: 0, headers: {}, body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers || {}; this.headersSent = true },
      end(chunk) { this.body = chunk ? String(chunk) : ''; resolve(this) },
    }
    Promise.resolve(route.handler(req, res, peer)).catch(reject)
  })
}

test('host RPC: snapshot, cache, refresh, auth and method guards', async () => {
  const fake = makeCtx()
  apply(fake.ctx, { timeoutMs: 2000, cacheTtlSec: 15, providers: { myrelay: { preset: 'deepseek' } } })
  const route = fake.getRoute()
  assert.ok(route, 'route registered')
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, '/provider-balance/rpc')
  assert.equal(route.auth, 'required')

  const first = await call(route, { body: { method: 'snapshot' } })
  assert.equal(first.status, 200)
  const payload = JSON.parse(first.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.value.current.provider, 'myrelay')
  const map = Object.fromEntries(payload.value.providers.map((p) => [p.id, p]))
  assert.equal(map.myrelay.status, 'ok')
  assert.equal(map.myrelay.amount, '66.6')
  assert.equal(map.myrelay.currency, 'CNY')
  assert.equal(map.myrelay.preset, 'deepseek')
  assert.equal(map.myrelay.adapterSource, 'config')
  assert.equal(map.myrelay.keyConfigured, true)
  assert.equal(map.myrelay.cached, false)
  assert.equal(map.myrelay.requestHeaders, undefined)
  assert.equal(map.openrouter.status, 'ok')
  assert.equal(map.openrouter.amount, '7.5')
  assert.equal(map.openrouter.preset, 'openrouter')
  assert.equal(map.openrouter.cached, false)
  assert.equal(first.body.includes('sk-myrelay-secret'), false, 'key never reaches the client')
  assert.equal(first.body.includes('sk-or-secret'), false, 'key never reaches the client')
  const firstHits = { ...hits }

  const second = JSON.parse((await call(route, { body: { method: 'snapshot' } })).body)
  const map2 = Object.fromEntries(second.value.providers.map((p) => [p.id, p]))
  assert.equal(map2.myrelay.cached, true)
  assert.equal(map2.openrouter.cached, true)
  assert.deepEqual(hits, firstHits, 'cached snapshot makes no network calls')

  // A force refresh right after a fetch is coalesced into the recent result.
  const refreshed = JSON.parse((await call(route, { body: { method: 'refresh' } })).body)
  const map3 = Object.fromEntries(refreshed.value.providers.map((p) => [p.id, p]))
  assert.equal(map3.myrelay.cached, true)
  assert.deepEqual(hits, firstHits, 'burst refresh is coalesced by the minimum interval')

  // Switching provider in a session asks the Host to refresh only that route
  // (also coalesced while the minimum interval is active).
  const one = await call(route, { body: { method: 'refreshOne', payload: { providerId: 'openrouter' } } })
  assert.equal(one.status, 200)
  const onePayload = JSON.parse(one.body)
  assert.equal(onePayload.ok, true)
  assert.equal(onePayload.value.provider.id, 'openrouter')
  assert.equal(onePayload.value.provider.cached, true)
  assert.equal(onePayload.value.provider.amount, '7.5')
  assert.deepEqual(hits, firstHits, 'refreshOne within the interval does not re-query')
  const oneMissing = await call(route, { body: { method: 'refreshOne', payload: { providerId: 'nope' } } })
  assert.equal(oneMissing.status, 400)
  assert.equal(JSON.parse(oneMissing.body).error.code, 'not-found')

  const forbidden = await call(route, { body: { method: 'snapshot' }, peer: { principal: { kind: 'guest' } } })
  assert.equal(forbidden.status, 403)
  const wrongMethod = await call(route, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
  const badJson = await call(route, { body: '{not json' })
  assert.equal(badJson.status, 400)
  const unknown = await call(route, { body: { method: 'dropDatabase' } })
  assert.equal(unknown.status, 400)

  // In-app New-API configuration: token goes to the credential store, config gets only the ref.
  const saved = await call(route, { body: { method: 'saveNewApiConfig', payload: { providerId: 'myrelay', accessToken: 'napi-secret-token', userId: '42' } } })
  assert.equal(saved.status, 200)
  const savedPayload = JSON.parse(saved.body)
  assert.equal(savedPayload.ok, true)
  assert.equal(savedPayload.value.keyRef, 'PROVIDER_BALANCE_MYRELAY_TOKEN')
  assert.equal(saved.body.includes('napi-secret-token'), false, 'token never echoed back')
  assert.equal(fake.store.credentials.PROVIDER_BALANCE_MYRELAY_TOKEN, 'napi-secret-token')
  assert.deepEqual(fake.store.savedConfig.providers.myrelay, {
    preset: 'new-api', apiKeyEnv: 'PROVIDER_BALANCE_MYRELAY_TOKEN', userId: '42', quotaPerUnit: 500000, currency: 'USD',
  })
  assert.equal(JSON.stringify(fake.store.savedConfig).includes('napi-secret-token'), false, 'token never enters config')

  // Custom balance adapter: token → credential store, config gets only the ref + endpoint.
  const customSaved = await call(route, { body: { method: 'saveCustomConfig', payload: {
    providerId: 'ak', url: '{consoleURL}/api/v1/auth/me', consoleURL: 'https://console.example.com', method: 'GET',
    amount: 'data.balance', currency: 'CNY', currencyPath: 'data.currency', authType: 'header',
    authName: 'X-API-Key', token: 'apikey-secret-token', baseURL: 'https://api.example.com/v1',
  } } })
  assert.equal(customSaved.status, 200)
  const customPayload = JSON.parse(customSaved.body)
  assert.equal(customPayload.ok, true)
  assert.equal(customPayload.value.preset, 'custom')
  assert.equal(customPayload.value.tokenRef, 'PROVIDER_BALANCE_CUSTOM_AK')
  assert.equal(fake.store.credentials.PROVIDER_BALANCE_CUSTOM_AK, 'apikey-secret-token')
  assert.equal(customSaved.body.includes('apikey-secret-token'), false, 'token never echoed back')
  assert.equal(JSON.stringify(fake.store.savedConfig).includes('apikey-secret-token'), false, 'token never enters config')
  const akCfg = fake.store.savedConfig.providers.ak
  assert.equal(akCfg.preset, 'custom')
  assert.equal(akCfg.url, '{consoleURL}/api/v1/auth/me')
  assert.equal(akCfg.consoleURL, 'https://console.example.com')
  assert.equal(akCfg.baseURL, 'https://api.example.com/v1')
  assert.equal(akCfg.amount, 'data.balance')
  assert.equal(akCfg.currency, 'CNY')
  assert.equal(akCfg.currencyPath, 'data.currency')
  assert.deepEqual(akCfg.auth, { type: 'header', name: 'X-API-Key', tokenEnv: 'PROVIDER_BALANCE_CUSTOM_AK' })
  const noUrl = await call(route, { body: { method: 'saveCustomConfig', payload: { providerId: 'ak', url: '   ', amount: 'data.balance' } } })
  assert.equal(noUrl.status, 400)
  const noAmount = await call(route, { body: { method: 'saveCustomConfig', payload: { providerId: 'ak', url: 'https://x.example/me', amount: '  ' } } })
  assert.equal(noAmount.status, 400)
  const badUrl = await call(route, { body: { method: 'saveCustomConfig', payload: { providerId: 'ak', url: 'javascript:alert(1)', amount: 'balance' } } })
  assert.equal(badUrl.status, 400)

  const badUid = await call(route, { body: { method: 'saveNewApiConfig', payload: { providerId: 'myrelay', accessToken: 'napi-secret-token', userId: 'abc' } } })
  assert.equal(badUid.status, 400)
  assert.match(JSON.parse(badUid.body).error.message, /UID/)
  const noToken = await call(route, { body: { method: 'saveNewApiConfig', payload: { providerId: 'myrelay', accessToken: '   ', userId: '42' } } })
  assert.equal(noToken.status, 400)
  const badId = await call(route, { body: { method: 'saveNewApiConfig', payload: { providerId: '../x', accessToken: 'napi-secret-token', userId: '42' } } })
  assert.equal(badId.status, 400)

  // Automatic username/password login: the password is used once, only the token is stored.
  const auto = await call(route, { body: { method: 'autoLoginNewApi', payload: { providerId: 'myrelay', siteURL: base, username: 'alice', password: 'pw' } } })
  assert.equal(auto.status, 200)
  const autoPayload = JSON.parse(auto.body)
  assert.equal(autoPayload.ok, true)
  assert.equal(autoPayload.value.status, 'ok')
  assert.equal(autoPayload.value.keyRef, 'PROVIDER_BALANCE_MYRELAY_TOKEN')
  assert.equal(autoPayload.value.durable, true)
  assert.equal(auto.body.includes('pat-auto-token-123'), false, 'token never echoed back')
  assert.equal(auto.body.includes('"pw"'), false, 'password never echoed back')
  assert.equal(fake.store.credentials.PROVIDER_BALANCE_MYRELAY_TOKEN, 'pat-auto-token-123')
  assert.equal(fake.store.savedConfig.providers.myrelay.preset, 'new-api')
  assert.equal(fake.store.savedConfig.providers.myrelay.userId, '77')
  assert.equal(fake.store.savedConfig.providers.myrelay.baseURL, base)
  assert.equal(fake.store.savedConfig.providers.myrelay.quotaPerUnit, 500000)
  assert.equal(fake.store.savedConfig.providers.myrelay.currency, 'USD')

  const wrongPw = await call(route, { body: { method: 'autoLoginNewApi', payload: { providerId: 'myrelay', siteURL: base, username: 'alice', password: 'wrong' } } })
  assert.equal(JSON.parse(wrongPw.body).value.status, 'failed')
  assert.match(JSON.parse(wrongPw.body).value.message, /密码错误/)
  const needsBrowser = await call(route, { body: { method: 'autoLoginNewApi', payload: { providerId: 'myrelay', siteURL: base, username: 'captcha', password: 'pw' } } })
  assert.equal(JSON.parse(needsBrowser.body).value.status, 'manual_required')
  const badOrigin = await call(route, { body: { method: 'autoLoginNewApi', payload: { providerId: 'myrelay', siteURL: 'http://example.com', username: 'alice', password: 'pw' } } })
  assert.equal(badOrigin.status, 400)
  assert.match(JSON.parse(badOrigin.body).error.message, /https/)

  fake.dispose()
  assert.equal(fake.getRoute(), null, 'disposer removes the route')
})
