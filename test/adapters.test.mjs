import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { evaluateExpression, queryBalance, toDecimalString } from '../lib/adapters.js'
import { normalizeConfig, discoverRoutes, resolveApiKey, readCurrentSelection } from '../lib/discover.js'

let server
let base

before(async () => {
  server = http.createServer((req, res) => {
    const auth = req.headers.authorization
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.url === '/api/status') {
      return send(200, { success: true, data: { quota_per_unit: 500000, quota_display_type: 'USD', password_login_enabled: true, turnstile_check: false } })
    }
    if (req.url === '/api/usage/token/' && auth === 'Bearer unlimited-key') {
      return send(200, { success: true, data: { object: 'token_usage', total_granted: 9000000, total_used: 3000000, total_available: -123, unlimited_quota: true } })
    }
    if (req.url === '/api/usage/token/' && auth === 'Bearer userquota-key') {
      return send(200, { success: true, data: { object: 'token_usage', total_granted: 0, total_used: 500000, total_available: 0, unlimited_quota: false, user_quota: { total_available: 7500000 } } })
    }
    if (auth === 'Bearer billing-only-key' && req.url.startsWith('/api/usage/token')) {
      return send(404, { error: 'not found' })
    }
    if (req.url === '/api/user/self') {
      if (auth === 'Bearer access-token-123' && req.headers['new-api-user'] === '42') {
        return send(200, { success: true, message: '', data: { quota: 2500000, used_quota: 500000, access_token: 'should-never-surface' } })
      }
      return send(401, { success: false, message: 'unauthorized' })
    }
    if (auth !== 'Bearer test-key' && auth !== 'Bearer billing-only-key' && !req.url.startsWith('/unauth')) {
      send(401, { error: 'bad key' })
      return
    }
    switch (req.url.split('?')[0]) {
      case '/user/balance':
        return send(200, {
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' }],
        })
      case '/api/v1/credits':
        return send(200, { data: { total_credits: 25.5, total_usage: 7.25 } })
      case '/v1/user/info':
        return send(200, { status: true, data: { balance: '9', chargeBalance: '8.5', totalBalance: '9.5' } })
      case '/v1/users/me/balance':
        return send(200, { data: { available_balance: 41.2, cash_balance: 40, voucher_balance: 1.2 } })
      case '/v1/dashboard/billing/subscription':
        return send(200, { hard_limit_usd: 20 })
      case '/v1/dashboard/billing/usage':
        assert.equal(req.url.includes('start_date='), true)
        return send(200, { total_usage: 1250 })
      case '/unlimited/v1/dashboard/billing/subscription':
        return send(200, { hard_limit_usd: 100000000 })
      case '/api/usage/token/':
      case '/api/usage/token':
        return send(200, { success: true, data: { object: 'token_usage', total_granted: 5000000, total_used: 1000000, total_available: 4000000, unlimited_quota: false } })
      case '/custom/balance':
        assert.equal(req.headers['x-test'], 'yes')
        return send(200, { result: { wallet: { amount: '12.5', unit: 'cny', total: '20', used: '7.5' } } })
      case '/broken':
        res.writeHead(200, { 'content-type': 'text/plain' })
        return res.end('not json')
      default:
        return send(404, { error: 'not found' })
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
})

test('toDecimalString avoids float artifacts', () => {
  assert.equal(toDecimalString(0.1 + 0.2), '0.3')
  assert.equal(toDecimalString('12.3400'), '12.34')
  assert.equal(toDecimalString(-0), '0')
})

test('evaluateExpression: arithmetic, paths, brackets and functions', () => {
  const root = { data: { total_credits: 25.5, total_usage: 7.25, list: [{ balance: '3.5' }] } }
  assert.equal(evaluateExpression('data.total_credits - data.total_usage', root), 18.25)
  assert.equal(evaluateExpression('data.list[0].balance * 2 + 1', root), 8)
  assert.equal(evaluateExpression('max(1, min(10, 4))', root), 4)
  assert.equal(evaluateExpression('-(2 - 5) / 3', root), 1)
  assert.throws(() => evaluateExpression('data.missing + 1', root), /不存在/)
  assert.throws(() => evaluateExpression('1 / 0', root), /除以了零/)
  // Only JSON paths and arithmetic exist; function-call-like text is a plain path
  // lookup and can never reach JavaScript globals such as `process`.
  assert.throws(() => evaluateExpression('process.exit(1)', root), /不存在/)
  assert.throws(() => evaluateExpression('constructor.constructor(1)', root), /不存在|语法/)
})

test('deepseek preset', async () => {
  const r = await queryBalance({ preset: 'deepseek', baseURL: base, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '12.34')
  assert.equal(r.currency, 'CNY')
  assert.deepEqual(r.breakdown.map((b) => b.amount), ['10.34', '2'])
})

test('openrouter preset', async () => {
  const r = await queryBalance({ preset: 'openrouter', baseURL: `${base}/api/v1`, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '18.25')
  assert.equal(r.currency, 'USD')
})

test('siliconflow preset', async () => {
  const r = await queryBalance({ preset: 'siliconflow', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '9.5')
  assert.equal(r.currency, 'CNY')
})

test('moonshot preset', async () => {
  const r = await queryBalance({ preset: 'moonshot', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '41.2')
  assert.equal(r.breakdown.length, 2)
})

test('openai-billing preset', async () => {
  const r = await queryBalance({ preset: 'openai-billing', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '7.5')
  assert.equal(r.currency, 'USD')
})

test('openai-billing preset treats the 1e8 unlimited sentinel as unsupported', async () => {
  const r = await queryBalance({ preset: 'openai-billing', baseURL: `${base}/unlimited/v1`, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'unsupported')
  assert.match(r.error, /无限额度/)
  assert.match(r.hint, /custom/)
})

test('new-api-token preset reads token-level quota with the existing sk- key', async () => {
  const r = await queryBalance({ preset: 'new-api-token', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '8')
  assert.equal(r.currency, 'USD')
  assert.equal(r.scope, 'token')
  assert.equal(r.amountKind, 'balance')
  assert.equal(r.unlimited, false)
  assert.deepEqual(r.breakdown.map((b) => b.amount), ['10', '2'])
})

test('new-api-token: unlimited key reports used-so-far instead of a fake balance', async () => {
  const r = await queryBalance({ preset: 'new-api-token', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'unlimited-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '6')
  assert.equal(r.amountKind, 'used')
  assert.equal(r.scope, 'token_unlimited')
  assert.equal(r.unlimited, true)
  assert.match(r.note, /无限额度/)
})

test('new-api-token: user_quota in the response upgrades to account balance', async () => {
  const r = await queryBalance({ preset: 'new-api-token', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'userquota-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '15')
  assert.equal(r.scope, 'account')
  assert.equal(r.amountKind, 'balance')
})

test('auto preset tries new-api token quota first, then falls back to openai-billing', async () => {
  const token = await queryBalance({ preset: 'auto', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(token.status, 'ok')
  assert.equal(token.scope, 'token')
  assert.equal(token.amount, '8')
  const billing = await queryBalance({ preset: 'auto', baseURL: `${base}/v1`, presetSource: 'auto' }, { apiKey: 'billing-only-key', timeoutMs: 2000 })
  assert.equal(billing.status, 'ok')
  assert.equal(billing.amount, '7.5')
})

test('new-api preset reads the account wallet with access token + uid header', async () => {
  const ok = await queryBalance({
    preset: 'new-api', baseURL: `${base}/v1`, presetSource: 'config',
    override: { userId: '42', quotaPerUnit: 500000, currency: 'USD' },
  }, { apiKey: 'access-token-123', timeoutMs: 2000 })
  assert.equal(ok.status, 'ok')
  assert.equal(ok.amount, '5')
  assert.equal(ok.currency, 'USD')
  assert.deepEqual(ok.breakdown.map((b) => b.amount), ['1'])
  assert.equal(JSON.stringify(ok).includes('should-never-surface'), false)
  assert.equal(JSON.stringify(ok).includes('access-token-123'), false)

  const missingUid = await queryBalance({ preset: 'new-api', baseURL: `${base}/v1`, presetSource: 'config' }, { apiKey: 'access-token-123', timeoutMs: 2000 })
  assert.equal(missingUid.status, 'error')
  assert.match(missingUid.error, /userId/)
})

test('custom preset with expression, headers and breakdown', async () => {
  const r = await queryBalance({
    preset: 'custom', baseURL: base, presetSource: 'config',
    override: {
      url: '{baseURL}/custom/balance', headers: { 'x-test': 'yes' },
      amount: 'result.wallet.total - result.wallet.used', currencyPath: 'result.wallet.unit',
      breakdown: [
        { label: '总额', path: 'result.wallet.total' },
        { label: '已用', expr: 'result.wallet.used' },
      ],
    },
  }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(r.status, 'ok')
  assert.equal(r.amount, '12.5')
  assert.equal(r.currency, 'CNY')
  assert.deepEqual(r.breakdown.map((b) => b.amount), ['20', '7.5'])
})

test('missing key → unconfigured, no network call', async () => {
  let called = false
  const fetchImpl = async () => { called = true; throw new Error('should not fetch') }
  const r = await queryBalance({ preset: 'deepseek', baseURL: base, keyRef: 'DEEPSEEK_API_KEY', presetSource: 'auto' }, { apiKey: null, timeoutMs: 2000, fetchImpl })
  assert.equal(r.status, 'unconfigured')
  assert.equal(called, false)
  assert.match(r.hint, /DEEPSEEK_API_KEY/)
})

test('401 → error with permission hint; never echoes the key', async () => {
  const r = await queryBalance({ preset: 'deepseek', baseURL: base, presetSource: 'auto' }, { apiKey: 'wrong-secret', timeoutMs: 2000 })
  assert.equal(r.status, 'error')
  assert.equal(r.error, 'HTTP 401')
  assert.match(r.hint, /密钥无效/)
  assert.equal(JSON.stringify(r).includes('wrong-secret'), false)
})

test('auto-probed gateway without billing API → unsupported, configured gateway → error', async () => {
  const auto = await queryBalance({ preset: 'openai-billing', baseURL: `${base}/nope/v1`, presetSource: 'auto', override: { url: `${base}/nope` } }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(auto.status, 'unsupported')
  assert.match(auto.hint, /custom/)
  const explicit = await queryBalance({ preset: 'openai-billing', baseURL: `${base}/nope/v1`, presetSource: 'config' }, { apiKey: 'test-key', timeoutMs: 2000 })
  assert.equal(explicit.status, 'error')
})

test('unknown preset / missing preset → unsupported by config', async () => {
  const a = await queryBalance({ preset: 'wat', presetSource: 'config' }, { apiKey: 'k', timeoutMs: 1000 })
  assert.equal(a.status, 'unsupported')
  const b = await queryBalance({ preset: null, presetSource: 'none' }, { apiKey: 'k', timeoutMs: 1000 })
  assert.equal(b.status, 'unsupported')
})

test('timeout → error with timeout hint', async () => {
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
  })
  const r = await queryBalance({ preset: 'deepseek', baseURL: base, presetSource: 'auto' }, { apiKey: 'test-key', timeoutMs: 40, fetchImpl })
  assert.equal(r.status, 'error')
  assert.equal(r.error, '请求超时')
})

function fakeCtx() {
  const providers = {
    myrelay: {
      displayName: '示例API中转站', api: 'openai-completions', baseURL: 'https://relay.example.com/v1',
      apiKeyEnv: 'MYRELAY_API_KEY', models: [{ id: 'deepseek-v4.1-flash-1214' }, { id: 'glm-5.3-flash' }],
    },
    openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY' },
  }
  const rows = [
    { entry: { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' } }, inherited: { providers }, override: {} },
    { entry: { options: { id: 'pi-row-1', name: '@deepseek-ai/dsh-llm-pi-ai/provider' } }, inherited: {}, override: { provider: 'myrow', preset: 'custom', baseURL: 'https://row.example/v1', apiKeyEnv: 'ROW_KEY', url: 'https://row.example/balance', amount: 'data.balance' } },
  ]
  return {
    get(name) {
      if (name === 'config') return { resolveConfigByPackage: (pkg) => pkg === '@deepseek-ai/dsh-llm-pi-ai' ? { providers: { get: () => providers } } : undefined }
      if (name === 'configEditor') return { configuration: () => rows }
      if (name === 'llm') return {
        listConfigurableProviders: () => [
          { provider: 'openrouter', displayName: 'OpenRouter', defaultBaseURL: 'https://openrouter.ai/api/v1', nativeAuth: { env: ['OPENROUTER_API_KEY'] } },
          { provider: 'myrelay', displayName: 'MyRelay', defaultBaseURL: undefined, nativeAuth: { env: [] } },
        ],
        listProviders: () => [{ id: 'myrelay', name: '示例API中转站' }, { id: 'orphan', name: 'Orphan Route' }],
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'myrelay', model: 'deepseek-v4.1-flash-1214' }) }
      if (name === 'credentials') return { resolve: async (ref) => ref === 'MYRELAY_API_KEY' ? { value: 'sk-test' } : undefined }
      return undefined
    },
  }
}

test('discoverRoutes merges dictionary, provider rows, registered names and manual overrides', () => {
  const config = normalizeConfig({ providers: { myrelay: { preset: 'custom', url: 'https://relay.example.com/balance', amount: 'data.balance' } } })
  const ctx = fakeCtx()
  const routes = discoverRoutes(ctx, config)
  const byId = Object.fromEntries(routes.map((r) => [r.id, r]))

  assert.equal(byId.myrelay.displayName, '示例API中转站')
  assert.equal(byId.myrelay.preset, 'custom')
  assert.equal(byId.myrelay.presetSource, 'config')
  assert.equal(byId.myrelay.modelsCount, 2)
  assert.equal(byId.myrelay.override.url, 'https://relay.example.com/balance')
  assert.equal(byId.myrelay.apiKeyEnv, 'MYRELAY_API_KEY')

  assert.equal(byId.openrouter.baseURL, 'https://openrouter.ai/api/v1')
  assert.equal(byId.openrouter.preset, 'openrouter')
  assert.equal(byId.openrouter.presetSource, 'auto')

  assert.equal(byId.myrow.preset, 'custom')
  assert.equal(byId.myrow.baseURL, 'https://row.example/v1')
  assert.equal(byId.orphan.displayName, 'Orphan Route')
  assert.equal(byId.orphan.preset, null)
  assert.equal(byId.orphan.status, undefined)
})

test('discoverRoutes falls back to the adapter row providers dict when synced Config is unavailable', () => {
  const ctx = fakeCtx()
  const originalGet = ctx.get.bind(ctx)
  ctx.get = (name) => {
    if (name === 'config') return undefined
    return originalGet(name)
  }
  const routes = discoverRoutes(ctx, normalizeConfig({}))
  const myrelay = routes.find((r) => r.id === 'myrelay')
  assert.ok(myrelay)
  assert.equal(myrelay.baseURL, 'https://relay.example.com/v1')
  assert.equal(myrelay.apiKeyEnv, 'MYRELAY_API_KEY')
  assert.equal(myrelay.displayName, '示例API中转站')
})

test('discoverRoutes never exposes header values or key values in public fields', () => {
  const config = normalizeConfig({ providers: { myrelay: { headers: { 'x-secret': 'super-secret-value' } } } })
  const routes = discoverRoutes(fakeCtx(), config)
  const text = JSON.stringify(routes.map((r) => ({ ...r, requestHeaders: undefined, override: undefined })))
  assert.equal(text.includes('super-secret-value'), false)
  assert.equal(text.includes('sk-test'), false)
})

test('resolveApiKey follows override → route → native auth env precedence', async () => {
  const ctx = fakeCtx()
  const route = { override: {}, apiKeyEnv: 'MISSING_KEY', nativeAuthEnv: ['OPENROUTER_API_KEY'], keyRef: 'MISSING_KEY' }
  const a = await resolveApiKey(ctx, route)
  assert.equal(a.key, null)
  const ctx2 = {
    get(name) {
      if (name === 'credentials') return { resolve: async (ref) => ({ OPENROUTER_API_KEY: { value: 'or-key' }, OVERRIDE_KEY: { value: 'ov-key' } }[ref]) }
      return undefined
    },
  }
  const b = await resolveApiKey(ctx2, route)
  assert.equal(b.key, 'or-key')
  assert.equal(b.ref, 'OPENROUTER_API_KEY')
  const c = await resolveApiKey(ctx2, { ...route, override: { apiKeyEnv: 'OVERRIDE_KEY' } })
  assert.equal(c.key, 'ov-key')
  assert.equal(c.ref, 'OVERRIDE_KEY')
})

test('readCurrentSelection returns provider/model or null', () => {
  assert.deepEqual(readCurrentSelection(fakeCtx()), { provider: 'myrelay', model: 'deepseek-v4.1-flash-1214', reasoningEffort: undefined })
  assert.equal(readCurrentSelection({ get: () => undefined }), null)
})

test('discoverRoutes exposes a separate consoleURL without touching baseURL', () => {
  const ctx = {
    get(name) {
      if (name === 'llm') return {
        listConfigurableProviders: () => [],
        listProviders: () => [{ id: 'ak', name: '示例控制台' }],
      }
      if (name === 'config') return { resolveConfigByPackage: () => ({ providers: { get: () => ({ ak: { displayName: '示例控制台', baseURL: 'https://api.example.com/v1', apiKeyEnv: 'AK_API_KEY', api: 'openai-completions', models: [{ id: 'deepseek-flash' }] } }) } }) }
      return undefined
    },
    credentials: { resolve: async () => undefined },
  }
  const config = normalizeConfig({ providers: { ak: { preset: 'custom', consoleURL: 'https://console.example.com', url: '{consoleURL}/api/v1/auth/me', amount: 'data.balance' } } })
  const routes = discoverRoutes(ctx, config)
  const ak = routes.find((r) => r.id === 'ak')
  assert.equal(ak.baseURL, 'https://api.example.com/v1', 'API address untouched')
  assert.equal(ak.consoleURL, 'https://console.example.com', 'console address kept separately')
  assert.equal(ak.preset, 'custom')
})

test('normalizeConfig applies defaults and clamps', () => {
  const c = normalizeConfig({ refreshIntervalSec: 1, timeoutMs: 999999, cacheTtlSec: -5, dockChip: false })
  assert.equal(c.refreshIntervalSec, 5)
  assert.equal(c.timeoutMs, 30000)
  assert.equal(c.cacheTtlSec, 0)
  assert.equal(c.dockChip, false)
  assert.deepEqual(normalizeConfig(undefined), { refreshIntervalSec: 60, cacheTtlSec: 45, timeoutMs: 10000, dockChip: true, providers: {} })
})
