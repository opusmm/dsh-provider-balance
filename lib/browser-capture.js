/**
 * Universal non-New-API browser capture & on-demand headless DOM reader.
 *
 * Dual-engine flow:
 *   1. User logs into ANY web console inside a temporary Chromium window and
 *      either clicks the balance element via the floating picker pill OR types
 *      the visible balance number in DSH.
 *   2. Engine 1 (preferred, zero ongoing overhead): reverse-matches the visible
 *      balance against captured JSON XHR/fetch responses (including HttpOnly
 *      cookies via CDP Network.getCookies), then executes a standalone live
 *      HTTP verification via `queryBalance`. If verified, saves as a normal
 *      `preset: 'custom'` config and deletes the temporary profile.
 *   3. Engine 2 (universal fallback): if no JSON API exists (SSR/RSC) or direct
 *      Node fetch is blocked (Cloudflare/WAF/signing), promotes the Chromium
 *      profile to a per-provider persistent directory and reads the balance on
 *      demand via a short-lived headless Chromium DOM lookup.
 *
 * Zero npm dependencies: raw CDP over Node's built-in `fetch` + `WebSocket`.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getFreePort } from './browser-login.js'
import { queryBalance, toDecimalString } from './adapters.js'
import {
  extractAuth, extractExtraHeaders, isAllowedTarget, matchBalanceByExample,
  parseBalanceText, stripQuerySecret,
} from './request-import.js'

const MAX_CAPTURED = 80
const MAX_CAPTURE_BODY_BYTES = 256 * 1024
const SKIP_PROFILE_NAMES = new Set([
  'SingletonLock', 'SingletonSocket', 'SingletonCookie', 'LOCK',
  'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache',
  'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Crashpad',
  'BrowserMetrics', 'BrowserMetrics-spare.pma',
])

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sanitizeProfileId(providerId) {
  return String(providerId || 'default').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'default'
}

export function profileBaseDir() {
  const override = String(process.env.PROVIDER_BALANCE_PROFILE_DIR || '').trim()
  if (override) return override
  return path.join(os.homedir(), '.dsh', 'provider-balance-profiles')
}

export function profileDirFor(providerId, baseDir = profileBaseDir()) {
  return path.join(baseDir, sanitizeProfileId(providerId))
}

export function hasSavedProfile(providerId, baseDir = profileBaseDir()) {
  const dir = profileDirFor(providerId, baseDir)
  try { return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0 } catch { return false }
}

export function clearSavedProfile(providerId, baseDir = profileBaseDir()) {
  const dir = profileDirFor(providerId, baseDir)
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 })
    return true
  } catch {
    return false
  }
}

function copyDirClean(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  let entries = []
  try { entries = fs.readdirSync(src, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (SKIP_PROFILE_NAMES.has(entry.name)) continue
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    try {
      if (entry.isDirectory()) copyDirClean(from, to)
      else if (entry.isFile()) fs.copyFileSync(from, to)
    } catch { /* skip locked transient files */ }
  }
}

async function safeRemoveDir(dir) {
  for (let i = 0; i < 4; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(350 * (i + 1))
    }
  }
}

function normalizeUrl(raw) {
  const text = String(raw || '').trim()
  if (!text) throw new Error('请填写控制台网址')
  let url
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    throw new Error('控制台网址格式不正确')
  }
  if (!isAllowedTarget(url)) throw new Error('控制台网址仅支持 https 站点（本机地址除外）')
  return url.href
}

function stripCacheBusters(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''))
    for (const key of ['_cb', '_t', 'nocache', '_']) u.searchParams.delete(key)
    return u.href
  } catch {
    return String(rawUrl || '')
  }
}

function cookieMatchesUrl(cookie, rawUrl) {
  let u
  try { u = new URL(rawUrl) } catch { return false }
  const host = u.hostname.toLowerCase()
  const domain = String(cookie.domain || '').toLowerCase()
  const domainMatch = domain.startsWith('.')
    ? (host === domain.slice(1) || host.endsWith(domain))
    : (host === domain || (domain === '127.0.0.1' && host === '127.0.0.1'))
  if (!domainMatch) return false
  const reqPath = u.pathname || '/'
  const cookiePath = String(cookie.path || '/')
  if (!reqPath.startsWith(cookiePath)) return false
  if (cookie.secure && u.protocol !== 'https:' && host !== 'localhost' && host !== '127.0.0.1') return false
  return true
}

function buildCookieHeader(cookies, rawUrl) {
  if (!Array.isArray(cookies) || cookies.length === 0) return ''
  const seen = new Map()
  for (const c of cookies) {
    if (!c || !c.name) continue
    if (cookieMatchesUrl(c, rawUrl)) seen.set(c.name, `${c.name}=${c.value ?? ''}`)
  }
  return Array.from(seen.values()).join('; ')
}

function mergeHeaders(base = {}, extra = {}) {
  const out = {}
  for (const [k, v] of Object.entries(base || {})) {
    if (typeof v === 'string' && k) out[k.toLowerCase()] = v
  }
  for (const [k, v] of Object.entries(extra || {})) {
    if (typeof v === 'string' && k) out[k.toLowerCase()] = v
  }
  return out
}

function valuesClose(actual, expected, decimals) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false
  const unit = Math.pow(10, -decimals)
  if (Math.abs(actual - expected) <= Math.max(1e-5, unit * 0.01)) return true
  if (decimals >= 1) {
    const rounded = Number(actual.toFixed(decimals))
    const factor = Math.pow(10, decimals)
    const truncated = Math.trunc(actual * factor + (actual >= 0 ? 1e-9 : -1e-9)) / factor
    if (Math.abs(rounded - expected) <= 1e-6 || Math.abs(truncated - expected) <= 1e-6) return true
  }
  return false
}

/**
 * Floating Shadow-DOM picker overlay injected into the console page.
 * Unobtrusive top-right pill; clicking "选定余额" lets the user click any
 * visible balance text on the page and records its CSS selector + anchor text.
 */
export const PICKER_OVERLAY_SCRIPT = `(() => {
  try {
    if (window.__dsh_pb_picker_installed) return 'already';
    window.__dsh_pb_picker_installed = true;

    function buildSelector(el) {
      if (!el || el.nodeType !== 1) return '';
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(el.id)) {
        try {
          if (document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
        } catch (e) {}
      }
      const tid = el.getAttribute && el.getAttribute('data-testid');
      if (tid) {
        const s = '[data-testid="' + String(tid).replace(/"/g, '\\\\"') + '"]';
        try { if (document.querySelectorAll(s).length === 1) return s; } catch (e) {}
      }
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 6) {
        const tag = cur.tagName.toLowerCase();
        let seg = tag;
        if (cur.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(cur.id)) {
          parts.unshift('#' + CSS.escape(cur.id));
          break;
        }
        const parent = cur.parentElement;
        if (parent) {
          const siblings = Array.prototype.filter.call(parent.children, (c) => c.tagName === cur.tagName);
          if (siblings.length > 1) {
            seg += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
          }
        }
        parts.unshift(seg);
        const sel = parts.join(' > ');
        try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (e) {}
        cur = parent;
        depth += 1;
      }
      return parts.join(' > ');
    }

    function getAnchorText(el) {
      const parent = el && el.parentElement;
      if (!parent) return '';
      const raw = (parent.innerText || parent.textContent || '').replace(/\\s+/g, ' ').trim();
      return raw.slice(0, 80);
    }

    const host = document.createElement('div');
    host.id = '__dsh_pb_picker_host';
    host.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;font-family:system-ui,-apple-system,sans-serif;';
    const shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    const style = document.createElement('style');
    style.textContent = \`
      .pill { display:flex; align-items:center; gap:8px; background:rgba(20,24,33,.92); color:#fff;
        padding:6px 10px; border-radius:999px; font-size:12px; box-shadow:0 4px 16px rgba(0,0,0,.28);
        border:1px solid rgba(255,255,255,.16); backdrop-filter:blur(8px); }
      .pill button { border:none; border-radius:999px; padding:4px 10px; font-size:12px; font-weight:600;
        cursor:pointer; background:#3b82f6; color:#fff; }
      .pill button.active { background:#f59e0b; color:#111; }
      .pill button.done { background:#10b981; color:#fff; }
      .msg { max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    \`;
    const pill = document.createElement('div');
    pill.className = 'pill';
    const label = document.createElement('span');
    label.className = 'msg';
    label.textContent = 'DSH 余额';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '选定余额';
    pill.appendChild(label);
    pill.appendChild(btn);
    shadow.appendChild(style);
    shadow.appendChild(pill);

    let picking = false;
    let lastEl = null;
    let lastOutline = '';

    function clearHighlight() {
      if (lastEl) { try { lastEl.style.outline = lastOutline; } catch (e) {} lastEl = null; }
    }

    function onMove(ev) {
      if (!picking) return;
      const target = ev.target;
      if (!target || target === host || (host.contains && host.contains(target))) return;
      if (target === lastEl) return;
      clearHighlight();
      lastEl = target;
      lastOutline = target.style.outline || '';
      target.style.outline = '2px solid #f59e0b';
    }

    function onClick(ev) {
      if (!picking) return;
      const target = ev.target;
      if (!target || target === host || (host.contains && host.contains(target))) return;
      ev.preventDefault();
      ev.stopPropagation();
      picking = false;
      clearHighlight();
      const text = String(target.innerText || target.textContent || '').replace(/\\s+/g, ' ').trim();
      const payload = {
        text: text.slice(0, 80),
        selector: buildSelector(target),
        anchorText: getAnchorText(target),
        pageUrl: location.href,
        at: Date.now(),
      };
      window.__dsh_pb_picked = JSON.stringify(payload);
      btn.className = 'done';
      btn.textContent = '重新点选';
      label.textContent = '已选定: ' + (payload.text.slice(0, 24) || '—');
    }

    function onKey(ev) {
      if (picking && ev.key === 'Escape') {
        picking = false;
        clearHighlight();
        btn.className = '';
        btn.textContent = '选定余额';
        label.textContent = 'DSH 余额';
      }
    }

    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      picking = !picking;
      if (picking) {
        btn.className = 'active';
        btn.textContent = '取消点选';
        label.textContent = '请点击页面上的余额数字';
      } else {
        clearHighlight();
        btn.className = '';
        btn.textContent = '选定余额';
        label.textContent = 'DSH 余额';
      }
    });

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);

    const mount = () => {
      if (document.documentElement && !document.getElementById('__dsh_pb_picker_host')) {
        document.documentElement.appendChild(host);
      }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
    return 'installed';
  } catch (e) {
    return 'error';
  }
})()`

function buildDomFindScript(expectedValue, decimals) {
  return `(() => {
    function buildSelector(el) {
      if (!el || el.nodeType !== 1) return '';
      if (el.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(el.id)) {
        try { if (document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id); } catch (e) {}
      }
      const tid = el.getAttribute && el.getAttribute('data-testid');
      if (tid) {
        const s = '[data-testid="' + String(tid).replace(/"/g, '\\\\"') + '"]';
        try { if (document.querySelectorAll(s).length === 1) return s; } catch (e) {}
      }
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 6) {
        const tag = cur.tagName.toLowerCase();
        let seg = tag;
        if (cur.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(cur.id)) {
          parts.unshift('#' + CSS.escape(cur.id));
          break;
        }
        const parent = cur.parentElement;
        if (parent) {
          const siblings = Array.prototype.filter.call(parent.children, (c) => c.tagName === cur.tagName);
          if (siblings.length > 1) seg += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
        }
        parts.unshift(seg);
        const sel = parts.join(' > ');
        try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (e) {}
        cur = parent;
        depth += 1;
      }
      return parts.join(' > ');
    }
    const target = ${JSON.stringify(expectedValue)};
    const decimals = ${JSON.stringify(decimals)};
    const tol = Math.max(1e-5, Math.pow(10, -decimals) * 0.01);
    const candidates = [];
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
    let node;
    let guard = 0;
    while ((node = walker.nextNode()) && guard++ < 5000) {
      if (node.id === '__dsh_pb_picker_host') continue;
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'META', 'LINK'].includes(node.tagName)) continue;
      const text = String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!text || text.length > 48) continue;
      const m = /(-?\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?|-?\\d+(?:\\.\\d+)?)/.exec(text);
      if (!m) continue;
      const n = Number(m[1].replace(/,/g, ''));
      if (!Number.isFinite(n) || Math.abs(n - target) > tol) continue;
      const parentText = node.parentElement ? String(node.parentElement.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80) : '';
      let score = 100 - node.children.length * 25 - text.length;
      if (/balance|credit|wallet|quota|余额|额度|钱包|可用/i.test(parentText)) score += 30;
      if (/¥|￥|\\$|€|£|CNY|USD|EUR|GBP/i.test(text)) score += 15;
      candidates.push({ text, selector: buildSelector(node), anchorText: parentText, pageUrl: location.href, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates.length > 0 ? JSON.stringify(candidates[0]) : 'null';
  })()`
}

function buildDomReadScript(selector, anchorText) {
  return `(() => {
    const isLogin = Boolean(document.querySelector('input[type="password"]')) && /login|signin|sign-in|auth|登录/i.test(location.href + ' ' + (document.title || ''));
    let text = '';
    const sel = ${JSON.stringify(String(selector || ''))};
    const anchor = ${JSON.stringify(String(anchorText || ''))};
    if (sel) {
      try {
        const el = document.querySelector(sel);
        if (el) text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      } catch (e) {}
    }
    if (!text && anchor) {
      const hint = anchor.replace(/[-?\\d,.¥￥$€£]+/g, ' ').trim().slice(0, 20);
      if (hint.length >= 2) {
        const all = document.querySelectorAll('div,section,span,p,li,td,tr');
        for (let i = 0; i < all.length && i < 3000; i++) {
          const t = String(all[i].innerText || '').replace(/\\s+/g, ' ').trim();
          if (t && t.length <= 100 && t.includes(hint) && /\\d/.test(t)) { text = t; break; }
        }
      }
    }
    return JSON.stringify({ text: text.slice(0, 100), isLogin, url: location.href });
  })()`
}

class CdpClient {
  constructor(port, { onEvent } = {}) {
    this.port = port
    this.ws = null
    this.targetId = null
    this.pending = new Map()
    this.nextId = 1
    this.onEvent = onEvent || (() => {})
  }

  async pickTarget() {
    const res = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return null
    const list = await res.json()
    if (!Array.isArray(list)) return null
    const pages = list.filter((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
    if (pages.length === 0) return null
    return pages.find((t) => /^https?:/i.test(t.url || '')) || pages[0]
  }

  async connect(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs
    let target = null
    while (Date.now() < deadline) {
      try {
        target = await this.pickTarget()
        if (target) break
      } catch { /* wait for browser */ }
      await delay(250)
    }
    if (!target) return false
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws open timeout')), 6000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws error')) }, { once: true })
    })
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) } catch { return }
      if (msg && msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(msg.error.message || 'cdp error'))
        else entry.resolve(msg.result)
      } else if (msg && msg.method) {
        this.onEvent(msg.method, msg.params || {})
      }
    })
    ws.addEventListener('close', () => {
      if (this.ws === ws) this.ws = null
      for (const entry of this.pending.values()) entry.reject(new Error('ws closed'))
      this.pending.clear()
    })
    this.ws = ws
    this.targetId = target.id || null
    return true
  }

  send(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.ws) { reject(new Error('not connected')); return }
      const id = this.nextId++
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('cdp timeout'))
      }, 10000)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      try { this.ws.send(JSON.stringify({ id, method, params: params || {} })) } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  close() {
    try { if (this.ws) { this.ws.close(); this.ws = null } } catch { /* ignore */ }
  }
}

function killProc(proc) {
  const pid = proc && proc.pid
  if (!pid) return
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch { /* ignore */ }
  } else {
    try { proc.kill('SIGTERM') } catch { /* ignore */ }
  }
}

export class BrowserCaptureSession {
  constructor({ exe, port, tmpDir, ownsTmpDir, proc, url, providerId, timeoutMs }) {
    this.exe = exe
    this.port = port
    this.tmpDir = tmpDir
    this.ownsTmpDir = ownsTmpDir
    this.proc = proc
    this.url = url
    this.providerId = providerId
    this.timeoutMs = timeoutMs
    this.startedAt = Date.now()
    this.exited = false
    this.closed = false
    this.connectPromise = null
    this.requests = new Map()
    this.captured = []
    this.lastPickedAt = 0
    this.lastPicked = null
    this.currentUrl = url

    this.client = new CdpClient(port, {
      onEvent: (method, params) => this.handleCdpEvent(method, params),
    })

    proc.on('exit', () => { this.exited = true })
    proc.on('error', () => { this.exited = true })
  }

  static async start({ exe, url, providerId = 'default', profileDir = null, timeoutMs = 5 * 60 * 1000, headless = false }) {
    if (typeof WebSocket === 'undefined') throw new Error('WebSocket unavailable')
    const safeUrl = normalizeUrl(url)
    const port = await getFreePort()
    const ownsTmpDir = !profileDir
    const tmpDir = profileDir || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pbx-cap-'))
    if (profileDir) fs.mkdirSync(profileDir, { recursive: true })
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${tmpDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--remote-allow-origins=*',
    ]
    if (headless) args.push('--headless=new', '--disable-gpu')
    args.push('--new-window', safeUrl)
    let proc
    try {
      proc = spawn(exe, args, { stdio: 'ignore', windowsHide: Boolean(headless), detached: false })
    } catch {
      if (ownsTmpDir) try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      throw new Error('browser spawn failed')
    }
    const session = new BrowserCaptureSession({ exe, port, tmpDir, ownsTmpDir, proc, url: safeUrl, providerId, timeoutMs })
    return session
  }

  async ensureConnected() {
    if (this.client.ws) return true
    if (this.connectPromise) return this.connectPromise
    this.connectPromise = (async () => {
      const ok = await this.client.connect(15000)
      if (!ok) return false
      try { await this.client.send('Network.enable', { maxPostDataSize: 65536 }) } catch { /* ignore */ }
      try { await this.client.send('Page.enable', {}) } catch { /* ignore */ }
      try { await this.client.send('Runtime.enable', {}) } catch { /* ignore */ }
      try { await this.client.send('Page.addScriptToEvaluateOnNewDocument', { source: PICKER_OVERLAY_SCRIPT }) } catch { /* ignore */ }
      try { await this.client.send('Runtime.evaluate', { expression: PICKER_OVERLAY_SCRIPT, returnByValue: true }) } catch { /* ignore */ }
      return true
    })().catch(() => false).finally(() => { this.connectPromise = null })
    return this.connectPromise
  }

  handleCdpEvent(method, params) {
    if (method === 'Page.frameNavigated' && params.frame && !params.frame.parentId) {
      if (params.frame.url) this.currentUrl = params.frame.url
      return
    }
    if (method === 'Page.loadEventFired') {
      this.client.send('Runtime.evaluate', { expression: PICKER_OVERLAY_SCRIPT, returnByValue: true }).catch(() => {})
      return
    }
    if (method === 'Network.requestWillBeSent') {
      const req = params.request
      if (!req || !req.url || !/^https?:/i.test(req.url)) return
      if (params.type && !['XHR', 'Fetch', 'Other'].includes(params.type)) return
      this.requests.set(params.requestId, {
        url: req.url,
        method: String(req.method || 'GET').toUpperCase(),
        headers: mergeHeaders({}, req.headers || {}),
        body: typeof req.postData === 'string' ? req.postData : undefined,
        status: 0,
        mimeType: '',
      })
      if (this.requests.size > 200) {
        const oldest = this.requests.keys().next().value
        this.requests.delete(oldest)
      }
      return
    }
    if (method === 'Network.requestWillBeSentExtraInfo') {
      const rec = this.requests.get(params.requestId)
      if (rec && params.headers) rec.headers = mergeHeaders(rec.headers, params.headers)
      return
    }
    if (method === 'Network.responseReceived') {
      const rec = this.requests.get(params.requestId)
      if (rec && params.response) {
        rec.status = Number(params.response.status) || 0
        rec.mimeType = String(params.response.mimeType || '').toLowerCase()
      }
      return
    }
    if (method === 'Network.loadingFinished') {
      const rec = this.requests.get(params.requestId)
      this.requests.delete(params.requestId)
      if (!rec || rec.status < 200 || rec.status >= 300) return
      const mayBeJson = !rec.mimeType || rec.mimeType.includes('json') || rec.mimeType.includes('text/plain')
      if (!mayBeJson) return
      this.client.send('Network.getResponseBody', { requestId: params.requestId })
        .then((res) => {
          if (!res || typeof res.body !== 'string') return
          const text = res.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res.body
          if (!text || text.length > MAX_CAPTURE_BODY_BYTES) return
          let json
          try { json = JSON.parse(text) } catch { return }
          if (!json || typeof json !== 'object') return
          this.captured.push({
            url: rec.url,
            method: rec.method,
            status: rec.status,
            headers: rec.headers,
            body: rec.body,
            json,
            at: Date.now(),
          })
          if (this.captured.length > MAX_CAPTURED) this.captured.shift()
        })
        .catch(() => { /* response evicted or unavailable */ })
    }
  }

  async poll() {
    if (this.closed) return { status: 'cancelled', message: '捕获会话已取消', capturedCount: this.captured.length }
    if (Date.now() - this.startedAt > this.timeoutMs) {
      await this.close()
      return { status: 'timeout', message: '等待超时，请重试', capturedCount: this.captured.length }
    }
    if (this.exited) return { status: 'cancelled', message: '浏览器窗口已关闭', capturedCount: this.captured.length }
    const ok = await this.ensureConnected()
    if (!ok) {
      if (this.exited) return { status: 'cancelled', message: '浏览器窗口已关闭', capturedCount: this.captured.length }
      return { status: 'pending', capturedCount: this.captured.length, currentUrl: this.currentUrl }
    }
    try {
      await this.client.send('Runtime.evaluate', { expression: PICKER_OVERLAY_SCRIPT, returnByValue: true })
    } catch { /* ignore */ }
    try {
      const urlRes = await this.client.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true })
      if (urlRes && urlRes.result && typeof urlRes.result.value === 'string') this.currentUrl = urlRes.result.value
    } catch { /* ignore */ }
    try {
      const res = await this.client.send('Runtime.evaluate', { expression: 'window.__dsh_pb_picked || null', returnByValue: true })
      const raw = res && res.result && typeof res.result.value === 'string' ? res.result.value : null
      if (raw) {
        const picked = JSON.parse(raw)
        if (picked && picked.at && picked.at > this.lastPickedAt) {
          this.lastPickedAt = picked.at
          const parsed = parseBalanceText(picked.text)
          this.lastPicked = { ...picked, parsed }
          return {
            status: 'picked',
            picked: this.lastPicked,
            capturedCount: this.captured.length,
            currentUrl: this.currentUrl,
          }
        }
      }
    } catch { /* ignore */ }
    return { status: 'pending', capturedCount: this.captured.length, currentUrl: this.currentUrl }
  }

  /**
   * Reverse-match `expectedText` against captured JSON responses and verify
   * top candidates standalone outside the browser. Falls back to DOM locator
   * when no JSON API verifies.
   */
  async resolveByText(expectedText, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
    const parsed = parseBalanceText(expectedText)
    if (!parsed) {
      return { mode: 'none', capturedCount: this.captured.length, message: '请输入有效的余额数字（例如 12.35 或 ¥12.35）。' }
    }
    await this.ensureConnected()
    let cookies = []
    try {
      const res = await this.client.send('Network.getCookies', {})
      if (res && Array.isArray(res.cookies)) cookies = res.cookies
    } catch { /* cookies unavailable */ }

    const entries = this.captured.map((entry) => {
      const merged = { ...(entry.headers || {}) }
      if (!merged.cookie) {
        const cookieStr = buildCookieHeader(cookies, entry.url)
        if (cookieStr) merged.cookie = cookieStr
      }
      return { ...entry, headers: merged }
    })

    const matches = matchBalanceByExample(entries, parsed, { limit: 6 })
    const verified = []
    let lastHttpError = ''

    for (const match of matches.slice(0, 3)) {
      const entry = entries[match.entryIndex]
      if (!entry) continue
      const headerPairs = Object.entries(entry.headers || {})
      const auth = extractAuth({ url: entry.url, headers: headerPairs })
      const extraHeaders = extractExtraHeaders({ url: entry.url, headers: headerPairs }, auth)
      const useRawCookie = Boolean(auth && auth.type === 'cookie' && (auth.multiAuthCookie || auth.name === '*'))
      const rawCleanUrl = auth && auth.type === 'query' ? stripQuerySecret(entry.url, auth.name) : entry.url
      const strippedUrl = stripCacheBusters(rawCleanUrl)
      const authCfg = auth
        ? {
            type: auth.type,
            ...(auth.type === 'header' || auth.type === 'query' ? { name: auth.name } : {}),
            ...(auth.type === 'cookie' ? { name: useRawCookie ? '*' : auth.name } : {}),
            token: useRawCookie ? auth.rawCookie : auth.token,
          }
        : { type: 'none' }
      const currency = match.currency || parsed.currency || 'USD'
      const buildOverride = (targetUrl) => ({
        preset: 'custom',
        url: targetUrl,
        method: entry.method,
        amount: match.expr,
        currency,
        ...(match.currencyPath ? { currencyPath: match.currencyPath } : {}),
        ...(entry.body !== undefined && entry.method !== 'GET' ? { body: entry.body } : {}),
        headers: extraHeaders,
        auth: authCfg,
      })
      let chosenUrl = strippedUrl
      let check = await queryBalance(
        { id: this.providerId, baseURL: '', consoleURL: this.currentUrl, preset: 'custom', presetSource: 'config', override: buildOverride(strippedUrl) },
        { apiKey: null, timeoutMs, fetchImpl },
      )
      if (check.status !== 'ok' && strippedUrl !== rawCleanUrl) {
        chosenUrl = rawCleanUrl
        check = await queryBalance(
          { id: this.providerId, baseURL: '', consoleURL: this.currentUrl, preset: 'custom', presetSource: 'config', override: buildOverride(rawCleanUrl) },
          { apiKey: null, timeoutMs, fetchImpl },
        )
      }
      if (check.status === 'ok' && valuesClose(Number(check.amount), parsed.value, parsed.decimals)) {
        const publicConfig = {
          url: chosenUrl,
          method: entry.method,
          amount: match.expr,
          currency: check.currency || currency,
          currencyPath: match.currencyPath || '',
          body: entry.body !== undefined && entry.method !== 'GET' ? entry.body : '',
          headers: extraHeaders,
          authType: authCfg.type,
          authName: authCfg.name || '',
        }
        verified.push({
          ...match,
          verifiedAmount: check.amount,
          verifiedCurrency: check.currency || currency,
          publicConfig,
          _secretToken: authCfg.type === 'none' ? '' : (authCfg.token || ''),
        })
      } else {
        lastHttpError = check.error || '直连验证未通过'
      }
    }

    // Build DOM fallback locator (picked element first, else DOM text search).
    let domLocator = null
    if (this.lastPicked && this.lastPicked.parsed && valuesClose(this.lastPicked.parsed.value, parsed.value, parsed.decimals)) {
      domLocator = {
        pageUrl: this.lastPicked.pageUrl || this.currentUrl,
        selector: this.lastPicked.selector || '',
        anchorText: this.lastPicked.anchorText || '',
        currency: this.lastPicked.parsed.currency || parsed.currency || 'USD',
      }
    } else {
      try {
        const res = await this.client.send('Runtime.evaluate', {
          expression: buildDomFindScript(parsed.value, parsed.decimals),
          returnByValue: true,
        })
        const raw = res && res.result && typeof res.result.value === 'string' ? res.result.value : null
        if (raw && raw !== 'null') {
          const found = JSON.parse(raw)
          if (found && (found.selector || found.anchorText)) {
            domLocator = {
              pageUrl: found.pageUrl || this.currentUrl,
              selector: found.selector || '',
              anchorText: found.anchorText || '',
              currency: parsed.currency || 'USD',
            }
          }
        }
      } catch { /* ignore */ }
    }

    if (verified.length > 0) {
      const top = verified[0]
      const runner = verified[1]
      const ambiguous = runner && (top.score - runner.score <= 10) && top.confidence !== 'high'
      if (!ambiguous) {
        return {
          mode: 'http',
          verifiedAmount: top.verifiedAmount,
          verifiedCurrency: top.verifiedCurrency,
          sourceUrl: top.url,
          expr: top.expr,
          chosen: top,
          candidates: verified,
          domFallback: domLocator,
          capturedCount: this.captured.length,
        }
      }
      return {
        mode: 'ambiguous',
        candidates: verified,
        domFallback: domLocator,
        capturedCount: this.captured.length,
        message: '检测到多个可能匹配的接口字段，请选择正确的一项（或改用网页余额模式）。',
      }
    }

    if (domLocator) {
      return {
        mode: 'dom',
        verifiedAmount: toDecimalString(parsed.value),
        verifiedCurrency: domLocator.currency,
        domConfig: domLocator,
        httpFailureReason: lastHttpError || undefined,
        capturedCount: this.captured.length,
        message: lastHttpError
          ? `该站点的接口无法直接脱离浏览器访问（${lastHttpError}），已自动切换为网页余额模式。`
          : '未找到可直接调用的 JSON 余额接口，已自动锁定页面元素并使用网页余额模式。',
      }
    }

    return {
      mode: 'none',
      capturedCount: this.captured.length,
      message: '未在当前页面或网络请求中找到该余额数字，请确认已打开显示余额的页面后重试。',
    }
  }

  async promoteProfileTo(targetDir) {
    // Must close browser first so Windows releases profile file locks.
    await this.close({ keepProfile: true })
    await delay(600)
    try {
      fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
    } catch { /* ignore */ }
    copyDirClean(this.tmpDir, targetDir)
    if (this.ownsTmpDir) await safeRemoveDir(this.tmpDir)
    return targetDir
  }

  async close({ keepProfile = false } = {}) {
    if (this.closed) return
    this.closed = true
    this.client.close()
    if (!this.exited) killProc(this.proc)
    if (!keepProfile && this.ownsTmpDir) {
      const dir = this.tmpDir
      const timer = setTimeout(() => {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 400 }) } catch { /* ignore */ }
      }, 2500)
      if (timer && typeof timer.unref === 'function') timer.unref()
    }
  }
}

/**
 * Engine 2: launch a short-lived headless Chromium using the saved persistent
 * profile, read the balance text at `selector` (or `anchorText`), and exit.
 */
export async function queryBrowserDomBalance({
  exe, profileDir, pageUrl, selector, anchorText = '', currency = 'USD', timeoutMs = 15000, signal,
}) {
  const started = Date.now()
  if (!exe) {
    return { status: 'error', error: '未找到 Chromium 浏览器', hint: '请安装 Edge 或 Chrome 后重试。', checkedAt: started, latencyMs: 0 }
  }
  if (!profileDir || !fs.existsSync(profileDir)) {
    return { status: 'unconfigured', error: '尚未保存控制台登录态', hint: '请点击「连接控制台」登录并选定余额。', checkedAt: started, latencyMs: 0 }
  }
  let safeUrl
  try { safeUrl = normalizeUrl(pageUrl) } catch (err) {
    return { status: 'error', error: err.message || '控制台网址无效', checkedAt: started, latencyMs: 0 }
  }
  if (!selector && !anchorText) {
    return { status: 'unconfigured', error: '未配置余额页面定位', hint: '请重新连接控制台并点选余额。', checkedAt: started, latencyMs: 0 }
  }
  if (typeof WebSocket === 'undefined') {
    return { status: 'error', error: '当前运行环境不支持网页余额读取', checkedAt: started, latencyMs: 0 }
  }

  let proc = null
  let client = null
  try {
    const port = await getFreePort()
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--remote-allow-origins=*',
      safeUrl,
    ]
    proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true, detached: false })
    client = new CdpClient(port)
    const connected = await client.connect(Math.min(12000, timeoutMs))
    if (!connected) {
      return { status: 'error', error: '无法连接无头浏览器', hint: '可稍后重试或重新连接控制台。', checkedAt: started, latencyMs: Date.now() - started }
    }
    const deadline = started + timeoutMs
    const readExpr = buildDomReadScript(selector, anchorText)
    while (Date.now() < deadline) {
      if (signal && signal.aborted) {
        return { status: 'error', error: '请求已取消', checkedAt: started, latencyMs: Date.now() - started }
      }
      try {
        const evalRes = await client.send('Runtime.evaluate', { expression: readExpr, returnByValue: true })
        const raw = evalRes && evalRes.result && typeof evalRes.result.value === 'string' ? evalRes.result.value : null
        if (raw) {
          const data = JSON.parse(raw)
          if (data.isLogin) {
            return {
              status: 'error',
              error: '控制台登录状态已过期',
              hint: '请重新点击「连接控制台」登录一次。',
              checkedAt: started,
              latencyMs: Date.now() - started,
            }
          }
          if (data.text) {
            const parsed = parseBalanceText(data.text)
            if (parsed) {
              return {
                status: 'ok',
                amount: toDecimalString(parsed.value),
                currency: parsed.currency || String(currency || 'USD').toUpperCase(),
                amountKind: 'balance',
                scope: 'account',
                note: '通过网页余额模式读取',
                breakdown: [],
                checkedAt: started,
                latencyMs: Date.now() - started,
              }
            }
          }
        }
      } catch { /* page still loading */ }
      await delay(400)
    }
    return {
      status: 'error',
      error: '请求超时',
      hint: '未在页面上读取到余额数字，可能页面已改版或登录已过期，请重新连接控制台点选余额。',
      checkedAt: started,
      latencyMs: Date.now() - started,
    }
  } catch {
    return {
      status: 'error',
      error: '网页余额读取失败',
      hint: '可稍后重试或重新连接控制台。',
      checkedAt: started,
      latencyMs: Date.now() - started,
    }
  } finally {
    try { if (client) client.close() } catch { /* ignore */ }
    if (proc) killProc(proc)
  }
}
