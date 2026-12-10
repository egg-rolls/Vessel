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

（顶层暂无——运行语义页在 [`runtime/`](runtime/INDEX.md) 子目录，J2 按目录分别计数）

## 计划页面（Phase 2 · **不计入 J2**）

| 页面／子目录 | 状态 | 要点 |
|---|---|---|
| [`runtime/INDEX.md`](runtime/INDEX.md) | **已就绪** | 运行语义子目录入口（J2 在子目录内单独计数） |
| ~~`runtime/single-child-vs-pool.md`~~ | **已合并** | 该内容写在 [02 概念／单 child vs pool](../02-concepts/node-engine-pool.md)（避免同一事实两页漂移） |
| `runtime/stop-and-drain.md` | **迁移中**（源：手册 §4） | `drain.skipped reason=blocked` → `terminateChild force=false`（**绝不自动强杀**）→ 旧进程可能不死 → `port_in_use` 重试 3/3 |
| `runtime/engine-pool-lifecycle.md` | 计划中 | 槽位/slot 生命周期、detached 与 adopt、预算尽 → `disabled`＋routing 除名＋`logger.error` |
| （原 `architecture/` 63 篇） | 保留 | 按版本留档；历史归档见 `architecture/_archive/` |

> **单一真源**：本目录内容由外层运行架构手册迁入；**外层原页改为指针**，不得两份并存。
