import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

function call(route, body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.method = 'POST'
    req.headers = {}
    const res = {
      headersSent: false, status: 0, body: '',
      writeHead(status) { this.status = status; this.headersSent = true },
      end(chunk) { this.body = chunk ? String(chunk) : ''; resolve(this) },
    }
    Promise.resolve(route.handler(req, res, { principal: { kind: 'owner' } })).catch(reject)
  })
}

function makeCtx(initialProviders = {}, initialSaved = {}) {
  let route = null
  const store = {
    credentials: {},
    savedConfig: { refreshIntervalSec: 60, providers: { ...initialSaved } },
  }
  const disposers = []
  const ctx = {
    webServer: { register(r) { route = r; return () => { route = null } } },
    fiber: { entry: { id: 'provider-balance', name: 'dsh-provider-balance' } },
    credentials: {
      resolve: async (ref) => (store.credentials[ref] ? { value: store.credentials[ref] } : undefined),
      get: async (ref) => store.credentials[ref],
      set: async (ref, val) => { store.credentials[ref] = val },
    },
    get(name) {
      if (name === 'llm') return {
        listConfigurableProviders: () => [],
        listProviders: () => Object.keys(initialProviders).map((id) => ({ id, name: id })),
      }
      if (name === 'config') return {
        resolveConfigByPackage: (pkg) => (pkg === '@deepseek-ai/dsh-llm-pi-ai' ? { providers: { get: () => initialProviders } } : undefined),
      }
      if (name === 'configEditor') return {
        edit: async (_entry, change) => { store.savedConfig = change(store.savedConfig) },
      }
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    on() { return () => {} },
  }
  return { ctx, getRoute: () => route, store, dispose: () => { for (const d of disposers.splice(0)) d() } }
}

test('testCustomConfig, saveCustomConfig (echo + token preservation + headers) and resetProviderConfig', async () => {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.headers['x-api-key'] === 'tok-secret-999' && req.headers['x-org-id'] === 'org-42') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { balance: '88.50', currency: 'CNY' }, seenBody: body }))
        return
      }
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"no"}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`

  const fake = makeCtx({ custom1: { baseURL: origin, apiKeyEnv: 'K1', models: [{ id: 'm1' }] } })
  try {
    apply(fake.ctx, { timeoutMs: 4000 })
    const route = fake.getRoute()

    // 1. Dry-run testCustomConfig does NOT write config
    const testRes = JSON.parse((await call(route, {
      method: 'testCustomConfig',
      payload: {
        providerId: 'custom1',
        url: `${origin}/api/wallet`,
        method: 'POST',
        amount: 'data.balance',
        currency: 'CNY',
        authType: 'header',
        authName: 'X-API-Key',
        token: 'tok-secret-999',
        headers: { 'x-org-id': 'org-42', authorization: 'SHOULD_BE_DROPPED' },
        body: '{"q":1}',
      },
    })).body)
    assert.equal(testRes.ok, true)
    assert.equal(testRes.value.ok, true)
    assert.equal(testRes.value.amount, '88.5')
    assert.equal(fake.store.savedConfig.providers.custom1, undefined, 'dry-run must not persist config')

    // 2. Save config with token and extra headers
    const save1 = JSON.parse((await call(route, {
      method: 'saveCustomConfig',
      payload: {
        providerId: 'custom1',
        url: `${origin}/api/wallet`,
        method: 'POST',
        amount: 'data.balance',
        currency: 'CNY',
        authType: 'header',
        authName: 'X-API-Key',
        token: 'tok-secret-999',
        headers: { 'x-org-id': 'org-42', cookie: 'BAD' },
        body: '{"q":1}',
      },
    })).body)
    assert.equal(save1.ok, true)
    assert.equal(save1.value.tokenRef, 'PROVIDER_BALANCE_CUSTOM_CUSTOM1')
    assert.deepEqual(fake.store.savedConfig.providers.custom1.headers, { 'x-org-id': 'org-42' })

    // 3. Re-saving without token preserves existing tokenEnv
    const save2 = JSON.parse((await call(route, {
      method: 'saveCustomConfig',
      payload: {
        providerId: 'custom1',
        url: `${origin}/api/wallet`,
        method: 'POST',
        amount: 'data.balance',
        currency: 'USD',
        authType: 'header',
        authName: 'X-API-Key',
        token: '',
        body: '{"q":2}',
      },
    })).body)
    assert.equal(save2.ok, true)
    assert.equal(save2.value.tokenRef, 'PROVIDER_BALANCE_CUSTOM_CUSTOM1')
    assert.equal(fake.store.savedConfig.providers.custom1.auth.tokenEnv, 'PROVIDER_BALANCE_CUSTOM_CUSTOM1')

    // 4. Re-apply with saved config and check snapshot exposes sanitized customConfig (no secret!)
    fake.dispose()
    apply(fake.ctx, { timeoutMs: 4000, providers: fake.store.savedConfig.providers })
    const snap = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const item = snap.value.providers.find((p) => p.id === 'custom1')
    assert.equal(item.status, 'ok')
    assert.equal(item.amount, '88.5')
    assert.equal(item.customConfig.url, `${origin}/api/wallet`)
    assert.equal(item.customConfig.hasToken, true)
    assert.equal(item.customConfig.headersCount, 1)
    assert.equal(JSON.stringify(item).includes('tok-secret-999'), false, 'secret must never leak in snapshot')

    // 5. Reset removes override
    const resetRes = JSON.parse((await call(fake.getRoute(), {
      method: 'resetProviderConfig',
      payload: { providerId: 'custom1' },
    })).body)
    assert.equal(resetRes.ok, true)
    assert.equal(fake.store.savedConfig.providers.custom1, undefined)
  } finally {
    fake.dispose()
    server.closeAllConnections?.()
    server.close()
  }
})

test('importRequest returns body, extraHeaders, and matchedByExample', async () => {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { wallet_cents: 1234, currency: 'CNY' }, body }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const fake = makeCtx({ imp: { baseURL: origin, models: [] } })
  try {
    apply(fake.ctx, { timeoutMs: 4000 })
    const raw = `curl '${origin}/api/wallet' -X POST -H 'authorization: Bearer tok-imp' -H 'x-csrf-token: csrf-1' --data-raw '{"u":1}'`
    const res = JSON.parse((await call(fake.getRoute(), {
      method: 'importRequest',
      payload: { providerId: 'imp', raw, expectedBalance: '¥12.34' },
    })).body)
    assert.equal(res.ok, true)
    assert.equal(res.value.body, '{"u":1}')
    assert.deepEqual(res.value.extraHeaders, { 'x-csrf-token': 'csrf-1' })
    assert.equal(res.value.matchedByExample[0].expr, 'data.wallet_cents / 100')
    assert.equal(res.value.matchedByExample[0].currency, 'CNY')
  } finally {
    fake.dispose()
    server.closeAllConnections?.()
    server.close()
  }
})

test('transient network error preserves lastGood stale balance with retryAt backoff', async () => {
  let mode = 'ok'
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    if (mode === 'ok') {
      return new Response(JSON.stringify({ data: { balance: '66.60', currency: 'CNY' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const err = new TypeError('fetch failed')
    err.cause = { code: 'ECONNRESET' }
    throw err
  }
  const providers = {
    net1: {
      preset: 'custom',
      url: 'https://net.example/api/v1/auth/me',
      amount: 'data.balance',
      currency: 'CNY',
      auth: { type: 'none' },
    },
  }
  const fake = makeCtx(providers, providers)
  try {
    apply(fake.ctx, { cacheTtlSec: 0, timeoutMs: 3000, providers })
    const route = fake.getRoute()
    const first = JSON.parse((await call(route, { method: 'snapshot' })).body)
    const p1 = first.value.providers.find((x) => x.id === 'net1')
    assert.equal(p1.status, 'ok')
    assert.equal(p1.amount, '66.6')

    mode = 'fail'
    const second = JSON.parse((await call(route, { method: 'snapshot' })).body)
    const p2 = second.value.providers.find((x) => x.id === 'net1')
    assert.equal(p2.status, 'ok')
    assert.equal(p2.amount, '66.6')
    assert.equal(p2.stale, true)
    assert.equal(p2.lastError, '网络请求失败（ECONNRESET）')
    assert.ok(p2.retryAt > Date.now())
  } finally {
    globalThis.fetch = origFetch
    fake.dispose()
  }
})
