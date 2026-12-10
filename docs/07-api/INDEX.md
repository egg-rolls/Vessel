---
title: 07 API 参考
kind: index
audience: [integrator]
summary: 方法级参考——参数、返回、回执语义与 Limitations（已知假成功），面向外部集成者。
since: 2026-12-10
triggers: [api, rpc, agents.update, gateway.restart, gateway.shutdown, plugin.marketplace, 回执语义, 假成功]
---

# 07 API 参考

> **这页解决什么问题**：查一个方法怎么调、返回什么、**成功意味着什么**、以及哪些情况会「回执成功但其实没生效」。

**每方法四段（本页格式约定）**：`参数` ／ `返回` ／ **`回执语义`（成功／部分／失败／`rejected` 如何判定）** ／ **`Limitations`（表现／触发条件／规避三步）**。

## 本页目录（已就绪页面）

> J2 计数区：本节行数＝本目录**活跃页**数（不含 `INDEX.md`、不含 `_archive/`）。Phase 1 阶段为 0，Phase 2 逐页补齐。

（暂无——Phase 2 落地后在此登记）

## 计划页面（Phase 2 · **不计入 J2**）

| 页面 | 状态 | 覆盖 |
|---|---|---|
| `agents.md` | 计划中 | `agents.list`／`agents.update`（**含 `parent_id`：parent=owner 单一语义、一次性不可自行回退**）／`agents.close` |
| `gateway.md` | 计划中 | `gateway.restart`／`gateway.shutdown`（异步受理＋轮询 health 的语义） |
| `plugins.md` | 计划中 | `plugin.marketplace.set-enabled` 等 |
| `known-false-success.md` | 计划中 | 汇总「回执成功但没生效」的已知面：**表现／触发条件／规避三步**；排障明细见 [05](../05-troubleshooting/INDEX.md) |

> 读者优先级：**外部集成者 > 内部脚本作者**。内部人能读源码，产品文档的增量价值在于「外部读不到的那部分」。
