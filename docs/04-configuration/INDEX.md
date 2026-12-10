---
title: 04 配置参考
kind: index
audience: [operator, developer]
summary: 每个配置键的四要素——类型、缺省、约束、生效时机，按 gateway/tools-engine/node/hub 分组。
since: 2026-12-10
triggers: [配置, engine_pool.size, toolsEngine.mode, web_dist, port, peers, 缺省值, 生效时机]
---

# 04 配置参考

> **这页解决什么问题**：给一个键名，就能查到「它是什么类型、默认什么、有什么约束、改了什么时候生效」。

**每键四要素（本页格式约定）**：`类型` ／ `缺省` ／ `约束` ／ `生效时机`。

## 本页目录（已就绪页面）

> J2 计数区：本节行数＝本目录**活跃页**数（不含 `INDEX.md`、不含 `_archive/`）。Phase 1 阶段为 0，Phase 2 逐页补齐。

（暂无——Phase 2 落地后在此登记）

## 计划页面（Phase 2 · **不计入 J2**）

| 页面 | 状态 | 覆盖的键 |
|---|---|---|
| `gateway.md` | 计划中 | `gateway.engine_pool.size`（**0＝停用；启用须 ≥2，`size=1` 被拒**）／`engine_pool.instance`（隔离必设）／`gateway.web_dist`／`gateway.port` |
| `tools-engine.md` | 计划中 | `toolsEngine.mode`（**`pool` 与 `size≥2` 双开关缺省关**）；**poolDir 由用户配置目录决定，`--data-dir` 不移动** |
| `node.md` | 计划中 | `node.port`（缺省 8644）／身份文件（**`gateway.pid` 是 node 侧写**） |
| `hub.md` | 计划中 | `hub.listen.port`（缺省 8643） |
| `federation-peers.md` | 计划中 | peers 配置与可见性 |

> 结构源：`operations/CONFIG.md` 的键清单骨架（迁移时**键名与缺省值不得改写**，只补四要素列）。
