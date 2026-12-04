---
title: Plugin 架构：能力插件与体验插件
kind: current
triggers: [plugin, plugin host, manifest, contribution, capability plugin, experience plugin, activation, reload, child process, trust, catalog, vessel.catalog, lifecycle, pendingRestart, composer, toolbar menu, 插件, 插件清单, 插件端口, 扩展, 插件宿主, 清单, 激活, 热重载, 信任, engine-client, in-process rpc, specifier farm, managementOnly, 航司装配边界, 纯管理插件, 装配传递]
paths: [src/plugin/plugin-loader.ts, src/plugin/plugin-manifest.ts, src/plugin/plugin-lifecycle.ts, packages/serve/src/plugin-host/**, plugins/*/*/package.json, src/plugin/plugin-watch.ts, src/cli/commands/plugin/plugin-command.ts, apps/web/src/domains/plugins/plugin-catalog.ts, src/cli/commands/plugin/plugin-cli-command.ts, src/plugin/plugin-host-assembly.ts, src/runtime/tenant-runtime-factory.ts]
---

# Plugin 架构：能力插件与体验插件

> 决策见 [ADR-099](../adr/ADR-099-plugin-contribution-surfaces-and-trust.md)；接口与发现细节见 [extensions](extensions.md)；操作与生命周期纪律见 [agents/plugins](../agents/plugins.md)；内嵌 React UI（embed 档）见 [ADR-102](../adr/ADR-102-host-level-ui-mount.md) 与 [plugin-embed](plugin-embed.md) 契约。

## 一个机制，两种形态

- 只有一套 plugin loader / manifest / 生命周期；`PluginHost` 仍是 core 唯一的运行期注册入口，禁止第二套构造期注册表（`ModuleHost` / `ModuleRegistry`）。
- **能力插件**（capability）：in-process，`install(host)` 往 `PluginHost` 注册 tool / provider / guardrail / hook，直接影响 run 与模型输入；还可经 `Plugin.rpc` 暴露 in-process RPC（与 child 共用同一 `PluginRpcRegistry` / canonical 名 / DTO 校验，缝见 [extensions](extensions.md#plugin)）。声明 `vessel` 清单的 in-process 包同样有完整贡献面（pages / ui.embed / rpc / settings / i18n / composer）：先例 `plugins/provider/model-registry`、`plugins/context/skills`（三来源扫描索引 + TOFU 信任门控的 `skills` 工具 + 管理 RPC + embed UI）与 `plugins/tools/file-refs`（空 install 面，UX 全部经 `contributes.composer` 声明式贡献）。
- **体验插件**（experience）：独立子进程，只经换行分隔的 JSON-RPC / DTO 与宿主通信，贡献 pages / commands / settings / rpc / events / panels / toolbar；UI 在独立 origin 的 iframe 中运行。
- 两者同名 plugin、同一份清单与发现规则；差别只在执行位置与贡献面，不在扩展机制。贡献面由 harness（`packages/serve`、`apps/web`、CLI 装配层）收集，core 不感知。
- **归属级**：默认 Workspace plugin（一家公司）；Platform plugin 仅服务所有公司的基础设施（Hub / registry / marketplace 后端）。Team 是使用范围，不拥有插件。Workspace 插件独立包与 Workspace=公司数据目录仍未实现（target），见 [topology](topology.md) 的「未实现 / target」表与[插件归属](topology.md#插件归属)。
- **宿主面**：插件 HTTP/WS 只注册在 **Node API**（`serve.port`；拆分模式缺省 8644，legacy `--serve` 仍 8642）。Platform Gateway 不承载、不反代插件动态路由，平台根 `/plugins/*` 一律 404；插件 iframe 走 node origin（平台模式取选中节点 `api_url`，legacy 即页面同源）。唯一例外（plugin-embed 契约 §4）：`/nodes/<nodeId>/plugins/<id>/ui/**` 的 **embed 静态资源**经代理白名单仅 GET / HEAD 同源转发（`ui` 首段对 `contributes.http` 保留，动态路由进不来）；iframe HTML 不经代理——代理模式 iframe 源直连 node origin（静态页免鉴权，frame-src 已含 node origin），桥 RPC 经代理 `plugin` 命名空间（2026-11-23 用户裁决）。settings 与 catalog 只有单份（不按 tenant 合并）。

## 航司装配边界（managementOnly，airline S1）

> 航司 framing 实施设计稿 §2（外层仓 `docs/dev/design/backend-arch-airline-implementation-design.md`）：
> 航司＝管理层融合实体（platform+gateway 管理面），飞机＝node（执行实体）。插件装配边界＝
> **纯管理插件留航司行政，执行插件航司组装装进飞机**。S1 落地＝标记显式化＋装配闸，零新机制。

- **标记**：清单可选 `managementOnly: true`（`plugin-manifest.ts` 解析校验，非 boolean fail-closed；
  loader descriptor 双模式透传，serve descriptor additive 携带，不进 reload 指纹）。缺省 false＝
  既有行为逐字不变。首个声明者：`plugins/marketplace/marketplace`（纯管理 child：浏览/安装/更新插件）。
- **执行闸（in-process）**：装配层 `tenant-runtime-factory.ts` 装载循环按 descriptor 标记跳过
  `plugins` 安装名单 ⇒ `installPluginsIntoHost` 不装进执行 `pluginHost`（tools/blocks 不入 run）。
  这是产品唯一执行安装缝（`ExecutionUnit.create` 的 install 路在装配态恒 `plugins: []`，不重复安装）。
  管理面 RPC/贡献面**仍经双面桥现链登记**（`inProcessCapabilityPlugins` 收集 →
  `registerInProcessPluginEntries` → 同一 `PluginRpcRegistry`，`contributes.rpc`/`events` 白名单不变）。
- **child 语义**：体验插件本就不进执行 `pluginHost`（子进程由单实例 manager 宿主）；标记对其为
  显式分类，装配行为零变化。其管理面 UI/RPC 仍由 node 单 manager 宿主、经平台代理桥接供航司行政
  消费（WebUI plugin-sdk 宿主管理面）——**进程数≈现态，无物理迁移**（收益诚实界，设计稿 §7/§9⑫）。
- **执行插件装配传递（装进飞机）**：现链 `loader.rescan → descriptors → manager.reload` 传递，
  node pluginHost 本地运行（执行面 node-local）。**单 reloader 约束**：`createPluginReloader`
  全仓唯一调用点＝bootstrap（B2 单飞共享），零第二 config→execution 路径；child 热重载
  `manager.reload`，in-process 变更 `restart_required` 诚实（pending 以启动态为基线）。
- **L1-06 冻结保**：`gateway.reload scope=plugins` 只失效目录缓存 `refreshPlugins`
  （`gateway-reload-wiring.ts`），pluginHost/已安装插件/active run 不动；`RESTART_FIELDS` 不含 plugins。
- **声明契约（反证③）**：执行面插件（贡献 tools/blocks 或 provider 路由）**不得**声明
  `managementOnly`。若实施证执行插件误留行政／管理插件误入执行 ⇒ 双面桥边界重设计报
  backend-arch 裁，勿自扩。红绿证据：airline S1 forge 报告（外层仓
  `docs/dev/reports/airline-s1-plugin-boundary-forge-report.md`）。

## Manifest（`package.json.vessel`）

必填 `id / name / version / entry`；可选 `engines / side / ui / activationEvents / contributes / permissions / dependencies / lifecycle / managementOnly`。`engines.vessel` 仅外部插件必填（见下「版本兼容」）。清单先于代码，解析或校验失败一律 fail-closed，不加载代码。

```jsonc
{ "vessel": {
  "id": "usage", "name": "Usage", "version": "0.1.0", "engines": { "vessel": ">=0.43 <0.45" },
  "side": "both", "entry": "src/index.ts",
  // ui.embed 可选（plugin-embed 契约 §2）：entry 必填 .mjs，css 可选，runtime 是 semver range（^ / ~）
  "ui": { "dir": "web", "embed": { "entry": "embed/index.mjs", "css": "embed/index.css",
    "runtime": { "react": "^19", "sdk": "^1" } } },
  "activationEvents": ["onPage:usage", "onCommand:summary"],
  "contributes": {
    // component 是 embed 模块的具名导出（声明它必须有 ui.embed）；entry 仍是必填的 iframe 回退
    "pages": [{ "id": "usage", "title": "Usage", "nav": "observe", "entry": "usage.html", "component": "UsageView" }],
    "commands": [{ "name": "summary", "title": "Usage summary" }],
    "settings": { "prices": { "type": "object" } }, "rpc": [{ "name": "summary", "permission": "read" }],
    "events": ["llm.response", "run.failed"],
    "panels": [{ "slot": "run-detail", "id": "usage-summary", "entry": "panel.html" }] },
  "permissions": { "fs": ["data-dir"], "net": [], "process": false, "secrets": false,
    "events": ["llm.response", "run.failed"] },
  "dependencies": { "plugins": [], "ordering": { "after": [], "before": [] } }
} }
```

- `id` 全仓库唯一；`contributes.events` 必须是 `permissions.events` 的子集；`rpc[].name` 只能是裸名，宿主注册为 `plugin.<id>.<name>`，`permission` 缺省 `read`、`write` 须显式声明。`entry` / `ui.dir` 必须在 plugin 目录内（realpath containment）；覆盖内置插件需 `vessel.override: true`。`contributes.http` 的 path 在 `/plugins/<id>/` 之后的首段不得为 `ui`（embed 静态命名空间保留，plugin-embed 契约 §2）。
- `toolbar[].menu` 是通用 RPC 绑定菜单（additive）：`read` / `write` 裸名须在本插件 rpc 白名单内且权限匹配（校验在 Web 归一化层）；`valueKey` 取当前值 / 传选中值，`sessionScoped` 由宿主注入当前 session_id；items ≤16、value ≤64 字符；形状违规丢 menu 保留普通按钮声明。read 结果可选字段：`options` 能力过滤（`auto` 项恒保留豁免——auto=清 override，对任何模型合法）、`hint` 菜单底部说明行（i18n key 或短文案；宿主经 `pluginT` 按插件 catalog 解析，未命中回落原文，零插件专属代码）、`enabled:false` 置灰。先例 `plugins/context/thinking-intensity`。
- `contributes.composer[]` 是输入框内嵌贡献（槽位闭集 `refs | drop | link`）：refs / link 必须 `scheme`（小写字母开头、字母数字连字符 ≤32）+ `component`，drop 必须 `handler`；component / handler 都是 embed 具名导出 ⇒ 声明它们必须有 `ui.embed`（与 pages.component 同一 fail-closed 口径）。宿主只认通用接缝（scheme / 具名导出），零功能名；插件撤离 ⇒ 贡献消失（宿主侧 `apps/web/src/domains/plugins/composer-extensions.tsx`，SDK 契约见 [plugin-embed](plugin-embed.md)）。
- `vessel.lifecycle` 可选声明 per-capability 生效方式（`toggle / settings / code: 'hot' | 'restart'`），只允许比宿主推导**更保守**（见下「热重载」）。

## 发现与激活

- 发现根优先级（高 → 低）：项目 `./.vessel/plugins` → 用户 `~/.vessel/plugins` → 仓库内置 `plugins/**` → `node_modules`。同 id 高优先级胜出；覆盖内置需 `vessel.override: true`，否则保留内置并告警，以 `plugin_id_conflict` 记录。激活：`onStartup` 立即；`onPage:*` / `onCommand:*` 懒激活（首次页面或 `plugin.<id>.*` 调用时 spawn）；安装 ≠ 激活，禁用 / 卸载与激活对称清理路由、订阅、子进程与定时器。

## 信任与能力边界

- 内置插件可信；外部插件默认不可信，安装时展示声明的 `permissions`（`fs` / `net` / `process` / `secrets` / `events` / `rpc` / `ports`），未声明能力默认拒绝；显式 `plugins:` 条目视为信任确认。子进程只做到崩溃 / 生命周期隔离（约束 cwd / env、回收与重启、宿主 API 调用点检查权限），**不是 OS 沙箱**。
- **UI 信任档（plugin-embed 契约 §1）**：声明了 `ui.embed` 的插件，`plugins.list` additive 返回 `ui_trust: 'embedded' | 'isolated'` / `ui_bundle_hash` / `ui_embed`，**服务端计算，前端只消费**。builtin → embedded；其他来源需 `config.yaml` `plugins[].trust_ui: "embedded"`（独立于进程权限的单独确认，缺省 isolated）且 TOFU 哈希锁一致：锁文件 `<dataDir>/plugins/<id>/ui-bundle.lock.json`，无锁钉住当前哈希，锁不等 / 写锁失败 → isolated（fail-closed，不自动更新锁）。embedded 等同授予该插件对 Web 控制台的全部权限（含会话凭据）；SDK 白名单只防误用，**不是沙箱**。确认流程 UI / 签名在 P4。
- **宿主作用域**：`vessel.scope: 'node' | 'member'` 决定插件装在节点宿主还是成员身体上；只有 `member` 的 in-process 能力插件能申请 `permissions.ports`（闭集，当前只有 `inbox`），child 插件不给端口。端口是「宿主算好、按 body 切好、声明过才给」的值，不是句柄：`agentId` 绑死在端口上，投递状态机留在宿主。契约见 [extensions](extensions.md#plugin-ports)。
- 不做 monkey-patch / 运行时改写 core 或其它 plugin；扩展点不够时先加贡献点。

## 扩展面授权（`expose`）

外部 child 的 HTTP route / CLI command 需在 `config.yaml` 的 `plugins[].expose` 显式授权：`http` 用 route id，`cli` 用 `path.join('.')`；builtin 启用即全部声明面生效、忽略 `expose`。有效面 = manifest 声明 ∩ `enabled` ∩ `expose`；serve 在启动 / reload / enable / disable / config watcher 后重建 effective 路由表，catalog 的 `declaredSurface` / `effectiveSurface` 只是派生只读视图。未知 id warning + 忽略，不接受 `true` 简写。例：`plugins: [{ name: example, enabled: true, expose: { http: [directory], cli: [example.start] } }]`。

- **namespace**：外部插件 path 必须 `/plugins/<own-id>/<段>`，不得占其它 id 或 `/v1/`、`/api/` 等宿主保留面；manifest + serve 双重校验。
- **冲突**：单插件声明非法只排除该插件；只有 effective（已授权）路由跨插件 shape 冲突才整体 fail-closed（`effectiveSurface.http=[]`）；未授权声明不参与，不能 DoS。CLI 未授权按未知命令处理。

## 对 Vessel 与 AI 流的作用

- 能力插件塑造 run：工具进入系统提示与工具表（每轮固定 token 税），provider 决定模型调用，hook / guardrail 在对应阶段改写或拒绝。体验插件是旁路：只接收脱敏、DTO 化后的事件，提供 UI 与 RPC，不进入提示词、不修改事件语义、不写 run 状态。
- **engine-client（工厂式能力插件）**：bootstrap 构造 `createEngineClient`，装配层把白名单工具（read / edit / write / bash）的 handler 就地替换为转发 handler（def 对象身份不变 ⇒ tools[] 快照 / 前缀缓存 / install 回滚不受影响），执行去 engine 子进程或共享池；有状态工具（ask / recall / pii_reveal / agent / inbox、bash async）恒 callback——engine 只回关联 id，host 查 pending 表执行原 handler 闭包（`plugins/tools/engine-client/src/forward.ts`、`src/tools-engine/wiring.ts`）。权限判定 / 注册权威 / PII / 事件与 WAL 全留 host，执行位置对模型不可见。双路传输与池双开关（缺省关）见 [tools](tools.md#engine-exec) 与 [ADR-106](../adr/ADR-106-engine-pool.md)，本页不复述池细节。

## 热重载与 per-capability 生命周期

- 体验插件（child）可热重载：**每进程单 plugin host manager + 单 reload 链（L1-06 B1，bootstrap 装配，cli 网络面复用同一实例；双 spawn 消）**。感知分两域（L1-06 B2）：plugin-watch 只监听 project / user 插件发现根（去抖 300ms，变更调共享 reloader）；用户 `config.yaml` 的 `plugins:` 段感知单源 = config-watch（apply 闭包 plugins.* diff 驱动同一共享 reloader，单飞 + trailing 保序，恒晚于 permission/tools apply）。按 `id` diff，新增为 inactive，变更先 deactivate 再替换 descriptor（原 active 的重新激活），删除则 deactivate、注销 RPC 与静态路由。child 的 toggle / settings / code 全 hot：已解析 settings 值进 reload 指纹（`plugin-host-assembly.ts`），改 settings 即子进程重激活、spawn 期 env 注入新值（**settingsFor 统一 live 单权威**，L1-06 ②b 用户裁准 ask 94e03461：bootstrap 与 cli 同读活配置；纯本地 REPL 活配置不热更新 ⇒ 回退启动快照语义不变）。
- in-process 插件按能力分档（`src/plugin/plugin-lifecycle.ts:derivePluginLifecycle`）：真源是宿主 install 期注册面审计（`PluginHost.surfaces()`），不是插件自报。toggle 热当且仅当全部注册面可热差量（`HOT_DIFFABLE_SURFACES` = tool / hook / guardrail / readSideMasker）；provider / 工厂式结构性 restart；settings 热（热应用旁路经 `loader.loadFresh` 拿 cache-busted 新实例 re-install，入口 query 不复制共享模块）；code 恒 restart（ESM 模块缓存，物理约束）。manifest `lifecycle` 声明只允许更保守：声明 restart 采纳，谎报 hot → warn 一次 + 取 restart（fail-honest）。
- `plugins.reload`（permission `write`）返回 `{added, removed, changed, active, errors[], restart_required?}`；每次 reload 广播 `plugin.changed`（`plugins.list` 贡献快照），Web 重新拉取并增删导航 / 页面。in-process pending 以**启动态**为已生效基线（`createPluginReloader.pendingInProcessRestart`），不随 reload 清零，诚实持续到重启；`restart_required` 只报真实待生效差异，不谎报已重载。
- **读写联动**（q-plugin-lifecycle §6.2 R1）：`syncInProcessRegistrationState`（`plugin-host-assembly.ts` 共享单实现）按活配置同步已登记 in-process 插件的登记态——热 disable → 翻 enabled + 注销 RPC + 贡献面收口，enable 反之；child 启停由 `manager.reload`（enabled 进指纹）负责，不在此重复。cli 网络面在 tools applier 差量之后调用；共享 reloader 在 plugin reload 之后同款调用（L1-06 B1 合一后两调用点同 manager/rows/getConfig，diff-based 幂等：current===desired 跳过，第二趟 no-op；tools-only 变更仍触发 tools applier sync，非全冗余）。manager 的 `expose` 授权与 `settingsFor` 同读活配置（`getConfig: () => liveConfigRef.current`，与 gateway 0.48 M4 对齐）；纯本地 REPL 下活配置不热更新 ⇒ 回退启动快照语义（行为不变）；child settings 统一 live（L1-06 ②b 用户裁准 94e03461，原「启动钉死另议」已落地）。
- **catalog**：`plugins.catalog`（read）返回 `{items}`；每项含 `id/name/version/scope/kind/mode/enabled/supportsToggle/pendingRestart/restartRequired/status?/path/entry?/manifest?/declaredSurface?/effectiveSurface?/lifecycle?/config?`。`scope` 是发现来源（builtin/user/project/node_modules）；`kind` 推导：in-process+builtin→builtin，child+非 builtin→marketplace，其余非 builtin→dynamic；`supportsToggle` 恒 true；**`restartRequired` 是 `pendingRestart` 的兼容别名**（存在「期望态 ≠ 已生效态」且该面 lifecycle 为 restart 的差异），不再是 in-process 模式硬编码；`lifecycle` 是 per-capability profile（装配未注入时缺省）；`config` 是持久化 `plugins[].config` 快照（gateway 读 liveConfig，写后回显新鲜）；不含密钥 / registry 更新信息。
- **rpc wire**：`plugins.list` 的 rpc 面 write 方法发 `{name, permission:'write'}` 对象（web toolbar menu 校验消费），read / 缺省保持 bare string，旧 string-only 消费方零破坏。
- **扩展面两视图**（CONTRACT-0.48 §8）：`declaredSurface` 来自 `contributes.http/cli`，只含 HTTP `id/method/path` 与 CLI `path/description`；没有声明或 in-process 插件时字段缺省。`effectiveSurface` 只在 `declaredSurface` 存在时出现：内置插件为 enabled 时等于声明面，外部插件为声明面 ∩ `enabled` ∩ config `expose`（未授权时数组为空）；HTTP 面冲突 fail-closed 时 `effectiveSurface.http = []`。两字段都是派生只读视图，不新增真相源。
- 宿主在 iframe 加载完成与每次 `plugin.changed` 后调用 `plugins.catalog`，经 `postMessage` 推送 `{ type: 'vessel.catalog', items }`；插件 UI 以最后一条为准。Marketplace 只消费该推送渲染「我的插件」，不再本地扫描 `package.json.vessel`；`updates` 仍查 registry，旧 gateway / 推送失败显示「catalog 不可用」，不保留 A′ fallback。

## 使用

- 命令：`vessel plugin list`、`vessel plugin install <path>`、`vessel plugin enable <id>`、`vessel plugin disable <id>`（enable / disable 只写目标单条，不物化全量清单）。Marketplace：浏览 / 安装 / 更新 / 删除走 `marketplace` 体验插件；registry、校验和与发布流程见 [plugin-registry](plugin-registry.md)。
- 配置与数据：`config.yaml` 的 `plugins[].config` 作为 settings 在激活时下发，只保留 manifest `contributes.settings` 声明过的键（未声明告警丢弃，类型不符 → `plugin_config_invalid`）；plugin 私有目录 `<dataDir>/plugins/<id>/`，stderr 写 `<dataDir>/plugins/<id>/logs/plugin.log`（1 MiB 轮转）；全局 dataDir 只读，仅在 `permissions.fs` 含 `data-dir` 时下发。
- 编写：子进程入口用 Bun 直接跑 TS，处理 `plugin.hello` / `plugin.activate` / `plugin.event` / `plugin.rpc` / `plugin.deactivate`，只写 stdout 协议帧；Web 资源放 `ui.dir`，iframe `sandbox="allow-scripts allow-forms"` + CSP，经 `vessel.plugin.rpc` postMessage 调宿主桥，不接触 gateway token。声明 `ui.embed` 的插件另出 ESM 产物（React / SDK external，经宿主 import map + vendor shim 共用同一份实例），embedded 档由宿主直接 import 渲染（`@vessel-agent/plugin-sdk` 的 `createPluginHost`），isolated 档回落 iframe；样本见 `plugins/observability/usage`（`build:ui` 双产线）。
- 调试：`vessel plugin list` 的 status / error / events_dropped / restarts；崩溃 10 分钟内最多重启 3 次，超出禁用并保留诊断；`plugins.reload` 的 `errors[]` 只影响单个 plugin。

## 版本兼容

- 版本门禁只针对**外部插件**（非 repo 源：user / project / node_modules）：`engines.vessel` 必填，是 semver range，必须覆盖运行中的 Vessel 版本（根 `package.json` 的 `version`），否则 `plugin_version_incompatible` 且不加载代码。**内置 / 自研插件（repo 源）恒兼容**：与引擎同仓同步发布，`engines` 可选、声明了也不做兼容性检查（2026-11-25 用户裁定）。`side` 不兼容、缺依赖、依赖循环同样拒绝激活；错误码见 `vessel plugin list` 与 `<dataDir>/plugins/<id>/logs/`。

## 插件与宿主的模块边界

插件是按普通动态 `import()` 加载的源码树（`src/plugin/plugin-loader.ts`）：全仓没有 import map、没有 `bunfig.toml`、没有自定义 loader，「插件能不能 import 到宿主的东西」只由 **ESM 上溯规则**决定，且在两种作用域下**不对称**：project / 源码检出（`<cwd>/.vessel/plugins/<id>/` 或仓内 `plugins/<category>/<name>/`）在仓库根就碰到 workspace 符号链接 ⇒ 裸导入能跑；user / `.tgz` 装出来的（`~/.vessel/plugins/<id>/`）上溯链里没有宿主 `node_modules` ⇒ 裸导入必挂。市场安装器只做 `download → verify → extract → rename`，从不起包管理器，user 作用域插件**不会**自带宿主依赖。这个不对称最容易漏测：源码检出里怎么写都对，装成 `.tgz` 就炸。

**裁定：`.tgz` 插件不需要自带 `@vessel-agent/*`，由宿主转发**：

- 加载插件前，`ensureSpecifierFarm`（`src/plugin/plugin-loader.ts`）在插件目录下补一小段 `node_modules`，把白名单包软链到**宿主自己的包根**。软链而非打包：插件保持可读源码、发布链不动，内联打包会把 core 复制 N 份。**加载前**建而非失败后重试：bun 1.3.9 缓存一次解析失败，同进程重试同一入口仍 `Cannot find module`（实测）。
- 单实例由「两边 realpath 相同」保证：`import()` 解析软链，插件拿到宿主同一个模块对象（枚举同一引用、`instanceof` 成立、单例注册表不分裂）。仓库内插件（`source === 'repo'`）**不建**这段缝：上溯链本来就通，不该往源码树里写 `node_modules`。`loadFresh` 的 cache-busted query 只挂在入口 URL，插件对宿主包 / 自身相对文件的 import 仍解析到共享模块，共享态不被复制。
- 第三方依赖不转发：插件 import 宿主没有的包时，报错点名 **「plugin X depends on Y, which the host does not provide」**（附白名单与底层错误），不是裸的 `Cannot find module`。**`.tgz` 插件必须自带第三方依赖。**
- 白名单（`HOST_SHARED_PACKAGES`）：`@vessel-agent/core`、`@vessel-agent/agent`、`@vessel-agent/basic-tools`。入选标准只有一条——插件拿到第二个副本会出事（`instanceof`、单例、枚举/事件字符串常量、类型守卫）。`@vessel-agent/plugin-ui` 不在表里（只进浏览器侧打包，不走宿主 ESM 解析）；加包先回答「第二个副本会不会出问题」。**白名单外现态例外（q-plugin-host-bypass D3 注记）**：`engine-client/src/pool.ts:31` 包名引 `@vessel-agent/serve`（NDJSON 两函数）——serve 不在白名单，但 engine-client 是工厂插件（`FACTORY_PLUGINS`，repo 作用域由 bootstrap 构造，ESM 上溯通），**repo-only 现态合法**；若未来 .tgz 化/市场分发，serve 不转发⇒必挂，**.tgz 化前置须建缝**（serve 入白名单或 NDJSON 下沉 core，届时另卡）。

**反向纪律（2026-12-02 收窄，q-plugin-host-bypass D4）：可自声明的枚举/常量不得从 core 运行时值导入；功能性运行时依赖走白名单转发**——`import type` 恒允许（类型擦除，运行时不产生 import）。**可自声明的纯常量/枚举**（如 hook type 字符串）插件**自己声明字面量**，用 core 的类型钉住（如 `const BEFORE_LLM = 'before_llm' as Hook['type']`，core 改值会在这里报错）。示范：`plugins/context/doc-subscription/src/hook.ts`。意义不是「转发缝坏了怎么办」，而是让插件在**没有宿主转发**的场合（被别处复用、被静态分析、被将来某种沙箱加载）也不会崩。**功能性运行时依赖**（无法自声明的类/函数实现，如 vault/provider/atomicWrite/startDeadline）走上述白名单转发缝（:100-105），白名单内包名 import 是合法契约面——现态多个插件从 core 运行时值导入（basic-tools getPiiVault、guardrail-pii createPiiRevealTool、provider 两类 Provider 类、marketplace startDeadline 等；重盘实测读数见外层仓 `docs/dev/reports/q-plugin-host-bypass-probe.md` §4 R2），按转发裁定均合法，非违纪遗留。旧口径「插件不得从 core 做运行时值导入」字面禁令与 :100-105 转发裁定冲突（口径漂移），本段收窄即修正；自声明纪律仅约束可自声明常量。

**宿主→插件方向（q-plugin-host-bypass 治理批，2026-12-02）**：宿主 `src/` 消费插件辅助面（纯函数 / 进程级作业表 / 订阅 store / 源 facade 等）一律走**包名入口**（`@vessel-agent/<plugin>`，四插件 exports 均仅 `"."` → `src/index.ts`），不深相对穿透子模块。依赖方向 src→plugins→core 裁定见外层仓 `docs/dev/design/subscription-unify-design.md` §2；注册表实现留插件是设计裁定，不新增宿主契约面（审计§7.2 重选项判过度设计）。宿主消费的符号须在插件 index 重导出（包入口 seam，additive）；现态 33 处深相对 import 已全数改写包名（grep 零残留），根 package.json 声明 doc-subscription/web-tools/thinking-intensity workspace 依赖（basic-tools 原有）。重盘报告：外层仓 `docs/dev/reports/q-plugin-host-bypass-probe.md`。