import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queryBalance } from '../lib/adapters.js'

const route = (override) => ({ id: 'ak', baseURL: 'https://api.example.com/v1', consoleURL: 'https://console.example.com', preset: 'custom', presetSource: 'config', override })

function jsonFetch(body, calls) {
  return async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

test('custom adapter: {consoleURL} placeholder + bearer auth + responsePath', async () => {
  const calls = []
  const res = await queryBalance(route({
    url: '{consoleURL}/api/v1/auth/me',
    amount: 'data.balance',
    currency: 'CNY',
    currencyPath: 'data.currency',
    auth: { type: 'bearer', token: 'console-token-123' },
    responsePath: 'payload',
  }), { apiKey: 'sk-irrelevant', timeoutMs: 3000, fetchImpl: jsonFetch({ payload: { data: { balance: '12.34', currency: 'usd' } } }, calls) })
  assert.equal(res.status, 'ok')
  assert.equal(res.amount, '12.34')
  assert.equal(res.currency, 'USD')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://console.example.com/api/v1/auth/me')
  assert.equal(calls[0].init.headers.authorization, 'Bearer console-token-123')
  assert.equal(calls[0].init.method, 'GET')
})

test('custom adapter: header auth, query auth, cookie auth and none', async () => {
  const calls = []
  const f = jsonFetch({ balance: 7 }, calls)
  const header = await queryBalance(route({ url: 'https://x.example/me', amount: 'balance', auth: { type: 'header', name: 'x-api-key', prefix: 'Token {token}', token: 'abc' } }), { apiKey: null, timeoutMs: 3000, fetchImpl: f })
  assert.equal(header.status, 'ok')
  assert.equal(calls[0].init.headers['x-api-key'], 'Token abc')

  calls.length = 0
  const query = await queryBalance(route({ url: 'https://x.example/me', amount: 'balance', auth: { type: 'query', name: 'token', token: 'q1' } }), { apiKey: null, timeoutMs: 3000, fetchImpl: f })
  assert.equal(query.status, 'ok')
  assert.equal(calls[0].url, 'https://x.example/me?token=q1')

  calls.length = 0
  const cookie = await queryBalance(route({ url: 'https://x.example/me', amount: 'balance', auth: { type: 'cookie', name: 'sid', token: 'c1' } }), { apiKey: null, timeoutMs: 3000, fetchImpl: f })
  assert.equal(cookie.status, 'ok')
  assert.equal(calls[0].init.headers.cookie, 'sid=c1')

  calls.length = 0
  const none = await queryBalance(route({ url: 'https://x.example/me', amount: 'balance', auth: { type: 'none' } }), { apiKey: null, timeoutMs: 3000, fetchImpl: f })
  assert.equal(none.status, 'ok')
  assert.equal(calls[0].init.headers.authorization, undefined)
})

test('custom adapter: POST method with JSON body and bearer default', async () => {
  const calls = []
  const res = await queryBalance(route({
    url: 'https://x.example/balance', amount: 'data.remaining', method: 'POST', body: { uid: 99 },
  }), { apiKey: 'sk-x', timeoutMs: 3000, fetchImpl: jsonFetch({ data: { remaining: 3.5 } }, calls) })
  assert.equal(res.status, 'ok')
  assert.equal(res.amount, '3.5')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.body, '{"uid":99}')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-x')
})

test('custom adapter: {baseURL} and {origin} still resolve from the API URL', async () => {
  const calls = []
  await queryBalance(route({ url: '{origin}/api/balance', amount: 'balance', auth: { type: 'none' } }), { apiKey: null, timeoutMs: 3000, fetchImpl: jsonFetch({ balance: 1 }, calls) })
  assert.equal(calls[0].url, 'https://api.example.com/api/balance')
  await queryBalance(route({ url: '{baseURL}/balance', amount: 'balance', auth: { type: 'none' } }), { apiKey: null, timeoutMs: 3000, fetchImpl: jsonFetch({ balance: 1 }, calls) })
  assert.equal(calls[1].url, 'https://api.example.com/v1/balance')
})

test('custom adapter: missing credential reports unconfigured instead of firing an anonymous call', async () => {
  const calls = []
  const res = await queryBalance(route({ url: 'https://x.example/me', amount: 'balance', auth: { type: 'bearer' } }), { apiKey: null, timeoutMs: 3000, fetchImpl: jsonFetch({ balance: 1 }, calls) })
  assert.equal(res.status, 'unconfigured')
  assert.equal(calls.length, 0)
})

test('custom adapter: invalid url or method surfaces a config error', async () => {
  const res = await queryBalance(route({ url: 'ftp://x/y', amount: 'balance' }), { apiKey: 'k', timeoutMs: 3000, fetchImpl: async () => new Response('{}') })
  assert.equal(res.status, 'error')
  assert.match(res.error, /http\(s\)/)
})
