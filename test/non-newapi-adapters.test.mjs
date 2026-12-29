import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queryBalance, resolveJsonPath } from '../lib/adapters.js'

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
})

test('resolveJsonPath supports dot and bracket indices and blocks prototype keys', () => {
  const data = { data: { list: [{ wallet: { balance: '8.5', currency: 'CNY' } }] } }
  assert.equal(resolveJsonPath(data, 'data.list[0].wallet.currency'), 'CNY')
  assert.equal(resolveJsonPath(data, 'data.list[0].wallet.balance'), '8.5')
  assert.throws(() => resolveJsonPath(data, '__proto__.polluted'), /非法/)
  assert.throws(() => resolveJsonPath(data, 'data.constructor.name'), /非法/)
})

test('custom adapter supports array indices in responsePath and currencyPath', async () => {
  const fetchImpl = async () => jsonRes({
    items: [{ wallet: { amount: '33.25', unit: 'eur' } }],
  })
  const res = await queryBalance({
    id: 'arr',
    preset: 'custom',
    presetSource: 'config',
    override: {
      url: 'https://console.example/api/wallet',
      responsePath: 'items[0].wallet',
      amount: 'amount',
      currencyPath: 'unit',
      auth: { type: 'none' },
    },
  }, { apiKey: null, timeoutMs: 3000, fetchImpl })
  assert.equal(res.status, 'ok')
  assert.equal(res.amount, '33.25')
  assert.equal(res.currency, 'EUR')
})

test('custom adapter header prefix works both with and without {token}', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push(init.headers)
    return jsonRes({ balance: 10 })
  }
  const r1 = await queryBalance({
    id: 'p1', preset: 'custom', presetSource: 'config',
    override: { url: 'https://a.example/bal', amount: 'balance', auth: { type: 'header', name: 'Authorization', prefix: 'Token ', token: 'abc' } },
  }, { apiKey: null, timeoutMs: 3000, fetchImpl })
  assert.equal(r1.status, 'ok')
  assert.equal(seen[0].Authorization, 'Token abc')

  const r2 = await queryBalance({
    id: 'p2', preset: 'custom', presetSource: 'config',
    override: { url: 'https://a.example/bal', amount: 'balance', auth: { type: 'header', name: 'X-Auth', prefix: 'Key {token}!', token: 'xyz' } },
  }, { apiKey: null, timeoutMs: 3000, fetchImpl })
  assert.equal(r2.status, 'ok')
  assert.equal(seen[1]['X-Auth'], 'Key xyz!')
})

test('custom adapter cookie auth supports raw multi-cookie header when name is *', async () => {
  let captured = null
  const fetchImpl = async (url, init) => {
    captured = init.headers
    return jsonRes({ balance: 5 })
  }
  const res = await queryBalance({
    id: 'mc', preset: 'custom', presetSource: 'config',
    override: {
      url: 'https://a.example/bal',
      amount: 'balance',
      auth: { type: 'cookie', name: '*', token: 'sid=111; csrf=222; cf_clearance=333' },
    },
  }, { apiKey: null, timeoutMs: 3000, fetchImpl })
  assert.equal(res.status, 'ok')
  assert.equal(captured.cookie, 'sid=111; csrf=222; cf_clearance=333')
})

test('siliconflow breakdown includes bonus balance when both totalBalance and balance exist', async () => {
  const fetchImpl = async () => jsonRes({
    data: { totalBalance: '15.00', chargeBalance: '10.00', balance: '5.00' },
  })
  const res = await queryBalance({ id: 'siliconflow', preset: 'siliconflow', presetSource: 'auto' }, {
    apiKey: 'sk-sf', timeoutMs: 3000, fetchImpl,
  })
  assert.equal(res.status, 'ok')
  assert.equal(res.amount, '15')
  assert.deepEqual(res.breakdown, [
    { label: '充值余额', amount: '10', currency: 'CNY' },
    { label: '赠金余额', amount: '5', currency: 'CNY' },
  ])
})

test('openai-billing falls back to credit_grants when subscription returns 404', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(String(url))
    if (String(url).endsWith('/dashboard/billing/subscription')) return new Response('not found', { status: 404 })
    if (String(url).endsWith('/dashboard/billing/credit_grants')) {
      return jsonRes({ total_granted: 20, total_used: 7.5, total_available: 12.5 })
    }
    return new Response('unexpected', { status: 500 })
  }
  const res = await queryBalance({
    id: 'gw', baseURL: 'https://gw.example/v1', preset: 'openai-billing', presetSource: 'config',
  }, { apiKey: 'sk-gw', timeoutMs: 3000, fetchImpl })
  assert.equal(res.status, 'ok')
  assert.equal(res.amount, '12.5')
  assert.equal(res.currency, 'USD')
  assert.equal(urls.length, 2)
  assert.ok(urls[1].endsWith('/v1/dashboard/billing/credit_grants'))
})

test('litellm adapter supports budgeted and spend-only keys and auto probe falls through', async () => {
  const budgetedFetch = async (url) => {
    if (String(url).endsWith('/key/info')) return jsonRes({ info: { max_budget: 50, spend: 12.25 } })
    return new Response('not found', { status: 404 })
  }
  const r1 = await queryBalance({
    id: 'my-litellm', baseURL: 'https://proxy.example/v1', preset: 'auto', presetSource: 'auto',
  }, { apiKey: 'sk-ll', timeoutMs: 3000, fetchImpl: budgetedFetch })
  assert.equal(r1.status, 'ok')
  assert.equal(r1.amount, '37.75')
  assert.equal(r1.scope, 'token')

  const unlimitedFetch = async (url) => {
    if (String(url).endsWith('/key/info')) return jsonRes({ info: { max_budget: null, spend: 8.4 } })
    return new Response('not found', { status: 404 })
  }
  const r2 = await queryBalance({
    id: 'my-litellm-u', baseURL: 'https://proxy.example/v1', preset: 'litellm', presetSource: 'config',
  }, { apiKey: 'sk-ll', timeoutMs: 3000, fetchImpl: unlimitedFetch })
  assert.equal(r2.status, 'ok')
  assert.equal(r2.amountKind, 'used')
  assert.equal(r2.unlimited, true)
  assert.equal(r2.amount, '8.4')
})

test('getJson retries once on transient GET network error and surfaces safe error code', async () => {
  let calls = 0
  const retryFetch = async () => {
    calls += 1
    if (calls === 1) {
      const err = new TypeError('fetch failed')
      err.cause = { code: 'ECONNRESET' }
      throw err
    }
    return jsonRes({ balance: 19.5 })
  }
  const okRes = await queryBalance({
    id: 'retry-ok', preset: 'custom', presetSource: 'config',
    override: { url: 'https://r.example/bal', amount: 'balance', auth: { type: 'none' } },
  }, { apiKey: null, timeoutMs: 3000, fetchImpl: retryFetch })
  assert.equal(okRes.status, 'ok')
  assert.equal(okRes.amount, '19.5')
  assert.equal(calls, 2)

  let failCalls = 0
  const alwaysFail = async () => {
    failCalls += 1
    const err = new TypeError('fetch failed')
    err.cause = { code: 'ECONNRESET' }
    throw err
  }
  const failRes = await queryBalance({
    id: 'retry-fail', preset: 'custom', presetSource: 'config',
    override: { url: 'https://r.example/bal', amount: 'balance', auth: { type: 'none' } },
  }, { apiKey: null, timeoutMs: 3000, fetchImpl: alwaysFail })
  assert.equal(failRes.status, 'error')
  assert.equal(failRes.error, '网络请求失败（ECONNRESET）')
  assert.equal(failCalls, 2)
})
