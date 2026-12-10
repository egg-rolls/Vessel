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

> J2 计数区：本节**数据行数＝本目录活跃页数**（活跃页＝本目录下不含 `INDEX.md`、不含 `_archive/` 的 `.md`）。

| 页面 | 一句话 |
|---|---|
| [`agents.md`](agents.md) | `agents.update` 批量按条回执＋`applies_to` 决定「现在生效／下一具身体」；`parent_id` 是改归属（防环） |
| [`gateway.md`](gateway.md) | `gateway.restart`／`gateway.shutdown`：受理≠完成，验收看 `settle`／`blockers`／外部观测量 |
| [`plugins.md`](plugins.md) | 插件四方法分工；`plugin.marketplace.set-enabled` 写配置、靠宿主重载生效 |
| [`known-false-success.md`](known-false-success.md) | 五处「回执成功但没生效」的汇总：表现／触发条件／规避三步 |

本章 4 页**全部就绪**（无计划页）。

> 读者优先级：**外部集成者 > 内部脚本作者**。内部人能读源码，产品文档的增量价值在于「外部读不到的那部分」。
