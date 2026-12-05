---
title: WebUI 登录（auth 块）
kind: current
triggers: [auth, 登录, password, TOTP, 恢复码, 引导码, bootstrap, github_oauth, gitee_oauth, microsoft_oauth, 口令, argon2id, 会话, cookie, CSRF, credentials.json, lockout, 出站代理, HTTPS_PROXY, NO_PROXY, avatar, refresh_token, SSRF, DNS, rebinding]
paths: [packages/config/src/auth.ts, packages/config/src/auth-strategies/registry.ts, packages/config/src/auth-strategies/password.ts, packages/config/src/auth-strategies/github.ts, packages/config/src/auth-strategies/gitee.ts, packages/config/src/auth-strategies/microsoft.ts, packages/config/src/auth-strategies/shapes.ts, packages/config/src/auth-strategies/avatar-ref.ts, packages/config/src/auth-strategies/match.ts, packages/config/src/auth-strategies/oauth-exchange.ts, packages/config/src/auth-strategies/index.ts, packages/config/src/auth-strategies/types.ts, packages/serve/src/auth/routes.ts, packages/serve/src/auth/oauth.ts, packages/serve/src/auth/avatar.ts]
---

# WebUI 登录（auth 块）

> 登录后端 / 口令 / TOTP / 会话的运维手册。**Origin 白名单与 redirect_uri 来源**见
> [config-origins](config-origins.md)；公网暴露边界见 [REVERSE-PROXY](REVERSE-PROXY.md)。

## 后端：策略注册表（kind 开放取值）

`auth.backends[].kind` 的合法值由登录策略注册表（`auth-strategies/registry.ts`）决定，
不在 types / validator 里枚举：现有 `password` / `github_oauth` / `gitee_oauth` / `microsoft_oauth`；
不写 kind 缺省 `github_oauth`。加 provider = 加一个策略文件 + 注册一行。

```yaml
auth:
  backends:
    - kind: password
      username: admin                          # 单用户，只用于展示与按账户限流
      password_hash_env: VESSEL_PASSWORD_HASH  # 可选：argon2id PHC 串
      totp_secret_env: VESSEL_TOTP_SECRET      # 可选：base32 TOTP 密钥
    - kind: github_oauth                       # gitee_oauth / microsoft_oauth 同形
      client_id: <OAuth App 的 client id>
      client_secret_env: VESSEL_GITHUB_OAUTH_SECRET   # 只写变量名，不写值
      allow_user_ids: [174765587]
  session: { idle_minutes: 30, absolute_hours: 12, persist: true }
```

- **不配 `auth.backends`（或 `enabled: false`）= 功能不存在**：回环照旧可用，前端不出现登录入口。
- `allow_user_ids` 语义**按 kind 走**：github = 数值 user id；microsoft = Graph `/me` 的 GUID
  （大小写不敏感）；gitee = 数值 id 或用户名。email 不作为身份。
- `client_secret` 只从 `client_secret_env` 读（validator 拒绝明文）；OAuth access token 用完即弃：
  不落盘、不进日志、不进错误文案。OAuth 后端必须配 `auth.public_origins`（见 [config-origins](config-origins.md)）。
- **出站代理（登录全链路四条腿：授权码换 token / 读用户 / refresh 换 token / avatar 代取）**：
  bun fetch 不读代理 env，缺省 fetch 路径把
  `HTTPS_PROXY`/`HTTP_PROXY`（小写变体亦认，大写优先，按目标协议选）显式传给 bun fetch 的
  `proxy` 选项；`NO_PROXY`/`no_proxy`（逗号分隔，`*` 全 bypass、主机名精确或域名后缀匹配）命中直连。
  四条腿同接一个共享 seam `fetchWithEnvProxy`（`auth-strategies/oauth-exchange.ts` 导出，
  serve 的 refresh 腿 `auth/oauth.ts` 与 avatar 代取 `auth/avatar.ts`——公开 CDN 与 Graph 取图
  两路径——缺省路径复用，勿另造第二套）。
  无新 config 键、无全局 fetch 注入；注入 `fetchImpl`（验收桩）原样保留；未设代理 env 时行为与直连逐字一致。直连
  login.microsoftonline.com 被 TLS 指纹拦截的部署（GFW/企业代理）设 env 即可登录，登录后续腿
  （refresh / avatar）不再超时。
- **avatar 代取 SSRF 闸（两道 + 逐跳 + pin，q-avatar-ssrf-dns-rebinding）**：url 形头像
  （IdP `avatar_url`，恶意/被 compromise IdP 可控）代取前过两道闸——①字面拒
  `isPublicHttpUrl`（同步字符串闸，localhost/`.localhost`/`.internal` + IP 字面段核）；
  ②DNS resolved IP 核 `assertPublicResolved`：`node:dns/promises` `lookup {all:true,verbatim:true}`
  取**全部** A/AAAA 逐条跑段核单源 `ipIsPrivate`（纯函数，字面/解析/逐跳共用勿副本），
  任一私网/保留/不可判 ⇒ 拒 `unsafe_url`；解析失败/超时/无记录一律 **fail-closed 拒**，绝不回落放行。
  必拒段：v4 `127/8、0/8、10/8、172.16/12、192.168/16、169.254/16（云元数据）、100.64/10（CGNAT）、
  224/4、240/4、255.255.255.255`；v6 `::1/128、::/128、fe80::/10、fc00::/7（精确位掩码）、
  ::ffff:0:0/96（剥内嵌 IPv4 再跑 v4 核）`。可选段（TEST-NET/基准/文档段、`ff00::/8`、`2001:db8::/32`）
  默认不纳入（裁点落地：过宽恐误拒罕见合法 CDN，需纳入另报 lead 裁）。
  redirect 改 `manual` **逐跳**过「字符串闸 + DNS 核」再跟随，自限 5 跳（头像 CDN 正常 ≤2 跳，
  超限 fail-closed 拒）；post-hoc 落点二次闸保留。**B2 pin 防 TOCTOU rebinding**：缺省 seam 路径
  fetch 直连已核 resolved IP（首个，verbatim OS 优选序；IPv6 字面写入 `URL.hostname` 前须加方括号——
  WHATWG setter 对裸 IPv6 静默 no-op，q-avatar-ssrf-ipv6-pin-fix），`Host` header / TLS SNI（`tls.serverName`）
  保原域名——核与连同一次解析结果，fetch 不再二次解析；bun 1.3.9 实证 Host/SNI/代理路径均通
  （B1 connect 钩子 bun fetch 不支持，实证忽略）。注入 `fetchImpl` 桩路径**不 pin**（URL/init 原样，
  桩无真实 socket）；`resolveImpl` 注入 seam additive（与 fetchImpl 同形，缺省 node:dns lookup），
  验收 harness 合成解析用。DNS 核仅缓存 miss 真要 fetch 时做（正缓存命中直返）；负缓存 5min 不动。
  闸只作用 avatar 代取一条路径；oauth token/user/refresh 端点 = config 信任边界（admin 设定），
  刻意不设此闸，共享 seam `fetchWithEnvProxy` 本体不动。
- 解析器（`auth.ts`）不抛错不读密钥：配置写了一半降级成「未启用登录」+ 告警，不把运维锁在外面。

## 口令后端

- **不生成任何默认口令**。两条合法路径：① 启动日志打印一枚**一次性引导码**（单次 + 10 分钟 TTL），
  打开 `http://127.0.0.1:<port>/#token=<引导码>` 换到设置会话（只能设口令、绑 TOTP）；
  ② 部署给 argon2id hash（`password_hash_env`），生成：
  `bun -e 'console.log(await Bun.password.hash(process.argv[1], { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 }))' '<口令>'`
- hash：**argon2id** `m=64MiB, t=3, p=1`（参数在 PHC 串里）；无 `Bun.password` 的运行时退回 scrypt
  （fail-closed）。明文不落盘、不进日志。
- **限速（双维度）**：每次失败同记 `ip:<addr>` 与 `acct:<用户名>`；第 n 次失败后等
  `min(250ms × 2^(n-1), 8s)`；15 分钟窗口累计 8 次 ⇒ 锁 15 分钟（任一维度锁定即拒绝）。
  状态落 `<dataDir>/auth/lockout.json`，**重启不清锁**。
- **不把自己锁死**：本机回环 + 平台 token 一条命令解锁（429 文案里带着）：
  `curl -fsS -X POST http://127.0.0.1:8642/auth/unlock -H "Authorization: Bearer $(vessel token show --purpose platform --allow-non-interactive)"`
  非回环或没带平台 token ⇒ 403/401。
- 凭据文件 `<dataDir>/auth/credentials.json`（0600）：口令 hash、TOTP base32 密钥、恢复码 sha256、
  已用 TOTP step。

## TOTP 与恢复码

- RFC 6238：HMAC-SHA1 / 6 位 / 30 秒一步；时钟漂移容忍 ±1 步（不提供配置项）。
- 重放：同一步只接受一次；已用 step 持久化，同码二次提交返回 `code_replayed`（重启后仍拒）。
- 恢复码：10 个、一次性、落盘只存 sha256，明文只在签发时返回一次；重复使用 `invalid_code`。

## `#token=` 退场与会话

- URL `#token=` 只作一次性引导码提交 `POST /auth/bootstrap`（`#bootstrap=` 等价）；值不进
  sessionStorage / history。重放已用引导码 ⇒ 409 `bootstrap_replayed` + **撤销它签发的会话**
  （含后代会话）+ 告警日志。之后一律走登录页；平台 token 仍可手动填「连接设置」当 Bearer。
- 会话 cookie `__Host-vessel_sid`（https；http 退化 `vessel_sid`），`HttpOnly; SameSite=Strict; Secure`；
  登录成功轮换 id（防会话固定）；空闲/绝对双超时；登出立即撤销。落盘只写 `sha256(sid)` 与 subject
  （`<dataDir>/auth/sessions.json`），重启后仍有效但需重新取 CSRF。
- CSRF 同步令牌：`GET /auth/status` 返回 `csrfToken`（`no-store`）；变更类请求带 `X-Vessel-CSRF`，
  缺失/不匹配 403。

## 端点

`GET /auth/status|csrf|whoami`、`POST /auth/logout|login|login/totp|bootstrap|password/set|setup/finish|totp/enroll|recovery/rotate|unlock`、
`GET /auth/github/start|callback`（各 OAuth 策略同形）、`GET /login`（SPA 登录页）、`/auth/avatar`（头像代取，SSRF 闸）。
全部只收 `application/json` 且校验 `Origin`；设口令 / 绑 TOTP 另需既有会话的 CSRF 令牌。
静态资源与这些端点在鉴权闸**之前**（配了 `gateway.token` 也能打开登录页）；`POST /platform/rpc`
仍需 Bearer token 或会话。公网部署还需反代保留 Host / 注入 `X-Forwarded-Proto` 与密钥头（见
[REVERSE-PROXY](REVERSE-PROXY.md)）。

## master key（M2：provisioning + login + whoami 扩字段）

- `GET /auth/status` 的 `masterKey: { available: boolean }`（M1 起 additive，既有字段逐字不变）自 M2 起
  **由 provisioning 派生**：`<dataDir>/auth/master-key.json` 存在且形状合法 ⇒ `true`。语义仍是「本部署
  配过 master key 没有」，**与 `authEnabled` 无关**；未配 ⇒ `false` ⇒ 前端不显示入口，缺省部署照旧回环
  匿名，**不自动生成 / 不自动配置任何 key**（零副作用）。M1 的常量 `MASTER_KEY_AVAILABLE` 已删除。
- provisioning（本机 CLI，**唯一写方**）：`vessel auth master-key set|rotate|revoke|reset`（`--json`；
  后三条破坏性操作另需 `--yes`）。落盘 `<dataDir>/auth/master-key.json`（0600、原子替换），只存
  **scrypt 密文**（node:crypto，零新依赖；串格式与口令兜底路径同源）+ `credentialId`；**明文只在
  `set` / `rotate` 时回显一次**，不落盘、不进日志。`set` 只在未配置时成功（已有 key ⇒ 拒并指向
  `rotate`）；`revoke` / `reset` 删文件（`reset` 是「丢了」的说法，二者同效；未配时幂等 no-op）。
- 登录：`POST /auth/master-key/login`，body `{"master_key": "…"}`（**secret 只走 body，永不进 URL**），
  JSON-only + `Origin` 校验（与口令登录同一前置）；scrypt + `timingSafeEqual` **常量时间**比较；成功签发
  会话（轮换 sid）并下发 cookie。未配置（缺文件 / 损坏）一律 `404 master_key_disabled`（**单码**，不区分
  「没配」与「文件坏了」）；错 key `401 invalid_key`；限流与口令登录共用一张表但**只用 IP 维度**（8 次失败
  即锁 15 分钟）—— 不给 master key 加全局 account 桶，否则任何人都能用几次失败把唯一的应急凭据锁住。
- `GET /auth/whoami` **additive** 增 `principal: { user_id, roles[], permissions[], auth_backend,
  credential_id } | null`（既有 `identity` / `node` / `team` / `backends` / `auth_mode` 逐字不变）。
  master key 登录 ⇒ `roles: ["owner"]`、`credential_id` = 落盘 credentialId；其余后端 `roles: ["admin"]`、
  `credential_id: null`。**`permissions` 是明示预留：恒 `[]`、零求值**（不在这里长出一套 RBAC 引擎）。
- 轮换 / 撤销 / 恢复**不重启即生效**：服务端对该文件**只读不写、按需读盘**；会话 subject 形如
  `master-key:<credentialId>`，`readSession` 每次核它等于当前落盘那一代，对不上（或已无记录）即**当场
  撤销并当作无会话** ⇒ 旧 key 签发的全部 session 立刻失效，握着死 cookie 登出也不再卡在 CSRF 上。
- **Q9 防锁门（本批的后端一半）**：配了 key 时 `/auth/status.loginBackends` 与 `/auth/whoami.backends`
  都列出 `master-key` 条目（`startPath` / `label` 齐全），登录页据此渲染应急入口；
  `/auth/master-key/login` 在鉴权闸**之前**（`isAuthPublicPath` 覆盖 `/auth/*`），登出后一定能再登录。
  **LoginPage 的入口本身归前端批（frontend-ux）** —— 本批零 `apps/web` 触。
- 诚实界：provisioning **不打开鉴权闸**（`authEnabled` 仍只看 `auth.backends`）。理由：登录页的 master key
  入口归前端批，闸先开就会造出「配了 key 却进不去」的锁门窗口；要用 master key 保护部署，请先配好
  `auth.backends`。回环直连与 `vessel auth master-key reset` 永远是本机兜底路径。