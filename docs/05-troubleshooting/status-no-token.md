---
title: status 报「进程存活但身份未确认：no-token」
kind: troubleshooting
audience: [operator, user]
summary: 这是身份文件错位而非故障——gateway.pid 写的是 node 身份，status 拿它验 gateway 必然失败。
since: 2026-12-10
triggers: [no-token, status, 身份未确认, gateway.pid, platform.pid, node status]
---

# status 报「进程存活但身份未确认：no-token」

> **这页解决什么问题**：让你在 30 秒内判断这条告警要不要动手——**结论：通常不用动手**。

## 症状（原文）

```
进程存活但身份未确认：no-token
```

## 判据

`gateway.pid` 里写的是 **node 的身份**（源码注释自认「node 侧 PID 文件供 `node status/stop/reload`；平台进程走 `platform.pid`」）。`status` 拿它去验 **gateway** 身份 ⇒ 必然 `no-token`。

只读核对：

```bash
cat ~/.vessel/data/platform.pid     # 平台身份：pid / port / version / started_at
cat ~/.vessel/data/gateway.pid      # 注意：这是 node 侧身份
cmd.exe /c netstat -ano | tr -d '\r' | grep LISTENING | grep -E ':8642|:8644'
```

## 处置

**不要重启**。要确认服务面，看**端口是否 LISTENING** ＋ `platform.pid` 的 `pid/version/started_at`。

## 不要误判

- 别把 `no-token` 当「没启动」——进程可能活着且正常服务。
- 别为了消掉这条告警去删/改 `gateway.pid`（会让 `node status/stop` 失效）。

## 出处

`src/cli.ts:2451-2453`（node 侧 PID 文件注释）；`gateway.pid` 由 node 写、平台写 `platform.pid`。
