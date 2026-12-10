---
title: 01 快速开始
kind: index
audience: [user]
summary: 从零到跑起来一个节点并连上 hub 的最短路径，含三个常见误判的就地解释。
since: 2026-12-10
triggers: [安装, 部署, 快速开始, quickstart, first session]
---

# 01 快速开始

> **这页解决什么问题**：30 分钟内把 vessel 跑起来，并知道三个最容易让人以为「装坏了」的现象其实不是故障。

## 本页目录（已就绪页面）

> J2 计数区：本节行数＝本目录**活跃页**数（不含 `INDEX.md`、不含 `_archive/`）。Phase 1 阶段为 0，Phase 2 逐页补齐。

（暂无——Phase 2 落地后在此登记）

## 计划页面（Phase 2 · **不计入 J2**）

| 页面 | 状态 | 说明 |
|---|---|---|
| `install.md` | 计划中 | 安装与部署（含端口占用与反向代理注意事项） |
| `quickstart.md` | **迁移中**（源：`user/quickstart.md`，逐行搬） | 最小可行路径 |
| `first-session.md` | 计划中 | 起 node → 连 hub → 建会话 → 看见回复 |
| `inline-note.md` | 计划中 | **就地三行解释**（见下） |

## 就地三行解释（先看这个，少走弯路）

1. **`no-token`／「进程存活但身份未确认」不是故障**：`gateway.pid` 里写的是 **node 的身份**，`status` 拿它验 gateway 身份必然失败。
2. **`engine_unavailable: tool engine is not running` 有降级通道**：host 原生工具与 RPC 仍可用，先把问题定位清楚再说。
3. **engine pool 的双开关默认是关的**（`toolsEngine.mode=pool` ＋ `gateway.engine_pool.size≥2` 才启用）——默认单 child，属设计如此。
