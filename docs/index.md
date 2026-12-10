---
title: vessel 文档总入口
kind: index
audience: [user, integrator, operator, developer]
summary: 七章导航＋三个最常问问题的直达入口，读完能判断该读哪一章。
since: 2026-12-10
triggers: [入口, 导航, 文档, quickstart, 概念, 配置, 排障, api]
---

# vessel 文档

> **这页解决什么问题**：你要么第一次用、要么在查一个具体问题——从下面任一条进去即可，不必读完。

## 三个最常问的问题（直达）

| 你问 | 去哪 |
|---|---|
| **怎么跑起来？** | [01 快速开始](01-quickstart/INDEX.md) → `install.md` → `first-session.md` |
| **这个报错是什么意思？**（`no-token`／`engine_unavailable`／`endpoint :0`／`engine-client enabled:false`） | [05 故障排查](05-troubleshooting/INDEX.md) |
| **某个配置键怎么设？**（`engine_pool.size`／`toolsEngine.mode`／`web_dist`） | [04 配置参考](04-configuration/INDEX.md) |

## 七章

| 章 | 内容 | 读者 |
|---|---|---|
| [01 快速开始](01-quickstart/INDEX.md) | 安装／部署／第一次跑起来（**先跑起来，再看概念**） | 首次使用者 |
| [02 概念](02-concepts/INDEX.md) | 进程模型、单 child vs pool、联邦、权限档、术语表 | 新人／外部读者 |
| [03 使用指南](03-guide/INDEX.md) | 会话与订阅、看板字段语义、权限弹窗怎么答 | 日常使用者 |
| [04 配置参考](04-configuration/INDEX.md) | 每键四要素：类型／缺省／约束／生效时机 | 部署与运维 |
| [05 故障排查](05-troubleshooting/INDEX.md) | 症状 → 判据 → 处置（含**降级通道**与**不要误判**） | 值守／排障 |
| [06 架构](06-architecture/INDEX.md) | 失败语义、stop/drain、engine pool 生命周期 | 二次开发／评审 |
| [07 API](07-api/INDEX.md) | 方法级：参数／返回／**回执语义**／Limitations | 集成者（外部优先） |

## 版本与状态

- 页面 frontmatter 含 `since`；跨版本变更见 [CHANGELOG](../CHANGELOG.md)（若不存在则以 git 历史为准）。
- 本入口页建于 2026-12-10；**章内页面分批补齐**，各章 `INDEX.md` 标注「已就绪／计划中」（诚实标注，不做空链接）。
