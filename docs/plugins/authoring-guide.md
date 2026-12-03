---
title: 插件作者指南（plugin-first · 贡献面 · API · 生命周期 · 信任）
kind: current
triggers: [plugin authoring, 插件开发, plugin-first, 宪法13, PluginHost, plugin-sdk, install, init, dispose, activationEvents, trust, 贡献面, capability, experience, embedded, guardrail, 权限声明]
paths: [packages/core/src/types/plugin.ts, packages/plugin-sdk/src/index.ts, src/plugin/plugin-loader.ts, src/plugin/plugin-selection.ts, packages/core/src/runtime/plugin-install.ts]
---

# 插件作者指南

> 怎么写一个 Vessel 插件：放哪里、注册什么、生命周期与信任边界。机制总览见
> [architecture/plugins](../architecture/plugins.md) 与 [extensions](../architecture/extensions.md)；
> 发现/信任/重载运维口径见 [agents/plugins](../agents/plugins.md)；内嵌 UI 契约见
> [plugin-embed](../architecture/plugin-embed.md)。可运行示例：[security 三件 walkthrough](walkthrough-security.md)。

## 1. 宪法第十三条 · 插件优先（核心要薄）

**能做成插件的，一律做成插件。** 核心只保留「无法绕过、必须唯一」的机制。判据只有一句：
**这属于不变量，还是属于能力？** 不变量（时间线写入与 seq、append-only、前缀守卫、工具出口闸、
协议与 RPC 形状、鉴权与信任边界）→ 核心；能力（具体工具、模型/传输适配、视觉后端、搜索后端、
MCP 桥、通知渠道、导出格式）→ 插件。

灰色地带默认答案：**在核心扩展「可复用插件接口」**——三步走：① 先查已有接口，有就复用；
② 没有就在核心只加形状与注册点（类型/能力描述/注册函数），不加业务实现；③ 实现落插件。
纪律：插件不得依赖核心内部实现；核心不得 import 具体插件；新增能力先问「能不能做成插件」，
写核心前在设计稿写一行「为什么必须在核心」。（宪法第十三条要点就地写清如上；本仓
`docs/constitution/` 现仅存第十二条副本。）

## 2. 单一机制，两种投放形态（ADR-099）

只有一个 plugin loader / manifest / 安装生命周期；`PluginHost` 是 core 唯一运行期注册入口；
**禁止第二套构造期注册表**（`ModuleHost` / `ModuleRegistry`，ADR-037 Module≠Plugin、ADR-004）。

- **能力插件（capability，backend）**：in-process，`Plugin.install(host)` 往 PluginHost 注册
  tool / provider / guardrail / hook（另有 readSideMasker / memberBody 可选面）。security 三件即此类。
- **体验插件（experience，UI）**：独立子进程，换行分隔 JSON-RPC / DTO 与宿主通信；UI 在独立
  origin 的 iframe 经 postMessage 桥接。**子进程是隔离与生命周期边界，不是安全沙箱**（ADR-099 决策 4）。
- **内嵌档（embedded）**：体验面的宿主内形态（ADR-102）——apps/web 经 import map 加载插件 ESM，
  通过 `@vessel-agent/plugin-sdk` 宿主 API 贡献页面/composer（见 §4 与 [SDK README](../../packages/plugin-sdk/README.md)）。

pages / commands / settings / rpc / events / panels / toolbar / composer 是 **harness 层贡献点**
（manifest `contributes` 声明，宿主收集路由），不是 core 的第二套扩展机制（ADR-099 决策 2）。
RPC 裸名须匹配 `^[a-z][a-z0-9_-]*$`，宿主注册为 `plugin.<id>.<name>`。

## 3. backend Plugin API（packages/core/src/types/plugin.ts）

- `Plugin`（:28）：`install(host, options?)`（:33，注册，fail-fast）/ `init?(ctx)`（:35）/
  `dispose?()`（:37）/ 可选 `rpc?(name, params)`（:44，bare 方法名 + JSON DTO，装配层注册进
  PluginRpcRegistry）。`PluginInstallOptions`（:18）透传插件 config（E1，旧 `install(host)` 仍合法）；
  `PluginInitContext`（:23）只暴露 `{ host }`。
- `PluginHost`（:101）：registerTool（:102）/ registerProvider（:103）/ registerGuardrail（:104）/
  registerHook（:105）/ getTool / listTools；可选 unregisterTool/Hook/Guardrail/Provider/ReadSideMasker
  （:116/:124-127，热应用整体摘建）；`beginPluginInstall?`（:132）返回 `{ commit, rollback }` 安装作用域；
  可选 `registerReadSideMasker?`（:159，读侧脱敏，绝不参与落盘）与 `registerMemberBodyContribution?`（:143）。

## 4. plugin-sdk 宿主面（embedded，packages/plugin-sdk/src/index.ts）

`createPluginHost(adapter)`（:157）把 apps/web 适配器包成**冻结宿主对象** `VesselPluginHost`（:58）：
rpc（裸名白名单复核）/ events.subscribe（:65，type 须在 manifest `permissions.events` 子集，支持 `llm.*`）/
theme / toast / i18n / log / permissions.has（:74）/ attachments。声明面 `PluginPermissionDeclaration`（:90）：
fs / net / process / secrets / events / rpc。**白名单只防误用，不是沙箱**：embedded 等同授予该插件对
Web 控制台的全部权限（含会话凭据）。API 全表与 composer/fleet 投影见 [SDK README](../../packages/plugin-sdk/README.md)。

## 5. 生命周期（ADR-065 + ADR-099 决策 7）

`install()` 注册 fail-fast：失败由 `beginPluginInstall` 作用域 `rollback()` 清半注册，发 `plugin.failed`
并重抛 → 全部 install 成功后按安装顺序 `init?(ctx)`：单插件异常隔离，发 `plugin.init.failed`，不拖垮
runtime → `ExecutionUnit.dispose()` 时**逆安装顺序** `dispose?()`：best-effort、幂等，回收连接/定时器/句柄。
install 期创建的资源必须实现 dispose 释放。

**安装 ≠ 激活**：manifest 解析/校验失败 fail-closed 不加载代码；`activationEvents` 命中才启动；
禁用/卸载与激活对称（清路由/订阅/子进程/定时器）。in-process 能力插件按「默认集 + `plugins:` 覆盖层」
装载（装上即加载，条目只覆盖）；体验插件可热重载，in-process 代码改动恒需重启（详见 agents/plugins）。

## 6. 权限边界与信任（ADR-099 决策 5/6，fail-closed）

内置插件（随 release）默认可信；外部插件（`~/.vessel/plugins/`、项目 `.vessel/plugins/`）**默认不可信**：
安装时展示声明 permissions（fs/net/process/secrets/events/rpc），**未声明能力默认拒绝**；显式 `plugins:`
条目 = 用户信任确认。插件不得改写权限判定/路径边界/密钥脱敏/协议事件语义/数据完整性；
**不提供任意 patch**（no monkey-patch；扩展点不够先加贡献点）。

## 7. 下一步

- 动手示例：[walkthrough-security](walkthrough-security.md)（guardrail-pii / redact-secrets / tool-policy）。
- 各插件族说明：`plugins/<族>/README.md`（用途/安装/配置/权限/示例/生命周期）。
- 决策原文：[ADR-004](../adr/ADR-004-plugin-pluginhost-extension.md) · [ADR-037](../adr/ADR-037-modular-agent-runtime.md) · [ADR-065](../adr/ADR-065-plugin-lifecycle-v2.md) · [ADR-099](../adr/ADR-099-plugin-contribution-surfaces-and-trust.md) · [ADR-102](../adr/ADR-102-host-level-ui-mount.md)。