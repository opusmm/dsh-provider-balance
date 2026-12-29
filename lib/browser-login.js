/**
 * Interactive browser fallback for New-API login.
 *
 * Launches a Chromium-family browser (preferring the system default browser
 * when it is Chromium-based, then any installed Edge/Chrome/Brave/... — never
 * the user's own profile) with a temporary profile and a local CDP endpoint.
 * The user logs in / passes captcha or 2FA in that window; we poll the page and
 * harvest a validated access token + UID from its own storage or refresh flow.
 *
 * No npm dependencies: raw Chrome DevTools Protocol over Node's built-in
 * fetch + WebSocket.
 */

import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'

function existsFile(file) {
  try { return typeof file === 'string' && file.length > 0 && fs.statSync(file).isFile() } catch { return false }
}

function chromiumLike(exePath) {
  const base = path.basename(String(exePath || '')).toLowerCase()
  return /(chrome|msedge|msedgewebview2|brave|opera|vivaldi|chromium|thorium|arc|yandex)/.test(base)
}

/** Installed Chromium-family browsers on this OS, in preference order. */
export function installedChromiumCandidates() {
  const out = []
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    out.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(pf, 'Vivaldi', 'Application', 'vivaldi.exe'),
      path.join(local, 'Vivaldi', 'Application', 'vivaldi.exe'),
      path.join(local, 'Programs', 'Opera', 'opera.exe'),
      path.join(local, 'Chromium', 'Application', 'chrome.exe'),
    )
  } else if (process.platform === 'darwin') {
    out.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
      '/Applications/Arc.app/Contents/MacOS/Arc',
      '/Applications/Opera.app/Contents/MacOS/Opera',
    )
  } else {
    out.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
      '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
      '/usr/bin/brave-browser', '/usr/bin/vivaldi', '/usr/bin/opera',
    )
  }
  return out.filter(existsFile)
}

/** Detect the OS default browser executable for https; returns null when unknown. */
export function detectDefaultBrowser() {
  try {
    if (process.platform === 'win32') {
      let progId = ''
      for (const key of [
        'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
      ]) {
        const text = execFileSync('reg', ['query', key, '/v', 'ProgId'], { encoding: 'utf8', windowsHide: true, timeout: 4000 })
        const m = /ProgId\s+REG_(?:SZ|EXPAND_SZ)\s+(\S+)/i.exec(text)
        if (m) { progId = m[1].trim(); break }
      }
      if (!progId) return null
      let command = ''
      for (const root of ['HKCR', 'HKLM\\Software\\Classes']) {
        try {
          const text = execFileSync('reg', ['query', `${root}\\${progId}\\shell\\open\\command`, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 4000 })
          const m = /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im.exec(text)
          if (m) { command = m[1].trim(); break }
        } catch { /* try next root */ }
      }
      if (!command) return null
      let exe = command.startsWith('"') ? command.slice(1, command.indexOf('"', 1)) : (/^(.+?\.exe)/i.exec(command) || [command])[0]
      exe = exe.trim()
      return existsFile(exe) ? exe : null
    }
    if (process.platform === 'linux') {
      let desktop = ''
      try { desktop = execFileSync('xdg-settings', ['get', 'default-web-browser'], { encoding: 'utf8', timeout: 4000 }).trim() } catch { desktop = '' }
      if (!desktop) return null
      for (const dir of ['/usr/share/applications', '/usr/local/share/applications', path.join(os.homedir(), '.local/share/applications')]) {
        const file = path.join(dir, desktop)
        if (!existsFile(file)) continue
        const text = fs.readFileSync(file, 'utf8')
        const m = /^Exec\s*=\s*(.+)$/m.exec(text)
        if (!m) continue
        const exe = m[1].trim().replace(/^"|"$/g, '').split(/\s+/)[0]
        if (existsFile(exe)) return exe
      }
      return null
    }
    if (process.platform === 'darwin') {
      // LaunchServices default handler, resolved through a tiny JXA-free scan is
      // unreliable outside an app bundle; let the installed-candidate list cover macOS.
      return null
    }
  } catch { /* default unknown */ }
  return null
}

/**
 * Resolve the browser to launch:
 *   env PROVIDER_BALANCE_BROWSER → system default (if Chromium-based) → any installed Chromium.
 * @returns {{ path: string, source: string } | null}
 */
export function resolveBrowserExecutable() {
  const override = String(process.env.PROVIDER_BALANCE_BROWSER || '').trim()
  if (override && existsFile(override)) return { path: override, source: 'configured' }
  const def = detectDefaultBrowser()
  if (def && chromiumLike(def)) return { path: def, source: 'default' }
  const installed = installedChromiumCandidates()
  if (installed.length > 0) return { path: installed[0], source: 'installed' }
  if (def) return { path: def, source: 'default-unsupported' }
  return null
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Runs in the logged-in site page. Tries, in order:
 *   1. a token + numeric UID found in localStorage/sessionStorage (legacy New-API), validated via /api/user/self
 *   2. POST /api/user/auth/refresh (rc.22+ HttpOnly refresh cookie) → Bearer, then GET /api/user/token to mint a durable PAT
 * Returns a JSON string candidate or 'null'.
 */
export const PAGE_HARVEST_SCRIPT = `(async () => {
  try {
    async function selfOk(tok, uid) {
      try {
        const r = await fetch('/api/user/self', {
          headers: { Authorization: 'Bearer ' + tok, 'New-Api-User': String(uid), accept: 'application/json' },
          credentials: 'include',
        });
        if (!r.ok) return false;
        const j = await r.json();
        if (!j || j.success === false) return false;
        const d = j.data && typeof j.data === 'object' ? j.data : j;
        return Number.isFinite(Number(d.quota));
      } catch (e) { return false; }
    }
    function scanStore(store) {
      try {
        const keys = [];
        for (let i = 0; i < store.length && i < 400; i++) keys.push(store.key(i));
        for (const key of keys) {
          let raw = null;
          try { raw = store.getItem(key); } catch (e) { continue; }
          if (!raw || raw.length > 300000) continue;
          let parsed;
          try { parsed = JSON.parse(raw); } catch (e) { continue; }
          const stack = [parsed];
          let guard = 0;
          while (stack.length && guard++ < 300) {
            const cur = stack.pop();
            if (!cur || typeof cur !== 'object') continue;
            const tok = [cur.access_token, cur.accessToken, cur.token].find(function (v) { return typeof v === 'string' && v.trim().length >= 8; });
            const idRaw = cur.id !== undefined && cur.id !== null ? cur.id : cur.user_id;
            const uid = idRaw !== undefined && idRaw !== null && /^[0-9]{1,20}$/.test(String(idRaw).trim()) ? String(idRaw).trim() : null;
            if (tok && uid) return { token: tok.trim(), uid: uid };
            for (const k of Object.keys(cur)) {
              const v = cur[k];
              if (v && typeof v === 'object') stack.push(v);
            }
          }
        }
      } catch (e) {}
      return null;
    }
    for (const store of [window.localStorage, window.sessionStorage]) {
      const found = scanStore(store);
      if (found && await selfOk(found.token, found.uid)) {
        return JSON.stringify({ token: found.token, uid: found.uid, source: 'storage', durable: true });
      }
    }
    // rc.22+ AuthBundle: refresh cookie (HttpOnly) → short-lived Bearer → durable management token
    let access = null, uid = null;
    try {
      const rr = await fetch('/api/user/auth/refresh', { method: 'POST', credentials: 'include', headers: { accept: 'application/json' } });
      if (rr.ok) {
        const rj = await rr.json();
        const rb = rj && rj.data && typeof rj.data === 'object' ? rj.data : rj;
        access = rb && [rb.access_token, rb.token].find(function (v) { return typeof v === 'string' && v.trim().length >= 8; });
        const u = rb && (rb.user && rb.user.id !== undefined ? rb.user.id : (rb.id !== undefined ? rb.id : rb.user_id));
        uid = u !== undefined && u !== null && /^[0-9]{1,20}$/.test(String(u).trim()) ? String(u).trim() : null;
      }
    } catch (e) {}
    if (access && uid) {
      access = access.trim();
      let token = access, durable = false;
      try {
        const tr = await fetch('/api/user/token', {
          method: 'GET', credentials: 'include',
          headers: { Authorization: 'Bearer ' + access, 'New-Api-User': uid, accept: 'application/json' },
        });
        if (tr.ok) {
          const tj = await tr.json();
          if (tj && tj.success !== false) {
            const d = tj.data;
            const pat = typeof d === 'string' ? d : (d && [d.token, d.access_token, d.accessToken].find(function (v) { return typeof v === 'string' && v.trim().length >= 8; }));
            if (typeof pat === 'string' && pat.trim().length >= 8) { token = pat.trim(); durable = true; }
          }
        }
      } catch (e) {}
      if (await selfOk(token, uid)) return JSON.stringify({ token: token, uid: uid, source: durable ? 'pat' : 'refresh', durable: durable });
    }
    return JSON.stringify(null);
  } catch (e) { return JSON.stringify(null); }
})()`

export class BrowserLoginSession {
  constructor({ exe, port, tmpDir, proc, origin, timeoutMs }) {
    this.exe = exe
    this.port = port
    this.tmpDir = tmpDir
    this.proc = proc
    this.origin = origin
    this.timeoutMs = timeoutMs
    this.startedAt = Date.now()
    this.ws = null
    this.pending = new Map()
    this.nextId = 1
    this.connectPromise = null
    this.exited = false
    this.closed = false
    this.exitCode = null
    proc.on('exit', (code) => { this.exited = true; this.exitCode = code })
    proc.on('error', () => { this.exited = true })
  }

  /**
   * @param {{ exe: string, origin: string, timeoutMs?: number, headless?: boolean }} options
   */
  static async start({ exe, origin, timeoutMs = 5 * 60 * 1000, headless = false }) {
    if (typeof WebSocket === 'undefined') throw new Error('WebSocket unavailable')
    const port = await getFreePort()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pbx-login-'))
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
    args.push('--new-window', `${origin}/`)
    let proc
    try {
      proc = spawn(exe, args, { stdio: 'ignore', windowsHide: false, detached: false })
    } catch (err) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      throw new Error('browser spawn failed')
    }
    return new BrowserLoginSession({ exe, port, tmpDir, proc, origin, timeoutMs })
  }

  async ensureConnected() {
    if (this.ws) return true
    if (this.connectPromise) return this.connectPromise
    this.connectPromise = (async () => {
      const deadline = Date.now() + 15000
      let wsUrl = null
      while (Date.now() < deadline) {
        if (this.exited || this.closed) return false
        try {
          const res = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(1500) })
          if (res.ok) {
            const list = await res.json()
            if (Array.isArray(list)) {
              const page = list.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && /^https?:/i.test(t.url || ''))
                || list.find((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
              if (page) { wsUrl = page.webSocketDebuggerUrl; break }
            }
          }
        } catch { /* browser not ready yet */ }
        await delay(300)
      }
      if (!wsUrl) return false
      const ws = new WebSocket(wsUrl)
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
        }
      })
      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null
        for (const entry of this.pending.values()) entry.reject(new Error('ws closed'))
        this.pending.clear()
      })
      this.ws = ws
      return true
    })().catch(() => false).finally(() => { this.connectPromise = null })
    return this.connectPromise
  }

  cdp(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.ws) { reject(new Error('not connected')); return }
      const id = this.nextId++
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('cdp timeout'))
      }, 10000)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (err) => { clearTimeout(timer); reject(err) },
      })
      try { this.ws.send(JSON.stringify({ id, method, params: params || {} })) } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  /**
   * Poll the page once.
   * @returns {Promise<{ status: 'pending'|'candidate'|'cancelled'|'timeout'|'failed', candidate?: { token: string, uid: string, source: string, durable: boolean }, message?: string }>}
   */
  async poll() {
    if (this.closed) return { status: 'cancelled', message: '登录会话已取消' }
    if (Date.now() - this.startedAt > this.timeoutMs) {
      await this.close()
      return { status: 'timeout', message: '登录等待超时，请重试' }
    }
    if (this.exited) {
      return { status: 'cancelled', message: '浏览器窗口已关闭，登录已取消' }
    }
    const connected = await this.ensureConnected()
    if (!connected) {
      if (this.exited) return { status: 'cancelled', message: '浏览器窗口已关闭，登录已取消' }
      return { status: 'pending' }
    }
    let result
    try {
      result = await this.cdp('Runtime.evaluate', { expression: PAGE_HARVEST_SCRIPT, awaitPromise: true, returnByValue: true })
    } catch {
      return { status: 'pending' }
    }
    const raw = result && result.result && typeof result.result.value === 'string' ? result.result.value : null
    if (!raw || raw === 'null' || raw === 'undefined') return { status: 'pending' }
    let candidate
    try { candidate = JSON.parse(raw) } catch { return { status: 'pending' } }
    if (!candidate || typeof candidate.token !== 'string' || candidate.token.length < 8) return { status: 'pending' }
    const uid = String(candidate.uid || '').trim()
    if (!/^\d{1,20}$/.test(uid)) return { status: 'pending' }
    return {
      status: 'candidate',
      candidate: {
        token: candidate.token,
        uid,
        source: typeof candidate.source === 'string' ? candidate.source : 'page',
        durable: candidate.durable !== false,
      },
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try { if (this.ws) { try { this.ws.close() } catch { /* ignore */ } this.ws = null } } catch { /* ignore */ }
    try {
      const pid = this.proc && this.proc.pid
      if (pid && !this.exited) {
        if (process.platform === 'win32') {
          try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch { /* ignore */ }
        } else {
          try { this.proc.kill('SIGTERM') } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    const dir = this.tmpDir
    const timer = setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 400 }) } catch { /* ignore */ } }, 2500)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }
}
