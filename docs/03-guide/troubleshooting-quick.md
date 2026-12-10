---
title: 三问速查：报错先在这张表里对号
kind: guide
audience: [user, operator]
summary: 三类最常见的「看起来坏了」，一行一个问题，直接跳到 05 的处置页，不用从头读。
since: 2026-12-10
triggers: [速查, 排障, 三问, no-token, engine_unavailable, port 0, 端口占用, 显示伪影, 先看哪个]
---

# 三问速查

> **这页解决什么问题**：报错当前，先用 30 秒判断「要不要动手、去哪一页」。

## 动手之前，两条只读命令

```bash
vessel status     # 在不在、绑哪个端口
vessel doctor     # 配置/凭据/数据根/端口/插件 + 五项舰队检查
```

**真故障的判据只有两条**：端口不在 LISTENING，或进程真的没了。除此之外的文案，先对号再动手。

## 对号表

| 你看到的 | 一句话 | 详情 |
|---|---|---|
| `进程存活但身份未确认：no-token` | **不是故障**：`gateway.pid` 写的是 **node 身份**，`status` 拿它验 gateway 必然失败。**不要重启，不要删改该文件** | [`05/status-no-token.md`](../05-troubleshooting/status-no-token.md) |
| `engine_unavailable: tool engine is not running` | tools-engine child 不在，但 **host 原生工具与 RPC 仍可用**——有降级通道，先取证再决定 | [`05/engine-unavailable.md`](../05-troubleshooting/engine-unavailable.md) |
| 自报端口 `0` 却仍说 running | 没拿到端口仍照常输出，是**应当 fail-loud 的缺陷面** | [`05/endpoint-port-zero.md`](../05-troubleshooting/endpoint-port-zero.md) |
| engine 客户端显示 `enabled: false` 之类 | **显示伪影**，不要据此判故障 | [`05/engine-client-display-artifact.md`](../05-troubleshooting/engine-client-display-artifact.md) |
| 停不掉 / 重启后 `port_in_use` | 旧进程可能没死 → bind 重试 3/3 → **当前会静默继续**（已知风险面） | [`05/stop-restart-port-in-use.md`](../05-troubleshooting/stop-restart-port-in-use.md) |

## 三条最容易走错的判断

1. **`no-token` 不要重启**——它不表示服务没起来。
2. **`engine_unavailable` 不要反复重启**——单 child 模式死了不会自己回来，重启只会掩盖问题。
3. **`port_in_use` 先确认旧进程是否真的死了**，再决定要不要换端口；直接换端口会把问题留到下次。

## 想看「设计上本来就该这样」的

三条最常见误读的完整解释在 [`01-quickstart/inline-note.md`](../01-quickstart/inline-note.md)：`no-token`、`engine_unavailable`、engine pool 双开关缺省关。

## 出处

- 五张卡的统一结构（症状／判据／处置／不要误判）：[`05-troubleshooting/INDEX.md`](../05-troubleshooting/INDEX.md)
- 只读命令：`vessel status`／`vessel doctor`（`docs/architecture/cli-catalog.md`）
