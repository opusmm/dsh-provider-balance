/**
 * dsh-provider-balance — Client half.
 *
 * Two surfaces, both fed by the Host's /provider-balance/rpc route:
 *   1. Settings → 模型余额 : a card per configured provider route, with the
 *      current default provider pinned on top.
 *   2. A small ambient chip under the composer showing the current provider's
 *      balance. Disable with config.dockChip: false.
 */
window.__ModuleLoader__.load({
  id: 'dsh-provider-balance',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useCallback, useRef } = React
    const h = React.createElement

    const NS = 'providerBalance'

    const zh = {
      nav: '模型余额',
      title: '模型余额',
      subtitle: '自动发现「设置 → 模型」中已配置的提供商，并查询各自的账户余额。API Key 只在 Host 端使用，不会出现在页面上。',
      refresh: '刷新',
      refreshing: '查询中…',
      retry: '重试',
      updatedAt: '更新于 {time}',
      loading: '正在查询各提供商余额…',
      currentBadge: '当前',
      manual: '手动配置',
      currentTitle: '当前默认模型',
      noCurrent: '未读取到当前默认模型。',
      currentUnmanaged: '当前提供商的余额不在自动查询列表中。若为 DeepSeek 官方登录账号，请到「设置 → 账户」查看充值余额与赠金余额。',
      allProviders: '全部提供商（{n}）',
      noProviders: '没有发现已配置的模型提供商。请先在「设置 → 模型」中添加并填写密钥。',
      status_ok: '可用余额',
      status_unconfigured: '未配置密钥',
      status_unsupported: '不支持自动查询',
      status_error: '查询失败',
      keySource: '密钥来源',
      keyMissing: '未找到值',
      modelsCount: '{n} 个模型',
      checkedAt: '查询于',
      cached: '缓存',
      copyConfig: '复制配置片段',
      copied: '已复制 ✓',
      copyFailed: '复制失败，请手动复制 README 示例',
      configKey: '配置位置',
      officialNote: 'DeepSeek 官方登录账号（非 API Key）的充值余额与赠金余额仍显示在「设置 → 账户」中。',
      footerNote: '每 {sec} 秒自动刷新，切换回窗口时也会刷新。各提供商的余额接口与返回格式由其自身决定；若无法识别，可按提示复制配置片段到插件配置的 providers 下自定义。',
      errorBanner: '无法连接余额服务：{msg}',
      chipBalance: '余额',
      chipUnconfigured: '未配置密钥',
      chipUnsupported: '未适配',
      chipError: '查询失败',
      newApiOpen: '用 New-API 访问令牌查询',
      newApiCancel: '收起',
      newApiTitle: '连接 New-API / One-API 站点账号',
      newApiDesc: '这类中转站的余额在站点账号里，需要用站点个人设置中的「系统访问令牌」和数字 UID。令牌只保存到 DSH 凭据存储，不会写进配置、日志或页面。',
      newApiToken: '系统访问令牌',
      newApiTokenPlaceholder: '粘贴站点生成的访问令牌',
      newApiUid: '账号 UID',
      newApiUidPlaceholder: '个人设置里的数字 UID',
      newApiSave: '保存并查询余额',
      newApiSaving: '保存中…',
      newApiSaved: '已保存，正在重新查询余额…',
      newApiMissing: '请同时填写访问令牌和数字 UID',
      newApiFailed: '保存失败：{msg}',
      newApiNote: '默认按 quotaPerUnit=500000、币种 USD 换算，可在 README 用 YAML 覆盖。',
      chipClickHint: '点击查看或配置余额',
      dialogTitle: '配置余额查询',
      dialogSub: '当前提供商：{name}',
      dialogDone: '完成',
      dialogClose: '关闭',
      dialogNoProvider: '当前提供商不在可查询列表中，请到「设置 → 模型余额」查看。',
      dialogRefresh: '刷新',
      dialogChecking: '正在重新查询余额…',
      scopeUsed: '累计已用（密钥为无限额度，站点未返回账户余额）',
      scopeToken: '密钥剩余额度（令牌级，非账户钱包）',
      scopeAccount: '账户余额（账户钱包）',
      scopeAvailable: '可用余额',
      chipUsed: '已用',
      autoLoginTitle: '账号密码登录（推荐）',
      autoLoginDesc: '填站点网址、账号和密码。无验证的站点会直接登录并抓取令牌；遇到验证码、两步验证或第三方登录时，会自动弹出一个临时浏览器窗口让你手动完成，成功后自动抓取令牌、关闭窗口并刷新余额。密码只用于本次登录，不会保存。',
      fieldSiteURL: '站点网址',
      fieldUsername: '账号',
      fieldUsernamePlaceholder: '站点登录账号（用户名或邮箱）',
      fieldPassword: '密码',
      fieldPasswordPlaceholder: '站点登录密码（不会保存）',
      loginButton: '登录并获取余额',
      loginWorking: '正在登录…',
      loginWaiting: '等待浏览器登录…',
      loginCancel: '取消登录',
      loginBrowserHint: '已打开临时浏览器窗口：请在该窗口里完成登录、验证码或两步验证。完成后插件会自动抓取令牌、关闭窗口并刷新余额。',
      loginMissing: '请填写站点网址、账号和密码',
      loginBadUrl: '站点网址格式不正确（需以 https:// 开头）',
      loginFailed: '登录失败：{msg}',
      loginSuccess: '登录成功，正在刷新余额…',
      loginBrowserFailed: '浏览器登录未完成：{msg}',
      loginCancelled: '已取消浏览器登录',
      switchToManual: '改用系统访问令牌 + UID 手动填写',
      switchToAuto: '改用站点账号密码自动登录',
      browserOpening: '正在打开临时浏览器窗口…',
      browserStarted: '浏览器窗口已打开，请在其中完成登录…',
      staleNote: '当前显示的是上次成功查询的余额；{error}，将在 {time} 左右自动重试。',
      customTitle: '自定义余额接口',
      customDesc: '这个站点不是 New-API 协议，或自动探测没有命中。填它的余额接口地址、余额字段和凭据就能查：打开控制台（F12 → Network）找到显示余额的请求，把地址和返回 JSON 里的字段路径抄过来。',
      customUrl: '余额接口地址',
      customUrlPlaceholder: 'https://console.example.com/api/v1/user 或 {consoleURL}/api/v1/me',
      customConsoleURL: '控制台地址（可选）',
      customConsoleURLPlaceholder: 'https://console.example.com；不填则用 API 地址',
      customMethod: '请求方法',
      customAmount: '余额字段',
      customAmountPlaceholder: '例如 data.balance 或 balance_infos[0].total_balance',
      customCurrency: '币种',
      customCurrencyPath: '币种字段（可选）',
      customCurrencyPathPlaceholder: '例如 data.currency，留空用左侧币种',
      customResponsePath: '响应根路径（可选）',
      customResponsePathPlaceholder: '例如 data，用于把最外层包一层',
      customAuthType: '认证方式',
      customAuthBearer: 'Bearer（默认，用推理 Key 或下方令牌）',
      customAuthHeader: '自定义请求头',
      customAuthQuery: '查询参数',
      customAuthCookie: 'Cookie',
      customAuthNone: '不需要认证',
      customAuthName: '请求头 / 参数 / Cookie 名称',
      customAuthNamePlaceholder: '例如 X-API-Key',
      customAuthToken: '令牌（可选，存进凭据存储）',
      customAuthTokenPlaceholder: '留空则用该提供商自己的 API Key',
      customBody: '请求体（仅 POST/PUT/PATCH，可选）',
      customBodyPlaceholder: 'JSON 字符串，例如 {"uid":1}',
      customSave: '保存并查询余额',
      customSaving: '保存中…',
      customSaved: '已保存，正在重新查询余额…',
      customFailed: '保存失败：{msg}',
      customNeedUrl: '请填写余额接口地址',
      customNeedAmount: '请填写余额字段表达式（如 data.balance）',
      customNeedAuthName: '请填写请求头 / 参数 / Cookie 名称',
      switchToCustom: '改用自定义余额接口',
      switchToLogin: '改用 New-API 账号登录',
      configureBalance: '配置查询方式',
      configBalance: '配置查询方式',
      consoleLabel: '控制台',
      apiLabel: 'API',
      customHint: '不知道填什么？在浏览器里打开该站点控制台，显示余额时 Network 面板里会有一条返回余额数字的请求。',
      probeChecking: '正在识别站点协议…',
      probeNewApi: '已识别：New-API 系（{name}{version}），可用账号密码登录或系统访问令牌。',
      probeOther: '未识别到 New-API 接口，已自动切换到自定义余额接口。若控制台与 API 不同域名，请把控制台地址改成控制台域名。',
      probeUnknown: '站点暂时无法访问，无法判断协议；可以先按 New-API 方式登录，或改用自定义接口。',
      importLabel: '粘贴浏览器里的请求（自动识别余额字段）',
      importPlaceholder: '在控制台按 F12 → Network，找到返回余额的那条请求，右键 → Copy → Copy as cURL，粘贴到这里',
      importButton: '解析并自动填充',
      importing: '正在重放请求…',
      importNeedRaw: '请先粘贴一条请求',
      importFilled: '已自动填入余额字段 {field}（当前值 {value}），确认后保存即可。',
      importFailed: '解析失败：{msg}',
      importToken: '已保存令牌',
      importExpectedLabel: '当前页面看到的余额（可选，填写后自动精准匹配字段与换算）',
      importExpectedPlaceholder: '例如 12.35 或 ¥12.35',
      importSummary: '已识别余额 {amount}（字段 {field}）',
      importQuickSave: '确认并保存',
      captureTitle: '连接控制台（通用，支持任意非 New-API 站点）',
      captureDesc: '打开浏览器登录控制台，点击右上角「选定余额」点一下余额数字，或直接输入你看到的余额。系统会自动验证纯接口直连，失败时自动切换为网页余额模式。',
      captureOpen: '打开控制台获取余额',
      captureOpening: '正在打开浏览器…',
      captureWaiting: '已捕获 {n} 条接口请求 · 请在浏览器中登录并点选余额',
      captureExpectedLabel: '或直接输入当前看到的余额',
      captureExpectedPlaceholder: '例如 12.35 或 ¥12.35',
      captureResolve: '自动识别并验证',
      captureResolving: '正在识别并验证…',
      captureVerifiedHttp: '已验证实时余额：{amount}（纯接口直连，零浏览器开销）',
      captureVerifiedDom: '已锁定网页余额：{amount}（网页余额模式，自动定期读取）',
      captureAmbiguous: '检测到多个可能匹配的接口字段，请选择正确的一项：',
      captureUseDom: '改用网页余额模式',
      captureCommit: '确认保存',
      captureCommitting: '保存中…',
      captureSaved: '已保存，正在刷新余额…',
      captureCancel: '取消',
      captureCancelled: '已取消控制台捕获',
      captureSectionPaste: '粘贴浏览器请求（cURL / fetch / PowerShell）',
      captureSectionAdvanced: '高级手动配置（自定义接口 / 表达式 / 认证）',
      customTokenSavedHint: '已保存凭据（留空保持不变）',
      customTest: '测试接口',
      customTesting: '测试中…',
      customTestOk: '实测余额：{amount}（{ms} ms）',
      customTestFailed: '测试未通过：{msg}',
      customReset: '恢复自动探测',
      customResetting: '重置中…',
      customResetDone: '已恢复自动探测，正在重新查询…',
      customClearProfile: '清除登录态',
      customClearProfileDone: '已清除保存的浏览器登录态',
      customCookieStarHint: 'Cookie（多段 Cookie 请填 *）',
    }

    const en = {
      nav: 'Model balances',
      title: 'Model balances',
      subtitle: 'Discovers the providers configured under Settings → Models and reads each one\'s account balance. API keys are used on the Host only and never reach the page.',
      refresh: 'Refresh',
      refreshing: 'Checking…',
      retry: 'Retry',
      updatedAt: 'Updated {time}',
      loading: 'Checking provider balances…',
      currentBadge: 'Current',
      manual: 'manual',
      currentTitle: 'Current default model',
      noCurrent: 'No current default model was found.',
      currentUnmanaged: 'The current provider is not in the auto-query list. For a signed-in DeepSeek account, see Settings → Account for topped-up and granted balances.',
      allProviders: 'All providers ({n})',
      noProviders: 'No configured model providers were found. Add one under Settings → Models first.',
      status_ok: 'Available balance',
      status_unconfigured: 'API key missing',
      status_unsupported: 'No automatic query',
      status_error: 'Query failed',
      keySource: 'Key source',
      keyMissing: 'value not found',
      modelsCount: '{n} models',
      checkedAt: 'Checked',
      cached: 'cached',
      copyConfig: 'Copy config snippet',
      copied: 'Copied ✓',
      copyFailed: 'Copy failed — copy the README example manually',
      configKey: 'Config key',
      officialNote: 'The topped-up and granted balances of a signed-in DeepSeek account (not an API key) still live in Settings → Account.',
      footerNote: 'Refreshes every {sec}s and when the window regains focus. Each provider decides its own balance endpoint and response format; when it is not recognized, copy the config snippet into the plugin\'s providers map.',
      errorBanner: 'Cannot reach the balance service: {msg}',
      chipBalance: 'Balance',
      chipUnconfigured: 'API key missing',
      chipUnsupported: 'unmapped',
      chipError: 'query failed',
      newApiOpen: 'Connect with a New-API access token',
      newApiCancel: 'Close',
      newApiTitle: 'Connect a New-API / One-API account',
      newApiDesc: 'These gateways hold the wallet on the site account, so the system access token and numeric UID from the site\'s personal settings are required. The token is stored in DSH\'s credential store only — never in config, logs or the page.',
      newApiToken: 'System access token',
      newApiTokenPlaceholder: 'Paste the token generated on the site',
      newApiUid: 'Account UID',
      newApiUidPlaceholder: 'Numeric UID from personal settings',
      newApiSave: 'Save and check balance',
      newApiSaving: 'Saving…',
      newApiSaved: 'Saved. Re-reading the balance…',
      newApiMissing: 'Enter both the access token and the numeric UID',
      newApiFailed: 'Save failed: {msg}',
      newApiNote: 'Converts with quotaPerUnit=500000 and USD by default; override in YAML as shown in the README.',
      chipClickHint: 'Click to view or configure the balance',
      dialogTitle: 'Configure balance lookup',
      dialogSub: 'Current provider: {name}',
      dialogDone: 'Done',
      dialogClose: 'Close',
      dialogNoProvider: 'The current provider is not in the query list. See Settings → Model balances.',
      dialogRefresh: 'Refresh',
      dialogChecking: 'Re-reading the balance…',
      scopeUsed: 'Used so far (unlimited key; the site returned no account balance)',
      scopeToken: 'Remaining key quota (token level, not the account wallet)',
      scopeAccount: 'Account balance (wallet)',
      scopeAvailable: 'Available balance',
      chipUsed: 'Used',
      autoLoginTitle: 'Sign in with site account (recommended)',
      autoLoginDesc: 'Enter the site URL, username and password. Sites without a challenge are signed in directly; when a captcha, 2FA or third-party login is required, a temporary browser window opens for you to finish manually, then the token is captured automatically and the window closes. The password is used for this login only and is never stored.',
      fieldSiteURL: 'Site URL',
      fieldUsername: 'Username',
      fieldUsernamePlaceholder: 'Site login name (username or email)',
      fieldPassword: 'Password',
      fieldPasswordPlaceholder: 'Site login password (not stored)',
      loginButton: 'Sign in and get balance',
      loginWorking: 'Signing in…',
      loginWaiting: 'Waiting for browser login…',
      loginCancel: 'Cancel login',
      loginBrowserHint: 'A temporary browser window is open: finish the login, captcha or 2FA there. The plugin captures the token, closes the window and refreshes the balance automatically.',
      loginMissing: 'Enter the site URL, username and password',
      loginBadUrl: 'Invalid site URL (must start with https://)',
      loginFailed: 'Sign-in failed: {msg}',
      loginSuccess: 'Signed in. Refreshing the balance…',
      loginBrowserFailed: 'Browser login not completed: {msg}',
      loginCancelled: 'Browser login cancelled',
      switchToManual: 'Enter a system access token + UID manually',
      switchToAuto: 'Sign in with the site account instead',
      browserOpening: 'Opening the temporary browser window…',
      browserStarted: 'Browser window opened — finish signing in there…',
      staleNote: 'Showing the last successful balance; {error}. Retrying around {time}.',
      customTitle: 'Custom balance endpoint',
      customDesc: 'This site does not speak the New-API protocol, or auto-detection missed it. Enter its balance endpoint, field path and credential: open the console (F12 → Network), find the request that returns the balance number, and copy its URL and the JSON field path.',
      customUrl: 'Balance endpoint',
      customUrlPlaceholder: 'https://console.example.com/api/v1/user or {consoleURL}/api/v1/me',
      customConsoleURL: 'Console URL (optional)',
      customConsoleURLPlaceholder: 'https://console.example.com; falls back to the API URL',
      customMethod: 'Method',
      customAmount: 'Balance field',
      customAmountPlaceholder: 'e.g. data.balance or balance_infos[0].total_balance',
      customCurrency: 'Currency',
      customCurrencyPath: 'Currency field (optional)',
      customCurrencyPathPlaceholder: 'e.g. data.currency; falls back to the currency on the left',
      customResponsePath: 'Response root path (optional)',
      customResponsePathPlaceholder: 'e.g. data, to unwrap one wrapper layer',
      customAuthType: 'Authentication',
      customAuthBearer: 'Bearer (default — inference key or token below)',
      customAuthHeader: 'Custom header',
      customAuthQuery: 'Query parameter',
      customAuthCookie: 'Cookie',
      customAuthNone: 'No authentication',
      customAuthName: 'Header / parameter / cookie name',
      customAuthNamePlaceholder: 'e.g. X-API-Key',
      customAuthToken: 'Token (optional, stored in the credential store)',
      customAuthTokenPlaceholder: 'Leave empty to reuse the provider\'s own API key',
      customBody: 'Request body (POST/PUT/PATCH only, optional)',
      customBodyPlaceholder: 'JSON string, e.g. {"uid":1}',
      customSave: 'Save and check balance',
      customSaving: 'Saving…',
      customSaved: 'Saved. Re-reading the balance…',
      customFailed: 'Save failed: {msg}',
      customNeedUrl: 'Enter the balance endpoint URL',
      customNeedAmount: 'Enter a balance field expression (e.g. data.balance)',
      customNeedAuthName: 'Enter the header / parameter / cookie name',
      switchToCustom: 'Use a custom balance endpoint',
      switchToLogin: 'Use New-API account sign-in',
      configureBalance: 'Configure lookup',
      configBalance: 'Configure lookup',
      consoleLabel: 'Console',
      apiLabel: 'API',
      customHint: 'Not sure what to enter? Open the site console, watch the Network panel while the balance is displayed, and copy the request that returns the balance number.',
      probeChecking: 'Identifying the site protocol…',
      probeNewApi: 'Recognized: New-API family ({name}{version}) — account sign-in or a system access token will work.',
      probeOther: 'No New-API endpoints found; switched to the custom balance endpoint. If the console lives on a different domain, set the console URL to that domain.',
      probeUnknown: 'The site is unreachable, so the protocol is unknown; sign in as New-API or switch to a custom endpoint.',
      importLabel: 'Paste a browser request (balance field detected automatically)',
      importPlaceholder: 'In the console press F12 → Network, find the request that returns the balance, right-click → Copy → Copy as cURL, then paste it here',
      importButton: 'Parse and fill in',
      importing: 'Replaying the request…',
      importNeedRaw: 'Paste a request first',
      importFilled: 'Filled the balance field {field} (current value {value}). Save to apply.',
      importFailed: 'Could not parse: {msg}',
      importToken: 'Token saved',
      importExpectedLabel: 'Visible balance on page (optional, improves matching & scaling)',
      importExpectedPlaceholder: 'e.g. 12.35 or $12.35',
      importSummary: 'Detected balance {amount} (field {field})',
      importQuickSave: 'Save config',
      captureTitle: 'Connect console (works for any non-New-API site)',
      captureDesc: 'Sign in inside the browser window and click "选定余额" on the balance number, or type the visible balance below. DSH verifies a direct HTTP API first and automatically falls back to DOM reading when needed.',
      captureOpen: 'Open console & capture balance',
      captureOpening: 'Opening browser…',
      captureWaiting: 'Captured {n} API requests · sign in and pick the balance in the browser',
      captureExpectedLabel: 'Or type the visible balance',
      captureExpectedPlaceholder: 'e.g. 12.35 or $12.35',
      captureResolve: 'Match & verify',
      captureResolving: 'Matching & verifying…',
      captureVerifiedHttp: 'Verified live balance: {amount} (direct HTTP, zero browser overhead)',
      captureVerifiedDom: 'Locked web balance: {amount} (DOM reader fallback)',
      captureAmbiguous: 'Multiple matching fields found — pick the right one:',
      captureUseDom: 'Use web balance mode instead',
      captureCommit: 'Confirm & save',
      captureCommitting: 'Saving…',
      captureSaved: 'Saved. Refreshing balance…',
      captureCancel: 'Cancel',
      captureCancelled: 'Console capture cancelled',
      captureSectionPaste: 'Paste browser request (cURL / fetch / PowerShell)',
      captureSectionAdvanced: 'Advanced manual config (endpoint / expression / auth)',
      customTokenSavedHint: 'Credential saved (leave blank to keep)',
      customTest: 'Test endpoint',
      customTesting: 'Testing…',
      customTestOk: 'Live balance: {amount} ({ms} ms)',
      customTestFailed: 'Test failed: {msg}',
      customReset: 'Reset to auto-detect',
      customResetting: 'Resetting…',
      customResetDone: 'Reset to auto-detect. Re-checking…',
      customClearProfile: 'Clear login session',
      customClearProfileDone: 'Cleared saved browser profile',
      customCookieStarHint: 'Cookie (use * for multi-cookie header)',
    }

    const CSS = [
      '.pbx-page{--pbx-accent:#3f72f6;--pbx-accent-hover:#3462dd;display:flex;flex-direction:column;gap:14px;width:100%;max-width:760px;padding-bottom:24px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}',
      '.pbx-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}',
      '.pbx-title{margin:0 0 4px;font-size:18px;font-weight:600;letter-spacing:.01em}',
      '.pbx-sub{margin:0;color:var(--dsw-alias-label-secondary);font-size:12.5px;max-width:530px}',
      '.pbx-head-actions{display:flex;align-items:center;gap:10px;flex-shrink:0}',
      '.pbx-updated{color:var(--dsw-alias-label-secondary);font-size:12px;white-space:nowrap}',
      '.pbx-btn{font:inherit;font-size:12.5px;height:32px;padding:0 14px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.pbx-btn:hover:not(:disabled){border-color:var(--pbx-accent)}',
      '.pbx-btn:disabled{opacity:.55;cursor:default}',
      '.pbx-btn-primary{border-color:transparent;background:var(--pbx-accent);color:#fff}',
      '.pbx-btn-primary:hover:not(:disabled){background:var(--pbx-accent-hover);border-color:transparent}',
      '.pbx-btn-mini{height:26px;padding:0 10px;font-size:12px}',
      '.pbx-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px}',
      '.pbx-card.is-current{border-color:var(--pbx-accent);box-shadow:0 0 0 1px var(--pbx-accent) inset}',
      '.pbx-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.pbx-name-wrap{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
      '.pbx-name{font-size:14px;font-weight:600}',
      '.pbx-id{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.pbx-badge{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);white-space:nowrap}',
      '.pbx-badge-current{border-color:transparent;background:var(--pbx-accent);color:#fff}',
      '.pbx-amount{font-size:22px;font-weight:650;letter-spacing:-.01em;font-variant-numeric:tabular-nums}',
      '.pbx-status{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.pbx-status[data-status="ok"]{color:var(--dsw-alias-state-success-primary)}',
      '.pbx-status[data-status="error"]{color:var(--dsw-alias-state-error-primary)}',
      '.pbx-status[data-status="unsupported"],.pbx-status[data-status="unconfigured"]{color:var(--dsw-alias-state-warn-primary)}',
      '.pbx-dot{width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block;flex-shrink:0}',
      '.pbx-breakdown{display:flex;gap:6px 18px;flex-wrap:wrap;font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
      '.pbx-breakdown b{color:var(--dsw-alias-label-primary);font-weight:550;margin-left:4px;font-variant-numeric:tabular-nums}',
      '.pbx-meta{display:flex;gap:4px 14px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.pbx-meta code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px}',
      '.pbx-note{font-size:12px;color:var(--dsw-alias-label-secondary);margin:0}',
      '.pbx-hint{font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:8px 10px;margin:0;white-space:pre-wrap;word-break:break-word}',
      '.pbx-card-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.pbx-error-banner{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary);border-radius:10px;padding:10px 12px;font-size:12.5px;display:flex;align-items:center;justify-content:space-between;gap:10px}',
      '.pbx-empty{color:var(--dsw-alias-label-secondary);font-size:12.5px;padding:8px 0;margin:0}',
      '.pbx-skeleton{color:var(--dsw-alias-label-secondary);font-size:12.5px;display:flex;align-items:center;gap:8px;padding:10px 0}',
      '.pbx-spinner{width:12px;height:12px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--pbx-accent);animation:pbx-spin .8s linear infinite;display:inline-block}',
      '@keyframes pbx-spin{to{transform:rotate(360deg)}}',
      '.pbx-section-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-secondary);margin:4px 0 0;letter-spacing:.02em}',
      '.pbx-napi{display:flex;flex-direction:column;gap:8px;border-top:1px dashed var(--dsw-alias-border-l1);padding-top:10px}',
      '.pbx-napi-form{display:flex;flex-direction:column;gap:10px}',
      '.pbx-row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}',
      '.pbx-textarea{height:84px;padding:8px 10px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.5}',
      '.pbx-chips{display:flex;flex-wrap:wrap;gap:6px}',
      '.pbx-chip{font:inherit;font-size:11px;padding:3px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pbx-chip:hover{border-color:var(--pbx-accent)}',
      '.pbx-chip.is-on{border-color:var(--pbx-accent);color:var(--pbx-accent)}',
      '.pbx-field{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pbx-input{font:inherit;font-size:13px;height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);outline:none;box-sizing:border-box}',
      '.pbx-input:focus{border-color:var(--pbx-accent)}',
      '.pbx-form-error{margin:0;font-size:12px;color:var(--dsw-alias-state-error-primary)}',
      '.pbx-form-ok{margin:0;font-size:12px;color:var(--dsw-alias-state-success-primary)}',
      '.pbx-empty{color:var(--dsw-alias-label-secondary);font-size:12.5px;padding:8px 0;margin:0}',
      '.pbx-linkbtn{font:inherit;font-size:12px;font-weight:500;background:transparent;border:none;padding:0;margin-right:10px;color:var(--dsw-alias-label-primary,#fff);cursor:pointer;text-align:left;text-decoration:underline;text-underline-offset:2px}',
      '.pbx-linkbtn:hover{opacity:.8}',
      '.pbx-btn-danger{border-color:transparent;background:#e5484d;color:#fff}',
      '.pbx-btn-danger:hover:not(:disabled){background:#c93a3f;border-color:transparent}',
      '.pbx-scope{font-size:12px;color:var(--dsw-alias-label-secondary);margin-top:-4px}',
      '.pbx-linkbtn:hover{opacity:.85}',
      '.pbx-capture{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.pbx-capture-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.pbx-verify{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-state-success-primary);background:var(--dsw-alias-bg-layer-2)}',
      '.pbx-fold{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 10px;background:var(--dsw-alias-bg-layer-1)}',
      '.pbx-fold-summary{font-size:12px;font-weight:500;cursor:pointer;color:var(--dsw-alias-label-secondary);user-select:none;padding:2px 0}',
      '.pbx-fold-body{display:flex;flex-direction:column;gap:8px;padding-top:8px}',
    ].join('\n')

    const DOCK_CSS = [
      '.pbx-dock{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:11.5px;color:var(--dsw-alias-label-secondary);padding:2px 6px;border:none;border-radius:6px;background:transparent;cursor:pointer;user-select:none;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.pbx-dock:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.pbx-dock-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);display:inline-block;flex-shrink:0}',
      '.pbx-dock-dot[data-status="ok"]{background:var(--dsw-alias-state-success-primary)}',
      '.pbx-dock-dot[data-status="error"]{background:var(--dsw-alias-state-error-primary)}',
      '.pbx-dock-dot[data-status="unsupported"],.pbx-dock-dot[data-status="unconfigured"]{background:var(--dsw-alias-state-warn-primary)}',
      '.pbx-dock-dot[data-status="stale"]{background:var(--dsw-alias-state-warn-primary)}',
    ].join('\n')

    const MODAL_CSS = [
      '.pbx-modal-backdrop{--pbx-accent:#3f72f6;--pbx-accent-hover:#3462dd;position:fixed;inset:0;z-index:1300;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.45);box-sizing:border-box;pointer-events:auto}',
      '.pbx-modal{width:min(440px,100%);max-height:85vh;overflow:auto;box-sizing:border-box;display:flex;flex-direction:column;gap:12px;padding:18px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);box-shadow:0 18px 50px rgba(0,0,0,.35);font-size:13px;line-height:1.5}',
      '.pbx-modal .pbx-amount{font-size:26px}',
      '.pbx-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.pbx-modal-title{margin:0;font-size:16px;font-weight:600}',
      '.pbx-modal-sub{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.pbx-modal-close{font:inherit;font-size:18px;line-height:1;width:28px;height:28px;border-radius:8px;border:none;background:transparent;color:var(--dsw-alias-label-primary,#fff);cursor:pointer;flex-shrink:0}',
      '.pbx-modal-close:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary,#fff)}',
      '.pbx-modal-body{display:flex;flex-direction:column;gap:10px}',
      '.pbx-modal-form{display:flex;flex-direction:column;gap:10px}',
    ].join('\n')

    function fmt(t, key, vars) {
      let s = String(t(key))
      if (vars) for (const [k, v] of Object.entries(vars)) s = s.split('{' + k + '}').join(String(v))
      return s
    }

    async function rpc(method, payload) {
      let res
      try {
        res = await fetch('/provider-balance/rpc', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method, payload: payload || {} }),
        })
      } catch (err) {
        throw new Error('network')
      }
      if (!res.ok) throw new Error('HTTP ' + res.status)
      let data
      try { data = await res.json() } catch (err) { throw new Error('invalid response') }
      if (!data || data.ok !== true) {
        throw new Error(data && data.error && data.error.message ? data.error.message : 'request failed')
      }
      return data.value
    }

    function formatMoney(amount, currency) {
      const n = Number(amount)
      const cur = String(currency || '').trim().toUpperCase()
      if (!Number.isFinite(n)) return String(amount == null ? '—' : amount)
      const digits = n !== 0 && Math.abs(n) < 1 ? 4 : 2
      try {
        return new Intl.NumberFormat(undefined, {
          style: 'currency', currency: /^[A-Z]{3}$/.test(cur) ? cur : 'USD',
          minimumFractionDigits: digits, maximumFractionDigits: digits,
        }).format(n)
      } catch (err) {
        return (cur ? cur + ' ' : '') + n.toFixed(digits)
      }
    }

    function formatTime(ts) {
      try { return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }
      catch (err) { return '' }
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch (err) { /* fall through */ }
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.top = '-1000px'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        return ok
      } catch (err) { return false }
    }

    // ── Tiny cross-surface store: the composer chip opens, `shell.overlay` renders. ──
    let balanceDialogState = { open: false, providerId: null, model: '', snapshot: null, forceConfig: false, forceCustom: false }
    const balanceDialogListeners = new Set()
    function setBalanceDialog(patch) {
      balanceDialogState = Object.assign({}, balanceDialogState, patch)
      for (const listener of Array.from(balanceDialogListeners)) {
        try { listener(balanceDialogState) } catch (err) { /* keep other listeners alive */ }
      }
    }
    function openBalanceDialog(snapshot, providerId, model, opts) {
      const o = opts && typeof opts === 'object' ? opts : {}
      setBalanceDialog({ open: true, providerId, model: model || '', snapshot: snapshot || null, forceConfig: Boolean(o.forceConfig), forceCustom: Boolean(o.forceCustom) })
    }
    function closeBalanceDialog() {
      setBalanceDialog({ open: false })
    }
    function useBalanceDialog() {
      const [state, setState] = useState(balanceDialogState)
      useEffect(() => {
        const listener = (value) => setState(value)
        balanceDialogListeners.add(listener)
        setState(balanceDialogState)
        return () => { balanceDialogListeners.delete(listener) }
      }, [])
      return state
    }
    const balanceRefreshBus = {
      listeners: new Set(),
      emit() { for (const listener of Array.from(this.listeners)) { try { listener() } catch (err) { /* ignore */ } } },
    }

    function buildSnippet(p) {
      const lines = ['providers:', '  ' + p.id + ':']
      if (p.preset === 'custom') {
        lines.push('    preset: custom')
        lines.push('    url: "' + (p.consoleURL && p.consoleURL !== p.baseURL ? '{consoleURL}/…' : (p.baseURL ? p.baseURL.replace(/\/+$/, '') + '/…' : 'https://…')) + '"')
        if (p.consoleURL && p.consoleURL !== p.baseURL) lines.push('    consoleURL: "' + p.consoleURL + '"')
        lines.push('    amount: "data.balance"')
        lines.push('    currency: "CNY"')
      } else if (p.preset) {
        lines.push('    preset: ' + p.preset)
      } else {
        lines.push('    preset: custom')
        lines.push('    url: "https://…"')
        lines.push('    amount: "data.balance"')
        lines.push('    currency: "CNY"')
      }
      if (!p.keyConfigured && p.keyRef) lines.push('    apiKeyEnv: ' + p.keyRef)
      return lines.join('\n')
    }

    function originFromBaseURL(baseURL) {
      try { return new URL(String(baseURL || '')).origin } catch (err) { return '' }
    }

    // Host shown in a card's meta row; falls back to the raw string when it is not a URL.
    function hostOf(value) {
      try { return new URL(String(value || '')).host } catch (err) { return String(value || '') }
    }

    function scopeLabel(p, t) {
      if (!p || p.status !== 'ok') return ''
      if (p.amountKind === 'used') return t('scopeUsed')
      if (p.scope === 'token') return t('scopeToken')
      if (p.scope === 'account') return t('scopeAccount')
      return t('scopeAvailable')
    }

    function staleNoteText(p, t) {
      if (!p || !p.stale) return ''
      return fmt(t, 'staleNote', { error: p.lastError || '', time: p.retryAt ? formatTime(p.retryAt) : '…' })
    }

    /**
     * Shared New-API login panel used by the settings cards and the composer dialog.
     * Primary mode: site URL + username + password (plain HTTP login, automatic
     * browser fallback on captcha/2FA/OAuth). Secondary mode: manual token + UID.
     */
    function NewApiLoginPanel(props) {
      const t = props.t
      const p = props.provider
      const [mode, setMode] = useState('auto')
      const [siteURL, setSiteURL] = useState(() => originFromBaseURL(p && p.baseURL))
      const [username, setUsername] = useState('')
      const [password, setPassword] = useState('')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const [browserSession, setBrowserSession] = useState(null)
      const [token, setToken] = useState('')
      const [uid, setUid] = useState('')
      const [saving, setSaving] = useState(false)
      // Inline "custom endpoint" mode for sites that do not speak New-API.
      const existingCustom = p && p.customConfig && typeof p.customConfig === 'object' ? p.customConfig : null
      const existingDom = p && p.domConfig && typeof p.domConfig === 'object' ? p.domConfig : null
      const isAlreadyCustom = Boolean(props.forceCustom || (p && (p.preset === 'custom' || p.preset === 'browser-dom')))
      const [customMode, setCustomMode] = useState(isAlreadyCustom)
      const [cUrl, setCUrl] = useState(() => (existingCustom && existingCustom.url) || '')
      const [cConsoleURL, setCConsoleURL] = useState(() => (existingCustom && existingCustom.consoleURL) || (existingDom && existingDom.pageUrl) || (p && p.consoleURL) || originFromBaseURL(p && p.baseURL))
      const [cMethod, setCMethod] = useState(() => (existingCustom && existingCustom.method) || 'GET')
      const [cAmount, setCAmount] = useState(() => (existingCustom && existingCustom.amount) || '')
      const [cCurrency, setCCurrency] = useState(() => (existingCustom && existingCustom.currency) || 'USD')
      const [cCurrencyPath, setCCurrencyPath] = useState(() => (existingCustom && existingCustom.currencyPath) || '')
      const [cResponsePath, setCResponsePath] = useState(() => (existingCustom && existingCustom.responsePath) || '')
      const [cAuthType, setCAuthType] = useState(() => (existingCustom && existingCustom.authType) || 'bearer')
      const [cAuthName, setCAuthName] = useState(() => (existingCustom && existingCustom.authName) || '')
      const [cAuthToken, setCAuthToken] = useState('')
      const [cBody, setCBody] = useState(() => (existingCustom && existingCustom.body) || '')
      const [cExtraHeaders, setCExtraHeaders] = useState(null)
      // "Paste one request" import: frees the user from reading JSON by hand.
      const [rawReq, setRawReq] = useState('')
      const [expectedInput, setExpectedInput] = useState('')
      const [importing, setImporting] = useState(false)
      const [importResult, setImportResult] = useState(null)
      const [cTokenRef, setCTokenRef] = useState('')
      // Test / reset states for custom config
      const [testing, setTesting] = useState(false)
      const [testResult, setTestResult] = useState(null)
      const [resetting, setResetting] = useState(false)
      // Universal console capture (Engine 1 HTTP upgrade / Engine 2 headless DOM)
      const [captureSession, setCaptureSession] = useState(null)
      const [captureCount, setCaptureCount] = useState(0)
      const [captureExpected, setCaptureExpected] = useState('')
      const [captureResolving, setCaptureResolving] = useState(false)
      const [captureResolved, setCaptureResolved] = useState(null)
      const [captureCommitting, setCaptureCommitting] = useState(false)
      const [captureBusy, setCaptureBusy] = useState(false)
      const captureRef = useRef(null)
      // Site protocol probe: null = checking, 'new-api', 'other', 'unknown'.
      const [protocol, setProtocol] = useState(isAlreadyCustom ? { kind: 'skip' } : { kind: 'checking' })
      const [probeTarget, setProbeTarget] = useState('')
      const browserRef = useRef(null)
      const onSavedRef = useRef(props.onSaved)
      onSavedRef.current = props.onSaved

      useEffect(() => { browserRef.current = browserSession }, [browserSession])
      useEffect(() => { captureRef.current = captureSession }, [captureSession])
      useEffect(() => () => {
        const sid = browserRef.current
        if (sid) {
          try { rpc('cancelBrowserLogin', { sessionId: sid }).catch(() => {}) } catch (err) { /* ignore */ }
        }
        const cid = captureRef.current
        if (cid) {
          try { rpc('cancelConsoleCapture', { sessionId: cid }).catch(() => {}) } catch (err) { /* ignore */ }
        }
      }, [])
      useEffect(() => {
        if (!siteURL && p && p.baseURL) {
          const origin = originFromBaseURL(p.baseURL)
          if (origin) setSiteURL(origin)
        }
      }, [p && p.baseURL])

      /**
       * Ask the site what it speaks before offering a New-API credential form.
       * A recognized New-API console keeps the account form; a site that answers
       * without New-API markers (like console.example.com) switches straight to the custom
       * endpoint form with its address prefilled. An unreachable site keeps the
       * current panel instead of guessing.
       */
      useEffect(() => {
        if (isAlreadyCustom) return undefined
        const target = (cConsoleURL || siteURL || (p && p.consoleURL) || (p && p.baseURL) || '').trim()
        if (!target) return undefined
        let origin = ''
        try { origin = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : 'https://' + target).origin } catch { return undefined }
        if (!origin) return undefined
        if (probeTarget === origin && protocol.kind !== 'checking') return undefined
        setProbeTarget(origin)
        setProtocol({ kind: 'checking' })
        let cancelled = false
        const timer = setTimeout(async () => {
          let res = null
          try { res = await rpc('probeSite', { siteURL: origin }) } catch (err) { res = null }
          if (cancelled) return
          if (res && res.isNewApi === true) {
            setProtocol({ kind: 'new-api', name: res.systemName || '', version: res.version || '' })
            return
          }
          if (res && res.isNewApi === false) {
            setProtocol({ kind: 'other' })
            setCustomMode(true)
            setCConsoleURL((prev) => prev || origin)
            return
          }
          setProtocol({ kind: 'unknown' })
        }, 600)
        return () => { cancelled = true; clearTimeout(timer) }
      }, [siteURL, cConsoleURL, probeTarget])

      useEffect(() => {
        if (!browserSession) return undefined
        let stopped = false
        let timer = null
        const session = browserSession
        const tick = async () => {
          if (stopped) return
          let res = null
          try { res = await rpc('pollBrowserLogin', { sessionId: session }) } catch (err) { res = null }
          if (stopped) return
          if (res && res.status === 'ok') {
            setBrowserSession(null)
            setPassword('')
            setNotice({ kind: 'ok', text: t('loginSuccess') + (res.message ? ' ' + res.message : '') })
            if (typeof onSavedRef.current === 'function') onSavedRef.current()
            return
          }
          if (res && res.status === 'expired') {
            // The plugin row reloads after its config changes, which clears the
            // Host's in-memory browser session. This most likely means the token
            // was saved: ask the parent to re-read the snapshot and let it decide.
            setBrowserSession(null)
            setNotice({ kind: 'ok', text: t('loginSuccess') })
            if (typeof onSavedRef.current === 'function') onSavedRef.current()
            return
          }
          if (res && res.status !== 'pending') {
            setBrowserSession(null)
            if (res.status === 'cancelled') setNotice({ kind: 'info', text: res.message || t('loginCancelled') })
            else setNotice({ kind: 'error', text: fmt(t, 'loginBrowserFailed', { msg: res.message || res.status }) })
            return
          }
          timer = setTimeout(tick, 2000)
        }
        tick()
        return () => { stopped = true; if (timer) clearTimeout(timer) }
      }, [browserSession])

      const waitingBrowser = Boolean(browserSession)

      async function cancelBrowser() {
        const sid = browserSession
        setBrowserSession(null)
        setNotice({ kind: 'info', text: t('loginCancelled') })
        if (sid) { try { await rpc('cancelBrowserLogin', { sessionId: sid }) } catch (err) { /* ignore */ } }
      }

      async function submitAuto(event) {
        if (event && event.preventDefault) event.preventDefault()
        if (busy || waitingBrowser) return
        const url = siteURL.trim()
        if (!/^https?:\/\//i.test(url)) { setNotice({ kind: 'error', text: t('loginBadUrl') }); return }
        if (!username.trim() || !password) { setNotice({ kind: 'error', text: t('loginMissing') }); return }
        setBusy(true)
        setNotice({ kind: 'info', text: t('loginWorking') })
        try {
          const result = await rpc('autoLoginNewApi', { providerId: p.id, siteURL: url, username: username.trim(), password })
          if (result && result.status === 'ok') {
            setBusy(false)
            setPassword('')
            setNotice({ kind: 'ok', text: t('loginSuccess') + (result.message ? ' ' + result.message : '') })
            if (typeof onSavedRef.current === 'function') onSavedRef.current()
            return
          }
          if (result && result.status === 'manual_required') {
            setPassword('')
            setNotice({ kind: 'info', text: t('browserOpening') })
            try {
              const started = await rpc('startBrowserLogin', { providerId: p.id, siteURL: url })
              setBusy(false)
              setBrowserSession(started.sessionId)
              setNotice({ kind: 'info', text: t('browserStarted') })
            } catch (err) {
              setBusy(false)
              setNotice({ kind: 'error', text: fmt(t, 'loginFailed', { msg: err && err.message ? err.message : 'unknown' }) })
            }
            return
          }
          setBusy(false)
          setNotice({ kind: 'error', text: fmt(t, 'loginFailed', { msg: (result && result.message) || 'unknown' }) })
        } catch (err) {
          setBusy(false)
          setNotice({ kind: 'error', text: fmt(t, 'loginFailed', { msg: err && err.message ? err.message : 'unknown' }) })
        }
      }

      async function submitManual(event) {
        if (event && event.preventDefault) event.preventDefault()
        if (saving) return
        if (!token.trim() || !uid.trim()) { setNotice({ kind: 'error', text: t('newApiMissing') }); return }
        setSaving(true)
        setNotice(null)
        try {
          await rpc('saveNewApiConfig', { providerId: p.id, accessToken: token.trim(), userId: uid.trim() })
          setToken('')
          setUid('')
          setSaving(false)
          setNotice({ kind: 'ok', text: t('newApiSaved') })
          if (typeof onSavedRef.current === 'function') onSavedRef.current()
        } catch (err) {
          setSaving(false)
          setNotice({ kind: 'error', text: fmt(t, 'newApiFailed', { msg: err && err.message ? err.message : 'unknown' }) })
        }
      }

      /**
       * Save a custom balance adapter for this provider. Used for any site that
       * is not New-API (e.g. console.example.com's /api/v1/auth/me style consoles).
       */
      // Universal console capture polling.
      useEffect(() => {
        if (!captureSession) return undefined
        let stopped = false
        let timer = null
        const sid = captureSession
        const tick = async () => {
          if (stopped) return
          let res = null
          try { res = await rpc('pollConsoleCapture', { sessionId: sid }) } catch (err) { res = null }
          if (stopped) return
          if (res && typeof res.capturedCount === 'number') setCaptureCount(res.capturedCount)
          if (res && res.status === 'picked' && res.picked && res.picked.text) {
            setCaptureExpected(res.picked.text)
            setCaptureResolving(true)
            setNotice(null)
            try {
              const resolved = await rpc('resolveConsoleCapture', { sessionId: sid, expectedText: res.picked.text })
              if (!stopped) {
                setCaptureResolved(resolved)
                if (resolved && resolved.message) setNotice({ kind: resolved.mode === 'none' ? 'error' : 'info', text: resolved.message })
              }
            } catch (err) {
              if (!stopped) setNotice({ kind: 'error', text: err && err.message ? err.message : 'resolve failed' })
            } finally {
              if (!stopped) setCaptureResolving(false)
            }
          } else if (res && res.status !== 'pending' && res.status !== 'picked') {
            setCaptureSession(null)
            if (res.status === 'expired' || res.status === 'cancelled') {
              setNotice({ kind: 'info', text: res.message || t('captureCancelled') })
            } else {
              setNotice({ kind: 'error', text: res.message || res.status })
            }
            return
          }
          timer = setTimeout(tick, 1500)
        }
        tick()
        return () => { stopped = true; if (timer) clearTimeout(timer) }
      }, [captureSession])

      async function startCapture() {
        const target = (cConsoleURL || siteURL || (p && p.consoleURL) || (p && p.baseURL) || '').trim()
        if (!target) { setNotice({ kind: 'error', text: t('loginBadUrl') }); return }
        setCaptureBusy(true)
        setCaptureResolved(null)
        setCaptureCount(0)
        setNotice({ kind: 'info', text: t('captureOpening') })
        try {
          const started = await rpc('startConsoleCapture', { providerId: p.id, siteURL: target })
          setCaptureSession(started.sessionId)
          setNotice(null)
        } catch (err) {
          setNotice({ kind: 'error', text: fmt(t, 'loginFailed', { msg: err && err.message ? err.message : 'unknown' }) })
        } finally {
          setCaptureBusy(false)
        }
      }

      async function cancelCapture() {
        const sid = captureSession
        setCaptureSession(null)
        setCaptureResolved(null)
        setCaptureCount(0)
        setNotice({ kind: 'info', text: t('captureCancelled') })
        if (sid) { try { await rpc('cancelConsoleCapture', { sessionId: sid }) } catch (err) { /* ignore */ } }
      }

      async function resolveCaptureByText() {
        const sid = captureSession
        const text = captureExpected.trim()
        if (!sid || !text) return
        setCaptureResolving(true)
        setNotice(null)
        try {
          const resolved = await rpc('resolveConsoleCapture', { sessionId: sid, expectedText: text })
          setCaptureResolved(resolved)
          if (resolved && resolved.message) setNotice({ kind: resolved.mode === 'none' ? 'error' : 'info', text: resolved.message })
        } catch (err) {
          setNotice({ kind: 'error', text: err && err.message ? err.message : 'resolve failed' })
        } finally {
          setCaptureResolving(false)
        }
      }

      async function commitCapture(mode, candidateIndex) {
        const sid = captureSession
        if (!sid || captureCommitting) return
        setCaptureCommitting(true)
        setNotice(null)
        try {
          const res = await rpc('commitConsoleCapture', { sessionId: sid, mode, candidateIndex })
          setCaptureSession(null)
          setCaptureResolved(null)
          setNotice({ kind: 'ok', text: t('captureSaved') })
          if (typeof onSavedRef.current === 'function') onSavedRef.current()
          return res
        } catch (err) {
          setNotice({ kind: 'error', text: fmt(t, 'customFailed', { msg: err && err.message ? err.message : 'unknown' }) })
        } finally {
          setCaptureCommitting(false)
        }
      }

      /**
       * Replay one pasted request and prefill everything from what comes back:
       * endpoint, method, body, extra headers, auth, and best balance field.
       */
      async function runImport(event) {
        if (event && event.preventDefault) event.preventDefault()
        if (importing) return
        if (!rawReq.trim()) { setNotice({ kind: 'error', text: t('importNeedRaw') }); return }
        setImporting(true)
        setNotice(null)
        setTestResult(null)
        try {
          const res = await rpc('importRequest', { providerId: p.id, raw: rawReq, expectedBalance: expectedInput.trim() })
          setImportResult(res || null)
          if (res && res.url) setCUrl(res.url)
          if (res && res.method) setCMethod(res.method)
          if (res && typeof res.body === 'string') setCBody(res.body)
          if (res && res.extraHeaders && typeof res.extraHeaders === 'object') setCExtraHeaders(res.extraHeaders)
          else setCExtraHeaders(null)
          if (res && res.origin) {
            const apiOrigin = originFromBaseURL(p && p.baseURL)
            if (res.origin !== apiOrigin) setCConsoleURL(res.origin)
          }
          if (res && res.tokenRef) setCTokenRef(res.tokenRef)
          if (res && res.authType) setCAuthType(res.authType)
          if (res && res.authName) setCAuthName(res.authName)
          const exBest = res && Array.isArray(res.matchedByExample) ? res.matchedByExample[0] : null
          const best = exBest || (res && Array.isArray(res.candidates) ? res.candidates[0] : null)
          if (exBest) {
            setCAmount(exBest.expr)
            if (exBest.currency) setCCurrency(exBest.currency)
            if (exBest.currencyPath) setCCurrencyPath(exBest.currencyPath)
          } else if (best) {
            setCAmount(best.path)
          }
          const currencyHit = (!exBest || !exBest.currencyPath) && res && Array.isArray(res.currencies) ? res.currencies[0] : null
          if (currencyHit) { setCCurrencyPath(currencyHit.path); setCCurrency(currencyHit.value) }
          setImporting(false)
          if (res && res.message) setNotice({ kind: 'info', text: res.message })
          else if (exBest) setNotice({ kind: 'ok', text: fmt(t, 'importFilled', { field: exBest.expr, value: exBest.computedValue }) })
          else if (best) setNotice({ kind: 'ok', text: fmt(t, 'importFilled', { field: best.path, value: best.value }) })
        } catch (err) {
          setImporting(false)
          setNotice({ kind: 'error', text: fmt(t, 'importFailed', { msg: err && err.message ? err.message : 'unknown' }) })
        }
      }

      function buildCustomPayload() {
        const payload = {
          providerId: p.id,
          url: cUrl.trim(),
          consoleURL: cConsoleURL.trim() || (p && p.consoleURL) || '',
          method: cMethod,
          amount: cAmount.trim(),
          currency: cCurrency.trim() || 'USD',
          currencyPath: cCurrencyPath.trim(),
          responsePath: cResponsePath.trim(),
          authType: cAuthType,
          authName: cAuthName.trim(),
          token: cAuthToken.trim(),
          tokenRef: cTokenRef,
          body: cBody.trim(),
          baseURL: p && p.baseURL ? p.baseURL : '',
        }
        if (cExtraHeaders) payload.headers = cExtraHeaders
        return payload
      }

      async function runTestCustom() {
        if (testing) return
        if (!cUrl.trim()) { setNotice({ kind: 'error', text: t('customNeedUrl') }); return }
        if (!cAmount.trim()) { setNotice({ kind: 'error', text: t('customNeedAmount') }); return }
        setTesting(true)
        setTestResult(null)
        try {
          const res = await rpc('testCustomConfig', buildCustomPayload())
          setTestResult(res)
        } catch (err) {
          setTestResult({ ok: false, error: err && err.message ? err.message : 'unknown' })
        } finally {
          setTesting(false)
        }
      }

      async function runReset() {
        if (resetting) return
        setResetting(true)
        setNotice(null)
        try {
          await rpc('resetProviderConfig', { providerId: p.id })
          setNotice({ kind: 'ok', text: t('customResetDone') })
          if (typeof onSavedRef.current === 'function') onSavedRef.current()
        } catch (err) {
          setNotice({ kind: 'error', text: fmt(t, 'customFailed', { msg: err && err.message ? err.message : 'unknown' }) })
        } finally {
          setResetting(false)
        }
      }

      async function runClearProfile() {
        try {
          await rpc('clearBrowserProfile', { providerId: p.id })
          setNotice({ kind: 'ok', text: t('customClearProfileDone') })
          if (typeof onSavedRef.current === 'function') onSavedRef.current()
        } catch (err) {
          setNotice({ kind: 'error', text: err && err.message ? err.message : 'unknown' })
        }
      }

      async function submitCustom(event) {
        if (event && event.preventDefault) event.preventDefault()
        if (saving) return
        if (!cUrl.trim()) { setNotice({ kind: 'error', text: t('customNeedUrl') }); return }
        if (!cAmount.trim()) { setNotice({ kind: 'error', text: t('customNeedAmount') }); return }
        if ((cAuthType === 'header' || cAuthType === 'query' || cAuthType === 'cookie') && !cAuthName.trim()) {
          setNotice({ kind: 'error', text: t('customNeedAuthName') }); return
        }
        setSaving(true)
        setNotice(null)
        try {
          await rpc('saveCustomConfig', buildCustomPayload())
          setCAuthToken('')
          setSaving(false)
          setNotice({ kind: 'ok', text: t('customSaved') })
          if (typeof onSavedRef.current === 'function') onSavedRef.current()
        } catch (err) {
          setSaving(false)
          setNotice({ kind: 'error', text: fmt(t, 'customFailed', { msg: err && err.message ? err.message : 'unknown' }) })
        }
      }

      const noticeNode = notice
        ? h('p', { className: notice.kind === 'error' ? 'pbx-form-error' : (notice.kind === 'ok' ? 'pbx-form-ok' : 'pbx-note') }, notice.text)
        : null

      // One line that tells the user what the probe concluded, plus a jump back
      // to the New-API form when the site actually speaks it.
      const protocolText = protocol.kind === 'checking'
        ? t('probeChecking')
        : protocol.kind === 'new-api'
          ? fmt(t, 'probeNewApi', { name: protocol.name || hostOf(probeTarget), version: protocol.version ? ' v' + protocol.version : '' })
          : protocol.kind === 'other'
            ? t('probeOther')
            : protocol.kind === 'unknown'
              ? t('probeUnknown')
              : ''
      const protocolLine = protocolText
        ? h('p', {
            className: protocol.kind === 'other' ? 'pbx-hint' : 'pbx-note',
            'data-protocol': protocol.kind || '',
          }, protocolText)
        : null
      const backToLoginButton = protocol.kind === 'new-api'
        ? h('button', { type: 'button', className: 'pbx-linkbtn', onClick: () => { setNotice(null); setCustomMode(false) } }, t('switchToLogin'))
        : null

      if (customMode) {
        const authOptions = [
          { value: 'bearer', label: t('customAuthBearer') },
          { value: 'header', label: t('customAuthHeader') },
          { value: 'query', label: t('customAuthQuery') },
          { value: 'cookie', label: t('customCookieStarHint') },
          { value: 'none', label: t('customAuthNone') },
        ]
        const showAuthName = cAuthType === 'header' || cAuthType === 'query' || cAuthType === 'cookie'
        const showBody = cMethod !== 'GET'
        const authPlaceholder = cAuthType === 'query' ? 'key' : (cAuthType === 'cookie' ? '*' : 'X-API-Key')
        const canReset = Boolean(p && (p.adapterSource === 'config' || p.preset === 'custom' || p.preset === 'browser-dom'))
        const importReady = Boolean(importResult && importResult.ok && cUrl.trim() && cAmount.trim())
        const importBestEx = importResult && Array.isArray(importResult.matchedByExample) ? importResult.matchedByExample[0] : null
        const importBestCand = importBestEx || (importResult && Array.isArray(importResult.candidates) ? importResult.candidates[0] : null)
        const tokenPlaceholder = existingCustom && existingCustom.hasToken ? t('customTokenSavedHint') : t('customAuthTokenPlaceholder')

        const captureVerifyNode = captureResolved ? (
          captureResolved.mode === 'http'
            ? h('div', { className: 'pbx-verify' },
                h('p', { className: 'pbx-form-ok' }, fmt(t, 'captureVerifiedHttp', { amount: formatMoney(captureResolved.verifiedAmount, captureResolved.verifiedCurrency) })),
                captureResolved.sourcePath ? h('span', { className: 'pbx-meta' }, captureResolved.sourcePath + ' · ' + captureResolved.expr) : null,
                h('div', { className: 'pbx-card-actions' },
                  h('button', { type: 'button', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: captureCommitting, onClick: () => commitCapture('http', 0) }, captureCommitting ? t('captureCommitting') : t('captureCommit')),
                  h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: cancelCapture }, t('captureCancel'))))
            : captureResolved.mode === 'dom'
              ? h('div', { className: 'pbx-verify' },
                  h('p', { className: 'pbx-form-ok' }, fmt(t, 'captureVerifiedDom', { amount: formatMoney(captureResolved.verifiedAmount, captureResolved.verifiedCurrency) })),
                  h('div', { className: 'pbx-card-actions' },
                    h('button', { type: 'button', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: captureCommitting, onClick: () => commitCapture('dom') }, captureCommitting ? t('captureCommitting') : t('captureCommit')),
                    h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: cancelCapture }, t('captureCancel'))))
              : captureResolved.mode === 'ambiguous'
                ? h('div', { className: 'pbx-verify' },
                    h('p', { className: 'pbx-note' }, t('captureAmbiguous')),
                    h('div', { className: 'pbx-chips' },
                      (captureResolved.candidates || []).map((c) => h('button', {
                        key: c.index, type: 'button', className: 'pbx-chip', disabled: captureCommitting,
                        onClick: () => commitCapture('http', c.index),
                      }, formatMoney(c.verifiedAmount, c.verifiedCurrency) + ' · ' + (c.pathname || c.expr)))),
                    captureResolved.hasDomFallback
                      ? h('div', { className: 'pbx-card-actions' },
                          h('button', { type: 'button', className: 'pbx-linkbtn', disabled: captureCommitting, onClick: () => commitCapture('dom') }, t('captureUseDom')))
                      : null)
                : null
        ) : null

        return h('div', { className: 'pbx-napi' },
          h('div', { className: 'pbx-napi-form' },
            protocolLine,
            // 1. Primary Universal Simple Capture
            h('div', { className: 'pbx-capture' },
              h('div', { className: 'pbx-capture-title' }, t('captureTitle')),
              h('p', { className: 'pbx-note', style: { margin: 0 } }, t('captureDesc')),
              h('label', { className: 'pbx-field' }, h('span', null, t('customConsoleURL')),
                h('input', {
                  className: 'pbx-input', type: 'url', autoComplete: 'off', spellCheck: false,
                  value: cConsoleURL, placeholder: (p && p.consoleURL) || t('customConsoleURLPlaceholder'), disabled: captureBusy || Boolean(captureSession),
                  onChange: (e) => setCConsoleURL(e.target.value),
                })),
              h('div', { className: 'pbx-card-actions' },
                !captureSession
                  ? h('button', { type: 'button', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: captureBusy, onClick: startCapture },
                      captureBusy ? t('captureOpening') : t('captureOpen'))
                  : h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: cancelCapture }, t('captureCancel')),
                existingDom && existingDom.hasProfile
                  ? h('button', { type: 'button', className: 'pbx-linkbtn', onClick: runClearProfile }, t('customClearProfile'))
                  : null,
                canReset
                  ? h('button', { type: 'button', className: 'pbx-linkbtn', disabled: resetting, onClick: runReset }, resetting ? t('customResetting') : t('customReset'))
                  : null,
                props.onClose ? h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini pbx-btn-danger', onClick: props.onClose }, t('dialogClose')) : null),
              captureSession
                ? h(React.Fragment, null,
                    h('p', { className: 'pbx-hint', style: { margin: 0 } }, fmt(t, 'captureWaiting', { n: captureCount })),
                    h('div', { className: 'pbx-row2' },
                      h('label', { className: 'pbx-field' }, h('span', null, t('captureExpectedLabel')),
                        h('input', {
                          className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                          value: captureExpected, placeholder: t('captureExpectedPlaceholder'), disabled: captureResolving,
                          onChange: (e) => setCaptureExpected(e.target.value),
                        })),
                      h('div', { style: { display: 'flex', alignItems: 'flex-end' } },
                        h('button', { type: 'button', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: captureResolving || !captureExpected.trim(), onClick: resolveCaptureByText },
                          captureResolving ? t('captureResolving') : t('captureResolve')))))
                : null,
              captureVerifyNode),
            noticeNode,
            // 2. Collapsible Paste Request (cURL / fetch / PowerShell)
            h('details', { className: 'pbx-fold' },
              h('summary', { className: 'pbx-fold-summary' }, t('captureSectionPaste')),
              h('div', { className: 'pbx-fold-body' },
                h('label', { className: 'pbx-field' }, h('span', null, t('importLabel')),
                  h('textarea', {
                    className: 'pbx-input pbx-textarea', spellCheck: false, rows: 3, disabled: importing,
                    value: rawReq, placeholder: t('importPlaceholder'),
                    onChange: (e) => setRawReq(e.target.value),
                  })),
                h('label', { className: 'pbx-field' }, h('span', null, t('importExpectedLabel')),
                  h('input', {
                    className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                    value: expectedInput, placeholder: t('importExpectedPlaceholder'), disabled: importing,
                    onChange: (e) => setExpectedInput(e.target.value),
                  })),
                h('div', { className: 'pbx-card-actions' },
                  h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', disabled: importing, onClick: runImport },
                    importing ? t('importing') : t('importButton')),
                  importReady
                    ? h('button', { type: 'button', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: saving, onClick: submitCustom }, saving ? t('customSaving') : t('importQuickSave'))
                    : null,
                  importResult && importResult.status
                    ? h('span', { className: 'pbx-meta' }, 'HTTP ' + importResult.status + (importResult.ok ? ' ✓' : ' ✗'))
                    : null,
                  importResult && importResult.tokenMasked
                    ? h('span', { className: 'pbx-meta' }, t('importToken') + ' ' + importResult.tokenMasked)
                    : null),
                importBestCand
                  ? h('p', { className: 'pbx-form-ok' }, fmt(t, 'importSummary', {
                      amount: formatMoney(importBestEx ? importBestEx.computedValue : importBestCand.value, (importBestEx && importBestEx.currency) || cCurrency),
                      field: importBestEx ? importBestEx.expr : importBestCand.path,
                    }))
                  : null,
                importResult && Array.isArray(importResult.candidates) && importResult.candidates.length > 0
                  ? h('div', { className: 'pbx-chips' },
                      importResult.candidates.map((c, i) => h('button', {
                        key: c.path, type: 'button',
                        className: 'pbx-chip' + (cAmount === c.path ? ' is-on' : ''),
                        title: c.reason || '',
                        onClick: () => setCAmount(c.path),
                      }, (i === 0 ? '★ ' : '') + c.path + ' = ' + c.value)))
                  : null,
                importResult && Array.isArray(importResult.currencies) && importResult.currencies.length > 1
                  ? h('div', { className: 'pbx-chips' },
                      importResult.currencies.map((c) => h('button', {
                        key: c.path, type: 'button',
                        className: 'pbx-chip' + (cCurrencyPath === c.path ? ' is-on' : ''),
                        onClick: () => { setCCurrencyPath(c.path); setCCurrency(c.value) },
                      }, c.path + ' = ' + c.value)))
                  : null)),
            // 3. Collapsible Advanced Manual Config
            h('details', { className: 'pbx-fold', open: Boolean(existingCustom) },
              h('summary', { className: 'pbx-fold-summary' }, t('captureSectionAdvanced')),
              h('form', { className: 'pbx-fold-body', onSubmit: submitCustom },
                h('label', { className: 'pbx-field' }, h('span', null, t('customUrl')),
                  h('input', {
                    className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                    value: cUrl, placeholder: t('customUrlPlaceholder'), disabled: saving,
                    onChange: (e) => setCUrl(e.target.value),
                  })),
                h('div', { className: 'pbx-row2' },
                  h('label', { className: 'pbx-field' }, h('span', null, t('customMethod')),
                    h('select', { className: 'pbx-input', value: cMethod, disabled: saving, onChange: (e) => setCMethod(e.target.value) },
                      ['GET', 'POST', 'PUT', 'PATCH'].map((m) => h('option', { key: m, value: m }, m)))),
                  h('label', { className: 'pbx-field' }, h('span', null, t('customCurrency')),
                    h('input', {
                      className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                      value: cCurrency, placeholder: 'USD', disabled: saving,
                      onChange: (e) => setCCurrency(e.target.value),
                    }))),
                h('label', { className: 'pbx-field' }, h('span', null, t('customAmount')),
                  h('input', {
                    className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                    value: cAmount, placeholder: t('customAmountPlaceholder'), disabled: saving,
                    onChange: (e) => setCAmount(e.target.value),
                  })),
                h('label', { className: 'pbx-field' }, h('span', null, t('customCurrencyPath')),
                  h('input', {
                    className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                    value: cCurrencyPath, placeholder: t('customCurrencyPathPlaceholder'), disabled: saving,
                    onChange: (e) => setCCurrencyPath(e.target.value),
                  })),
                h('label', { className: 'pbx-field' }, h('span', null, t('customResponsePath')),
                  h('input', {
                    className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                    value: cResponsePath, placeholder: t('customResponsePathPlaceholder'), disabled: saving,
                    onChange: (e) => setCResponsePath(e.target.value),
                  })),
                h('label', { className: 'pbx-field' }, h('span', null, t('customAuthType')),
                  h('select', { className: 'pbx-input', value: cAuthType, disabled: saving, onChange: (e) => setCAuthType(e.target.value) },
                    authOptions.map((o) => h('option', { key: o.value, value: o.value }, o.label)))),
                showAuthName ? h('label', { className: 'pbx-field' }, h('span', null, t('customAuthName')),
                  h('input', {
                    className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                    value: cAuthName, placeholder: authPlaceholder, disabled: saving,
                    onChange: (e) => setCAuthName(e.target.value),
                  })) : null,
                cAuthType !== 'none' ? h('label', { className: 'pbx-field' }, h('span', null, t('customAuthToken')),
                  h('input', {
                    className: 'pbx-input', type: 'password', autoComplete: 'off', spellCheck: false,
                    value: cAuthToken, placeholder: tokenPlaceholder, disabled: saving,
                    onChange: (e) => setCAuthToken(e.target.value),
                  })) : null,
                showBody ? h('label', { className: 'pbx-field' }, h('span', null, t('customBody')),
                  h('input', {
                    className: 'pbx-input', type: 'text', autoComplete: 'off', spellCheck: false,
                    value: cBody, placeholder: t('customBodyPlaceholder'), disabled: saving,
                    onChange: (e) => setCBody(e.target.value),
                  })) : null,
                testResult
                  ? h('p', { className: testResult.ok ? 'pbx-form-ok' : 'pbx-form-error' },
                      testResult.ok
                        ? fmt(t, 'customTestOk', { amount: formatMoney(testResult.amount, testResult.currency), ms: testResult.latencyMs || 0 })
                        : fmt(t, 'customTestFailed', { msg: (testResult.error || 'unknown') + (testResult.hint ? ' · ' + testResult.hint : '') }))
                  : null,
                h('div', { className: 'pbx-card-actions' },
                  h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', disabled: testing, onClick: runTestCustom }, testing ? t('customTesting') : t('customTest')),
                  h('button', { type: 'submit', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: saving }, saving ? t('customSaving') : t('customSave'))))),
            h('div', { className: 'pbx-card-actions' },
              h('button', { type: 'button', className: 'pbx-linkbtn', onClick: () => { setNotice(null); setCustomMode(false) } }, t('switchToLogin')))))
      }

      if (mode === 'manual') {
        return h('div', { className: 'pbx-napi' },
          h('form', { className: 'pbx-napi-form', onSubmit: submitManual },
            h('p', { className: 'pbx-note' }, t('newApiDesc')),
            h('label', { className: 'pbx-field' }, h('span', null, t('newApiToken')),
              h('input', {
                className: 'pbx-input', type: 'password', autoComplete: 'off', spellCheck: false,
                value: token, placeholder: t('newApiTokenPlaceholder'), onChange: (e) => setToken(e.target.value),
              })),
            h('label', { className: 'pbx-field' }, h('span', null, t('newApiUid')),
              h('input', {
                className: 'pbx-input', type: 'text', inputMode: 'numeric', autoComplete: 'off', spellCheck: false,
                value: uid, placeholder: t('newApiUidPlaceholder'), onChange: (e) => setUid(e.target.value),
              })),
            h('div', { className: 'pbx-card-actions' },
              h('button', { type: 'submit', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: saving }, saving ? t('newApiSaving') : t('newApiSave')),
              h('button', { type: 'button', className: 'pbx-linkbtn', onClick: () => { setNotice(null); setMode('auto') } }, t('switchToAuto')),
              h('button', { type: 'button', className: 'pbx-linkbtn', onClick: () => { setNotice(null); setMode('auto'); setCustomMode(true) } }, t('switchToCustom')),
              props.onClose ? h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini pbx-btn-danger', onClick: props.onClose }, t('dialogClose')) : null),
            h('span', { className: 'pbx-meta' }, t('newApiNote')),
            noticeNode))
      }

      return h('div', { className: 'pbx-napi' },
        h('form', { className: 'pbx-napi-form', onSubmit: submitAuto },
          h('p', { className: 'pbx-note' }, t('autoLoginTitle') + ' — ' + t('autoLoginDesc')),
          protocolLine,
          h('label', { className: 'pbx-field' }, h('span', null, t('fieldSiteURL')),
            h('input', {
              className: 'pbx-input', type: 'url', autoComplete: 'off', spellCheck: false,
              value: siteURL, placeholder: 'https://relay.example.com', disabled: busy || waitingBrowser,
              onChange: (e) => setSiteURL(e.target.value),
            })),
          h('label', { className: 'pbx-field' }, h('span', null, t('fieldUsername')),
            h('input', {
              className: 'pbx-input', type: 'text', autoComplete: 'username', spellCheck: false,
              value: username, placeholder: t('fieldUsernamePlaceholder'), disabled: busy || waitingBrowser,
              onChange: (e) => setUsername(e.target.value),
            })),
          h('label', { className: 'pbx-field' }, h('span', null, t('fieldPassword')),
            h('input', {
              className: 'pbx-input', type: 'password', autoComplete: 'current-password', spellCheck: false,
              value: password, placeholder: t('fieldPasswordPlaceholder'), disabled: busy || waitingBrowser,
              onChange: (e) => setPassword(e.target.value),
            })),
          h('div', { className: 'pbx-card-actions' },
            h('button', { type: 'submit', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', disabled: busy || waitingBrowser },
              busy ? t('loginWorking') : (waitingBrowser ? t('loginWaiting') : t('loginButton'))),
            waitingBrowser ? h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: cancelBrowser }, t('loginCancel')) : null,
            props.onClose ? h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini pbx-btn-danger', onClick: props.onClose }, t('dialogClose')) : null),
          waitingBrowser ? h('p', { className: 'pbx-hint' }, t('loginBrowserHint')) : null,
          noticeNode,
          h('div', { className: 'pbx-card-actions' },
            h('button', { type: 'button', className: 'pbx-linkbtn', onClick: () => { setNotice(null); setMode('manual') } }, t('switchToManual')),
            h('button', { type: 'button', className: 'pbx-linkbtn', onClick: () => { setNotice(null); setCustomMode(true) } }, t('switchToCustom')))))
    }

    function useBalanceSnapshot(enabled) {
      const [snap, setSnap] = useState(null)
      const [loading, setLoading] = useState(true)
      const [refreshing, setRefreshing] = useState(false)
      const [error, setError] = useState(null)
      const alive = useRef(true)
      useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])
      const load = useCallback(async (force) => {
        if (force) setRefreshing(true)
        try {
          const value = await rpc(force ? 'refresh' : 'snapshot', {})
          if (!alive.current) return
          setSnap(value)
          setError(null)
        } catch (err) {
          if (!alive.current) return
          setError(err && err.message ? err.message : 'unknown')
        } finally {
          if (alive.current) { setLoading(false); setRefreshing(false) }
        }
      }, [])
      useEffect(() => {
        if (!enabled) return undefined
        load(false)
        return undefined
      }, [enabled, load])
      const intervalSec = snap && snap.config && snap.config.refreshIntervalSec ? snap.config.refreshIntervalSec : 30
      useEffect(() => {
        if (!enabled) return undefined
        const timer = setInterval(() => { if (document.visibilityState === 'visible') load(false) }, intervalSec * 1000)
        const onVisible = () => { if (document.visibilityState === 'visible') load(false) }
        document.addEventListener('visibilitychange', onVisible)
        return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
      }, [enabled, load, intervalSec])
      return { snap, loading, refreshing, error, load }
    }

    function Breakdown(props) {
      const list = props.items
      if (!Array.isArray(list) || list.length === 0) return null
      return h('div', { className: 'pbx-breakdown' },
        list.map((b, i) => h('span', { key: i }, b.label, h('b', null, formatMoney(b.amount, b.currency || props.currency)))))
    }

    function CurrentCard(props) {
      const snap = props.snap
      const t = props.t
      const cur = snap.current
      if (!cur) {
        return h('div', { className: 'pbx-card' },
          h('div', { className: 'pbx-row' }, h('span', { className: 'pbx-name' }, t('currentTitle'))),
          h('p', { className: 'pbx-note' }, t('noCurrent')))
      }
      const p = snap.providers.find((x) => x.id === cur.provider)
      if (!p) {
        return h('div', { className: 'pbx-card' },
          h('div', { className: 'pbx-row' },
            h('div', { className: 'pbx-name-wrap' },
              h('span', { className: 'pbx-badge pbx-badge-current' }, t('currentBadge')),
              h('span', { className: 'pbx-name' }, cur.provider),
              cur.model ? h('span', { className: 'pbx-id' }, cur.model) : null)),
          h('p', { className: 'pbx-note' }, t('currentUnmanaged')))
      }
      const ok = p.status === 'ok'
      return h('div', { className: 'pbx-card is-current' },
        h('div', { className: 'pbx-row' },
          h('div', { className: 'pbx-name-wrap' },
            h('span', { className: 'pbx-badge pbx-badge-current' }, t('currentBadge')),
            h('span', { className: 'pbx-name' }, p.name),
            cur.model ? h('span', { className: 'pbx-id' }, cur.model) : null),
          ok
            ? h('div', { className: 'pbx-amount' }, formatMoney(p.amount, p.currency))
            : h('span', { className: 'pbx-status', 'data-status': p.status || 'error' },
                h('span', { className: 'pbx-dot' }), t('status_' + (p.status || 'error')))),
        ok ? h('div', { className: 'pbx-scope' }, scopeLabel(p, t)) : null,
        ok ? h(Breakdown, { items: p.breakdown, currency: p.currency }) : null,
        ok && p.note ? h('p', { className: 'pbx-note' }, p.note) : null,
        ok && p.stale ? h('p', { className: 'pbx-note' }, staleNoteText(p, t)) : null,
        !ok && p.error ? h('p', { className: 'pbx-note' }, p.error) : null,
        !ok && p.hint ? h('p', { className: 'pbx-hint' }, p.hint) : null)
    }

    function ProviderCard(props) {
      const p = props.provider
      const t = props.t
      const ok = p.status === 'ok'
      const usedOnly = ok && p.amountKind === 'used'
      const loginSupported = p.loginSupported !== false
      const isCurrent = props.isCurrent
      const copied = props.copied === p.id
      const copyFailed = props.copied === '!' + p.id
      const customHinted = p.status === 'unsupported' || p.status === 'error' || p.status === 'unconfigured'
      const hostMeta = []
      if (p.host) hostMeta.push(h('span', { key: 'api' }, t('apiLabel') + ': ', h('code', null, p.host)))
      if (p.consoleURL && p.consoleURL !== p.baseURL) hostMeta.push(h('span', { key: 'console' }, t('consoleLabel') + ': ', h('code', null, hostOf(p.consoleURL))))
      const meta = []
      if (p.keyRef) {
        meta.push(h('span', { key: 'key' },
          t('keySource') + ': ', h('code', null, p.keyRef),
          p.keyConfigured ? '' : ' · ' + t('keyMissing')))
      }
      if (p.host) meta.push(h('span', { key: 'host' }, p.host))
      if (p.modelsCount) meta.push(h('span', { key: 'models' }, fmt(t, 'modelsCount', { n: p.modelsCount })))
      if (p.checkedAt) meta.push(h('span', { key: 'at' }, t('checkedAt') + ' ' + formatTime(p.checkedAt)))
      if (typeof p.latencyMs === 'number' && p.latencyMs > 0) meta.push(h('span', { key: 'lat' }, p.latencyMs + ' ms'))
      if (p.cached) meta.push(h('span', { key: 'cached' }, t('cached')))
      const snippet = buildSnippet(p)

      return h('div', { className: 'pbx-card' + (isCurrent ? ' is-current' : '') },
        h('div', { className: 'pbx-row' },
          h('div', { className: 'pbx-name-wrap' },
            h('span', { className: 'pbx-name' }, p.name),
            isCurrent ? h('span', { className: 'pbx-badge pbx-badge-current' }, t('currentBadge')) : null,
            p.presetLabel ? h('span', { className: 'pbx-badge' }, p.presetLabel + (p.adapterSource === 'config' ? ' · ' + t('manual') : '')) : null,
            p.id !== p.name ? h('span', { className: 'pbx-id' }, p.id) : null),
          ok
            ? h('div', { className: 'pbx-amount' }, formatMoney(p.amount, p.currency))
            : h('span', { className: 'pbx-status', 'data-status': p.status || 'error' },
                h('span', { className: 'pbx-dot' }), t('status_' + (p.status || 'error')))),
        ok ? h('div', { className: 'pbx-scope' }, scopeLabel(p, t)) : null,
        ok ? h(Breakdown, { items: p.breakdown, currency: p.currency }) : null,
        ok && p.note ? h('p', { className: 'pbx-note' }, p.note) : null,
        ok && p.stale ? h('p', { className: 'pbx-note' }, staleNoteText(p, t)) : null,
        !ok && p.error ? h('p', { className: 'pbx-note' }, p.error) : null,
        !ok && p.hint ? h('p', { className: 'pbx-hint' }, p.hint) : null,
        meta.length ? h('div', { className: 'pbx-meta' }, meta) : null,
        hostMeta.length ? h('div', { className: 'pbx-meta' }, hostMeta) : null,
          h('div', { className: 'pbx-card-actions' },
            (!ok || p.amountKind === 'used')
              ? h('button', {
                  type: 'button', className: 'pbx-btn pbx-btn-mini',
                  onClick: () => props.onCopy(p.id, snippet),
                }, copied ? t('copied') : (copyFailed ? t('copyFailed') : t('copyConfig')))
              : h('span', { className: 'pbx-meta' }, p.baseURL || ''),
            ok && p.amountKind !== 'used'
              ? h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: () => props.onConfigure(p.id, 'custom') }, t('switchToCustom'))
              : h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: () => props.onConfigure(p.id, p.loginSupported === false ? 'custom' : 'form') }, t('configureBalance')),
            h('span', { className: 'pbx-meta' }, t('configKey') + ': providers.' + p.id)),
        (!ok || usedOnly || Boolean(props.panelMode))
          ? h(NewApiLoginPanel, { key: p.id + ':' + (props.panelMode || 'auto'), t, provider: p, onSaved: props.onSaved, onClose: props.onPanelClose || null, forceCustom: (props.panelMode === 'custom') || (customHinted && !loginSupported) })
          : null)
    }

    function BalanceSettings(props) {
      const t = props && props.t ? props.t : (k) => k
      const state = useBalanceSnapshot(true)
      const snap = state.snap
      const loading = state.loading
      const refreshing = state.refreshing
      const error = state.error
      const load = state.load
      const [copied, setCopied] = useState(null)
      const [reloadTick, setReloadTick] = useState(0)
      // Per-card configuration mode: 'form' (New-API auto/manual) or 'custom'.
      const [panelModes, setPanelModes] = useState({})
      const copyTimer = useRef(null)
      useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])
      const onSaved = useCallback(() => { setReloadTick((n) => n + 1) }, [])
      const onConfigure = useCallback((id, mode) => {
        setPanelModes((prev) => { const next = { ...prev }; if (mode) next[id] = mode; else delete next[id]; return next })
      }, [])
      useEffect(() => {
        if (reloadTick === 0) return undefined
        // Non-forced reads: the first one after the plugin reload hits the provider,
        // the rest are served from the Host cache. The Host also rate-limits bursts.
        const timers = [1500, 4000, 8000].map((delay) => setTimeout(() => { load(false) }, delay))
        return () => { for (const timer of timers) clearTimeout(timer) }
      }, [reloadTick, load])
      const onCopy = useCallback(async (id, text) => {
        const ok = await copyText(text)
        setCopied(ok ? id : '!' + id)
        if (copyTimer.current) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => setCopied(null), 2200)
      }, [])
      const cfg = snap && snap.config ? snap.config : { refreshIntervalSec: 30 }

      const children = []
      children.push(h('div', { className: 'pbx-head', key: 'head' },
        h('div', null,
          h('h2', { className: 'pbx-title' }, t('title')),
          h('p', { className: 'pbx-sub' }, t('subtitle'))),
        h('div', { className: 'pbx-head-actions' },
          snap ? h('span', { className: 'pbx-updated' }, fmt(t, 'updatedAt', { time: formatTime(snap.updatedAt) })) : null,
          h('button', {
            type: 'button', className: 'pbx-btn pbx-btn-primary', disabled: refreshing,
            onClick: () => load(true),
          }, refreshing ? t('refreshing') : t('refresh')))))
      if (error) {
        children.push(h('div', { className: 'pbx-error-banner', key: 'error' },
          h('span', null, fmt(t, 'errorBanner', { msg: error })),
          h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: () => load(false) }, t('retry'))))
      }
      if (loading && !snap) {
        children.push(h('div', { className: 'pbx-skeleton', key: 'loading' },
          h('span', { className: 'pbx-spinner' }), t('loading')))
      }
      if (snap) {
        children.push(h(CurrentCard, { key: 'current', snap, t }))
        children.push(h('div', { className: 'pbx-section-title', key: 'section' }, fmt(t, 'allProviders', { n: snap.providers.length })))
        if (snap.providers.length === 0) {
          children.push(h('p', { className: 'pbx-empty', key: 'empty' }, t('noProviders')))
        } else {
          const currentId = snap.current ? snap.current.provider : null
          for (const p of snap.providers) {
            children.push(h(ProviderCard, {
              key: p.id, provider: p, t, isCurrent: p.id === currentId, copied, onCopy, onSaved,
              panelMode: panelModes[p.id] || '', onConfigure, onPanelClose: () => onConfigure(p.id, ''),
            }))
          }
        }
        children.push(h('p', { className: 'pbx-note', key: 'note-official' }, t('officialNote')))
        children.push(h('p', { className: 'pbx-note', key: 'note-footer' }, fmt(t, 'footerNote', { sec: cfg.refreshIntervalSec })))
      }

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', { className: 'pbx-page' }, children))
    }

    function DockChip(props) {
      const t = props && props.t ? props.t : (k) => k
      // The session's own projection updates the moment the user switches model
      // in the composer, so the chip follows the session rather than only the default.
      const selectionProjection = typeof props.useProjection === 'function'
        ? props.useProjection('modelSelection')
        : undefined
      const sessionSelection = selectionProjection && selectionProjection.next ? selectionProjection.next : null
      const [snap, setSnap] = useState(null)
      const [disabled, setDisabled] = useState(false)
      const [refreshTick, setRefreshTick] = useState(0)

      const activeProviderId = sessionSelection && sessionSelection.provider
        ? sessionSelection.provider
        : (snap && snap.current ? snap.current.provider : null)
      const activeModel = sessionSelection && sessionSelection.model
        ? sessionSelection.model
        : (snap && snap.current ? snap.current.model : '')
      const hasSnap = Boolean(snap)

      useEffect(() => {
        const listener = () => setRefreshTick((n) => n + 1)
        balanceRefreshBus.listeners.add(listener)
        return () => { balanceRefreshBus.listeners.delete(listener) }
      }, [])

      // Provider switched in this session: re-query just that route and update
      // its card. The chip already renders the new provider's last known card
      // from `snap` while this request runs, so switching feels immediate.
      useEffect(() => {
        if (!activeProviderId || !hasSnap) return undefined
        let cancelled = false
        ;(async () => {
          try {
            if (!snap.providers.some((x) => x.id === activeProviderId)) {
              // A route added since the last snapshot: load a fresh snapshot once.
              const value = await rpc('snapshot', { force: true })
              if (!cancelled && value) setSnap(value)
              return
            }
            const result = await rpc('refreshOne', { providerId: activeProviderId })
            if (cancelled || !result || !result.provider) return
            setSnap((prev) => {
              if (!prev) return prev
              return Object.assign({}, prev, {
                providers: prev.providers.map((x) => (x.id === result.provider.id ? result.provider : x)),
                updatedAt: Date.now(),
              })
            })
          } catch (err) { /* keep the cached card; the next poll catches up */ }
        })()
        return () => { cancelled = true }
      }, [activeProviderId, hasSnap])

      useEffect(() => {
        if (disabled) return undefined
        let alive = true
        let timer = null
        let failures = 0
        const schedule = (sec) => { if (alive) timer = setTimeout(tick, sec * 1000) }
        async function tick() {
          let nextSec = 45
          if (document.visibilityState !== 'visible') { schedule(15); return }
          try {
            const value = await rpc('snapshot', {})
            if (!alive) return
            if (value && value.config && value.config.dockChip === false) { setDisabled(true); return }
            setSnap(value)
            failures = 0
            nextSec = (value && value.config && value.config.refreshIntervalSec) || 45
          } catch (err) {
            // Keep the last snapshot; retry quickly at first (the plugin row may be
            // reloading after a config save), then back off.
            failures += 1
            nextSec = Math.min(60, Math.pow(2, failures))
          }
          schedule(failures > 0 ? nextSec : Math.max(15, nextSec))
        }
        tick()
        const onVisible = () => {
          if (document.visibilityState === 'visible') { if (timer) clearTimeout(timer); tick() }
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => { alive = false; if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible) }
      }, [disabled, refreshTick])

      if (disabled || !snap || !activeProviderId) return null
      const p = snap.providers.find((x) => x.id === activeProviderId)
      if (!p) return null

      let valueText
      let prefix = t('chipBalance')
      if (p.status === 'ok') {
        valueText = formatMoney(p.amount, p.currency)
        if (p.amountKind === 'used') prefix = t('chipUsed')
      }
      else if (p.status === 'unconfigured') valueText = t('chipUnconfigured')
      else if (p.status === 'unsupported') valueText = t('chipUnsupported')
      else valueText = t('chipError')

      const tip = [p.name + (activeModel ? ' · ' + activeModel : '')]
      if (p.status === 'ok') tip.push(scopeLabel(p, t))
      if (p.status === 'ok' && Array.isArray(p.breakdown)) {
        for (const b of p.breakdown) tip.push(b.label + ': ' + formatMoney(b.amount, b.currency || p.currency))
      }
      if (p.status !== 'ok' && p.error) tip.push(p.error)
      if (p.hint) tip.push(p.hint)
      if (p.stale) tip.push(staleNoteText(p, t))

      return h(React.Fragment, null,
        h('style', null, DOCK_CSS),
        h('button', {
          type: 'button', className: 'pbx-dock', 'aria-haspopup': 'dialog',
          title: tip.join('\n') + '\n' + t('chipClickHint'),
          onClick: () => openBalanceDialog(snap, p.id, activeModel),
        },
          h('span', { className: 'pbx-dock-dot', 'data-status': p.stale ? 'stale' : (p.status || 'error') }),
          h('span', null, p.name + ' · ' + prefix + ' ' + valueText)))
    }

    /**
     * Modal rendered in the frame-wide `shell.overlay` slot. Clicking the composer
     * chip opens it; the user fills the New-API token + UID here and sees the
     * balance appear without leaving the conversation.
     */
    function BalanceDialogHost(props) {
      const t = props && props.t ? props.t : (k) => k
      const dialog = useBalanceDialog()
      const open = dialog.open
      const providerId = dialog.providerId
      const [live, setLive] = useState(null)
      const [snapshotFailed, setSnapshotFailed] = useState(false)
      const [dialogConfigMode, setDialogConfigMode] = useState(false)
      const sessionRef = useRef(0)

      const snap = live || dialog.snapshot
      const p = snap && snap.providers ? snap.providers.find((x) => x.id === providerId) : null
      const openModel = dialog.model || ''

      useEffect(() => {
        setDialogConfigMode(Boolean(dialog.forceConfig))
      }, [dialog.open, providerId])

      useEffect(() => {
        if (!open) { sessionRef.current += 1; return undefined }
        const session = ++sessionRef.current
        setLive(dialog.snapshot || null)
        setSnapshotFailed(false)
        ;(async () => {
          try {
            const value = await rpc('snapshot', {})
            if (sessionRef.current === session) { setLive(value); setSnapshotFailed(false) }
          } catch (err) {
            if (sessionRef.current === session) setSnapshotFailed(true)
          }
        })()
        return undefined
      }, [open, providerId])

      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') { try { event.stopPropagation() } catch (err) { /* ignore */ } closeBalanceDialog() }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [open])

      if (!open) return null

      const titleName = p ? p.name : (providerId || '')
      const subtitle = titleName
        ? fmt(t, 'dialogSub', { name: titleName }) + (openModel ? ' · ' + openModel : '')
        : ''

      const recheck = async (session) => {
        try {
          const value = await rpc('snapshot', {})
          if (sessionRef.current !== session) return
          setLive(value); setSnapshotFailed(false)
        } catch (err) { /* route may still be reloading; the next attempt retries */ }
      }

      const handleSaved = () => {
        const session = sessionRef.current
        balanceRefreshBus.emit()
        // The plugin row reloads after its config changes; re-read once the route is back.
        for (const delay of [1200, 2600, 4500, 7000, 10000, 14000]) {
          setTimeout(() => { if (sessionRef.current === session) recheck(session) }, delay)
        }
      }

      const loginSupported = p ? p.loginSupported !== false : true
      const showResult = p && p.status === 'ok' && (p.amountKind !== 'used' || !loginSupported) && !dialogConfigMode
      const body = []
      if (!p) {
        body.push(h('p', { className: 'pbx-note', key: 'none' }, snapshotFailed && !dialog.snapshot ? t('loading') : t('dialogNoProvider')))
      } else if (showResult) {
        body.push(h('div', { className: 'pbx-modal-body', key: 'ok' },
          h('div', { className: 'pbx-name-wrap' },
            h('span', { className: 'pbx-badge pbx-badge-current' }, t('currentBadge')),
            p.presetLabel ? h('span', { className: 'pbx-badge' }, p.presetLabel + (p.adapterSource === 'config' ? ' · ' + t('manual') : '')) : null),
          h('div', { className: 'pbx-amount' }, formatMoney(p.amount, p.currency)),
          h('div', { className: 'pbx-scope' }, scopeLabel(p, t)),
          h(Breakdown, { items: p.breakdown, currency: p.currency }),
          p.note ? h('p', { className: 'pbx-note' }, p.note) : null,
          p.stale ? h('p', { className: 'pbx-note' }, staleNoteText(p, t)) : null,
          h('div', { className: 'pbx-meta' },
            p.keyRef ? h('span', null, t('keySource') + ': ', h('code', null, p.keyRef)) : null,
            p.checkedAt ? h('span', null, t('checkedAt') + ' ' + formatTime(p.checkedAt)) : null,
            typeof p.latencyMs === 'number' && p.latencyMs > 0 ? h('span', null, p.latencyMs + ' ms') : null),
          h('div', { className: 'pbx-card-actions' },
            h('button', { type: 'button', className: 'pbx-btn pbx-btn-primary pbx-btn-mini', onClick: closeBalanceDialog }, t('dialogDone')),
            h('button', { type: 'button', className: 'pbx-btn pbx-btn-mini', onClick: () => { recheck(sessionRef.current) } }, t('dialogRefresh')),
            h('button', { type: 'button', className: 'pbx-linkbtn', onClick: () => { setLive(null); setDialogConfigMode(true) } }, t('configBalance')))))
      } else {
        const usedOnly = p.status === 'ok' && p.amountKind === 'used'
        const formChildren = []
        if (usedOnly) {
          formChildren.push(h('div', { className: 'pbx-row', key: 'used' },
            h('div', { className: 'pbx-scope' }, scopeLabel(p, t)),
            h('div', { className: 'pbx-amount' }, formatMoney(p.amount, p.currency))))
          if (p.note) formChildren.push(h('p', { className: 'pbx-note', key: 'used-note' }, p.note))
          if (p.stale) formChildren.push(h('p', { className: 'pbx-note', key: 'used-stale' }, staleNoteText(p, t)))
        } else {
          formChildren.push(h('span', { className: 'pbx-status', 'data-status': p.status || 'error', key: 'status' },
            h('span', { className: 'pbx-dot' }), t('status_' + (p.status || 'error'))))
          if (p.error) formChildren.push(h('p', { className: 'pbx-note', key: 'err', style: { margin: 0 } }, p.error))
          if (p.hint) formChildren.push(h('p', { className: 'pbx-hint', key: 'hint' }, p.hint))
        }
        formChildren.push(h(NewApiLoginPanel, {
          key: providerId + (dialogConfigMode ? ':config' : ''), t, provider: p, onSaved: handleSaved,
          onClose: dialogConfigMode ? closeBalanceDialog : null, forceCustom: dialogConfigMode || dialog.forceCustom,
        }))
        body.push(h('div', { className: 'pbx-modal-body', key: 'form' }, formChildren))
      }

      return h(React.Fragment, null,
        h('style', null, CSS + '\n' + DOCK_CSS + '\n' + MODAL_CSS),
        h('div', { className: 'pbx-modal-backdrop', onMouseDown: (e) => { if (e.target === e.currentTarget) closeBalanceDialog() } },
          h('div', { className: 'pbx-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('dialogTitle') },
            h('div', { className: 'pbx-modal-head' },
              h('div', null,
                h('h3', { className: 'pbx-modal-title' }, t('dialogTitle')),
                subtitle ? h('p', { className: 'pbx-modal-sub' }, subtitle) : null),
              h('button', { type: 'button', className: 'pbx-modal-close', 'aria-label': t('dialogClose'), onClick: closeBalanceDialog }, '×')),
            body)))
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'provider-balance: dictionaries')
      const t = ctx.locale.bind(NS)
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'provider-balance',
        order: 11,
        label: () => t('nav'),
        inject: () => ({ t }),
      }, BalanceSettings))
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'provider-balance-chip',
        order: 80,
        inject: () => ({ t }),
      }, DockChip))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'provider-balance-dialog',
        order: 90,
        inject: () => ({ t }),
      }, BalanceDialogHost))
    }

    return { name: 'dsh-provider-balance', inject: ['slots', 'locale'], apply }
  },
})
