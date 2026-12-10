---
title: 06-architecture / runtime（运行语义）
kind: index
audience: [developer]
summary: 运行期语义子目录入口——停止与 drain、引擎生命周期，按目录独立计活跃页。
since: 2026-12-10
triggers: [runtime, 运行语义, drain, 生命周期, index]
---

# 06-architecture / runtime

> **这页解决什么问题**：把「运行期怎么表现」的核心几页放在一处，避免和版本架构史混在一起。

## 本页目录（已就绪页面）

> J2 计数区：本节行数＝本目录**活跃页**数（不含 `INDEX.md`）。

| 页面 | 要点 |
|---|---|
| [`stop-and-drain.md`](stop-and-drain.md) | `drain.skipped`→`terminateChild force=false`→旧进程不死→`port_in_use` 3/3→**静默**（R-33／T-stop） |

## 计划页面（Phase 2 · **不计入 J2**）

| 页面 | 状态 | 要点 |
|---|---|---|
| `engine-pool-lifecycle.md` | 计划中 | 槽位/slot 生命周期、detached 与 adopt、预算尽 → `disabled`＋routing 除名＋`logger.error` |
