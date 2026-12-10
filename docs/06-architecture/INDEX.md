---
title: 06 架构
kind: index
audience: [developer]
summary: 运行语义与生命周期——失败语义差异、stop 与 drain、engine pool 生命周期。
since: 2026-12-10
triggers: [架构, 失败语义, respawn, drain, safepoint, 生命周期, adopt]
---

# 06 架构

> **这页解决什么问题**：解释「为什么这样设计」与「出问题时系统预期怎么表现」，供二次开发与评审使用。

## 本页目录（已就绪页面）

> J2 计数区：本节行数＝本目录**活跃页**数（不含 `INDEX.md`、不含 `_archive/`）。Phase 1 阶段为 0，Phase 2 逐页补齐。

（暂无——Phase 2 落地后在此登记）

## 计划页面（Phase 2 · **不计入 J2**）

| 页面 | 状态 | 要点 |
|---|---|---|
| `runtime/single-child-vs-pool.md` | **迁移中**（源：手册 §5） | 单 child：`fail()→terminate()` 置 `expected=true` ⇒ `handleExit` **早退** ⇒ **静默死亡、无 respawn、无事件**；pool：无 expected 检查 ⇒ 任何 exit 都 **one-for-one respawn** |
| `runtime/stop-and-drain.md` | **迁移中**（源：手册 §4） | `drain.skipped reason=blocked` → `terminateChild force=false`（**绝不自动强杀**）→ 旧进程可能不死 → `port_in_use` 重试 3/3 |
| `runtime/engine-pool-lifecycle.md` | 计划中 | 槽位/slot 生命周期、detached 与 adopt、预算尽 → `disabled`＋routing 除名＋`logger.error` |
| （原 `architecture/` 63 篇） | 保留 | 按版本留档；历史归档见 `architecture/_archive/` |

> **单一真源**：本目录内容由外层运行架构手册迁入；**外层原页改为指针**，不得两份并存。
