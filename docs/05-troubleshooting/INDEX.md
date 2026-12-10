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

| 页面 | 一句话 |
|---|---|
| [`status-no-token.md`](status-no-token.md) | **不是故障**：`gateway.pid` 写的是 node 身份 |
| [`endpoint-port-zero.md`](endpoint-port-zero.md) | 端口 0 仍报 running ⇒ 应 fail-loud 的缺陷面 |
| [`engine-unavailable.md`](engine-unavailable.md) | child 不在；**host 工具与 RPC 仍可用**（降级通道） |
| [`engine-client-display-artifact.md`](engine-client-display-artifact.md) | **显示伪影**，不要据此判故障 |
| [`stop-restart-port-in-use.md`](stop-restart-port-in-use.md) | 旧进程不死→bind 3/3→**静默继续**（R-33） |

## 计划页面（Phase 2 · **不计入 J2**）

本章 5 页**全部就绪**（无计划页）。

> 注记（2026-12-10）：本目录计划表的 5 行陈旧重复已删除（五页均已迁入上方 J2 计数区）；全库同类残留共 7 行（另 2 行在 `02-concepts/INDEX.md`）。

**每页统一结构**：①症状（原文）②判据（只读命令＋读数）③处置 ④**不要误判**。
