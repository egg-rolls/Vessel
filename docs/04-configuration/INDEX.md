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

> J2 计数区：本节**数据行数＝本目录活跃页数**（活跃页＝本目录下不含 `INDEX.md`、不含 `_archive/` 的 `.md`）。

| 页面 | 覆盖的键 |
|---|---|
| [`gateway.md`](gateway.md) | `gateway.port`（8642）／`engine_pool.size`（**0＝不建池；`size=1` 报 `engine_pool_invalid_size`；开则 ≥2**）／`max_inflight`／`rss_soft_limit_mb`／`instance`（隔离必设；**poolDir 不随 `--data-dir` 移动**）／`web_dist`（责任链首） |
| [`tools-engine.md`](tools-engine.md) | `tools_engine.mode`（`child`／`pool`，缺省 `child`）＋与 `engine_pool.size≥2` 的**双开关**四种组合（哪两种直接报错） |
| [`node.md`](node.md) | `node.port`（8644／legacy 8642，`0`＝系统分配）／`hostname`／`allow_remote`／`drain.mode`；**`gateway.pid` 是 node 侧写** |
| [`hub.md`](hub.md) | `hub.listen.port`（8643）／`hostname`／非回环**三门槛**／`data_dir` 不得与主 `dataDir` 同／`token_ttl_days` |
| [`federation-peers.md`](federation-peers.md) | `federation.enabled`／`max_hops`／`rate_limit_per_minute`／`peers[]` 字段与**四类被丢弃**的留痕、别名唯一 fail-loud |

本章 5 页**全部就绪**（无计划页）。

> 结构源：`operations/CONFIG.md` 的键清单骨架（迁移时**键名与缺省值不得改写**，只补四要素列）；键的深层语义散在 `operations/config-*.md`，本目录只做「一页一域」的查得面。
