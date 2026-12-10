---
title: plugins.list 显示 engine-client enabled:false（显示伪影）
kind: troubleshooting
audience: [operator, developer]
summary: 这是 CLI 显示口径的伪影，不代表 supervisor 停了——不要据此判故障。
since: 2026-12-10
triggers: [engine-client, enabled:false, plugins.list, factoryPluginDisplayEnabled, 显示伪影]
---

# `plugins.list` 显示 `engine-client enabled:false`

> **这页解决什么问题**：拦住一个很常见的误判——把**显示伪影**当成「引擎插件被禁用」。

## 症状

```
engine-client   enabled: false
```

## 判据

- `factoryPluginDisplayEnabled` **默认 `false`**（CLI 显示口径）；
- `engine-client` 是**无条件构造**的；
- `enabled:false` **不表示 supervisor 停了**。

⇒ 这一行**不能**用来判断引擎是否在跑。要看引擎，见 [engine_unavailable](engine-unavailable.md) 的进程判据。

## 处置

**不处置**（不是故障）。若确实怀疑引擎不在，按 `engine-unavailable.md` 查进程与 RPC。

## 不要误判

- 别为了「把 false 改成 true」去改配置/重启。
- 别把这条写进故障报告当证据——它不是运行态读数。

## 出处

CLI 显示口径：`src/cli/commands/plugin/plugin-command.ts:21,212-214`（`factoryPluginDisplayEnabled`）。
