---
title: 进程模型（platform / hub / node / tools-engine / engine pool）
kind: concept
audience: [user, developer]
summary: 四类进程身份与 detached engine pool 的关系，含 gateway.pid 归属与 adopt 语义。
since: 2026-12-10
triggers: [进程模型, platform, hub, node, tools-engine child, engine pool, adopt, gateway.pid, platform.pid]
---

# 进程模型

> **这页解决什么问题**：搞清楚「东西跑在哪、谁是子进程、重启谁会带走谁」——这是后面所有排障的地基。

```
platform (platform.pid, gateway.port 8642)      ← 平台/控制面
  ├─ hub            (hub.listen.port 8643)      ← 事件/会话总线
  └─ node           (node.port 8644)            ← 每节点数据面（成员跑在这里）
       └─ tools-engine child (node 的子进程)     ← 工具执行引擎（默认单 child）
gateway engine pool (detached 进程组，M 槽位)     ← 仅当「双开关」都打开
```

四条要点：
1. **四类身份不要混**：`platform.pid`（平台）；**`gateway.pid` 由 node 侧写**（供 `node status/stop/reload`）——这正是 [status 报 no-token](../05-troubleshooting/status-no-token.md) 的成因。
2. **tools-engine child**：`node` 的子进程，**默认单 child**；挂了报 `engine_unavailable`（但 host 工具与 RPC 仍可用，见 [该页](../05-troubleshooting/engine-unavailable.md)）。
3. **gateway engine pool**：**detached**（不随 gateway 前台进程死）——**跨 gateway 重启存活**，新前台会 **adopt** 已有槽位；隔离靠 `gateway.engine_pool.instance`。
4. **只有 pool 模式才会「喊」**（`logger.error`）；单 child 模式**静默**（详见 [单 child vs pool](node-engine-pool.md)）。

## 为什么这样设计

- **分离 platform 与 node**：控制面（配置、多节点编排）与数据面（会话、工具执行）隔离，单节点故障不带走平台。
- **engine pool 做成 detached**：引擎启动成本高（含 `node.startup` 与 `agent.resume`），重启 gateway 不应重付这笔钱 ⇒ 进程独立、由新前台 adopt。
- **单 child 作默认**：实现简单、资源占用低；代价是失败**不可见**——这是刻意的取舍，不是遗漏。
