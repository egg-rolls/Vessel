---
title: 三条就地解释：no-token／engine_unavailable／pool 双开关
kind: guide
audience: [user, operator]
summary: 三个最容易让人以为装坏了的现象，各三行说清「是什么、要不要动手、去哪看」。
since: 2026-12-10
triggers: [no-token, engine_unavailable, 双开关, 误判, 不是故障, 降级通道, 就地解释]
---

# 三条就地解释

> **这页解决什么问题**：你看到一句吓人的话，先在这三行里对一下——**多数情况你不需要动手**。

## ① `no-token`／「进程存活但身份未确认」

- **是什么**：`gateway.pid` 里写的是 **node 身份**，`status` 拿它去验 **gateway** 身份 ⇒ 必然对不上。**不是故障，是身份文件错位。**
- **要不要动手**：**不要**。别删改 `gateway.pid`（会让 `node status/stop` 失效），看端口是否 LISTENING ＋ `platform.pid` 即可。
- **去哪看**：[`05-troubleshooting/status-no-token.md`](../05-troubleshooting/status-no-token.md)；身份文件表在 [`04-configuration/node.md`](../04-configuration/node.md)。

## ② `engine_unavailable: tool engine is not running`

- **是什么**：node 的 tools-engine child 不在（默认单 child 模式）。**节点没废**。
- **要不要动手**：先别重启。**有降级通道**：host 原生工具（`read`／`grep`／`bash`…）与 RPC 面**仍然可用**，用它们取证再决定。
- **去哪看**：[`05-troubleshooting/engine-unavailable.md`](../05-troubleshooting/engine-unavailable.md)；为什么单 child 死了不会自己回来，见 [`02-concepts/node-engine-pool.md`](../02-concepts/node-engine-pool.md)。

## ③ engine pool 的双开关默认是关的

- **是什么**：要开池必须**两个都开**——`gateway.engine_pool.size ≥ 2`（gateway 建池）＋ `tools_engine.mode: pool`（node 直连池）。缺省是 `size=0` ＋ `mode=child`，**设计如此，零回归**。
- **要不要动手**：只想本地跑 → 不用动。要自动恢复＋会喊 → 两个都翻，然后**重启**（`size=1` 会直接报 `engine_pool_invalid_size`）。
- **去哪看**：[`04-configuration/tools-engine.md`](../04-configuration/tools-engine.md)（四种组合哪些报错）、[`04-configuration/gateway.md`](../04-configuration/gateway.md)。

## 一句话记法

> 这三条都是**「看起来坏了，其实是按设计在跑」**。真故障的信号是**端口不在 LISTENING** 或**进程真的没了**，而不是这三句文案。
