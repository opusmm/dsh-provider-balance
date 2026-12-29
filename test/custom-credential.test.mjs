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

function makeCtx(providers, credentials) {
  let route = null
  const ctx = {
    webServer: { register(r) { route = r; return () => { route = null } } },
    credentials,
    get(name) {
      if (name === 'llm') return { listConfigurableProviders: () => [], listProviders: () => Object.keys(providers).map((id) => ({ id, name: id })) }
      if (name === 'config') return { resolveConfigByPackage: (pkg) => (pkg === '@deepseek-ai/dsh-llm-pi-ai' ? { providers: { get: () => providers } } : undefined) }
      return undefined
    },
    effect(fn) { return fn() },
    on() { return () => {} },
  }
  return { ctx, getRoute: () => route }
}

test('custom adapter authenticates from the DSH credential store (consoleURL + header token)', async () => {
  const seen = []
  const server = createServer((req, res) => {
    seen.push({ url: req.url, key: req.headers['x-api-key'] || null })
    if (req.headers['x-api-key'] === 'stored-console-token') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ payload: { data: { balance: '42.50', currency: 'cny' } } }))
      return
    }
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end('{"error":"bad token"}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const consoleURL = `http://127.0.0.1:${port}`

  const providers = {
    ak: {
      preset: 'custom',
      baseURL: 'https://api.example.com/v1',
      consoleURL,
      url: '{consoleURL}/api/v1/auth/me',
      amount: 'data.balance',
      currencyPath: 'data.currency',
      responsePath: 'payload',
      auth: { type: 'header', name: 'X-API-Key', tokenEnv: 'PROVIDER_BALANCE_CUSTOM_AK' },
    },
  }
  const credentials = {
    resolve: async (ref) => (ref === 'PROVIDER_BALANCE_CUSTOM_AK' ? { value: 'stored-console-token' } : undefined),
    get: async () => undefined,
  }
  const fake = makeCtx(providers, credentials)
  try {
    apply(fake.ctx, { timeoutMs: 4000, providers })
    const res = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const ak = res.value.providers.find((p) => p.id === 'ak')
    assert.equal(ak.status, 'ok')
    assert.equal(ak.amount, '42.5')
    assert.equal(ak.currency, 'CNY')
    assert.equal(ak.consoleURL, consoleURL, 'console address is surfaced for the UI')
    assert.equal(ak.baseURL, 'https://api.example.com/v1', 'inference address is untouched')
    assert.deepEqual(seen, [{ url: '/api/v1/auth/me', key: 'stored-console-token' }])
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('custom adapter with auth.type=none queries without any key', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"balance":7}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const providers = {
    public: { preset: 'custom', url: `http://127.0.0.1:${port}/open/balance`, amount: 'balance', currency: 'USD', auth: { type: 'none' } },
  }
  const fake = makeCtx(providers, { resolve: async () => undefined })
  try {
    apply(fake.ctx, { timeoutMs: 4000 })
    const res = JSON.parse((await call(fake.getRoute(), { method: 'snapshot' })).body)
    const p = res.value.providers.find((x) => x.id === 'public')
    assert.equal(p.status, 'ok')
    assert.equal(p.amount, '7')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})