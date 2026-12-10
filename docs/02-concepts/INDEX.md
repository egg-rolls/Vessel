---
title: 02 概念
kind: index
audience: [user, developer]
summary: 说清 vessel 由哪些进程组成、为什么这样设计，以及最容易混淆的术语。
since: 2026-12-10
triggers: [概念, 进程模型, engine pool, 单 child, 联邦, 权限档, 术语]
---

# 02 概念

> **这页解决什么问题**：不读代码也能说清「东西跑在哪、谁管谁、为什么这么设计」，并有同词同义的术语表。

## 本页目录（已就绪页面）

> J2 计数区：本节行数＝本目录**活跃页**数（不含 `INDEX.md`、不含 `_archive/`）。Phase 1 阶段为 0，Phase 2 逐页补齐。

| 页面 | 要点 |
|---|---|
| [`process-model.md`](process-model.md) | platform/hub/node/tools-engine child/detached engine pool；**`gateway.pid` 是 node 侧** |
| [`node-engine-pool.md`](node-engine-pool.md) | 单 child **静默死亡**（无 respawn/无事件）vs pool **one-for-one respawn**＋预算尽 `logger.error` |

## 计划页面（Phase 2 · **不计入 J2**）

| 页面 | 状态 | 要点 |
|---|---|---|
 platform(8642/`platform.pid`)／hub(8643)／node(8644，**`gateway.pid` 是 node 侧**)／tools-engine child／**detached engine pool（跨 gateway 重启存活、新前台 adopt）** |
 **单 child 失败是「哑」的**（无 respawn／无事件，实测 17 分钟无自愈）；pool 会 one-for-one respawn，预算尽 → `disabled`＋除名＋`logger.error` |
| `federation.md` | 计划中 | 多节点/联邦：可见性、peers、跨节点调用 |
| `permission-tiers.md` | 计划中 | 匿名／只读／team／admin／control 的语义与边界 |
| `glossary.md` | 计划中 | 术语表：node／slot／drain／safepoint／adopt／peers…（统一用词） |
