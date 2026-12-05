---
title: CLI 入口与装配 wiring
kind: current
triggers: [bootstrap, cli, args, wiring, repl, headless, resume, update, eval, feishu, factory, ReplContext, 装配, 启动, 命令行, 参数, 无头, 恢复会话, 退出码, 工厂]
paths: [src/cli.ts, src/cli/args.ts, src/config/cli-overrides.ts, src/cli/help-spec.ts, src/cli/help-search.ts, src/cli/commands/cli-update.ts, src/runtime/bootstrap.ts, src/cli/headless-runner.ts, src/cli/commands/resume-command.ts, src/tools-engine/tools-list.ts, src/cli/commands/**, src/update/**, src/session/session-factory.ts, src/run/run-record-store-factory.ts, src/gateway/transport-factory.ts, src/plugin/mcp-wiring.ts, src/tools-engine/mcp-engine-wiring.ts, src/run/durable-wiring.ts, src/gateway/serve-config.ts, src/runtime/tenant-runtime-factory.ts, src/agent/local-run-adapter.ts, src/cli/commands/eval-command.ts, src/plugin/eval-wiring.ts, src/cli/feishu-command.ts, src/plugin/plugin-surface.ts, src/plugin/plugin-host-assembly.ts, src/assembly/**, src/runtime/local-rpc-surface.ts]
---

# CLI 入口与装配 wiring（`src/`）
> 装配层唯一事实：CLI 入口分发 / 参数互斥 / headless 退出码 / REPL 职责边界 / bootstrap 装配序 / 工厂 wiring / update / 用户可见命令行为。域导航见 [assembly.md](assembly.md)，分层边界见 [layering.md](layering.md)。
> O3：bootstrap 装配 `BootstrapResult.liveMetrics`（engine supervisor / scheduler / node 健康探测），三处 metrics provider（网络面 `buildGatewayControlPlane` / 本地面 `local-rpc-surface` / TUI `repl-context`）统一走 `createLiveMetricsProvider`；见 [observability-metrics-export.md](observability-metrics-export.md)。

## CLI 入口与参数

- `cli.ts` 入口分发：REPL（默认）/ `--run`（唯一 headless 入口：有参=文本或 `@file`，无参=stdin）/ `--serve` / `--resume-run` / `--version` / `--tools` / `update` / `eval` / `--feishu`；非交互且无 Key 时快速失败，不进首启向导。一次性命令经 `commands/registry.ts`（match → 执行 → 返回退出码，cli.ts 统一落 exitCode）；主 REPL / serve / headless 路径不经过这里。
- headless 退出码：只记录退出码，不提前 `process.exit`，统一走 gateway / Node API / transport / shutdown 清理后再落 `process.exitCode`（`headless-runner.ts`）。
- `cli-args.ts` 纯参数解析（语法与互斥），无副作用：`--serve` 默认端口 8642；`--resume-run` 与 `--run` / `--serve` / `--tools` / 位置式输入互斥；解析 `eval` 子命令与 `--feishu` 附加开关；`--connect` / `--connect-token` / `--ca`（别名 `--connect-ca`）/ `--allowed-origin`（可重复，需 `--serve`）。
- `cli-help-spec.ts` 是 CLI 按位置 help 的声明式数据（用法 / flag / 摘要），一份数据同时喂命令页、子命令列表与用法错误提示，避免帮助文案与错误提示两份漂移。
- `help --search <query>`（`cli/help-search.ts`，q-cli-rpc-search）：命令面轻量搜索，统一 CLI 命令（静态 help-spec）与 RPC 方法（live `capabilities.list`，与 `vessel rpc list` 同源）；substring/subsequence 打分 + ranking + did-you-mean（编辑距离 ≤2），`--json` 纯数据。这是 help 家族唯一的 live 分支：控制面不可达时降级为纯 CLI 搜索（附说明），普通 help 仍纯静态零 IO。
- `cli-overrides.ts` 把**显式** CLI flag 组装成 `Partial<VesselConfig>`（serve / connect / TLS / allowed-origins），作为 loader 的最高优先级层，未给出的字段不写入；bootstrap 接受 `cliOverrides` 并传给 loader（合并层语义见 [config.md](config.md#config-model)）。
- AX 自服务 one-shot 命令族（`session status` / `session composition` / `permission show`；O8 增 composition）：只读包装既有 RPC，经 `command-spec/misc.ts` 注册（L-101 单源，六投射自动跟上）；目标解析共用 `resolveControlPlaneTarget`（不 bootstrap / 不取 tenant 写锁 / 不输出 token），缺省会话身份链＝显式 `--id` > env `VESSEL_SESSION_ID`（trim 非空，bash 工具注入；命中跳过 `agents.list`，status `resolved_from=env`）> operator `resolveCallerSessionId`（main primary body）——两命令复用 status 的 `resolveFlagOrEnvSessionId` 单源；脏 env ⇒ `not_found` 可读错误点名 `VESSEL_SESSION_ID` 绝不回落 main（形状不本地判定，合法性单源＝RPC；env 可伪造非安全边界），授权交 gateway 权限链不绕过。`session composition` 调 `sessions.composition`（read；`--limit` 1..100 与 RPC 同口径，越界解析报错不静默截断）：空快照 ⇒ exit 0 如实渲染「无组成快照」，`not_supported` ⇒ 可读错误 exit 1（不谎报空数据），`--json` 原样透传 `{snapshots}`；human 渲染成分键集深 import core `COMPOSITION_COMPONENT_KEYS`（固定 11 键，缺键 `—`、未知键 additive 容忍，tokens 降序）。

## eval / --feishu 入口

- `eval` 是位置 0 的子命令；未知子命令 → parse error（退出码 2）。报告写盘由 `@vessel-agent/evals/report.ts` 负责，装配只传 `outDir` / `--out`。
- `--feishu` 是附加开关：TTY + 无 `--serve` → REPL + 渠道；非 TTY + 无 `--serve` → 仅渠道前台；`--serve` → gateway + 渠道。与 `--run` / `--pipe` / `--resume-run` / `--tools` / `--version` / `--help` 互斥。TUI 提供 `/metrics`、`/feishu`；启动横幅只在飞书已连接时追加一行。

## bootstrap 装配序与工厂

- `bootstrap.ts`：config → provider → plugins → `Runtime` → `ReplContext`；每 node 构造一次 `Runtime`，单 bundle 与成员 host 共用；按配置构造 delegate / team / MCP，装配 session backend 与 RunRecordStore；进程退出时关闭 MCP / Runtime 目录 / RunRecordStore。`LocalRpcClient` 的 `onEvent` 订阅 `runtimeEvents`，以只读方式转发 `events.event`。connect token / CA 只读 `config.connect`。`runs.resume` 按 `RunRecord.agent_id` 路由到成员 `AgentService`、否则按 session 取 EU（见 [member-team.md](member-team.md)）。
- `tenant-runtime-factory.ts:buildTenantRuntime` 单 bundle 工厂（名称保留，`tenantId` 是内部单 id）：构造 config / provider / session / run store / PluginHost / trace 的单份执行面，把 profile 注册到注入的 `Runtime`，插件只安装一次；`bundle.runtime` 是 per-session 门面（按 session 解析 EU），`bundle.pluginHost` 是共享 host。没有多 tenant bundle 缓存，`TenantRuntimeFactory` 已删除。
- `session-factory.ts`：`session.backend` → sqlite / file / memory。
- `run-record-store-factory.ts`：`durable.backend/path` → `FileRunRecordStore` / `MemoryRunRecordStore`；未启用返回 null。单公司根布局，不透传 tenant 字段。
- `durable-wiring.ts`：checkpoint / resume 的装配适配：Host 成员优先，其次单 agent runtime。
- `mcp-wiring.ts`：读取 `mcp_servers` → `createMcpPlugin`；构造 TUI / gateway 需要的状态适配器。`createMcpControl` 的 server 解析（reconnect 存在/disabled 检查、toolSource 前缀归属）是 **live 查**：优先插件 `listServerConfigs?()` live config 单源（engine shell = state，configure 对账更新），热应用新增/热启用 server 手动 `mcp.reconnect` 不再误抛 not_found/disabled；无该查询面（library 插件）回退装配期列表（q-mcp-reconnect-byname-stale）。
- `mcp-engine-wiring.ts`（engine 模式，有 `engineClient` 时）：host shell = 注册权威 + 控制面代理。初始 configure **后台发起**（q-mcp-configure-async：不阻塞启动临界路径，冷 codegraph 建连 8-10s 出 runtime 段），建连完成回包到达才经既有 `reconcileServer` 增删注册工具——回包前 tools 缺位是预期行为（execution-unit 每轮 live `listTools`，晚到工具下一轮即可用）；configure 失败/超时 fail-honest 日志、工具不注册（fail-closed），`reconnect` 控制面与 engine 重启 `onReady` reconcile 仍可用。generation 守卫丢弃过期回包（背景化后初始 configure 与 onReady reconcile 的新重叠窗）。library 路径（`plugin.ts`）仍同步等建连（本批不扩，backlog 候选）。
- `serve-config.ts:resolveServeOptions`：`serve.*` 默认值补全、远程/TLS 校验、证书文件检查；不再接收 argv，CLI 层已由 loader 合并（语义见 [config.md](config.md#config-model)）。
- `transport-factory.ts`：gateway / connect token 解析；loopback / remote transport 装配已删除。

## 声明式 feature 收集器与插件表面共享（ADR-107）

> 决策见 [ADR-107](../adr/ADR-107-assembly-feature-collector.md)（accepted）；设计稿与分期见外层仓 `docs/dev/reports/architecture-block-bootstrap-design.md` §3-§6。本节区分〔现行〕/〔实施中〕/〔提案〕，落地时翻标签并同步 frontmatter paths。

- 〔现行〕**两调用方手写 deps 是冲突与缺口的结构性根源**：`cli.ts`（网络面）与 `bootstrap.ts`（本地面，`createLocalRpcDispatcher` = `startGateway({localOnly:true})`，`packages/serve/src/local.ts`）各自手写一份 `GatewayOptions`。实证：并行 feature 反复撞 opts 尾部同一区域（merge 冲突）；R-1/R-6 两次「只接网络面、忘本地面」bug；双份 `plugins()` 数据源漂移（cli 读活配置有 disabled 补行，bootstrap 读启动配置没有，且跳过 child 行、未传 `pluginCatalog`）。
- 〔现行〕**会话读授权注入刻意只接网络面**（q-ws-event-authz-gap P0）：`cli.ts` 网络面 `GatewayOptions.sessionAuthz = { enabled: config.auth?.enabled === true }`；本地面 `createLocalRpcDispatcher`（`startGateway({localOnly:true})`）**不传** ⇒ `enabled` 恒 false（操作者本地面豁免，逐字节不变）。`startGateway` 内 `enabled = opts.sessionAuthz?.enabled === true && opts.localOnly !== true` 双保险。此非「忘本地面」bug，是设计豁免（本地 in-process dispatcher 非网络可达，单 principal 操作者）；勿补本地面注入。**闸1 C2a 启动断言**：`buildGatewayControlPlane`（`gateway-wiring.ts`）在 `config.auth?.enabled === true && !agentControl` 时抛错 ⇒ bootstrap 失败（仅 enabled 时；否则 auth 启用后全会话读/订阅静默 not_found）。谓词语义见 [event-subscribe.md](event-subscribe.md)「会话读授权」。
- 〔现行，f2f2a335 合入〕**P0 共享工厂**：`src/plugin/plugin-surface.ts:createPluginSurface(input) → { entries(), catalog() }`，抽 cli 的 pluginRuntimeEntries / bundlePluginEntries / pluginCatalog 装配为两表面同源工厂（纯移动 + 参数化 `getConfig`）；bootstrap 本地面换源补 child 行与 `pluginCatalog`，双份手写 `plugins()` 漂移消灭。验收已过：网络面输出逐字节不变（独立 cmp）+ 本地面 marketplace/usage 行可见 + catalog 非空（验证 kit 见外层仓 `docs/dev/reports/forge-bootstrap-p0-verification.md`）。不改 serve 兜底（装配层拥有清单的契约边界）。
- 〔现行，P2 第一批落地〕**AssemblyFeature 声明式收集器**：`src/assembly/`（装配层，非 core）——`feature.ts`（`AssemblyFeature{id,requires?,phase,register(ctx)→FeatureRegistration}`；`FeatureRegistration{dispatcher?:Partial<LocalRpcOptions>,hotApply?,result?,shutdown?,dispose?}`；hotApply 双形态：`{scope,applier}` 进 reloadAppliers record / `{config:'applyKanban'|…,apply}` 进 runner config 子应用器）+ `collect.ts`（`collectFeatures(features,ctx,phase)`：phase 过滤 + requires 拓扑（环 fail-closed 点名环路径）+ dispatcher/hotApply/result 键冲突 fail-closed 点名双方）+ `features.ts`（显式 import 清单，id 字典序，拒目录扫描/装饰器）。第一批四事故模式 feature 已迁：`features/attachments.ts` / `features/jobs.ts` / `features/kanban.ts`（单可变 kanbanDeps，dispatcher 与 result 同一引用；q-kanban-boardpath-hotapply：liveBoardPath 活端口每调用读 ctx.liveConfig 重解析，热改 board_path 下一请求生效不依赖 applyKanban 差分触发；applyKanban 保留原地改静态兜底 + 差异行 notice）/ `features/restart.ts`（gatewayRestart LateRef 惰性包装）。消费点：bootstrap 在 agent 装配后调 dispatcher phase 收集，`buildLocalRpcSurface`（批9 `local-rpc-surface.ts`）opts 尾部展开；cli 经 `result.assembly.dispatcher` 展开同一份 + `hotApply.appliers` merge 进 reloadAppliers（与手写同名 fail-closed）+ `hotApply.config.applyKanban` 注入 runner。本地面 additive delta：jobs.list/jobs.log 新获得（R-1/R-6 同款缺口修复）；attachments config 源启动快照→活配置（P0 先例）。网络面逐字节不变（scratch 对照 13 方法 BYTE-IDENTICAL）。phase 硬闸调用点留主干（host → startOwner → dispatcher → surface）保 spawn 快照不变式；deps 值惰性活引用；顺序承重脊柱永不进收集器。log/mcp/permission/tools 等第一批外 applier 仍手写（P3 面）。
- 〔现行，q-bootstrap-followup；L1-06 取代〕**bootstrap 顺手项①②**（设计稿 §5.3.5，语义增强非缺口修复）：①bootstrap `createPluginHostManager` 补 `getConfig: () => liveConfigRef.current`——本地 manager 的 `expose` 授权随热应用变化（与 cli 0.48 M4 对齐）；`settingsFor` 原刻意不注入（child settings 启动钉死），**L1-06 ②b 用户裁准（ask 94e03461）已统一 live 注入**（单权威理想终态）。②`syncInProcessRegistrationState` 自 cli tools applier 闭包抽为 `plugin-host-assembly.ts` 共享单实现（纯移动 + 参数化 `getConfig`，逐行读活配置语义逐字保留），cli 改委托（网络面零变更）；共享 reload 链路（`plugins.reload` RPC / plugin-watch / config-watch apply 闭包同一 reloader）reload 后同款调用，读面（pluginSurface）与生效态同源。纯本地 REPL 下 liveConfigRef 不热更新 ⇒ 回退启动快照语义（行为不变）；serve 模式下本地 dispatcher 与网络面同一活配置。**L1-06 B1 宿主合一**：cli 第二 `createPluginHostManager` / 独立登记 / 预激活 / 第二 reloader / 第二 watch 全删，复用 bootstrap 单实例（result 暴露 `localPluginHostManager` / `reloadLocalPlugins` / `inProcessPluginRows`），双 spawn 消；shutdown 单口归 `createShutdownSequence`（cli 正常路径手动 stopAll/close 删）。**L1-06 B2 感知收敛**：plugin-watch configPaths 删（用户 config 感知单源 = config-watch），apply 闭包 plugins.* diff 驱动共享 reloader（单飞 + trailing 保序）。
- 〔现行〕**边界红线**（ADR-107 决策 6）：收集器只收编宿主原生 harness 接线面；能力注册（tool/provider/guardrail/hook）一律仍经 `Plugin.install(host)` 含宿主原生能力；插件永不进 feature 清单（loader/manifest/install 单一路径不变）；收集器不在 core、core 不感知。

## REPL 的职责边界

`ReplContext` 携带 `runtime`、`pluginHost`、`session`、`events`、`context`，以及 `mcp` / `runs` / `metrics` / `feishu` 控制面适配器。`context` 是**外壳只读镜像**：agent 启用时来自 `local-run-adapter.ts` 的会话镜像，否则是装配层新建的独立 `MemoryWorkingContext`；它不再与执行内核共享实例（WorkingContext 归每次 Run）。`/tools` 与 `/plugins` 从 `runtime.pluginHost` 读——不再有第二个只为展示而存在的 host。`@路径` 的展开发生在 shell 层（注入语义见 [runtime-api.md](runtime-api.md#messages)）。slash 命令全部从 ReplContext 取数，渲染层在 `packages/tui/src/cli/commands/commands.ts`。

## 用户可见命令行为

- `/clear` 只清屏，不清空会话历史；需要新会话用 `/new`（执行内核的 `WorkingContext` 本就随 Run 重建）。
- `@路径` 引用在发送前展开为注入消息，界面以引用块展示，用户原文不变。
- `/reload` 只重载配置文件并刷新 provider 信息，**不重扫插件目录**；新增插件需重启进程（`cli.ts:reloadVesselConfig`，与 `gateway.reload` 的 `reloadConfig` 同源）。
- `/mcp` 列出 server（name / status / 工具数）；`/mcp reconnect <name>` 显式重连。未配置 `mcp_servers` 时给明确提示。
- `/runs` 列出 running + interrupted（running 标注 live），按 `updated_at` 倒序、同值 `run_id` 升序，最多 20 条；`/runs resume <runId>` 恢复并继续 REPL。`durable.enabled: false` 时给明确提示。
- 启动横幅：仅当存在 MCP server 或 interrupted run 时追加一行提示；headless / serve 不输出。
- `--resume-run`：无参列出 interrupted run（`resume-command.ts`，只读、不需要 Key，读根布局 `<dataDir>/runs`，与执行面一致）；有参恢复（headless 与 REPL 均支持）。与 `--run` / `--serve` / `--tools` / 位置式输入互斥。
- `--tools` 的工具清单（`tools-list.ts`，不构造 runtime、不需要 Key）。

## update 行为

- `cli-update.ts`：`update [--check] [--channel latest|beta] [--json] [--force]`，只读检查与提示。`update/` 负责更新清单解析、GitHub 通道选择、24h 缓存、后台检查、semver 比较；不自替换。
- 读取 Release 的 `latest.json`，只提示版本与安装命令，不下载 / 不自替换。交互 REPL 启动时后台检查（24h 节流、失败静默、可关闭），有新版本时发布 `update.available`，由 TUI 渲染 banner。契约见 [operations/CI-CD.md](../operations/CI-CD.md)。