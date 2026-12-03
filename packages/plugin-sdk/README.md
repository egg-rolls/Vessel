# @vessel-agent/plugin-sdk

> 内嵌（embedded）Vessel 插件的宿主 API 契约 + 薄运行时（plugin-embed 契约 §7，P2 最小面）。
> 单文件源码面：`src/index.ts`。契约与信任档见 [plugin-embed](../../docs/architecture/plugin-embed.md)
> 与 [ADR-102](../../docs/adr/ADR-102-host-level-ui-mount.md)；作者向总览见
> [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 消费方式

- **按源码消费**：apps/web 经 vite alias + tsconfig paths 解析；插件构建把本包 external 化
  （宿主 import map 提供单例，插件不自带副本）。`exports: { ".": "./src/index.ts" }`，peer `react >= 19`。
- 插件 embed 模块形状：具名导出 React 组件 + 可选 `dispose()`（热更新切换前调用）；挂载 props 见
  `PluginMountProps`（src/index.ts:80，P2 只有 `mount: 'page'`；mounts 在 P3）。

## 宿主对象（P2 面）

`createPluginHost(adapter: PluginHostAdapter)`（src/index.ts:157）把 apps/web 适配器包成**冻结宿主对象**
`VesselPluginHost`（:58）；每个方法内部再校验一次 manifest 白名单，违规 fail-closed。不暴露
client / token / eventStore 原对象。

| 面 | 锚点 | 语义 |
|---|---|---|
| `pluginId` / `sdkVersion` | :59-60 | 只读身份 |
| `rpc(method, params?)` | :62 | 裸名须在 manifest `contributes.rpc` 白名单；SDK 补 `plugin.<id>.` 前缀；未声明 reject `plugin_rpc_denied`（:163-167） |
| `events.subscribe(type, cb)` | :65 | type 须在 manifest `permissions.events` 子集（支持 `llm.*` 模式，:123-130）；越权抛 `plugin_permission_denied`（:172-176）；返回退订函数 |
| `theme.get()` / `theme.subscribe(cb)` | :67-70 | 已解析的亮/暗 + lang（不是用户 system 选择） |
| `toast(msg)` | :71 | kind: info / success / error |
| `i18n.t(key, vars?)` | :72 | 宿主翻译 |
| `log(level, message, data?)` | :73 | debug / info / warn / error |
| `permissions.has(permission)` | :74 | 声明面检查（数据源 `PluginPermissionDeclaration`，:90；判定 :133-150：布尔能力看 true，数组能力看非空） |
| `attachments.preview / stage / openPreview` | :76, :192-217 | 宿主 attachments 域通用能力；适配器未提供时 reject `attachments_unavailable`（fail-closed） |

`PluginPermissionDeclaration`（:90）：`fs` / `net`（路径/域数组）、`process` / `secrets`（布尔）、
`events` / `rpc`（模式数组）。适配器形状 `PluginHostAdapter`（:104）：rpc 收 **canonical 方法名**，
白名单复核在 `createPluginHost` 内做。

## 信任边界（必读）

**白名单只防误用，不是沙箱**（契约 §1，src/index.ts:6-7/:155）：embedded 档等同授予该插件对 Web
控制台的全部权限（含会话凭据）。`ui_trust` 由服务端判定（builtin → embedded；外部须 `trust_ui` +
哈希锁一致，否则回落 isolated iframe），前端只消费。子进程/iframe 是隔离与生命周期边界，
**不是安全沙箱**（ADR-099 决策 4）。

## composer 内嵌接缝（file-ref-ux additive，:221-367）

宿主经 `contributes.composer` 把输入框编辑能力以**类型化端口**交给插件（插件拿不到宿主 DOM /
路由 / 草稿 store 原对象）：`ComposerEditorPort`（:308，refs/addRef/removeRef/updateRef/insertText/
insertAtomic/insertTransient/getCaretOffset/stage/preview，可选 listAttachments）、
`ComposerDropHandler`（:334）、`ComposerToolbarActionHandler`（:346）、卡片渲染 props
（`ComposerCardProps` :352 / `ComposerLinkCardProps` :363）。additive 方法旧宿主无 ⇒ 插件须能力探测。

## fleet local CLI 投影（纯类型，零运行时，:368-478）

compose 类 CLI-only 插件的 local 执行面投影：`FleetClient`（:457，start/stop/status/inventory）、
`LocalCliContext`（:466，env 只读快照 + print/printErr + fleet）、`LocalCliHandler`（:475，
local entry 导出签名，返回退出码 0/1/2）。权威签名冻结在 `src/cli/commands/fleet/*`，
宿主适配器编译期互锁（漂移 = 编译红）。

## semver 工具（:15-26）

`parseSemver` / `compareSemver` / `isValidSemver` / `parseVersionRange` / `satisfiesVersionRange` 等
（`./semver` 重导出）：插件版本/范围判定共用，不另造实现。

## 路线

P2 = 本面（page 内嵌 + composer + attachments）。P3 再加 router / dialog / actions / iframe transport /
vesselEmbedGuard（src/index.ts:9）；确认流程 UI / 签名在 P4。全部字段 additive：旧插件与旧客户端不受影响。