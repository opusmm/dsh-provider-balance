import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { BrowserLoginSession, resolveBrowserExecutable } from '../lib/browser-login.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try { return await fn(origin) } finally { await new Promise((resolve) => server.close(resolve)) }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function waitForCandidate(session, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const result = await session.poll()
    last = result
    if (result.status === 'candidate') return result
    if (result.status !== 'pending') return result
    await delay(300)
  }
  return last || { status: 'timeout' }
}

const hasBrowser = Boolean(resolveBrowserExecutable() && resolveBrowserExecutable().source !== 'default-unsupported')

test('browser fallback harvests a validated token+uid from localStorage (headless)', { skip: !hasBrowser, timeout: 40000 }, async () => {
  const exe = resolveBrowserExecutable()
  await withServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end('<html><body><h1>Logged in</h1><script>localStorage.setItem("user", JSON.stringify({ id: 42, access_token: "pat-token-123" }))</script></body></html>')
    }
    if (req.url === '/api/user/self') {
      if (req.headers.authorization === 'Bearer pat-token-123' && req.headers['new-api-user'] === '42') {
        return sendJson(res, 200, { success: true, data: { quota: 2500000, used_quota: 500000 } })
      }
      return sendJson(res, 401, { success: false })
    }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const session = await BrowserLoginSession.start({ exe: exe.path, origin, timeoutMs: 20000, headless: true })
    try {
      const result = await waitForCandidate(session)
      assert.equal(result.status, 'candidate', JSON.stringify(result))
      assert.equal(result.candidate.token, 'pat-token-123')
      assert.equal(result.candidate.uid, '42')
      assert.equal(result.candidate.source, 'storage')
      assert.equal(result.candidate.durable, true)
    } finally {
      await session.close()
    }
  })
})

test('browser fallback mints a PAT from the rc.22 refresh flow (headless)', { skip: !hasBrowser, timeout: 40000 }, async () => {
  const exe = resolveBrowserExecutable()
  await withServer(async (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end('<html><body><h1>Please sign in</h1></body></html>')
    }
    if (req.url === '/api/user/auth/refresh' && req.method === 'POST') {
      return sendJson(res, 200, { success: true, data: { access_token: 'short-token-123', token_type: 'Bearer', access_expires_at: 999, user: { id: 7 } } })
    }
    if (req.url === '/api/user/token') {
      if (req.headers.authorization === 'Bearer short-token-123' && req.headers['new-api-user'] === '7') {
        return sendJson(res, 200, { success: true, data: 'pat-token-from-refresh' })
      }
      return sendJson(res, 401, { success: false })
    }
    if (req.url === '/api/user/self') {
      if (req.headers.authorization === 'Bearer pat-token-from-refresh' && req.headers['new-api-user'] === '7') {
        return sendJson(res, 200, { success: true, data: { quota: 500000 } })
      }
      return sendJson(res, 401, { success: false })
    }
    for await (const _chunk of req) { /* drain */ }
    return sendJson(res, 404, {})
  }, async (origin) => {
    const session = await BrowserLoginSession.start({ exe: exe.path, origin, timeoutMs: 20000, headless: true })
    try {
      const result = await waitForCandidate(session)
      assert.equal(result.status, 'candidate', JSON.stringify(result))
      assert.equal(result.candidate.token, 'pat-token-from-refresh')
      assert.equal(result.candidate.uid, '7')
      assert.equal(result.candidate.source, 'pat')
      assert.equal(result.candidate.durable, true)
    } finally {
      await session.close()
    }
  })
})
