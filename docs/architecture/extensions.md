---
title: 扩展机制与插件发现
kind: current
triggers: [plugin, plugin host, loader, discovery, trust, external, mcp, skill, config, 扩展, 扩展模型, 插件, 插件发现, 插件端口, 外部插件, 技能, 扩展面]
paths: [packages/core/src/types/plugin.ts, packages/core/src/types/member-port.ts, src/plugin/plugin-loader.ts, src/plugin/plugin-selection.ts, src/plugin/plugin-manifest.ts, packages/agent/src/runtime.ts, packages/agent/src/member-ports.ts, plugins/mcp/client/**, src/plugin/feishu-wiring.ts]
---

# 扩展机制与插件发现

> 本页只记接口契约与发现；插件分层、使用、信任模型与热重载见 [plugins](plugins.md)。

<a id="plugin"></a>

### `Plugin` / `PluginHost`（`types/plugin.ts`）

```ts
interface Plugin {
  name: string;
  version?: string;
  description?: string;
  install(host: PluginHost): void | Promise<void>;
  rpc?(name: string, params: Record<string, unknown>): Promise<unknown>; // in-process RPC，与 child dispatch 同形
}

interface PluginHost {
  registerTool(def: ToolDefinition, options?: RegisterToolOptions): void; // external:true = 外部来源通道（不合规只 warning）
  registerProvider(name: string, factory: ProviderFactory): void;
  registerGuardrail(guardrail: Guardrail): void;
  registerHook(hook: Hook): void;
  // 读面：getTool / getProvider / getGuardrails / getHooks / listTools / listProviders
  // 可选面（不实现的宿主保守退化）：unregisterTool / unregisterHook / unregisterGuardrail /
  // unregisterProvider / unregisterReadSideMasker（热应用按名差量摘除 / 重建），surfaces()
  //（install 期注册面审计，PluginSurfaceKind 集，生命周期推导真源），beginPluginInstall（安装回滚），
  // registerReadSideMasker（读侧脱敏），registerMemberBodyContribution / getMemberBodyContributions（成员端口，见下）
}
```

这是**唯一的 plugin 加载 / 清单 / 生命周期机制**。harness 可在宿主层扩展贡献面（pages / commands / settings / rpc / events / panels / toolbar / composer），不属于第二套扩展机制（[ADR-099](../adr/ADR-099-plugin-contribution-surfaces-and-trust.md)）。单公司装配层经 `installPluginsIntoHost()` 在共享 `PluginHost` 上安装一次（install 失败即构造失败，fail-fast），per-session EU 复用该 host；直接嵌入方仍可在 `ExecutionUnitOptions.plugins` 里传插件，由 `ExecutionUnit.create()` 逐个 `install`。也可直接注入 `pluginHost?: PluginHost` 替换实现。归属级（Workspace / Platform）见 [topology](topology.md#插件归属)；本段描述的是现态单公司安装路径。

<a id="extension-model"></a>

## 扩展模型

**一个机制：`Plugin` + `PluginHost`。** core 不为任何扩展类型新增接口；harness 可在宿主层收集贡献面（pages / commands / settings / rpc / events / panels / toolbar / composer），不新增 core 注册入口（[ADR-099](../adr/ADR-099-plugin-contribution-surfaces-and-trust.md)）。三类扩展内容：

| 类型 | 是什么 | 怎么投放 |
|---|---|---|
| **Plugin** | TypeScript 模块，自描述对象 | `plugins/<category>/<name>/`，见 [#discovery](#discovery) |
| **Skill** | 纯 markdown 文件 | **不是一条加载通道**——由前端读取，经 `RunOptions.messages` 作为消息注入（见 [runtime-api.md](runtime-api.md#messages)） |
| **Config** | YAML 声明 | 见 [config.md](config.md#config-model) |

**能力插件**（in-process）能注册什么：**工具**（`registerTool`）、**Provider**（`registerProvider`）、**Guardrail**（`registerGuardrail`）、**Hook**（`registerHook`）；还可经 `Plugin.rpc` 暴露 in-process RPC——与 child 共用同一个 `PluginRpcRegistry` / canonical 名 `plugin.<id>.<name>` / DTO 校验（装配层 install 后经 `plugin-host/manager.ts:registerInProcess` 登记；声明 `contributes.rpc` 却无 handler ⇒ fail-closed `plugin_manifest_invalid`）。**体验插件**（独立子进程）不直接注册 core 类型，经 DTO 桥提供 pages / rpc / events / panels；子进程是隔离与生命周期边界，**不是安全沙箱**（[ADR-099](../adr/ADR-099-plugin-contribution-surfaces-and-trust.md)）。

**MCP**：`@vessel-agent/mcp-client` 是**插件**，不是 core 模块。配置 `mcp_servers` 后由 asm 装配层构造；工具经 `PluginHost.registerTool` 进入语言空间。stdio 与 HTTP（Streamable HTTP）两种传输；工具名默认 `mcp__<server>__<tool>`；权限默认 `ask`；单 server 失败不影响其他 server（ADR-039）。stdio `command` 有存在性预检（`config-validate.ts` 单实现，host/engine 共用）：路径形态查 existsSync，裸名按 PATH 解析；Windows `.cmd`/`.bat` shim（npm 全局命令常见形态）在 `shell:false` spawn 下不可执行，预检直接标 failed 并给可操作错误（指路 bundle node.exe 直注或绝对 `.exe`），不留给 spawn 秒死 ENOENT。热应用生效面见 [config-reload](../operations/config-reload.md)。

<a id="discovery"></a>

## 插件发现

**唯一一套：运行时目录扫描**（`src/plugin/plugin-loader.ts`）。

```
plugins/                                 package.json + src/index.ts 存在即注册
├── tools/{basic-tools,recall,web-tools}/  → bash/read/edit/write · recall · web_search/web_fetch
├── tools/file-refs/                     → composer 内嵌贡献（refs/drop/link，空 install 面）
├── context/{doc-subscription,skills,thinking-intensity}/ → subscribe 工具 + hook · skills 工具 + 管理 RPC + UI · 思考强度 hook + RPC（toolbar menu）
├── mcp/client/ evals/harness/ im/feishu/ tools/engine-client/ → 工厂式（装配层自行构造）
├── security/{guardrail-pii,redact-secrets,tool-policy}/  → PII / 密钥 / 工具策略
├── observability/{hook-logging,usage}/  provider/{openai,anthropic,model-registry}/
└── media/media/  marketplace/marketplace/（child：页面 + 市场）
```

共 **21 个插件包**。规则：`plugins/<category>/<name>/package.json` + `src/index.ts` 存在即注册，**无需改代码、无需构建步骤**；`src/index.ts` 的默认导出须是 `Plugin`（含 `install()`）。目录形态不是 Plugin 的（例如默认导出是工厂函数、需要装配层注入依赖）列在 `FACTORY_PLUGINS` 里，由装配层自行构造——目前是 `mcp-client`、`evals`、`feishu` 与 `engine-client`（engine-client 无 install 注册面，工厂即插件面，见 [plugins](plugins.md#对-vessel-与-ai-流的作用)）。MCP 要求至少一个 `mcp_servers` 条目；evals 由 CLI 直接调用；feishu 只有显式 `--feishu` 才启动。`PluginLoader` 的默认集与 `plugins:` 显式列表都会过滤它们。opt-in 集（`OPT_IN_PLUGINS`）当前为**空集**——安装的插件默认开启。

`PluginLoader` 的接口：

```ts
class PluginLoader {
  list(): PluginDescriptor[];
  rescan(): PluginDescriptor[];       // 重扫发现根（体验插件热重载消费）
  getProviders(): string[];         // category === 'provider'
  getAvailablePlugins(): string[];  // 排除 provider 与工厂式插件
  load(name: string): Promise<Plugin | null>;      // 进程级单例
  loadFresh(name: string): Promise<Plugin | null>; // cache-busted 新实例（热应用旁路 re-install）
}
```

**扫描结果缓存在实例上**（`list()` 不重扫）；体验插件热重载经 `rescan()` 显式重扫（机制见 [plugins](plugins.md)）。in-process 插件代码改动需**重启进程**才生效，`/reload` 只重载配置、不重扫插件目录。用户 / 项目插件目录与 `plugins[].config` 注入见 [plugins](plugins.md)。

**来源与优先级**：默认扫描根为 `repo`（仓库 `plugins/`）、`project`（`./.vessel/plugins`）、`user`（`~/.vessel/plugins`）、`node_modules`（仓库根与 cwd 的 `node_modules/@vessel-agent/*`，跳过非插件库包）。同 id 冲突**高优先级胜出**：project > user > repo > node_modules（`src/plugin/plugin-loader.ts` 的 `SOURCE_PRIORITY` / `resolveSourceConflict`）；覆盖内置另需 `vessel.override: true`，否则保留内置并告警。冲突与激活细节见 [plugins](plugins.md#发现与激活)。

**体验插件的外部命名空间与授权**：child 插件（`source !== 'repo'`）的 `contributes.http[].path` 必须落在 `/plugins/<own-id>/` 命名空间内；HTTP route / CLI command 还需在 `plugins[].expose` 显式授权，内置插件不受 `expose` 影响。有效面与冲突语义见 [plugins.md](plugins.md#扩展面授权expose)。

**默认集与信任边界**：`plugins:` 是**覆盖层语义**——默认集（全部已安装的 in-process 能力插件，排除 provider / 工厂式 / hook-logging / child）恒为底，条目只做覆盖：`enabled: false` 显式排除，列入即显式启用（可救回默认集之外的插件）；`plugins: []` = 无覆盖 = 完整默认集；新装插件不配置即装载。启动时由 `bootstrap` / `--tools` / `doctor` 向 **stderr** 打印一次外部插件告警（数量、名称、来源；显式列入的外部插件视为已信任，不计入），告警不进入 stdout / JSON。设置 `VESSEL_NO_EXTERNAL_PLUGINS=1`（或 `true`）后，默认集只加载 `source === 'repo'` 的插件；显式 `plugins:` 列表仍可加载指定外部插件（显式即信任）。外部插件以完整进程权限运行，且早于任何工具权限判定，因此 **P0-3 只做到缓解（MITIGATED），不是已关闭的信任边界**；不可信仓库应使用 opt-out。

**加能力就是放一个文件夹。** `bash` 工具在，写文件 + 跑命令本身就是模型能做的事——这就是不再需要「声明式工具」「用户目录工具扫描」「运行时注册表」的原因。

<a id="plugin-ports"></a>

## 插件端口面

插件可声明「装在成员身体上」并申请宿主端口。端口面只建面、不搬能力：内置 `inbox` 贡献是空壳（`tools()` 返回空数组），节点工具面 / hook 面 / 事件流不变；验收由用户行为验证（本仓无门禁）。

- **声明**：`vessel.scope: 'node' | 'member'`（缺省 `node`）与 `permissions.ports`（闭集，当前只有 `inbox`）。端口**只对 `scope: 'member'` 的 in-process 能力插件开放**：`ports` 非空而 scope 不是 member、或 child 插件声明 `member` ⇒ `plugin_manifest_invalid`。child 没有 body 宿主，给它端口等于开一条反向 RPC 通道 —— 这是边界不是遗漏（要开需新 ADR）。声明面的校验对 in-process 包同样生效。
- **契约在 core**（`types/member-port.ts`，纯类型；core 不 import 任何插件或存储条目类型）：`MemberInboxPort` / `MemberBodyPort<P>` / `MemberBodyContribution<P>`，端口集合 `MemberBodyPorts<P> = Pick<…, P>`。三条硬边界：agentId 绑死在端口上（方法没有 agentId 参数）；hold / releaseHeldFor / markConsumed 留在宿主（调度不变量）；未申请的端口在类型上**不存在**（越权是编译错误，不是运行期 `undefined`）。
- **端口必须 body-bound**：同一成员可有多具 live body（rotate 窗口 / 退役中），held 按 bodyId 记、notice 只能写进那具 body 的事件流 —— 所以 `MemberBodyPort` 带 `agentId / sessionId / isActive() / publish()`，`publish` 只收 `runtime.notice`。
- **只注册在成员身体**：`PluginHost.registerMemberBodyContribution?` / `getMemberBodyContributions?` 是可选方法（老宿主不实现 = 没有成员面）；节点侧永不消费，只有 `MemberExecutionHost.spawn` 读它，而它拿的就是 tenant 宿主，零新增透传。宿主此刻给不出声明的端口（例如没配 dataDir、没有收件箱）⇒ 整条贡献不装配，不降级成「半个端口面」。

