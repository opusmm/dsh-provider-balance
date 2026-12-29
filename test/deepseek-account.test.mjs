import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

function makeCtx({ account, accountAvailable = true, storedRefs = {} } = {}) {
  let route = null
  const disposers = []
  const providers = {
    myrelay: { displayName: '中转站', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_KEY', api: 'openai-completions', models: [{ id: 'm1' }] },
  }
  const ctx = {
    webServer: { register(r) { route = r; return () => { route = null } } },
    credentials: { resolve: async (ref) => {
      if (ref === 'RELAY_KEY') return { value: 'sk-relay' }
      const value = storedRefs[ref]
      return typeof value === 'string' ? { value } : undefined
    } },
    get(name) {
      if (name === 'config') return { resolveConfigByPackage: (pkg) => pkg === '@deepseek-ai/dsh-llm-pi-ai' ? { providers: { get: () => providers } } : undefined }
      if (name === 'llm') return {
        listConfigurableProviders: () => [{ provider: 'myrelay', displayName: '中转站', nativeAuth: { env: [] } }, { provider: 'deepseek-official', displayName: 'DeepSeek', nativeAuth: { env: ['DEEPSEEK_API_KEY'] } }],
        listProviders: () => [{ id: 'myrelay', name: '中转站' }],
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) }
      if (name === 'deepseekAccount' && accountAvailable) return account
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    on() { return () => {} },
  }
  return { ctx, getRoute: () => route, dispose: () => { for (const d of disposers.splice(0)) d() } }
}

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

test('DeepSeek official account route reads DSH account wallet without any API key', async () => {
  let calls = 0
  const fake = makeCtx({
    account: {
      getBalance: async () => {
        calls += 1
        return { status: 'ready', value: [{ currency: 'CNY', balance: '12.34' }], bonusWallets: [{ currency: 'CNY', balance: '1.66' }] }
      },
    },
  })
  try {
    apply(fake.ctx, { cacheTtlSec: 0, timeoutMs: 2000, providers: { 'deepseek-official': { preset: 'deepseek' } } })
    const res = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const map = Object.fromEntries(res.value.providers.map((p) => [p.id, p]))
    assert.ok(map['deepseek-account'], 'account pseudo-provider exposed when deepseekAccount is present')
    const acc = map['deepseek-account']
    assert.equal(acc.status, 'ok')
    assert.equal(acc.amount, '14')
    assert.equal(acc.currency, 'CNY')
    assert.equal(acc.scope, 'account')
    assert.equal(acc.loginSupported, false, 'no New-API login form on official account')
    assert.deepEqual(acc.breakdown.map((b) => [b.label, b.amount]), [['充值余额', '12.34'], ['赠金余额', '1.66']])

    // Official API-key route without a key falls back to the signed-in account wallet.
    const official = map['deepseek-official']
    assert.equal(official.status, 'ok')
    assert.equal(official.amount, '14')
    assert.equal(official.loginSupported, false, 'only relay-style presets offer the New-API login form')
    assert.match(official.note, /DeepSeek 平台账号余额/)
    assert.equal(calls, 2)
  } finally {
    fake.dispose()
  }
})

test('Signed-out DeepSeek account shows a discreet prompt, not a New-API login form', async () => {
  const fake = makeCtx({ account: { getBalance: async () => null } })
  try {
    apply(fake.ctx, { timeoutMs: 2000, providers: { 'deepseek-official': { preset: 'deepseek' } } })
    const res = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const map = Object.fromEntries(res.value.providers.map((p) => [p.id, p]))
    assert.equal(map['deepseek-account'].status, 'unconfigured')
    assert.equal(map['deepseek-account'].loginSupported, false)
    assert.match(map['deepseek-account'].hint, /设置 → 账户/)
    assert.equal(map['deepseek-official'].status, 'unconfigured')
    assert.equal(map['deepseek-official'].loginSupported, false, 'only relay-style presets offer the New-API login form')
  } finally {
    fake.dispose()
  }
})

test('deepseek-official falls back to the conventional DEEPSEEK_API_KEY reference when its own ref is empty', async () => {
  // Mirrors DSH: the API-key route reads the built-in `llm-deepseek` namespace while
  // the credential store actually holds the key under DEEPSEEK_API_KEY.
  const fake = makeCtx({ accountAvailable: false, storedRefs: { DEEPSEEK_API_KEY: 'sk-deepseek-stored' } })
  const seen = []
  const origGet = fake.ctx.get.bind(fake.ctx)
  // listProviders must surface the raw route IDs (deepseek-official and deepseek).
  // The plugin asks for DEEPSEEK_API_KEY for both because that is the ref DSH's
  // credential store actually holds.
  fake.ctx.get = (name) => {
    if (name === 'llm') return {
      listConfigurableProviders: () => [
        { provider: 'deepseek-official', displayName: 'DeepSeek', nativeAuth: { env: ['DEEPSEEK_API_KEY'] } },
        { provider: 'deepseek', displayName: 'DeepSeek Relay', nativeAuth: { env: ['DEEPSEEK_API_KEY'] } },
      ],
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'deepseek', name: 'DeepSeek' },
      ],
    }
    return origGet(name)
  }
  // Intercept fetch to verify the stored key is used (never prints the key).
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init && init.headers && init.headers.authorization })
    return new Response('{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"9.99","granted_balance":"0.00","topped_up_balance":"9.99"}]}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    apply(fake.ctx, { timeoutMs: 2000 })
    const res = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const official = res.value.providers.find((p) => p.id === 'deepseek-official')
    assert.equal(official.status, 'ok')
    assert.equal(official.amount, '9.99')
    assert.equal(official.keyConfigured, true)
    assert.equal(official.keyRef, 'DEEPSEEK_API_KEY')
    assert.ok(seen.some((s) => s.url.endsWith('/user/balance') && s.auth === 'Bearer sk-deepseek-stored'), 'used the stored DEEPSEEK_API_KEY')
    const relay = res.value.providers.find((p) => p.id === 'deepseek')
    assert.equal(relay.status, 'ok', 'the deepseek preset route also reads the stored key')
    assert.equal(relay.amount, '9.99')
  } finally {
    globalThis.fetch = realFetch
    fake.dispose()
  }
})

test('deepseek-official uses its own configured key when present (no fallback overwrite)', async () => {
  // route apiKeyEnv is DEEPSEEK_ROUTE_KEY, while store has only DEEPSEEK_API_KEY:
  // the route's own ref must win, and a rejected own key falls through to the
  // conventional DEEPSEEK_API_KEY reference stored in the credential seam.
  const fake = makeCtx({ accountAvailable: false, storedRefs: { DEEPSEEK_API_KEY: 'sk-fallback-good' } })
  const seen = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const auth = init && init.headers && init.headers.authorization
    seen.push({ url: String(url), auth })
    if (auth === 'Bearer sk-route-bad') return new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })
    return new Response('{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"3.21","granted_balance":"0.00","topped_up_balance":"3.21"}]}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    apply(fake.ctx, { timeoutMs: 2000, providers: { 'deepseek-official': { apiKeyEnv: 'DEEPSEEK_ROUTE_KEY' } } })
    // Seed a bad key under the route's own ref.
    fake.ctx.credentials.resolve = async (ref) => ref === 'DEEPSEEK_ROUTE_KEY' ? { value: 'sk-route-bad' } : (ref === 'DEEPSEEK_API_KEY' ? { value: 'sk-fallback-good' } : undefined)
    const res = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const official = res.value.providers.find((p) => p.id === 'deepseek-official')
    assert.equal(official.status, 'ok')
    assert.equal(official.amount, '3.21')
    assert.equal(official.keyRef, 'DEEPSEEK_API_KEY')
    assert.equal(seen.filter((s) => s.url.endsWith('/user/balance')).length, 2, 'tried the route key, then the conventional stored reference')
  } finally {
    globalThis.fetch = realFetch
    fake.dispose()
  }
})

test('Failed DeepSeek wallet read surfaces an error with Settings → Account hint', async () => {
  const fake = makeCtx({ account: { getBalance: async () => ({ status: 'failed' }) } })
  try {
    apply(fake.ctx, { timeoutMs: 2000 })
    const res = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const acc = res.value.providers.find((p) => p.id === 'deepseek-account')
    assert.equal(acc.status, 'error')
    assert.equal(acc.error, 'DeepSeek 账号余额查询失败')
    assert.match(acc.hint, /设置 → 账户/)
  } finally {
    fake.dispose()
  }
})

test('Accepting a balance keeps the last good official account value during a transient failure', async () => {
  let mode = 'ok'
  const fake = makeCtx({
    account: {
      getBalance: async () => mode === 'ok'
        ? { status: 'ready', value: [{ currency: 'CNY', balance: '50' }], bonusWallets: [] }
        : { status: 'failed' },
    },
  })
  try {
    apply(fake.ctx, { cacheTtlSec: 0, timeoutMs: 2000 })
    const route = fake.getRoute()
    const first = JSON.parse((await call(route, { method: 'snapshot' })).body)
    assert.equal(first.value.providers.find((p) => p.id === 'deepseek-account').amount, '50')
    mode = 'fail'
    const second = JSON.parse((await call(route, { method: 'snapshot' })).body)
    const acc = second.value.providers.find((p) => p.id === 'deepseek-account')
    assert.equal(acc.status, 'ok')
    assert.equal(acc.amount, '50')
  } finally {
    fake.dispose()
  }
})
