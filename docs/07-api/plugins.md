---
title: 插件方法与 plugin.marketplace.set-enabled
kind: api
audience: [integrator]
summary: 插件开关写的是配置文件、靠宿主重载生效；plugins.reload 只刷扫描缓存，不等于装上或启用。
since: 2026-12-10
triggers: [plugins.list, plugins.catalog, plugins.reload, plugins.config.set, plugin.marketplace.set-enabled, 插件, enabled, 重载, restartRequired, config_write_failed]
---

# 插件相关方法

> **这页解决什么问题**：把「改插件开关」「刷插件列表」「改插件设置」三件事分清——它们生效的层次完全不同。

## 一张分工表

| 方法 | 权限 | 它做什么 | 生效层次 |
|---|---|---|---|
| `plugins.list` | read | 统一插件列表（含贡献与元数据） | 只读 |
| `plugins.catalog` | read | 统一只读视图（市场目录面） | 只读；**写路径不在这里** |
| `plugins.reload` | write | **只刷新扫描缓存** | 下一次 `list()` 重新扫描；已加载插件与 active run 不受影响 |
| `plugins.config.set` | write | 按 manifest `contributes.settings` 改插件设置 | 写配置；是否热应用看插件自身 |
| `plugin.marketplace.set-enabled` | — | 改**启用开关** | 写 `config.yaml` 的 `plugins[]`，靠**宿主重载**生效 |

## `plugin.marketplace.set-enabled`

### 参数

```json
{ "id": "<插件 id>", "enabled": true }
```

`id` 按插件 id 规则校验；`enabled` 必须是布尔（写字符串 `"false"` 会被拒，不被当真值）。

### 返回

```json
{ "ok": true, "id": "<插件 id>", "enabled": true }
```

### 回执语义

- **`ok: true` 含义＝「开关已写进配置文件」**，不表示插件已在运行。
- 这是刻意的设计（开关住在 `config.yaml`，由宿主 watcher 重载插件）：**没有运行时 toggle、也没有「立刻生效」的宿主 RPC**。
- 写入细节：
  - `plugins:` 是数组时 ⇒ 原地改该条 `enabled`；没有该条则追加一条。
  - `plugins:` **整个键缺失**时 ⇒ 用「默认插件集 ∪ {本次插件}」补全整份列表；**默认集无法枚举则拒绝写入**（`config_write_failed`，绝不写一份残缺的插件列表——那会让别的插件被当成「未声明=禁用」）。
  - 写入走配置文件锁（串行化），并发调用不会互相覆盖。

## Limitations

**① 表现**：`ok: true` 之后，插件仍然没加载/仍在加载（`plugins.list` 里状态没变）。

**② 触发条件**：宿主 watcher 尚未重载，或该插件需要**重启进程**才能换形态（例如它贡献的工具已进入运行时注册表）。

**③ 规避三步**：
1. 立刻核对 `plugins.list` / `plugins.catalog` 的实际状态，别只看 `ok`；
2. 需要「目录变化立刻可见」用 `plugins.reload`（读 `added/removed/changed/errors`，看 `restart_required`）；
3. `restart_required: true` 就按 [`07-api/gateway.md`](gateway.md) 的重启流程处理——**`plugins.reload` 不是安装器**，它不会把新插件变成可运行。

## 两个容易混的边界

- **`plugins.reload` ≠ 安装**：它只让下一次扫描重新读目录；插件能否运行仍取决于安装/启用与重启语义。
- **`plugins.catalog` ≠ 可写**：它是只读视图，写插件相关的东西走 `config` / `set-enabled` / `plugins.config.set`。

## 出处

- 方法表与权限：`packages/serve/src/gateway/methods/config.ts:1096`（`plugins.list`）、`:1162`（`plugins.catalog`，注释明写「写路径仍走 config / set-enabled」）、`:1178-1211`（`plugins.reload` 的 `added/removed/changed/active/errors/restart_required`）、`:1214-1245`（`plugins.config.set` 按 manifest 校验、未声明键报错）
- 开关写盘与整份列表补全：`plugins/marketplace/marketplace/src/index.ts:234-246`（`set-enabled`：`DECISION-045` 开关住 config.yaml、无运行时 toggle/宿主 RPC）、`plugins/marketplace/marketplace/src/config.ts:235-276`（`setPluginEnabled` 的 updated/created 两路、`config_write_failed` 拒写残缺列表、文件锁）
- 插件模型与边界：[`06-architecture/`](../06-architecture/INDEX.md)、`adr/ADR-099-plugin-contribution-surfaces-and-trust.md`
