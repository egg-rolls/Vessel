---
title: 05 故障排查
kind: index
audience: [operator, user]
summary: 症状到判据到处置的速查表，含降级通道与「不要误判」提醒。
since: 2026-12-10
triggers: [故障, no-token, endpoint 0, engine_unavailable, engine-client, port_in_use, 排障]
---

# 05 故障排查

> **这页解决什么问题**：看到一句报错，5 分钟内知道它是什么、要不要动手、从哪查。

## 本页目录（已就绪页面）

> J2 计数区：本节行数＝本目录**活跃页**数（不含 `INDEX.md`、不含 `_archive/`）。Phase 1 阶段为 0，Phase 2 逐页补齐。

（暂无——Phase 2 落地后在此登记）

## 计划页面（Phase 2 · **不计入 J2**）

| 症状 | 页面 | 一句话 |
|---|---|---|
| 「进程存活但身份未确认：**no-token**」 | `status-no-token.md` | **不是故障**：`gateway.pid` 写的是 node 的身份，status 拿它验 gateway 必然失败 |
| `endpoint: http://127.0.0.1:0` | `endpoint-port-zero.md` | 自报端口 0 ＝ 没拿到端口仍照常输出；**应当 fail-loud** 的缺陷面 |
| `engine_unavailable: tool engine is not running` | `engine-unavailable.md` | tools-engine child 不在；**host 原生工具与 RPC 仍可用**（降级通道） |
| `plugins.list` 显示 `engine-client enabled:false` | `engine-client-display-artifact.md` | **显示伪影**（`factoryPluginDisplayEnabled` 默认 false），**不要据此判故障** |
| 重启后新进程 `port_in_use`、旧进程不死 | `stop-restart-port-in-use.md` | `terminateChild force=false` 守红线 → 旧进程可能不死 → bind 重试 3/3 → **当前会静默继续** |

**每页统一结构**：①症状（原文）②判据（只读命令＋读数）③处置 ④**不要误判**。
