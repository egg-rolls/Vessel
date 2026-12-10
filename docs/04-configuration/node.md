---
title: node 配置：端口、监听与身份文件
kind: config
audience: [operator, developer]
summary: node.port 缺省随模式而变（8644/8642），身份文件 gateway.pid 是 node 侧写的——这两点是多数误判的来源。
since: 2026-12-10
triggers: [node, node.port, 8644, gateway.pid, platform.pid, node_id, allow_remote, drain.mode, safepoint, serve 段改名, 身份文件]
---

# `node:` 段配置

> **这页解决什么问题**：确认「这个 node 该监听哪个端口、端口从哪读、pid 文件是谁写的」，以及为什么 `gateway.pid` 里没有 gateway。

## 每键四要素

| 键（YAML） | 类型 | 缺省 | 约束 | 生效时机 |
|---|---|---|---|---|
| `node.port` | 整数 | **8644**（gateway 模式）／**8642**（legacy 模式） | `0`–`65535`；`0` = 系统分配 | 重启 |
| `node.hostname` | 字符串 | **`127.0.0.1`** | 主机名或 IP，**不带 scheme / 路径 / 空格**；非回环必须 `node.allow_remote: true` **且** TLS `cert_file`+`key_file` 成对 | 重启 |
| `node.allow_remote` | 布尔 | **false** | 只认显式布尔 | 重启 |
| `node.drain.mode` | 枚举 | **`safepoint`** | `safepoint`（边界停止，可自动续段）｜`run-end`（等整 run 自然终态） | 重启 |
| `node.proxy_secret_env` | 字符串 | 不设 | 环境变量名（opt-in） | 重启 |

**端口缺省为什么是两个数**：0.49 之后 `node:` 与 `gateway:` 分区，同机跑「平台 8642 + 独立 node 8644」是缺省分工；单进程 legacy 形态下 node 就是那个 8642。脚本里别把 8644 写死，用 `vessel status`／`ps` 读。

**`serve:` 段已不存在**：0.55 起 loader 读到 `serve:` 直接报错并要求逐项改名（`serve.<x>` → `node.<x>`）。报错文案也一律写 `node.*`——**你看到的键名和你该写的键名是同一个词**。

## 身份文件：`gateway.pid` 是 node 侧写的

| 文件 | 谁写 | 里面是什么 |
|---|---|---|
| `<dataDir>/gateway.pid` | **跑着的 node 进程自己** | `pid`／`node_id`／**实际监听端口**／`started_at` |
| `<dataDir>/platform.pid` | 平台（gateway）侧 | 平台进程与其监听的节点集 |
| `<dataDir>/hub.lock` | hub | hub 的 url（端口从 url 解析） |

读面仲裁口径：**活进程自写的 `gateway.pid` 记录优先于配置推导**（`source: 'record'` > `source: 'config'`）。所以「配置里写 8644、实际跑在别的端口」时，`ps`/`status` 显示的是**真实端口**。

⚠ 名字是历史包袱：文件叫 `gateway.pid`，但它属于 **node**，不是平台 gateway。`vessel status` 拿它去验「gateway 在不在」必然失败——详见 [`05-troubleshooting/status-no-token.md`](../05-troubleshooting/status-no-token.md)。

## 关键自查命令（只读）

```bash
vessel config explain node                  # port/hostname/drain 逐层值 + winner
vessel config explain node.port --json
vessel ps                                   # 每 node 一行：pid/port/status，端口来自 gateway.pid
vessel status                               # 平台视角（含非本机 node 的 /health 探针）
```

## 不要误判

- 「`ps` 显示 node 在跑，但配置里端口不一样」→ `gateway.pid` 的**实际端口**优先，不是配置错了。
- 「`gateway.pid` 里的 `node_id` 和 registry 不一致」→ 读面会判 `node_identity_mismatch` 并**不认这条记录**（防断电 PID 复用显示 running）。
- 「改了 `node.port` 没生效」→ 端口是启动期进监听器的，**重启**再看。
- 「非回环监听只加了 `allow_remote`」→ 不够，TLS 必须成对，否则启动即报（没有明文逃生口）。

## 出处

- 端口缺省映射：`packages/config/src/gateway.ts:88-105`（`resolveGatewayNodePorts`）、`packages/config/src/defaults.ts:129`
- 校验：`packages/config/src/validator/serve.ts:77`（`validateServeSettings`，`node.*` 域）、`:110`（`node.port` 区间）、`:150`（`drain.mode` 枚举）、`:199`（非回环守卫）
- **`serve:` 段拒绝**：`packages/config/src/types/node.ts:22-27`；loader 报错见 `packages/config/src/loader.ts`
- 身份文件与仲裁：`src/gateway/daemon.ts:6`（node 子进程自写 `<dataDir>/gateway.pid`）、`src/gateway/node-listen.ts:48,66`、`src/cli/commands/fleet/ps-command.ts:160`（record 优先）、`packages/serve/src/platform/types.ts:335`（`source: 'record' | 'config'`）
