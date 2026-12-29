import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { probeSiteProtocol } from '../lib/newapi-auth.js'
import { apply } from '../index.js'

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }))
  })
}

test('probeSiteProtocol: New-API /api/status shape is recognized', async () => {
  const { server, origin } = await listen((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { version: 'v0.8.3', system_name: 'My Relay', quota_per_unit: 500000, quota_display_type: 'CNY', password_login_enabled: true, turnstile_check: false } }))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('404 page not found')
  })
  try {
    const probed = await probeSiteProtocol(origin, { timeoutMs: 4000 })
    assert.equal(probed.isNewApi, true)
    assert.equal(probed.reason, 'status')
    assert.equal(probed.systemName, 'My Relay')
    assert.equal(probed.version, 'v0.8.3')
    assert.equal(probed.quotaPerUnit, 500000)
    assert.equal(probed.currency, 'CNY')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('probeSiteProtocol: a bespoke console answering plain 404 is not New-API', async () => {
  const { server, origin } = await listen((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('404 page not found')
  })
  try {
    const probed = await probeSiteProtocol(origin, { timeoutMs: 4000 })
    assert.equal(probed.isNewApi, false)
    assert.equal(probed.reason, 'not-newapi')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('probeSiteProtocol: JSON /api/user/self without /api/status still reads as New-API', async () => {
  const { server, origin } = await listen((req, res) => {
    if (req.url === '/api/user/self') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: false, message: '无权进行此操作，未登录且未提供 access token' }))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  try {
    const probed = await probeSiteProtocol(origin, { timeoutMs: 4000 })
    assert.equal(probed.isNewApi, true)
    assert.equal(probed.reason, 'user-self')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('probeSiteProtocol: unreachable site returns null instead of guessing', async () => {
  const probed = await probeSiteProtocol('http://127.0.0.1:1', { timeoutMs: 600 })
  assert.equal(probed.isNewApi, null)
  assert.equal(probed.reason, 'unreachable')
})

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

test('host RPC probeSite classifies a relay and rejects a non-https origin', async () => {
  const { server, origin } = await listen((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000, system_name: 'Local Relay', version: 'v1' } }))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('404')
  })
  let route = null
  const ctx = {
    webServer: { register(r) { route = r; return () => { route = null } } },
    credentials: { resolve: async () => undefined },
    get(name) {
      if (name === 'llm') return { listConfigurableProviders: () => [], listProviders: () => [] }
      return undefined
    },
    effect(fn) { return fn() },
    on() { return () => {} },
  }
  try {
    apply(ctx, { timeoutMs: 4000 })
    const res = await call(route, { method: 'probeSite', payload: { siteURL: origin } })
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.equal(payload.value.isNewApi, true)
    assert.equal(payload.value.systemName, 'Local Relay')

    const bad = await call(route, { method: 'probeSite', payload: { siteURL: 'http://example.com' } })
    assert.equal(bad.status, 400)
    assert.match(JSON.parse(bad.body).error.message, /https/)
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})