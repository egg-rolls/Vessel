---
title: 插件作者文档索引
kind: guide
triggers: [plugin authoring, 插件开发, 插件文档, walkthrough, 示例插件, plugin-first, plugin-sdk, README]
children: [authoring-guide.md, walkthrough-security.md]
---

# 插件作者文档索引

> 本表 current 叶子均为需同步文档（契约见 [DOC-MANAGEMENT §3.5](../DOC-MANAGEMENT.md)）。
> 机制事实家在 [architecture/plugins](../architecture/plugins.md) / [extensions](../architecture/extensions.md) /
> [plugin-embed](../architecture/plugin-embed.md)；发现/信任/重载运维口径在 [agents/plugins](../agents/plugins.md)。
> 本目录只放「作者向」指南与示例，不复制机制事实。

| 模块 | 一句话 | triggers | paths |
|---|---|---|---|
| [authoring-guide](authoring-guide.md) | 插件作者指南：宪法13 plugin-first（就地写清）、单一机制两种投放形态 + embedded 档、backend Plugin API、plugin-sdk 宿主面、生命周期（ADR-065+099）、权限 trust fail-closed | plugin authoring, plugin-first, 宪法13, PluginHost, plugin-sdk, install, init, dispose, trust, 贡献面 | `packages/core/src/types/plugin.ts`, `packages/plugin-sdk/src/index.ts`, `src/plugin/plugin-loader.ts`, `src/plugin/plugin-selection.ts`, `packages/core/src/runtime/plugin-install.ts` |
| [walkthrough-security](walkthrough-security.md) | 示例插件 walkthrough：security 三件（guardrail-pii / redact-secrets / tool-policy）从 package.json 到 install 注册的最小闭环，治理卖点即示例 | walkthrough, 示例插件, guardrail-pii, redact-secrets, tool-policy, registerGuardrail, registerReadSideMasker, pii_reveal, vault | `plugins/security/guardrail-pii/src/index.ts`, `plugins/security/redact-secrets/src/index.ts`, `plugins/security/tool-policy/src/index.ts`, `plugins/security/redact-secrets/src/config-write-guard.ts` |

## 相关（非本目录 children）

- [packages/plugin-sdk/README](../../packages/plugin-sdk/README.md)：SDK API 全表（就地自包含）。
- `plugins/<族>/README.md` × 11：各插件族用途/安装/配置/权限/示例/生命周期（security 三件填实）。
- 决策原文：[ADR-004](../adr/ADR-004-plugin-pluginhost-extension.md) · [ADR-037](../adr/ADR-037-modular-agent-runtime.md) · [ADR-065](../adr/ADR-065-plugin-lifecycle-v2.md) · [ADR-099](../adr/ADR-099-plugin-contribution-surfaces-and-trust.md) · [ADR-102](../adr/ADR-102-host-level-ui-mount.md)。