---
title: hub 配置：监听端口与非回环三门槛
kind: config
audience: [operator]
summary: hub.listen.port 缺省 8643；对外暴露要同时满足 allow_remote、TLS 成对、token_env 非空三个硬条件。
since: 2026-12-10
triggers: [hub, hub.listen.port, 8643, allow_remote, hub.tls, token_env, hub.data_dir, token_ttl_days, auto_start, 非回环]
---

# `hub:` 段配置

> **这页解决什么问题**：hub 该监听哪个端口、想被别人连要过哪几道门槛、以及为什么 hub 的数据目录不能和主数据目录同一条。

## 每键四要素

| 键（YAML） | 类型 | 缺省 | 约束 | 生效时机 |
|---|---|---|---|---|
| `hub.listen.port` | 整数 | **8643** | `0`–`65535`；`0` = 系统分配 | 重启 |
| `hub.listen.hostname` | 字符串 | **`127.0.0.1`** | 主机名或 IP，不带 scheme／路径／空格；`*`、`0.0.0.0`、`::` 走**通配语义**（绑全部网卡），**仍受下面的非回环守卫约束** | 重启 |
| `hub.allow_remote` | 布尔 | **false** | 只认显式布尔 | 重启 |
| `hub.tls.cert_file` / `key_file` | 字符串 | 不设 | **必须成对** | 重启 |
| `hub.token_env` | 字符串 | 不设 | 环境变量名；**明文 `hub.token` 不是合法键**（未知键报错），token 只从 env 或 SecretStore 取 | 重启 |
| `hub.data_dir` | 字符串 | 不设 | 非空、无 NUL；**必须与主 `dataDir` 不同**（否则 `hub_data_dir_conflict`） | 重启 |
| `hub.auto_start` | 布尔 | **true** | `gateway start` 是否自动拉起本地 hub；`direction: 'node'` 时**忽略** | 重启 |
| `hub.token_ttl_days` | 整数 | **30** | `1`–`365`；**只影响新签发**的 token，已有记录不改写 | 下次签发 |
| `hub.pairing_ttl_seconds` | 整数 | 不设（用配对库自身缺省） | 配对码有效窗口；`vessel hub join-code --ttl` 可按次覆盖 | 下次签发 |
| `hub.direction` / `hub.url` / `hub.ca_file` | — | — | 只在 **node 角色**（`direction: 'node'`，gateway 出站加入 hub）使用；`direction` 只接受 `'node'` | 重启 |

## 非回环三门槛（fail-closed）

监听地址一旦不是回环，三条**同时**成立才允许启动，任一条不满足都**启动即报错**，不降级：

1. `hub.allow_remote: true` — 否则 `Refusing to listen on non-loopback hostname "…": set hub.allowRemote=true to expose the hub.`
2. `hub.tls.cert_file` **和** `hub.tls.key_file` 都在 — 否则 `Refusing to expose non-loopback hub "…" without TLS`
3. `hub.token_env` 非空 — 否则 `Remote hub requires a non-empty hub.tokenEnv resolved from the environment`

回环监听不受这三条约束（本机即本机）。

## 数据目录为什么必须分开

`hub.data_dir` 与主 `dataDir` 相同会直接报 `hub_data_dir_conflict: hub.dataDir must differ from dataDir`。原因：hub 与 gateway 各自写自己的运行时文件（`hub.lock` / `platform.pid` 族），同目录会互相覆盖身份记录。

同族告诫（与 pool 一致的坑）：**hub 的数据目录跟着它自己的配置走**；用 `--user-config` 隔离实例时，把 `hub.data_dir` 一起写进那份配置，否则会读到生产缺省（端口也会跟着变）。

## 关键自查命令（只读）

```bash
vessel config explain hub                   # 逐层值 + winner + 该块校验错误
vessel config explain hub.listen.port --json
vessel ps                                   # hub 一行：pid/port/status（端口从 hub.lock 的 url 解析）
```

## 不要误判

- 「hub 端口不是 8643 但 `ps` 说 running」→ 端口以 `hub.lock` 里的 url 为准；8643 只是**缺省**。
- 「配了 `0.0.0.0` 起不来」→ 通配仍算非回环，三门槛照查（至少 `allow_remote` + TLS + `token_env`）。
- 「`hub.auto_start: false` 但 hub 还在跑」→ `direction: 'node'` 时该键被忽略（node 角色的 hub 是**出站加入**别人的 hub，不是自己拉起）。
- 「换了 token 有效期，老 token 没变」→ `token_ttl_days` **只影响新签发**。

## 出处

- 缺省端口：`packages/config/src/defaults.ts`（8643）、`src/hub/server.ts:54`（`HUB_DEFAULT_PORT = 8643`）、`src/cli/commands/hub-command.ts:59`
- 校验：`packages/config/src/validator/hub.ts:56`（`validateHubSettings`）、`:78-96`（`hub_data_dir_conflict`）、`:185`（`listen.port` 区间）、`:296`（`token_ttl_days` 1..365）、`:300-320`（非回环三门槛）
- 类型与语义：`packages/config/src/types/hub.ts`（`HubListenConfig` / `HubConfig`）
- 配对与联邦：`operations/federation-pairing.md`、`operations/hub-ops.md`
