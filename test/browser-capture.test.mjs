import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveBrowserExecutable } from '../lib/browser-login.js'
import { BrowserCaptureSession, queryBrowserDomBalance } from '../lib/browser-capture.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try { return await fn(origin) } finally { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)) }
}

const exeInfo = resolveBrowserExecutable()
const hasBrowser = Boolean(exeInfo && exeInfo.source !== 'default-unsupported')

test('Engine 1: captures JSON XHR with HttpOnly cookie, matches scaled balance, verifies standalone HTTP', { skip: !hasBrowser, timeout: 45000 }, async () => {
  await withServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'console_sid=http-only-sid-77; HttpOnly; Path=/',
      })
      return res.end(`<!doctype html><html><body>
        <div><span>账户余额</span><strong id="bal">¥42.85</strong></div>
        <script>fetch('/api/v1/wallet').then(r => r.json()).then(j => { window.__loaded = j })</script>
      </body></html>`)
    }
    if (req.url === '/api/v1/wallet') {
      const cookie = String(req.headers.cookie || '')
      if (cookie.includes('console_sid=http-only-sid-77')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ data: { balance_cents: 4285, currency: 'CNY' } }))
      }
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end('{"error":"unauthorized"}')
    }
    res.writeHead(404)
    res.end('not found')
  }, async (origin) => {
    const session = await BrowserCaptureSession.start({
      exe: exeInfo.path,
      url: origin,
      providerId: 'cap-http-test',
      timeoutMs: 25000,
      headless: true,
    })
    try {
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const st = await session.poll()
        if (st.capturedCount >= 1) break
        await delay(300)
      }
      const resolved = await session.resolveByText('¥42.85', { timeoutMs: 5000 })
      assert.equal(resolved.mode, 'http', JSON.stringify(resolved))
      assert.equal(resolved.verifiedAmount, '42.85')
      assert.equal(resolved.verifiedCurrency, 'CNY')
      assert.equal(resolved.expr, 'data.balance_cents / 100')
    } finally {
      await session.close({ keepProfile: false })
    }
  })
})

test('Engine 2: SSR page falls back to DOM mode, promotes profile, and reads headless DOM balance', { skip: !hasBrowser, timeout: 60000 }, async () => {
  const profileBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pbx-dom-test-'))
  const targetProfile = path.join(profileBase, 'ssr-site')
  try {
    await withServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'ssr_auth=ok-99; HttpOnly; Path=/',
        })
        return res.end(`<!doctype html><html><body>
          <div><span>账户余额</span><strong id="bal">$19.80</strong></div>
        </body></html>`)
      }
      res.writeHead(404)
      res.end('not found')
    }, async (origin) => {
      const session = await BrowserCaptureSession.start({
        exe: exeInfo.path,
        url: origin,
        providerId: 'ssr-site',
        timeoutMs: 25000,
        headless: true,
      })
      let resolved
      try {
        const deadline = Date.now() + 10000
        while (Date.now() < deadline) {
          const st = await session.poll()
          if (st.currentUrl && st.currentUrl.startsWith(origin)) break
          await delay(300)
        }
        await delay(500)
        resolved = await session.resolveByText('$19.80', { timeoutMs: 5000 })
        assert.equal(resolved.mode, 'dom', JSON.stringify(resolved))
        assert.equal(resolved.verifiedAmount, '19.8')
        assert.equal(resolved.verifiedCurrency, 'USD')
        assert.ok(resolved.domConfig && resolved.domConfig.selector)
        await session.promoteProfileTo(targetProfile)
      } finally {
        await session.close({ keepProfile: false })
      }

      const domResult = await queryBrowserDomBalance({
        exe: exeInfo.path,
        profileDir: targetProfile,
        pageUrl: resolved.domConfig.pageUrl,
        selector: resolved.domConfig.selector,
        anchorText: resolved.domConfig.anchorText,
        currency: resolved.domConfig.currency,
        timeoutMs: 15000,
      })
      assert.equal(domResult.status, 'ok', JSON.stringify(domResult))
      assert.equal(domResult.amount, '19.8')
      assert.equal(domResult.currency, 'USD')
    })
  } finally {
    try { fs.rmSync(profileBase, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 }) } catch { /* ignore */ }
  }
})
