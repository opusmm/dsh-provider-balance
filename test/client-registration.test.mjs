import { test } from 'node:test'
import assert from 'node:assert/strict'

test('client half registers settings page, composer chip and overlay dialog', async () => {
  let captured = null
  globalThis.window = { __ModuleLoader__: { load(mod) { captured = mod } } }
  await import('../client.js?registration-test=' + Date.now())
  assert.ok(captured, 'client module registered via __ModuleLoader__.load')
  assert.equal(captured.id, 'dsh-provider-balance')

  const reactStub = {
    createElement: (...args) => args,
    Fragment: 'Fragment',
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (init) => ({ current: init ?? null }),
  }
  const plugin = captured.factory((name) => {
    if (name === 'react') return reactStub
    throw new Error('unexpected module: ' + name)
  })
  assert.equal(plugin.name, 'dsh-provider-balance')
  assert.deepEqual(plugin.inject, ['slots', 'locale'])

  const dictionaries = {}
  const registrations = []
  const ctx = {
    locale: {
      register(ns, dicts) { dictionaries[ns] = dicts; return () => {} },
      bind(ns) { return (key) => (dictionaries[ns] && dictionaries[ns].zh[key]) || key },
    },
    slots: {
      inject(owner, factory) { return factory() },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    effect(fn) { return fn() },
  }
  plugin.apply(ctx)

  assert.ok(dictionaries.providerBalance, 'locale namespace registered')
  for (const lang of ['zh', 'en']) {
    for (const key of ['nav', 'dialogTitle', 'dialogSub', 'chipClickHint', 'newApiToken', 'newApiUid', 'newApiSave', 'newApiSaved', 'autoLoginTitle', 'loginButton', 'fieldSiteURL', 'fieldUsername', 'fieldPassword', 'scopeToken', 'scopeUsed', 'chipUsed']) {
      assert.equal(typeof dictionaries.providerBalance[lang][key], 'string', `${lang}.${key}`)
    }
  }

  const byId = Object.fromEntries(registrations.map((r) => [r.options.id, r]))
  assert.ok(byId['provider-balance'], 'settings section registered')
  assert.equal(byId['provider-balance'].options.name, 'settings.section')
  assert.equal(typeof byId['provider-balance'].options.label, 'function')
  assert.ok(byId['provider-balance-chip'], 'composer chip registered')
  assert.equal(byId['provider-balance-chip'].options.name, 'conversation.composer.dock')
  assert.ok(byId['provider-balance-dialog'], 'overlay dialog registered')
  assert.equal(byId['provider-balance-dialog'].options.name, 'shell.overlay')
  assert.equal(typeof byId['provider-balance-dialog'].component, 'function')

  // The overlay's inject face yields the same translator the chip uses.
  const inject = byId['provider-balance-dialog'].options.inject()
  assert.equal(typeof inject.t, 'function')
  assert.equal(inject.t('dialogTitle'), '配置余额查询')

  delete globalThis.window
})
