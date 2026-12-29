import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import {
  parseRawRequest, extractAuth, replayRequest, findBalanceCandidates, findCurrencyCandidates,
} from '../lib/request-import.js'
import { apply } from '../index.js'

const CURL_BASH = `curl 'https://console.example.com/api/v1/auth/me' \\
  -H 'accept: application/json' \\
  -H 'authorization: Bearer tok-123456' \\
  -H 'user-agent: Mozilla/5.0'`

const CURL_POST = `curl 'https://console.example.com/api/v1/wallet/query' \\
  -X POST \\
  -H 'content-type: application/json' \\
  -H 'x-api-key: key-abcdef' \\
  --data-raw '{"uid":7}'`

const CURL_FETCH = `fetch("https://console.example.com/api/v1/me", {
  "headers": {
    "accept": "application/json",
    "authorization": "Bearer tok-abcdef"
  },
  "body": null,
  "method": "GET"
});`

test('parseRawRequest: bash curl with continuation, headers and bearer auth', () => {
  const parsed = parseRawRequest(CURL_BASH)
  assert.equal(parsed.url, 'https://console.example.com/api/v1/auth/me')
  assert.equal(parsed.method, 'GET')
  assert.equal(parsed.headers.length, 3)
  const auth = extractAuth(parsed)
  assert.equal(auth.type, 'bearer')
  assert.equal(auth.token, 'tok-123456')
})

test('parseRawRequest: POST with --data-raw and a custom api-key header', () => {
  const parsed = parseRawRequest(CURL_POST)
  assert.equal(parsed.method, 'POST')
  assert.equal(parsed.body, '{"uid":7}')
  const auth = extractAuth(parsed)
  assert.equal(auth.type, 'header')
  assert.equal(auth.name, 'x-api-key')
  assert.equal(auth.token, 'key-abcdef')
})

test('parseRawRequest: Chrome "Copy as fetch" shape', () => {
  const parsed = parseRawRequest(CURL_FETCH)
  assert.equal(parsed.url, 'https://console.example.com/api/v1/me')
  assert.equal(parsed.method, 'GET')
  const auth = extractAuth(parsed)
  assert.equal(auth.token, 'tok-abcdef')
})

test('parseRawRequest: bare URL is accepted, garbage is rejected', () => {
  assert.equal(parseRawRequest('https://x.example/api/me').url, 'https://x.example/api/me')
  assert.throws(() => parseRawRequest('hello world'), /cURL|fetch|https/)
})

test('extractAuth: cookie token is picked when no bearer is present', () => {
  const auth = extractAuth({ headers: [['cookie', 'theme=dark; access_token=cookie-tok; lang=zh']] })
  assert.equal(auth.type, 'cookie')
  assert.equal(auth.name, 'access_token')
  assert.equal(auth.token, 'cookie-tok')
})

test('findBalanceCandidates ranks wallet fields above ids and counters', () => {
  const json = {
    code: 0,
    data: {
      id: 991,
      name: 'alice',
      balance: '12.34',
      used_quota: 400,
      total_balance: 12.34,
      currency: 'CNY',
      request_count: 88,
      price_rate: 0.5,
    },
  }
  const candidates = findBalanceCandidates(json)
  const paths = candidates.map((c) => c.path)
  // `balance` and `total_balance` are both plausible wallet fields; either may
  // rank first, but ids, counters and prices must never surface.
  assert.ok(['data.balance', 'data.total_balance'].includes(paths[0]))
  assert.ok(paths.includes('data.balance') && paths.includes('data.total_balance'))
  assert.equal(paths.includes('data.id'), false)
  assert.equal(paths.includes('data.request_count'), false)
  assert.equal(paths.includes('data.price_rate'), false)
  const currencies = findCurrencyCandidates(json)
  assert.deepEqual(currencies, [{ path: 'data.currency', value: 'CNY' }])
})

test('replayRequest sends the pasted headers and body to a live server', async () => {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { total_balance: '7.50', currency: 'USD' } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const parsed = parseRawRequest(`curl '${origin}/api/v1/me' -H 'x-api-key: abc123' -X POST -H 'content-type: application/json' --data-raw '{"a":1}'`)
    const result = await replayRequest(parsed, { timeoutMs: 4000 })
    assert.equal(result.status, 200)
    assert.equal(result.ok, true)
    assert.equal(result.json.data.total_balance, '7.50')
    assert.equal(seen[0].method, 'POST')
    assert.equal(seen[0].apiKey, 'abc123')
    assert.equal(seen[0].body, '{"a":1}')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('replayRequest rejects plain-http non-loopback targets', async () => {
  await assert.rejects(
    () => replayRequest({ url: 'http://example.com/x', method: 'GET', headers: [] }, { timeoutMs: 1000 }),
    /https/,
  )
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

test('host RPC importRequest stores the token, replays and ranks fields', async () => {
  const server = createServer((req, res) => {
    if (req.headers['x-api-key'] !== 'imported-key') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"bad key"}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: { balance: '5.25', currency: 'CNY', id: 3 } }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  let route = null
  const store = { credentials: {} }
  const ctx = {
    webServer: { register(r) { route = r; return () => { route = null } } },
    credentials: {
      resolve: async () => undefined,
      set: async (ref, value) => { store.credentials[ref] = value },
    },
    get(name) {
      if (name === 'llm') return { listConfigurableProviders: () => [], listProviders: () => [{ id: 'ak', name: 'ak' }] }
      return undefined
    },
    effect(fn) { return fn() },
    on() { return () => {} },
  }
  try {
    apply(ctx, { timeoutMs: 4000 })
    const raw = `curl '${origin}/api/v1/auth/me' -H 'x-api-key: imported-key'`
    const res = await call(route, { method: 'importRequest', payload: { providerId: 'ak', raw } })
    assert.equal(res.status, 200)
    const value = JSON.parse(res.body).value
    assert.equal(value.ok, true)
    assert.equal(value.authType, 'header')
    assert.equal(value.authName, 'x-api-key')
    assert.equal(value.tokenRef, 'PROVIDER_BALANCE_CUSTOM_AK')
    assert.equal(value.tokenMasked, '••••-key')
    assert.equal(res.body.includes('imported-key'), false, 'token never echoed to the page')
    assert.equal(store.credentials.PROVIDER_BALANCE_CUSTOM_AK, 'imported-key')
    assert.equal(value.candidates[0].path, 'data.balance')
    assert.equal(value.candidates[0].value, '5.25')
    assert.deepEqual(value.currencies, [{ path: 'data.currency', value: 'CNY' }])

    const empty = await call(route, { method: 'importRequest', payload: { providerId: 'ak', raw: '   ' } })
    assert.equal(empty.status, 400)
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})