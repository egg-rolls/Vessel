---
title: 单 child 与 engine pool 的失败语义差异
kind: concept
audience: [developer, operator]
summary: 单 child 死亡是静默的（无 respawn 无事件），pool 会 one-for-one 重启且预算尽时报错——这决定你可观测性。
since: 2026-12-10
triggers: [单 child, engine pool, respawn, expected, handleExit, 静默死亡, budget, disabled, logger.error, one-for-one]
---

# 单 child vs engine pool：失败语义差异

> **这页解决什么问题**：同样是「引擎挂了」，两种模式的**表现完全不同**——决定你会不会在 17 分钟后才发现。

## 对照表

| 维度 | **单 child（默认）** | **pool（`toolsEngine.mode=pool`）** |
|---|---|---|
| 退出后 | `fail()→terminate()` 置 **`expected=true`** ⇒ `handleExit` **早退** | `handleExit` **不做 `expected` 检查** ⇒ 任何 exit 都 **one-for-one respawn** |
| 可观测性 | **静默死亡**：无 respawn、无事件、无日志 | 预算尽 ⇒ `disabled` ＋ routing 除名 ＋ **`logger.error`（会喊）** |
| 恢复 | 需人工重启（实测一次 **17 分钟**无人察觉） | 自动重启；预算耗尽才停并报错 |

## 实测证据（2026-12-09）

单 child 模式：**04:29:06 死亡 → 04:46:22 人工重启恢复**，其间无任何自愈与告警。

## 选型建议

- **默认（单 child）**：适合本地开发；生产值守场景必须**额外监控**「engine 子进程存活」（否则失败是哑的）。
- **pool**：多付一份进程与预算，换**自动恢复＋会喊**；启用条件是双开关（`toolsEngine.mode=pool` ＋ `gateway.engine_pool.size≥2`）。

## 出处

`src/gateway/pool-supervisor.ts:704,850,937,948`（pool `handleExit`／liveness 回收）；单 child `handleExit` 见 `packages/serve/src/plugin-host/manager.ts:1719`（`expected` 早退）。
