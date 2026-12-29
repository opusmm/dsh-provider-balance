# 模型余额 · dsh-provider-balance

## 从本仓库安装（v0.4.0）

- DSH 插件页 → 添加插件，输入 GitHub 链接：`https://github.com/opusmm/dsh-provider-balance`
- 或用 Release 安装包：
  `dsh plugin --profile web add https://github.com/opusmm/dsh-provider-balance/releases/download/v0.4.0/dsh-provider-balance-0.4.0.tgz`
- 使用说明见仓库内《使用说明书.md》；安装包已去掉 `private` 标记以便发布。

DeepSeek Harness 插件：自动发现「设置 → 模型」里已配置的模型提供商路由，查询并展示每个提供商自己的余额 / 额度。

- **设置页**：`设置 → 模型余额`，每个提供商一张卡片；当前默认模型所属提供商标记「当前」。
- **输入框下方**：小标签实时显示**当前会话所选模型**所属提供商的额度（`config.dockChip: false` 可关闭）。它订阅会话的 `modelSelection` 投影：你在输入框旁一切换模型/提供商，标签立即切到新提供商，同时只对这一家发一次强制刷新（`refreshOne`），不需要手动刷新。
- **点击小标签**：弹出对话框；额度不可用或只有「已用」时，直接在对话框里登录站点账号即可，无需去设置页或改 YAML。
- **429 / 超时 / 断网时的表现**：Host 会保留每个提供商**上次成功查询的结果**。遇到 HTTP 429、5xx、超时或网络错误时，标签与卡片继续显示上次余额并标注「上次成功结果，将于 HH:mm 左右自动重试」，不会把余额替换成报错。同时对该提供商进入冷却期（优先采用响应里的 `Retry-After`，否则 15s 起指数退避，上限 5 分钟），冷却期内所有轮询和刷新都不再打上游；6 秒内的连续刷新 / 切换只读最近结果，不重复请求。默认轮询间隔放宽为 60 秒、缓存 45 秒；保存配置后的重查也改为非强制读取并合并。
- **自动发现**：读取 `@deepseek-ai/dsh-llm-pi-ai` 的 `providers` 字典、`@deepseek-ai/dsh-llm-pi-ai/provider` 行、`@deepseek-ai/dsh-llm-deepseek` 行以及 `llm` 服务上已注册的路由；也可以在插件配置里补充/覆盖任何提供商。

## 查询层级（自动按顺序尝试）

### 第 1 层：零输入 —— 用现有 `sk-` Key 查「密钥额度」

未显式指定 `preset` 的 OpenAI 兼容中转站会得到 `preset: auto`，依次尝试：

1. **`new-api-token`**：`GET {origin}/api/usage/token/`（兼容无尾斜杠），`Authorization: Bearer sk-...`。
   - 普通有限额度 Key：显示 `total_available / quota_per_unit` 的**密钥剩余额度**（附带总额度、累计已用），卡片与标签注明「密钥剩余额度（令牌级，非账户钱包）」。
   - 站点开启 `AllowUserQuotaQuery` 并在响应里返回 `user_quota`：自动升级显示**账户余额**。
   - Key 是无限额度（`unlimited_quota: true`）：只显示**累计已用**并注明「密钥为无限额度」，不把哨兵值当余额；此时卡片与弹窗会提供账号登录入口去查账户余额。
   - `quota_per_unit` / 币种自动从站点公开的 `/api/status` 读取（常见默认为 500000 / USD），不用手填。
2. **`openai-billing`**：`GET {v1}/dashboard/billing/subscription` + `/usage`，兼容旧版 OpenAI 账单接口；`subscription` 返回 404/405/501 或格式不符时自动回退至 `GET {v1}/dashboard/billing/credit_grants`；`hard_limit_usd >= 1e7` 视为无限额度哨兵值，显示「不支持自动查询」。
3. **`litellm`**：`GET {origin}/key/info`（LiteLLM Proxy 虚拟 Key），支持有预算上限（显示剩余）及无上限（显示累计已用）。

所有自动探测失败时，卡片会显示「不支持自动查询 / 未适配」，并提示用第 2 层登录或 `custom` 预设。

### 第 2 层：账号级余额 —— 自动登录（弹窗 / 设置页卡片里均有）

当第 1 层拿不到余额（无限额度 Key、接口未开放、非标准站点）时：

**A. 站点账号密码登录（推荐）**

弹窗里填 `站点网址`、`账号`、`密码`，点「登录并获取余额」：

1. 读取 `GET /api/status` 判断登录方式（`password_login_enabled`、`turnstile_check`、`password_login_encryption_enabled`）与换算参数。
2. 无验证时直接 `POST /api/user/login`：
   - 老版 / 魔改版 New-API：返回 `access_token`（或 `token`）+ `id` → 直接作为 Bearer + `New-Api-User` 调 `/api/user/self` 验证并保存；
   - 新版 rc.22+ AuthBundle：登录返回约 15 分钟的 Bearer + HttpOnly refresh cookie；插件立刻用 Bearer 调 `GET /api/user/token` 换长期管理令牌（PAT）后再保存，并校验 `/api/user/self`。
3. 密码只在本次登录请求里使用，**不保存、不写日志、不回显**；最终只把令牌写入 DSH 凭据存储，配置里只写凭据引用名（`PROVIDER_BALANCE_<ID>_TOKEN`）、数字 UID、`quotaPerUnit`、`currency`。

**B. 需要验证码 / 两步验证 / 第三方登录时：临时浏览器窗口**

当 `/api/status` 显示需要验证、登录返回验证码/2FA 提示、或密码登录被关闭（只允许 GitHub/LinuxDo 等 OAuth）时，自动打开系统里的 Chromium 系浏览器：

- 选择顺序：环境变量 `PROVIDER_BALANCE_BROWSER` 指定的可执行文件 → **系统默认浏览器（仅当它是 Chromium 系：Chrome / Edge / Brave / Opera / Vivaldi 等）** → 任意已安装的 Chromium 系浏览器（Windows 上兜底 Edge）→ 都没有则提示改用手动填写访问令牌。
- 使用临时用户目录（`dsh-pbx-login-*`）与独立进程启动，**不触碰你日常浏览器的 Cookie、书签与登录态**；通过本机随机端口的 CDP 控制，无额外 npm 依赖。
- 你在弹出的窗口里照常登录、过验证码 / 2FA / OAuth；插件每 2 秒轮询该页面，从 `localStorage/sessionStorage`（老版）或 `POST /api/user/auth/refresh` + `GET /api/user/token`（rc.22+）获取令牌与 UID，校验 `/api/user/self` 后自动关闭窗口、保存凭据并刷新余额。
- 等待超时 5 分钟；关闭弹窗 / 点「取消登录」会结束并关闭该临时窗口。

**C. 手动填写（保留的后路）**

弹窗里点「改用系统访问令牌 + UID 手动填写」：`站点个人设置 → 系统访问令牌`（或从浏览器登录态 `localStorage.user.access_token` / Network 请求头里取）+ 数字 UID。适用于登录接口被魔改、站点拒绝自动化浏览器、或你只想粘贴令牌的情况。

### 第 3 层：任意非 New-API 站点（通用双引擎 + `custom` 预设）

面板打开时会先问站点自己是什么协议：`GET {origin}/api/status`（以及无凭据的 `/api/user/self`）里出现 `quota_per_unit` / `system_name` / `quota_display_type` 等 New-API 系特征字段，就判定为 New-API，保留账号密码表单；站点有响应但一个特征都没有（例如 `console.example.com` 返回纯文本 404），就直接切到非 New-API 面板并预填控制台地址；站点不可达则判为未知、保持当前面板不乱切。

非 New-API 面板按复杂度提供 3 层入口：

1. **连接控制台（通用双引擎，推荐）**：填入控制台网址后点击「打开控制台获取余额」，在临时 Chromium 窗口里正常登录，然后点右上角悬浮条的「选定余额」点一下页面上显示的余额数字（或直接在插件里输入看到的余额数字）：
   - **引擎 1（首选，零浏览器开销）**：自动拿数值反查登录期间捕获到的 JSON 接口（含 `HttpOnly` Cookie、常见倍率 `/100`、`/1000`、`/500000` 及 `total - used` 差值），**脱离浏览器执行实时 HTTP 验证**，验证通过后保存为普通 `preset: custom` 配置并清理临时目录。
   - **引擎 2（通用兜底，`preset: browser-dom`）**：当站点为纯 SSR 页面无 JSON 接口、或受 Cloudflare/WAF/签名保护无法脱离浏览器直连时，自动保留持久化登录态目录，并按较低频率（默认 5 分钟缓存）通过短生命周期无头 Chromium 读取余额元素后立即退出。可在卡片上点击「清除登录态」或「恢复自动探测」。
2. **粘贴浏览器请求（折叠区）**：支持 `Copy as cURL`（bash / cmd）、`Copy as fetch`、`Copy as PowerShell`（`Invoke-WebRequest` / `WebRequestSession` Cookie），自动保留 POST `body`、关键请求头（如 `x-csrf-token`、`x-org-id`）、多段 Cookie（`name: "*"`）及 query 参数脱敏；可选填「当前页面看到的余额」精准反查字段与换算倍率。
3. **高级手动配置（折叠区）**：包含完整 `custom` 字段（`responsePath` / `currencyPath` 支持数组索引如 `data.list[0].currency`），提供「测试接口」保存前实测预览及「恢复自动探测」按钮；编辑已有配置时自动回显非敏感字段并保留已存凭据引用。

站点能显示余额，它的网页就会调某个接口。F12 → Network 找到该请求后，在插件配置 `providers.<id>` 下用 `preset: custom` 映射。**也可以在界面里填**：设置页卡片或弹窗点「配置查询方式 → 改用自定义余额接口」，填完保存即生效（令牌进 DSH 凭据存储，配置里只留引用名）。

```yaml
- id: provider-balance
  config:
    refreshIntervalSec: 60   # 页面 / 标签轮询间隔，5–3600（默认 60）
    cacheTtlSec: 45          # Host 内存缓存，0–600（默认 45）
    timeoutMs: 10000         # 单次查询超时，1000–30000
    dockChip: true           # 是否在输入框下方显示当前提供商余额
    providers:
      my-relay:
        preset: custom
        apiKeyEnv: MY_RELAY_API_KEY     # 凭据引用名（环境变量名 / DSH 凭据名）
        url: "{baseURL}/credits"        # 占位符见下
        amount: "data.total_credits - data.total_usage"
        currencyPath: "data.currency"    # 或直接写 currency: CNY
        breakdown:
          - label: 累计额度
            path: data.total_credits
          - label: 已使用
            expr: data.total_usage
```

#### 不用看懂 JSON：粘贴一条请求就自动填好

自定义表单顶部有「粘贴浏览器里的请求」：

1. 在站点控制台按 F12 → Network，刷新页面或点开余额区域；
2. 找到返回余额数字的那条请求（右键 → Copy → Copy as cURL，或 Copy as fetch）；
3. 粘进插件，点「解析并自动填充」。

Host 会做三件事：解析 cURL / fetch（bash、cmd、PowerShell 都认）、用请求自带的凭据重放一次、扫描响应 JSON 里像余额的数字字段并打分排序。得分最高的字段自动填进「余额字段」，其余候选以一排小按钮列出（带当前值），点一下即可换选；币种字段同样自动识别。凭据只存进 DSH 凭据存储，页面只看到末四位。

复现不了请求时（例如令牌过期返回 401、响应不是 JSON、找不到数字字段），插件会直说下一次该换哪条请求，而不是让你自己猜。

#### 控制台地址与 API 地址分离

不少中转站的控制台和推理 API 是两个域名（例如控制台 `https://console.example.com`、API `https://api.example.com/v1`）。`baseURL` 是 DSH 发模型请求用的地址，插件不会改动它；余额相关的地址单独放在 `consoleURL` 里：

```yaml
      ak:
        preset: custom
        consoleURL: "https://console.example.com"              # 控制台域名，仅余额查询用
        url: "{consoleURL}/api/v1/auth/me"            # {consoleURL} 指向上面这一行
        amount: "data.balance"
        currencyPath: "data.currency"
        auth:
          type: header
          name: X-API-Key
          tokenEnv: AK_CONSOLE_TOKEN                  # 凭据引用名
```

`url` 可用占位符：`{baseURL}` 路由的 API 地址（去掉尾部 `/`）、`{consoleURL}` 控制台地址、`{origin}` API 地址的 scheme+host；也可以直接写完整 `https://…`。

#### 认证方式（`auth`）

| `auth.type` | 行为 | 额外字段 |
| --- | --- | --- |
| `bearer`（默认） | `Authorization: Bearer <token>` | `token` 或 `tokenEnv` |
| `header` | 自定义请求头 | `name`（头名）、`prefix`（可选，`{token}` 会被替换） |
| `query` | 追加到查询参数 | `name`（参数名，默认 `key`） |
| `cookie` | `Cookie: <name>=<token>`；`name: "*"` 时直接发送多段 Cookie 原文 | `name`（Cookie 名，多段填 `*`） |
| `none` | 不带认证 | — |

令牌取值优先级：`auth.token` → `auth.tokenEnv`（环境变量 / 凭据引用）→ 该提供商自己的推理 Key。当 `auth.type: none` 或提供了自带令牌时，不需要配置推理 Key 也能查询。

#### 其他 `custom` 字段

| 字段 | 说明 |
| --- | --- |
| `method` | `GET`（默认）/ `POST` / `PUT` / `PATCH` |
| `body` | 仅非 GET 时使用；字符串原样发送，对象自动 `JSON.stringify` |
| `responsePath` | 读字段前先剥的响应根路径，例如 `data` |
| `amount` | 余额字段表达式，必填 |
| `currency` / `currencyPath` | 固定币种 / 从响应里读币种 |
| `breakdown` | 明细行，`{ label, path 或 expr, currency }` |
| `headers` | 额外静态请求头 |

已有适配器：

| `preset` | 请求 | 口径 |
| --- | --- | --- |
| `auto`（未知兼容站默认） | 先 `new-api-token`，再 `openai-billing` | 自动 |
| `new-api-token` | `GET {origin}/api/usage/token/`（Bearer `sk-` Key） | 密钥额度 / `user_quota` 账户额度 / 无限额度时仅已用 |
| `new-api` | `GET {origin}/api/user/self`（Bearer 访问令牌 + `New-Api-User: UID`） | 账户余额 |
| `openai-billing` | `GET {v1}/dashboard/billing/subscription` 与 `/usage` | 有限额度为 `hard_limit_usd - total_usage/100`；`>= 1e7` 视为哨兵值 |
| `deepseek` | `GET {origin}/user/balance` | `balance_infos[].total_balance`（充值 / 赠金明细） |
| `openrouter` | `GET {origin}/api/v1/credits` | `total_credits - total_usage`（USD） |
| `siliconflow` | `GET {origin}/v1/user/info` | `data.totalBalance`（CNY） |
| `moonshot` | `GET {origin}/v1/users/me/balance` | `data.available_balance`（CNY） |
| `custom` | 配置的 `url` | 由 `amount` / `currency` / `currencyPath` / `breakdown` 描述 |

`new-api` / `new-api-token` / `custom` 额外字段：`quotaPerUnit`（默认 500000）、`currency`（默认 USD；`new-api` 时优先于站点 `quota_display_type` 的自动读取）、`url`、`userId` / `userIdEnv`、`headers`、`consoleURL`。`amount` 表达式支持数字、JSON 路径（`data.list[0].balance`）、`+ - * / ( )` 与 `min / max / abs / round`，只做 JSON 字段读取与数值算术，不能执行代码。

显式 `preset` 仍可用 `preset: deepseek | openrouter | ...` 覆盖自动识别；`preset: none` 隐藏该提供商。

### 字段说明与凭据

- `apiKeyEnv`：凭据引用名，不要直接写 Key。`new-api` 下它指向系统访问令牌 / Auto 登录拿到的 PAT；`new-api-token` 下指向推理 `sk-` Key。
- 启动浏览器登录前无需任何环境变量；想指定浏览器可设 `PROVIDER_BALANCE_BROWSER=<可执行文件路径>`。
- 修改 `cordis.patch.yml` 或由插件自动写入 `config.providers.<id>` 后，插件行会重载；弹窗 / 卡片会自动重查数次（约 1.4–14 秒）并刷新，无需手动刷新。若配置文件是手动改的且未生效，在「插件」页重新启用一次本插件或重启 DSH。

## 安全与隐私

- 查询只在 Host 端发起，Client 只访问同源的 `POST /provider-balance/rpc`（要求已认证的 owner；未认证请求被 Web 服务器拒绝）。
- 页面只拿到：提供商名称、baseURL（去掉 query / 用户信息）、适配器、是否已配置密钥、额度 / 余额、错误信息、时间与耗时。**密钥值、密码、请求头值、上游响应体都不会返回页面**，也不会写入日志或磁盘。
- 自动登录的账号密码只存在于当次 RPC 请求的内存中，用于向 `站点网址` 发起的登录请求；HTTPS 以外仅允许 localhost / 127.0.0.1。登录成功后立即丢弃密码，只保留令牌。
- 令牌存 `ctx.credentials.set('PROVIDER_BALANCE_<ID>_TOKEN', token)`（DSH 自有凭据存储）；配置文件中只有引用名与 UID。
- 浏览器回退使用临时 profile 目录，退出后清理；轮询脚本只向站点同源发起 `/api/user/self`、`/api/user/auth/refresh`、`/api/user/token`。
- 查询结果只存在 Host 进程内存；插件停用后 RPC 路由、所有界面入口与进行中的浏览器会话一并清理。

## 已知限制

- **DeepSeek 官方账号**：从「设置 → 账户」登录的 DeepSeek 账号（`platform.deepseek.com`）属于 DSH 内置账号体系，本插件不再对它弹出 New-API 登录框，而是直接调用 DSH 自己的账号服务读取充值余额、赠金余额并显示合计；未登录时提示去「设置 → 账户」登录。`deepseek-official`（API Key 路由）先查该路由引用的密钥（`apiKeyEnv`）；如果配置里 DEEPSEEK_API_KEY 还没被 DSH 认到，而凭据存储里确实有 `DEEPSEEK_API_KEY`，插件会自动补查一次并把该值的 ref 显示出来；仍拿不到余额时回退显示已登录的平台账号余额。DeepSeek API Key 的余额仍走 `api.deepseek.com/user/balance`。
- `new-api-token` 的「密钥额度」不等于账户钱包；无限额度 Key 只能显示已用，需第 2 层登录才能拿账户余额。
- 自动登录按 New-API / One-API 系协议实现；One-API 老版本或魔改站点可能没有 refresh / PAT 接口，此时会尽量保留可验证的令牌并提示可能过期，或退回手动模式。
- 新版站点若 `GET /api/user/token` 被禁，只能拿到约 15 分钟的短令牌（`durable: false`，界面提示可能失效）；到期后重新登录一次即可。
- 浏览器回退需要 Chromium 系浏览器；系统默认浏览器是 Firefox / Safari 且未装其他 Chromium 浏览器时只能手动粘贴令牌。Firefox / Safari 自动化未实现。
- 验证码 / 2FA 不自动破解，一律由你在临时浏览器窗口中手动完成；部分站点风控可能拒绝自动化浏览器（可用手动模式）。
- 一个路由只解析一个 Key；同一提供商的多个账号 / 多把 Key 需拆成多行 provider 配置。
- `openai-billing` 的 `hard_limit_usd` 语义由网关决定；无限额度哨兵值不显示为余额。

## 开发与测试

```powershell
# 全部离线测试（本地 mock HTTP + 无头 Chrome 验证浏览器抓取流程，不访问真实提供商）
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE --test .\test\adapters.test.mjs .\test\newapi-auth.test.mjs .\test\host-rpc.test.mjs .\test\client-registration.test.mjs .\test\browser-login.test.mjs .\test\rate-limit.test.mjs .\test\deepseek-account.test.mjs
& $env:DSH_NODE_EXECUTABLE --check .\index.js
& $env:DSH_NODE_EXECUTABLE --check .\client.js
```

目录：`index.js`（Host）、`client.js`（Client）、`lib/adapters.js`（适配器与表达式）、`lib/discover.js`（路由发现与密钥解析）、`lib/newapi-auth.js`（New-API 登录 / 令牌 / 令牌额度解析）、`lib/browser-login.js`（CDP 浏览器回退）、`test/`。
