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

> J2 计数区：本节**数据行数＝本目录活跃页数**（活跃页＝本目录下不含 `INDEX.md`、不含 `_archive/` 的 `.md`）。

| 页面 | 一句话 |
|---|---|
| [`install.md`](install.md) | 源码／Docker／反代三种形态的前置与边界、端口段、装完必跑的三条只读自检 |
| [`first-session.md`](first-session.md) | 起进程 → 看见回复 → （可选）连 hub，含**无 API Key 的 mock 路径**与每步自检 |
| [`inline-note.md`](inline-note.md) | **三条就地解释**：`no-token`／`engine_unavailable`／pool 双开关——多数情况不用动手 |

## 待迁移（**不计入 J2**）

| 页面 | 状态 | 说明 |
|---|---|---|
| `quickstart.md` | **未迁移**（源：`user/quickstart.md`，M5 逐行搬） | 逐步安装命令仍在原处 `docs/user/quickstart.md`；本页目录不重复其内容 |

## 就地三行解释（先看这个，少走弯路）

1. **`no-token`／「进程存活但身份未确认」不是故障**：`gateway.pid` 里写的是 **node 的身份**，`status` 拿它验 gateway 身份必然失败。
2. **`engine_unavailable: tool engine is not running` 有降级通道**：host 原生工具与 RPC 仍可用，先把问题定位清楚再说。
3. **engine pool 的双开关默认是关的**（`toolsEngine.mode=pool` ＋ `gateway.engine_pool.size≥2` 才启用）——默认单 child，属设计如此。
