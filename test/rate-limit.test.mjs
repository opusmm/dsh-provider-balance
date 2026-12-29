import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

function makeCtx(base) {
  let route = null
  const disposers = []
  const providers = {
    myrelay: { displayName: 'Relay', baseURL: `${base}/v1`, apiKeyEnv: 'RELAY_KEY', api: 'openai-completions', models: [{ id: 'm1' }] },
  }
  const ctx = {
    webServer: { register(r) { route = r; return () => { route = null } } },
    credentials: { resolve: async (ref) => ref === 'RELAY_KEY' ? { value: 'sk-relay-secret' } : undefined },
    get(name) {
      if (name === 'config') return { resolveConfigByPackage: (pkg) => pkg === '@deepseek-ai/dsh-llm-pi-ai' ? { providers: { get: () => providers } } : undefined }
      if (name === 'llm') return {
        listConfigurableProviders: () => [{ provider: 'myrelay', displayName: 'Relay', nativeAuth: { env: [] } }],
        listProviders: () => [{ id: 'myrelay', name: 'Relay' }],
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'myrelay', model: 'm1' }) }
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

test('rate limits: keeps the last good balance, serves stale during cooldown and does not hammer the provider', async () => {
  let mode = 'ok'
  let hits = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/user/balance') {
      hits += 1
      if (mode === 'limit') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
        return res.end(JSON.stringify({ error: 'too many requests' }))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.8', granted_balance: '0', topped_up_balance: '88.8' }] }))
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const fake = makeCtx(base)
  apply(fake.ctx, { cacheTtlSec: 0, timeoutMs: 2000, providers: { myrelay: { preset: 'deepseek' } } })
  const route = fake.getRoute()
  try {
    const first = JSON.parse((await call(route, { method: 'snapshot' })).body)
    assert.equal(first.value.providers[0].status, 'ok')
    assert.equal(first.value.providers[0].amount, '88.8')
    assert.equal(hits, 1)

    // Force refresh immediately after a fetch is coalesced, not sent again.
    const coalesced = JSON.parse((await call(route, { method: 'refresh' })).body)
    assert.equal(coalesced.value.providers[0].cached, true)
    assert.equal(hits, 1)

    // Cache TTL is 0 here, so a plain snapshot hits the provider; it now answers 429.
    mode = 'limit'
    const limited = JSON.parse((await call(route, { method: 'snapshot' })).body)
    const p = limited.value.providers[0]
    assert.equal(p.status, 'ok', 'last good balance stays visible')
    assert.equal(p.amount, '88.8')
    assert.equal(p.stale, true)
    assert.equal(p.lastError, 'HTTP 429')
    assert.ok(p.retryAt > Date.now(), 'cooldown deadline is exposed')
    assert.equal(hits, 2)

    // During cooldown neither refresh nor snapshot touches the provider again.
    const a = JSON.parse((await call(route, { method: 'refresh' })).body)
    const b = JSON.parse((await call(route, { method: 'snapshot' })).body)
    assert.equal(a.value.providers[0].stale, true)
    assert.equal(b.value.providers[0].stale, true)
    assert.equal(hits, 2, 'no requests during cooldown')

    // A fresh plugin instance with no last good value surfaces the error plus retryAt.
    const fake2 = makeCtx(base)
    apply(fake2.ctx, { cacheTtlSec: 0, timeoutMs: 2000, providers: { myrelay: { preset: 'deepseek' } } })
    const route2 = fake2.getRoute()
    const err = JSON.parse((await call(route2, { method: 'snapshot' })).body)
    assert.equal(err.value.providers[0].status, 'error')
    assert.equal(err.value.providers[0].error, 'HTTP 429')
    assert.ok(err.value.providers[0].retryAt > Date.now())
    const hitsAfterError = hits
    const again = JSON.parse((await call(route2, { method: 'refresh' })).body)
    assert.equal(again.value.providers[0].status, 'error')
    assert.equal(hits, hitsAfterError, 'cooldown also protects an error-only state')
    fake2.dispose()

    // Once the provider recovers, a new instance (e.g. plugin reload) gets a fresh value.
    mode = 'ok'
    const fake3 = makeCtx(base)
    apply(fake3.ctx, { cacheTtlSec: 0, timeoutMs: 2000, providers: { myrelay: { preset: 'deepseek' } } })
    const ok = JSON.parse((await call(fake3.getRoute(), { method: 'snapshot' })).body)
    assert.equal(ok.value.providers[0].status, 'ok')
    assert.equal(ok.value.providers[0].stale, undefined)
    fake3.dispose()
  } finally {
    fake.dispose()
    await new Promise((resolve) => server.close(resolve))
  }
})
