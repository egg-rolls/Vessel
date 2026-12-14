/**
 * Gateway — HTTP/WS 服务网关（协议 vessel.gateway/1）
 * @module @vessel-agent/serve
 *
 * 把 runtime 的 EventStream 暴露为 WS / SSE 广播，并提供 /v1 控制端点：
 * 会话、工具、运行提交/查询/取消、权限应答、静态 web 托管。
 *
 * 设计约束：
 * - 默认只监听回环地址 127.0.0.1；远程监听必须显式 allowRemote + TLS + 显式 token；
 * - 浏览器 WS 必须在首帧 `{kind:'auth',token,since}` 鉴权，token 不接受 URL/query；
 * - 事件在传输层分配单调 seq，支持 since 回放；0.54 B1 起**没有** gap 帧（缺口靠
 *   `timeline.hello` 的 `count` / `holes` 声明 + 客户端自报 `timeline.gap_reported`）；
 * - 单 runtime / 单 WorkingContext：运行串行执行；会话切换时 clear 上下文（G2）；
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type {
  PluginHost,
  RunEvent,
  RunnableAgent,
  SessionStore,
  TraceRedactor,
  WorkingContext,
} from '@vessel-agent/core';
import { createDefaultTraceRedactor, timelineRangeReadCounters } from '@vessel-agent/core';
import { guardListenerInheritance } from '@vessel-agent/core/socket-inherit-guard';
import { createAgentRegistry } from './agents-registry.js';
import { MethodRateLimiter } from './auth/ratelimit.js';
import { ClientBackpressure } from './backpressure.js';
import { resolveBootCommit } from './boot-commit.js';
import type { CapabilityAuditEntry } from './capability-audit.js';
import {
  type DurableCheckpointLike,
  type DurableGatewayOptions,
  dedupeCheckpoints,
  isResumableStatus,
  MAX_DURABLE_LIMIT,
  parseLimit,
  parseStatusFilter,
  sortCheckpoints,
  toRunSummary,
} from './durable.js';
import { createEngineAudit, principalAuditKey } from './engine-audit.js';
import type { EvalsGatewayOptions } from './evals.js';
import type { SeqEvent } from './event-buffer.js';
import {
  createFederationRoute,
  type FederationGatewayOptions,
  type FederationPairingPort,
} from './federation.js';
import type { FeishuGatewayOptions } from './feishu.js';
import {
  buildContentSecurityPolicy,
  corsHeaders,
  hostAllowed,
  isLoopbackAddress,
  isLoopbackHostname,
  loadTlsMaterial,
  normalizeAllowedOrigins,
  originAllowed,
  proxySecretAllowed,
} from './gateway/auth.js';
import { MethodError } from './gateway/errors.js';
import {
  eventFrame as buildEventFrame,
  helloFrame as buildHelloFrame,
  errorFrame,
  resultFrame,
  timelineEpochEndFrame,
} from './gateway/frames.js';
import {
  createAdminMethods,
  type GatewayReloadResult,
  type GatewayRestartInput,
  type GatewayRestartResult,
  type GatewayShutdownResult,
  type SelfRestartInput,
  type SelfRestartResult,
} from './gateway/methods/admin.js';
import { createAgentMethods } from './gateway/methods/agents.js';
import {
  type AttachmentLister,
  type AttachmentPreviewer,
  type AttachmentStager,
  createAttachmentMethods,
} from './gateway/methods/attachments.js';
import { createImageMethods } from './gateway/methods/images.js';
import {
  decideTimelineSubscribe,
  declareEpochChunk,
  isLegacySessionUnsupported,
  legacySessionUnsupportedMessage,
  selectTimelinePage,
  TIMELINE_PAGE_LIMIT,
  type TimelineHeadsLike,
  type TimelineHelloSegment,
  type TimelineReadPort,
  type TimelineRunEventsPort,
  type TimelineTailPort,
  type TimelineWireEvent,
  timelineEpochEnd,
  timelineHello,
} from './gateway/timeline-protocol.js';
import type { LifecycleStageEvent } from './lifecycle-stage.js';

export type {
  GatewayReloadResult,
  GatewayRestartInput,
  GatewayRestartResult,
  GatewayShutdownBlocker,
  GatewayShutdownResult,
  SelfRestartInput,
  SelfRestartResult,
} from './gateway/methods/admin.js';

import type { AgentControlLike, ModelRefErrorLike } from './agent-control.js';
import { type AuthMethodsDeps, createAuthMethods } from './gateway/methods/auth.js';
import {
  type ConfigBTierPort,
  createConfigMethods,
  createPluginsMethods,
  createToolMethods,
  type EngineAvailabilityView,
  mergePluginList,
} from './gateway/methods/config.js';
import { createEngineMethods } from './gateway/methods/engine.js';
import { createEvalMethods } from './gateway/methods/evals.js';
import { createFeishuMethods } from './gateway/methods/feishu.js';
import { createFleetMethods, type FleetMethodsDeps } from './gateway/methods/fleet.js';
import { createInteractionMethods } from './gateway/methods/interactions.js';
import { createJobMethods, type JobsPort } from './gateway/methods/jobs.js';
import { createKanbanMethods, type KanbanMethodsDeps } from './gateway/methods/kanban.js';
import {
  createLifecycleMethods,
  type InstallServiceInput,
  type InstallServiceResult,
  type NodeRestartInput,
  type NodeRestartResult,
  type NodeShutdownInput,
  type NodeShutdownResult,
  type NodeUpdateInput,
  type NodeUpdateResult,
} from './gateway/methods/lifecycle.js';
import { createMcpMethods } from './gateway/methods/mcp.js';
import {
  createEventsMethods,
  createMetricsMethods,
  createTraceMethods,
} from './gateway/methods/observability.js';
import {
  createPermissionsMethods,
  type PermissionsControl,
} from './gateway/methods/permissions.js';
import { createRunMethods } from './gateway/methods/runs.js';
import {
  createSessionMethods,
  type SessionCompositionPort,
  type SessionContextUsagePort,
  type SessionEventsPort,
  type SessionImageDeliveryPort,
  type SessionSystemContextPort,
  type SessionTimelineHeadsPort,
} from './gateway/methods/sessions.js';
import {
  createSubscriptionMethods,
  type SubscriptionPort,
} from './gateway/methods/subscription.js';
import { createTeamMethods } from './gateway/methods/teams.js';
import {
  type AdminPrivateVisibility,
  createSessionAuthz,
  type SessionAuthz,
} from './gateway/session-authz.js';
import {
  pumpSseReplay,
  resetSseDropState,
  SSE_HIGH_WATER_FRAMES,
  SSE_LOW_WATER_FRAMES,
  SSE_REPLAY_BATCH,
  type SseClientState,
  type SseController,
  sendGatedSse,
  writeSse,
} from './gateway/sse.js';
import { serveStatic } from './gateway/static.js';
import { createInteractionsRegistry } from './interactions-registry.js';
import type { StoredInteraction } from './interactions-store.js';
import { logEvent, wsClosedLevel } from './log-event.js';
import type { McpGatewayOptions } from './mcp.js';
import type { MetricsProvider, MetricsSnapshot } from './metrics.js';
import {
  createHubPluginEventSource,
  type PluginCatalogItem,
  type PluginHostManagerLike,
  type PluginHttpHostLike,
  type PluginHttpMatch,
  type PluginHttpRoute,
  type PluginReloadResult,
  PluginWsConnection,
  pluginErrorCodeOf,
  pluginListMetadata,
  proxyPluginHttpRequest,
} from './plugin-host/index.js';
import { pluginStaticId, servePluginAsset } from './plugin-host/static.js';
import {
  type ClientFrame,
  type NodeInfo,
  PROTOCOL_VERSION,
  type ProtocolError,
  type ProtocolInfo,
  protocolError,
  type ServerFrame,
} from './protocol.js';
import {
  REPLAY_BUDGET_TUNING,
  type ReplayBudgetSelection,
  selectReplayBudgetWindow,
} from './replay-budget.js';
import {
  type CapabilityManifest,
  createRpcDispatcher,
  defineMethods,
  hasPermission,
  type RpcDispatcher,
  RpcError,
  type RpcErrorBody,
  type RpcErrorCode,
  type RpcMethodContext,
  type RpcMethodDefinition,
  type RpcMethodTable,
  type RpcRequest,
  type RpcResponse,
} from './rpc.js';
import { createRpcTimingRegistry } from './rpc-timing.js';
import type { LiveRunSnapshotLike, RunControlLike, RunControlSnapshotLike } from './run-control.js';
import { raceShutdownTimeout, runShutdownStep, type ShutdownStepEmit } from './shutdown-step.js';
import type { TeamControlLike } from './team-control.js';
import {
  type ConfigGatewayOptionsLike,
  type ConfigSnapshotLike,
  DEFAULT_TENANT_ID,
  extractToken,
  type GatewayAuthLike,
  resolveLocalPrincipal,
  resolvePrincipal,
  type TenantPrincipal,
} from './tenant.js';
import type { TenantEventHub } from './tenant-event-hub.js';

// 公开导出保持不变：这些辅助函数仍可从 `@vessel-agent/serve/gateway` 导入。
export {
  buildContentSecurityPolicy,
  corsHeaders,
  isLoopbackHostname,
  normalizeAllowedOrigins,
  originAllowed,
  PROXY_SECRET_HEADER,
  proxySecretAllowed,
} from './gateway/auth.js';

/** 网关启动选项 */
export interface GatewayOptions {
  /**
   * tenant 事件扇入面（必填，0.18）：tenant 流是唯一事实源。
   * 序号 / 缓冲 / 广播 / registry 都从 hub 读取；`maxHistory` 在 hub 上配置。
   */
  hub: TenantEventHub;
  /** 会话后端（可选）——/v1/sessions 数据源 */
  session?: SessionStore;
  /** 运行时（可选）——运行控制端点；结构类型 RunnableAgent（A10），不要断言成 ExecutionUnit */
  runtime?: RunnableAgent;
  /**
   * 0.27：run 控制面（app 侧适配 AgentService / scheduler）。
   * live 只读 `snapshot()`；`runs.start` / `runs.cancel` 只调 `start` / `cancel`。
   * 缺省 = `runs.*` 无 live 面（只剩 durable）。
   */
  runControl?: RunControlLike;
  /** 上下文管理器（可选）——会话切换时 clear，修跨会话串历史 */
  context?: WorkingContext;
  /** 工具宿主（可选）——缺省读 runtime.pluginHost */
  pluginHost?: PluginHost;
  /** 监听端口（默认 8642；0 = 系统分配） */
  port?: number;
  /** 监听地址（默认 127.0.0.1） */
  hostname?: string;
  /** 访问令牌（默认随机生成） */
  token?: string;
  /**
   * 0.55 P0：反代共享密钥（opt-in；未配置 = 旧行为逐字不变）。
   *
   * 反代与 node 同机时客户端 peer 恒为 127.0.0.1，`Host` 也可能被反代改写成
   * `127.0.0.1:<port>`（nginx 默认 `$proxy_host`），于是「回环 = 本机」不再成立。
   * 配置后：**无凭据**的请求必须由反代注入 `x-vessel-proxy-secret` 头才放行；
   * 带 Bearer token 的请求不受影响（本机 CLI/TUI 直连照旧可用）。
   */
  proxySecret?: string;
  /** 节点名（可选，展示用） */
  nodeName?: string;
  /**
   * R-33 additive：health.get.engine 的进程内可用性投影（装配层注入：
   * child→supervisor.status·pool→PoolTransport 聚合）。缺省 ⇒ 无 engine 块。
   */
  engineStatus?: () => EngineAvailabilityView | undefined;
  /** 节点 id；缺省随机。federation / hub 必须使用同一个值（U3） */
  nodeId?: string;
  /** 静态 web 目录（可选，托管 apps/web/dist） */
  staticDir?: string;
  /**
   * 0.43：体验型 plugin 宿主（子进程 / 动态 RPC / 静态 UI / 事件转发）。
   * 缺省 = 不挂载 `/plugins/*`，`plugins.list` 不带 contributions。
   * 与 core 的能力插件 `pluginHost` 无关。
   */
  pluginHostManager?: PluginHostManagerLike;
  /**
   * 0.48 M1：插件 HTTP 反代 provider（CONTRACT-0.48 §3）。
   * assembly 注入 `PluginHostManager`；缺省 = 插件 HTTP 面关闭。
   */
  pluginHttp?: PluginHttpHostLike;
  /**
   * 0.43 E3：`plugins.reload` 的 rescan / manager.reload 实现（asm 注入）。
   * 缺省 = `plugins.reload` 返回 not_supported；handler 成功后由 gateway 广播
   * `plugin.changed`。若同时发现 in-process 能力插件，回调须返回
   * `restart_required: true`（不得谎报已重载）。
   */
  pluginsReload?: () => Promise<PluginReloadResult>;
  /**
   * S4（vscode-settings-design §4.4）：`plugins.config.set` 的写面（asm 注入
   * setPluginConfigValue）。缺省 = not_supported（旧装配 / node 本地 RPC 无写端口；q-error-e1 D4）。
   * handler 成功后由 gateway 广播 plugin.changed（config 快照变了）。
   */
  pluginsConfigSet?: (
    plugin: string,
    key: string,
    value: string | number | boolean,
  ) => Promise<void>;
  /** 请求体上限（字节，默认 1 MiB） */
  maxBodyBytes?: number;
  /**
   * @deprecated 0.27：gateway 不再持有运行队列（调度归 app / AgentService，
   * 上限由 scheduler `maxQueueSize` 决定）。保留字段只为不破坏既有调用方，
   * 传入也不生效。
   */
  maxQueue?: number;
  /** 额外允许的浏览器 Origin（默认只允许同源） */
  allowedOrigins?: string[];
  /** 心跳间隔（毫秒，默认 15000） */
  heartbeatMs?: number;
  /**
   * 0.13 Addendum A：权限交互持久化目录（`<dataDir>`）。
   * 缺省 = 不落盘；asm 启动 gateway 时传入。
   */
  interactionsDir?: string;
  /** WS 首帧鉴权超时（毫秒，默认 5000） */
  authTimeoutMs?: number;
  /**
   * Bun.serve 的空闲超时（秒）。默认 0 = 不超时。
   * 事件流是长连接，不能用 Bun 的 10s 默认值；SSE 心跳 `: ping` 仍用于穿透代理。
   */
  idleTimeout?: number;
  /**
   * 显式允许非回环监听（默认 false）。
   * 非回环 hostname 必须同时给出 allowRemote=true、TLS 证书对与显式非空 token。
   */
  allowRemote?: boolean;
  /** TLS 证书对；必须成对提供，缺一即启动失败；非回环监听必填 */
  tls?: { certFile: string; keyFile: string };
  /** durable run 查询/恢复注入；缺省 = durable 端点关闭 */
  durable?: DurableGatewayOptions;
  /** MCP server 状态注入；缺省 = MCP 端点关闭 */
  mcp?: McpGatewayOptions;
  /** metrics 快照注入；缺省 = `/v1/metrics` 返回 metrics_disabled */
  metrics?: MetricsProvider;
  /** 飞书渠道状态注入；缺省 = `/v1/channels/feishu` 返回 channel_disabled */
  feishu?: FeishuGatewayOptions;
  /** evals 最近报告注入；缺省 = `/v1/evals/latest` 返回 eval_not_found */
  evals?: EvalsGatewayOptions;
  // ── 0.5 RPC / 多租户（全部可选；0.4 调用方不传即旧行为） ──
  /** token → principal（asm `GatewayAuth`）；缺省 = 旧单 token */
  auth?: GatewayAuthLike;
  /**
   * WS authz P0：会话读授权注入（asm 从 config.auth.enabled 派生）。缺省 / enabled:false
   * ⇒ 全放行（未启用逐字节不变，除可见性语义）；localOnly 装配恒豁免（操作者本地面）。
   * adminPrivateVisibility＝C3 §7 S2′（缺省 human-full＝humans 全可见含 private；
   * hide-private＝admin 开关）。hide-private 开关（config 键＋枚举面＋admin UI）整体＝
   * follow-up 批（读面与枚举面同批交付）；本批装配缝显式传 human-full。
   */
  sessionAuthz?: { enabled?: boolean; adminPrivateVisibility?: AdminPrivateVisibility };
  /**
   * M4 P1：引擎控制 web 面（engine.status 只读）。装配缝**仅在 auth.enabled=true 时**
   * 注入（auth 未启用 ⇒ undefined ⇒ 方法零暴露）；enabled 缺省 false（开关 false ⇒ 拒绝）。
   * 启动期读取，翻转须重启（tools_engine 池开关先例）。
   */
  engineWebControl?: { enabled: boolean; statusRatePerMinute?: number };
  /** M4 P1：引擎控制审计 JSONL 落盘文件（装配缝注入 `<dataDir>/audit/engine-control.jsonl`）。 */
  engineAuditFile?: string;
  /**
   * capability-approval M5：非授权类 ask 的「直接上级 agent 应答」面。
   * enabled＝开关实时读（`ask.agent_answer.enabled`，缺省 false＝M4 现态全部人类）；
   * auditFile＝装配缝注入 `<interactionsDir>/audit/ask-agent-answer.jsonl`（与
   * engine-audit 同一 JSONL sink 机制，0600）。缺省 ⇒ agent 应答路径不可用
   * （fail-closed 仅人类）；权威解析经 opts.agent（agent service record.parentId）。
   */
  askAgentAnswer?: { enabled: () => boolean; auditFile?: string };
  /**
   * auth.whoami 读面（forge auth-whoami-rpc）：装配注入 auth.enabled 闸；未注入/未启用
   * ⇒ 方法零注册（逐字节不变）。node 事实缺省由 nodeInfo 同源投影。
   */
  authWhoami?: AuthMethodsDeps;
  /** Vessel 版本（capabilities.list） */
  version?: string;
  /** 已脱敏配置快照（asm ConfigSnapshot） */
  config?: ConfigGatewayOptionsLike;
  /**
   * 0.19 S3：本地 Team 控制面（app 注入 AgentTeamService）。
   * 缺省 = `teams.*` 仍进 manifest，但 handler 返回 `not_supported`（q-error-e1 D4）。
   */
  teams?: TeamControlLike;
  /**
   * q-kanban-view：任务看板读面 + 用户验收归档写面（canonical kanban.*）。
   * boardPath 由装配层解析（config kanban.board_path → 缺省 <cwd>/docs/dev/kanban/board.json）。
   * 缺省 = `kanban.*` 仍进 manifest，但 handler 返回 `not_supported`（q-error-e1 D4）。
   */
  kanban?: KanbanMethodsDeps;
  /**
   * q-fleet-registry P2：机器级舰队聚合热读面（canonical platform.fleet.list|status，
   * read）。装配层注入 P1 fleetInventory 聚合函数（索引定位 + collectGatewayState
   * 权威核态）；缺省 = 方法仍进 manifest，但 handler 返回 `not_supported`。
   */
  fleet?: FleetMethodsDeps;
  /**
   * q-async-bash-viz：异步 bash 作业只读观察面（canonical jobs.*；asm 注入 basic-tools
   * 的进程级作业表快照 + log tail）。缺省 = `jobs.*` 仍进 manifest，但 handler 返回
   * `not_supported`。
   */
  jobs?: JobsPort;
  /**
   * 订阅注册表控制面端口（q-sub-unify-p2 M7；缺省 ⇒ subscription.* 返回 not_supported）。
   * 本地面经 feature collector 注入同一实现（单源 GatewayOptions，两面同表）。
   */
  subscription?: SubscriptionPort;
  /**
   * 0.25：canonical agent 生命周期控制面（app 注入 AgentService 适配器）。
   * 缺省 = `agents.create|update|close` 仍进 manifest，但 handler 返回 `not_supported`（q-error-e1 D4）。
   */
  agent?: AgentControlLike;
  /**
   * capability-approval M2：B 档写路径端口（config.set 越键表 / plugins.config.set
   * 值域越界；设计 §2.1/§8）。缺省 ⇒ 越键表写 not_supported（fail-closed，旧装配零回归）；
   * A 档硬拒不依赖本端口（服务端二次校验恒在）。
   */
  capabilityApproval?: ConfigBTierPort;
  /**
   * P3 收紧（两面重构 §11.1）：agents.create/update 的 model 参数未注册 ref 校验
   * （装配层注入 registry 纯校验；缺省不校验，零回归）。
   * q-error-e2（§3.6）：结构化透传（code/ref/message/candidates），不再拼 string。
   */
  modelRefError?: (ref: string) => ModelRefErrorLike | undefined;
  /**
   * S7：跨节点 federation 入站面（asm 归一化后注入，含已解析 peer token）。
   * 缺省 / `enabled: false` = `/v1/federation/messages` 返回 404。
   */
  federation?: FederationGatewayOptions;
  /**
   * q-fed-simple：federation 自动配对端口（asm 注入）。
   * 缺省 → `/v1/federation/pair` 404；消息 / 目录端点不受影响。
   */
  pairing?: FederationPairingPort;
  /** plugins.list / capabilities.list 数据源（单视图） */
  plugins?: () => Array<{ name: string; enabled: boolean }>;
  /**
   * 0.47：只读插件 catalog（CONTRACT-0.47 §1/§3；0.49 T3 单视图）。
   * 缺省 = `plugins.catalog` 返回空列表。
   */
  pluginCatalog?: () => PluginCatalogItem[];
  /** metrics.reset / trace 重建 */
  metricsControl?: {
    reset?(): void;
    rebuild?(): Promise<MetricsSnapshot>;
  };
  /** trace 读取 / prune（core readTraceEvents / pruneTrace，由 asm 注入） */
  trace?: {
    prune?(options: Record<string, unknown>): Promise<unknown>;
    readEvents?(filter: Record<string, unknown>): Promise<RunEvent[]>;
  };
  /**
   * 0.12 `gateway.reload`：配置 / 插件 / 权限 / 工具 / MCP 热应用实现（asm 注入）。
   * 缺省 = 未支持，调用返回 `not_supported`；不得假装需要重启的项已生效。
   */
  reload?: (scopes: string[]) => Promise<GatewayReloadResult>;
  /**
   * P0-run-stops P1：`gateway.shutdown` 的优雅退出序列（asm 注入）。
   * 缺省 = 方法仍进 manifest，但 handler 返回 `not_supported`。
   * 注入实现 = 现成 shutdownServeStack（drain-to-quiesce → 关栈）+ 进程退出；
   * handler 先回 `{stopping:true}` 再 defer 一拍执行，停止侧超时仍会强杀。
   */
  shutdown?: (input?: { intent?: 'stop' | 'restart' }) => Promise<void>;
  /**
   * q-restart-p2b：`gateway.shutdown` safepoint 有界 drain-oracle（asm 注入）。
   * 预算内收口 ⇒ {stopping:true, settle}；硬预算到点 ⇒ {stopping:false, settle:'blocked',
   * blockers}（进程不退出）。注入时优先于 shutdown；缺省回退旧受理语义。
   * gateway-lifecycle-notice（P1）：additive `intent` 透传（受理即发）。
   */
  shutdownOracle?: (input: {
    drain_mode?: 'safepoint' | 'run-end';
    intent?: 'stop' | 'restart';
  }) => Promise<GatewayShutdownResult>;
  /**
   * R2（stop-epoch-restart-notice，additive）：本进程当前世代的 `started_at`
   * （ISO，与 `gateway.pid` / fleet-index 同一个值）。`gateway.shutdown` 携
   * `target_started_at` 时用它校验；缺省/答不出 ⇒ 请求 no-op（fail-safe）。
   */
  gatewayStartedAt?: () => string | undefined;
  /**
   * R3（additive）：`gateway.shutdown` 受理/作废时的 `lifecycle.stage` 出口
   * （asm 接到既有结构化日志）。缺省不发射（旧装配零变化）。
   */
  shutdownLifecycleStage?: (event: LifecycleStageEvent) => void;
  /** q-restart-p2b：`drain.abort` 实现（asm 注入）——解闸 + 已暂停 run 进程内复跑。 */
  drainAbort?: () => Promise<{
    aborted: boolean;
    resumed_runs: string[];
    deferred_requeued: number;
  }>;
  /**
   * 自重启 Option A：`node.restart.self` 的预约实现（asm 注入）。
   * 写 restart intent 标记后立即返回；重启由 detached 编排者在触发者 run 终态后执行。
   * 缺省 = 方法仍进 manifest，但 handler 返回 `not_supported`。
   */
  selfRestart?: (input: SelfRestartInput) => Promise<SelfRestartResult>;
  /**
   * q-restart-tool：`gateway.restart` 的完整自重启预约（asm 注入）。
   * 写 restart intent 标记 + handoff + spawn detached 编排者后立即返回；
   * prompt 可选（缺省纯 auto-resume；显式留话受理时普通 inbox 投递）。
   * 缺省 = 方法仍进 manifest，但 handler 返回 `not_supported`。
   */
  restart?: (input: GatewayRestartInput) => Promise<GatewayRestartResult>;
  /**
   * 批C 幽灵方法实化（brief §4/§11③）：node.shutdown/node.restart/node.update/
   * gateway.install-service 的 applier 注入缝。缺省＝方法仍进 manifest，handler 回
   * not_supported（老装配零行为变化）；CLI-only 由 admin＋代理 DENIED＋桥 deny 保证。
   */
  nodeShutdown?: (input: NodeShutdownInput) => Promise<NodeShutdownResult>;
  nodeRestart?: (input: NodeRestartInput) => Promise<NodeRestartResult>;
  nodeUpdate?: (input: NodeUpdateInput) => Promise<NodeUpdateResult>;
  installService?: (input: InstallServiceInput) => Promise<InstallServiceResult>;
  /**
   * CONTRACT-hot-apply §7：`permissions.setToolPolicy` 的写盘面（asm 注入）。
   * 缺省 = 方法仍进 manifest，但 handler 返回 `not_supported`。
   */
  permissions?: PermissionsControl;
  /** core deleteSessionData，由 asm 注入 */
  sessionData?: {
    deleteSessionData(sessionId: string): Promise<{
      sessions_deleted: number;
      runs_deleted: number;
      events_deleted: number;
    }>;
  };
  /**
   * 会话级上下文用量（additive `sessions.get.context_usage`，asm 注入）。
   *
   * 用量是**会话属性**，不是身体属性：内存注册表（`agents-registry`）里的 live 值
   * 在进程重启 / rotate 之后就没了，历史会话永远拿不到。装配层用 tenant 的
   * `SessionEventLog` 做尾窗回扫（`src/context-usage.ts`）实现这个端口，serve 只
   * 负责按「session + 事件日志尾水位」缓存并透出 —— 不拼磁盘路径、不读盘。
   *
   * 缺省 = `sessions.get` 不带该字段（旧行为一字不改）。
   */
  contextUsage?: SessionContextUsagePort;
  /**
   * 请求组成快照（additive `sessions.composition`，q-context-composition）。
   *
   * 与 `contextUsage` 同一范式、同一个时间线读口：装配层用
   * `src/session/context-composition.ts` 回扫 `context.composition` 事实事件。
   * 显式 introspection RPC（低频按需），不做水位缓存。
   * 缺省 = 方法返回 `not_supported`（旧装配行为一字不改、不抛错）。
   */
  composition?: SessionCompositionPort;
  /**
   * 「模型这一轮看到了什么系统消息」（additive `sessions.get.system_context`，asm 注入）。
   *
   * 与 `contextUsage` 同一范式、同一个 `SessionEventLog`：装配层用 `src/system-context.ts`
   * 做尾窗回扫，serve 只负责按「session + 事件日志尾水位」缓存并透出。
   * **为什么不是 message**：`prompt.system_context` 是事件，`messages` 里永远没有它 ——
   * 回放窗口淘汰 / 进程重启之后，只有从事件日志重新派生才能把会话页那张卡找回来。
   *
   * 缺省 = `sessions.get` 不带该字段（旧行为一字不改、不抛错）。
   */
  systemContext?: SessionSystemContextPort;
  /**
   * 每张图的**投递状态**（additive 0.56：`sessions.get.session.messages[i].image_delivery`）。
   *
   * 与 `contextUsage` / `systemContext` 同一范式、同一个时间线读口：装配层用
   * `src/image-delivery.ts` 折叠 `image.sent` / `context.image_dropped`，serve 只按
   * 「session + 尾水位」缓存并挂到出站消息上。
   * **为什么不是 `refs` 上的字段**：refs 里加 status 会改写历史前缀（前缀守卫逐条比字节），
   * 且被 `messageSignature` 无视 —— 详见 `docs/dev/design/0.56-multimodal-input.md` §6.3。
   *
   * 缺省 = 不带该字段（旧行为一字不改、不抛错）。
   */
  imageDelivery?: SessionImageDeliveryPort;
  /**
   * 会话事件日志的读取面（additive 0.53：`sessions.events` + `sessions.get.event_cursor`，
   * asm 注入）。
   *
   * 与 `contextUsage` / `systemContext` 同一范式、同一个 `SessionEventLog`：装配层用
   * `src/session-events.ts` 实现读端口，serve 只做「游标 + 分页 + 形状对齐」——
   * 不拼磁盘路径、不读盘。
   *
   * 缺省 = `sessions.events` 返回 `not_supported`、`sessions.get` 不带 `event_cursor`
   * （旧装配行为一字不改、不抛错）。
   */
  sessionEvents?: SessionEventsPort;
  /**
   * timeline 四字段的读面（additive 0.54：`sessions.get.event_cursor` 的
   * `timeline_head` / `wal_head` / `holes` / `tainted`，asm 注入）。
   *
   * 缺省（旧装配 / 双写开关关）⇒ 四个字段一起缺省，旧行为一字不改、不抛错。
   */
  timelineHeads?: SessionTimelineHeadsPort;
  /**
   * 时间线**分页读**端口（0.54 B1，asm 注入）。
   *
   * `after_timeline_seq` 订阅的帧就来自这里（`readTimelineEvents` 那一路，排他游标）。
   * 缺省 ⇒ 时间线订阅被拒（`timeline_unavailable`），**不**回落到环形缓冲：
   * 两套 seq（进程级 hub seq / 会话 timeline_seq）混进一个游标就是 ADR-105 §9 R7 的事。
   */
  timelineRead?: TimelineReadPort;
  /**
   * 时间线**实时尾随**端口（0.54 B1 末块，asm 注入 `timelineTailPort(dualWrite)`）。
   *
   * 时间线 epoch 建好历史页之后，新写入的事件从这条来：发布点在写者 fsync 之后逐条扇出，
   * `seq` 就是 `timeline_seq`（ADR-105 §9 R7：不另造编号），**不重发历史页**
   * （排他游标 `ws.data.afterTimeline` 兜住重叠）。
   *
   * 缺省 ⇒ 时间线 epoch 只有历史页、没有实时尾，`timeline.cursor` 能力位仍可报
   * （它只承诺历史页 + 声明字段），但客户端不应期待「新事件立刻到」。
   */
  timelineTail?: TimelineTailPort;
  /**
   * 按 run 读时间线（0.54 C：`events.list` 的读源，asm 注入）。
   *
   * 同一 RPC 名换源：返回的事件的 `seq` **就是会话内 `timeline_seq`**（不再是
   * `data/events/<run_id>.jsonl` 的 per-run 序号），这是 CHANGELOG 里登记的破坏性变更。
   * 端口收 `run_id` 是因为调用方（Run 详情 / 观测页）只知道 run，`run_id → session_id`
   * 的归属与 `timeline_seq` 的分配都在端口实现里（serve 不拼磁盘路径、不读盘）。
   *
   * 缺省 ⇒ `events.list` 返回 `not_supported`（**不**回落到旧 trace：那会让 `seq` 语义
   * 悄悄变回 per-run，正是本单要消灭的东西）。
   */
  timelineRunEvents?: TimelineRunEventsPort;
  /**
   * 方法层（`events.list` 等）脱敏；缺省 core 默认 redactor。
   * 实时广播的脱敏由 hub 的 `map` 决定——自定义时应把同一实例传给
   * `createGatewayEventHub({ redactor })`。
   */
  redactor?: TraceRedactor;
  /** 内部单 id（路径 / 配置视图用；不是 wire 字段） */
  defaultTenantId?: string;
  /**
   * 0.52：async ask 的答案投放（注入；缺省 = 只记录答案，不投放）。
   *
   * 由 app 侧实现成「把答案作为一条 user 消息投进该成员 inbox 并起一次新 run」
   * （`AgentService.admit`，与人在会话里发一句话同一条路径）。gateway 只负责去重与
   * 幂等标记，不认识 agent / inbox。
   *
   * 触发点**只有一个**：交互注册表的 `pending → answered` 迁移
   * （`onAsyncAskAnswered`，见 `createInteractionsRegistry` 的选项）。`ask.respond`
   * 的 handler 不得再自己投一次 —— 它只等这次投递的结果去填返回体的 `delivered`。
   * 同一条运行时流上可能有多个 gateway 装配注册这条监听，去重靠进程级单飞
   * （`asyncAnswerDeliveries`）+ 落盘的 `answer.delivered_at`，见 `deliverAsyncAskAnswer`。
   *
   * `context.batchId` = 这次应答属于待批页的哪一次提交（记录里的 `answer.batch_id`）：
   * 投放实现按它把同批答案合成一条消息 + 一次 run。缺省 = 单条投放（旧行为）。
   */
  askAnswerDelivery?: (
    record: StoredInteraction,
    context?: { batchId?: string },
  ) => Promise<boolean>;
  /**
   * 0.52：`attachments.list`（节点侧只读目录浏览）的列举器（asm 注入）。
   *
   * 缺省 = 没有可浏览的根（`entries: []` + `reason: 'refs_outside_roots'`，fail-closed）：
   * 允许根 / deny 目录 / 符号链接解析都在装配层（复用 basic-tools 那套边界），
   * serve 只认结论 —— 与 `checkRefs` 同一条分层理由。
   */
  listAttachments?: AttachmentLister;
  /**
   * file-ref-ux（A2/A3）：`attachments.stage` 暂存上传（write）。
   * 缺省 = `not_supported`（fail-closed）；落盘 / TTL / 去重在装配层。
   */
  stageAttachment?: AttachmentStager;
  /**
   * file-ref-ux（A4）：`attachments.preview` 缩略图 + 过期探针（read）。
   * 缺省 = `status: 'denied'`（fail-closed）；边界与入池同一份。
   */
  previewAttachment?: AttachmentPreviewer;
  /**
   * 内部：只构建方法表/引擎，不调用 `Bun.serve`。
   * 由 `createLocalRpcDispatcher` 使用；外部不要设置。
   * @internal
   */
  localOnly?: boolean;
}

/**
 * 0.12 热重载可变的 gateway 配置（DECISION-023 §2.3）。
 * 目前只有 `allowed_origins` 能在不重建 runtime / 连接的情况下替换。
 */
export interface GatewayReconfigureOptions {
  /** 归一化后的 Origin 允许列表；缺省 = 保持不变。 */
  allowedOrigins?: string[];
}

/** 网关实例 */
export interface Gateway {
  port: number;
  /** 实际可访问的基址（TLS 时为 https://） */
  url: string;
  token: string;
  nodeId: string;
  protocol: ProtocolInfo;
  /** 是否启用了 TLS */
  tls: boolean;
  /**
   * 0.12 热重载 `allowed_origins`：下一次请求起生效（CORS / Origin 校验 / CSP）。
   * 不重建 SSE / WS 连接，也不改变已有连接的鉴权状态；非法列表抛错且保留旧值。
   */
  reconfigure(options: GatewayReconfigureOptions): void;
  /**
   * 广播 `plugin.changed`（q-plugin-lifecycle §6.2 R3）。config 热应用链（tools applier /
   * 登记态同步）成功后由装配层调用，与 plugins.reload / plugins.config.set 同一出口，
   * 保证「任何插件生效态变化 → 必有一次 plugin.changed」，web 对账随即拿到活数据。
   */
  notifyPluginChanged(): void;
  /**
   * 进程内 dispatcher（与 asm `RpcDispatcher` 结构一致）。
   * asm 用它构造 `LocalRpcClient`；principal 缺省为本地 default/admin。
   */
  rpc: RpcDispatcher;
  /**
   * AP-1（A 身份注入）：以覆盖 principal 派发，connection 固定 `'local'`。
   * 仅供**本进程内**桥面（vessel 工具）注入调用成员身份；`rpc` 默认行为不变。
   */
  rpcAs(request: RpcRequest, principal: TenantPrincipal): Promise<RpcResponse>;
  /** 当前 capability manifest（capabilities.list 同源） */
  manifest(): CapabilityManifest;
  /**
   * 停止网关（0.10 R2-18）：以 `shutdown` 中断 active run 并限时等待终态，
   * 然后关闭连接。幂等；重复调用返回同一个 promise。
   */
  stop(): Promise<void>;
}

/** WS 连接自定义数据 */
interface WsData {
  authed: boolean;
  since: number;
  alive: boolean;
  /**
   * 0.55 P0：upgrade 时算好的「反代密钥头成立」。未配置 `proxySecret` 时恒为 true；
   * 配置后，首帧不带 token 的 auth 只有在它为 true 时才被当成匿名本机客户端。
   */
  proxyAuthed?: boolean;
  /** AP-1/Q4（additive）：upgrade 请求带 `x-vessel-via`（经平台代理）⇒ principal 打 channel='proxy'。 */
  viaProxy?: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
  backpressure: ClientBackpressure;
  /** 0.5：token 解析出的 principal；未鉴权时为 undefined */
  principal?: TenantPrincipal;
  /** events.subscribe 过滤 */
  runId?: string;
  sessionId?: string;
  types?: string[];
  /**
   * inbox 统一批 §6.3：订阅会话的**归属 agent**（subscribe 时经 `opts.agent.resolve`
   * 派生，与 `agents.inbox{session_id}` 同一套反查规则；不信客户端自报）。
   *
   * 只用于放行 `agent.inbox.changed`（agent 级 inbox 元数据变更信号，会话等值过滤
   * 会挡住同 agent 别会话 / wake-quiet 的那一半）。resolve 失败 ⇒ undefined ⇒
   * 只收会话内帧（降级不报错）。其余事件族的会话边界一字不动。
   */
  inboxAgentId?: string;
  /**
   * 进程级全局事件流的显式 opt-in（events.subscribe 的 allow_global）。
   *
   * 没有 session_id 又没有 types 的订阅默认**一条都不发**（见 acceptsEvent）；
   * 只有这条显式为 true 的连接才恢复旧的全量流语义。
   */
  allowGlobal?: boolean;
  /**
   * 回填页上界（additive `until_seq`）：只对**下一次** subscribe epoch 生效。
   *
   * 有界回放从最新往回取，单次最多 1 MiB / 2000 条；客户端拿到
   * `hello.from_seq` / `gap` 后可以带 `until_seq = from_seq - 1` 再订阅一次，
   * 把更早的那一段单独拉回来，逐页回退直到覆盖它需要的区间。
   * 一次性：`applyWsSubscribe` 用完即清，实时广播也不受它约束。
   */
  until?: number;
  /**
   * 0.54 B1：本连接当前 epoch 是否跑在**时间线读源**上。
   *
   * 真 = 帧的 `seq` 是会话内 `timeline_seq`，因此环形缓冲的实时广播**不得**再发给它
   * （那是另一套编号，混进来客户端四条校验必红、且语义上等于两套序号并存）。切回老订阅
   * （不带 `after_timeline_seq`）时置回 false。
   */
  timelineEpoch?: boolean;
  /** 0.54 B1：时间线 epoch 的排他游标（本连接已发到的最大 `timeline_seq`）。 */
  afterTimeline?: number;
  /**
   * 0.54 B1 分页：本 epoch 声明的右端（`hello.end_seq`）。
   *
   * `end_seq < min(wal_head, published_head)` ⇒ **还有更多**，客户端用
   * `after_timeline_seq = 收到的末 seq` 续拉。这里存下来只为日志/排障可读，
   * 以及给将来的自动续拉留一个可观测点（现在不自动续，避免和客户端的续拉撞车）。
   */
  timelineEpochEnd?: number;
  /**
   * 0.55 P0-2：时间线 epoch 的**游标是否已就位**（`true` = 实时尾随可以直接发帧）。
   *
   * 建 epoch（读历史页）是 async 的：从 `timelineEpoch = true` 到 `afterTimeline` 落到
   * 声明区间右端之间有一个窗口。老实现（每条记录当场扇出）里这个窗口也会漏，但漏的量
   * 等于「页读期间恰好被发布的条数」——页读本身没有 await 挂起以外的时间。0.55 把扇出
   * 挪进 25ms 窗口之后，**窗口里攒着的旧记录**会在建 epoch 期间被扇出去：它们的 seq 落在
   * 历史页区间里 ⇒ 客户端收到重复帧、且顺序不再是「页在前、尾随在后」（实测：中途接入
   * 300 条历史 + 300 条尾随，重复 44 帧）。
   *
   * 所以建 epoch 期间这个标记是 `false`：尾随记录**按住**在 `timelineHold` 里，等
   * `afterTimeline` 定稿后再按游标过滤着一并发（页里已发过的自然被过滤掉）。
   */
  timelineArmed?: boolean;
  /**
   * 0.55 P0-2：建 epoch 期间按住的尾随记录（只在 `timelineArmed === false` 时有值）。
   *
   * 有界：攒到 {@link TIMELINE_TAIL_MAX_BATCH} 就不再按住 —— `sendTimelineEpoch` 会
   * **停止翻页**并用已经取到的部分做声明（`has_more` 为真，客户端续拉）。于是「按住的
   * 记录」永远不会丢、也不会无界，代价只是这一趟历史页短一些。
   */
  timelineHold?: (TimelineWireEvent & { session_id: string })[];
  /** 0.48 M3：插件 WS 连接；存在时该 WS 不进入 `wsClients`。 */
  pluginWs?: PluginWsConnection;
  /**
   * 0.55：连接短 id（只用于把日志行串起来，不含 token / principal / 任何敏感值）。
   */
  connId?: string;
  /** 0.55：连接建立时刻（`duration_ms` 用）。 */
  openedAt?: number;
  /** 0.55：本连接的计数（断连时一次性打进结构化 warn）。 */
  stats?: WsConnStats;
  /**
   * 0.55：**本端**主动关连接时先记账的原因。
   *
   * 对端关（浏览器刷新 / 网络断）时这里没有值 ⇒ `close_by: 'client'`。
   * 有了它，`close(ws, code, reason)` 那个回调才能回答「谁关的」——
   * WebSocket 的 close 帧只带 code/reason，`1001` 既可能是 drain 也可能是心跳超时。
   */
  closeCause?: WsCloseCause;
}

/** 断连的账（0.55）：本连接发了多少、丢了多少、发到哪。 */
interface WsConnStats {
  /** 实发帧数（hello / event / res / ping / timeline-epoch-end 全算）。 */
  frames_sent: number;
  /** 实发字节数（UTF-8，与线上字节一致；只统计本端写出的帧）。 */
  bytes_sent: number;
  /** 本连接成功发出过几次 epoch 的 `hello`（含时间线 / 老回放 / 重订阅）。 */
  epochs: number;
  /** 因背压没发出去的事件帧条数（`admit` 拒收 + 8 MiB 硬阈值拒发）。 */
  backpressure_drops: number;
  /** 最后一条发出的事件帧 seq（本 epoch 的 seq 空间；没发过为 0）。 */
  last_seq_sent: number;
}

/** 谁关的连接 —— 排障时第一个要看的东西。 */
type WsCloseBy =
  | 'client'
  | 'server_drain'
  | 'server_backpressure'
  | 'server_protocol'
  | 'server_heartbeat';

interface WsCloseCause {
  by: WsCloseBy;
  code: number;
  reason: string;
}

type Ws = import('bun').ServerWebSocket<WsData>;

/** 连接的计数（懒建：升级后没走到任何发帧路径的连接也照样能报账）。 */
function connStats(ws: Ws): WsConnStats {
  let stats = ws.data.stats;
  if (stats === undefined) {
    stats = {
      frames_sent: 0,
      bytes_sent: 0,
      epochs: 0,
      backpressure_drops: 0,
      last_seq_sent: 0,
    };
    ws.data.stats = stats;
  }
  return stats;
}

/**
 * **本端主动关连接的唯一出口**：先记「谁关的、为什么」，再关。
 *
 * 所有 `ws.close(...)` 都必须走这里（插件 WS 除外：它有自己的一套审计）。
 * 不记账的裸 `ws.close()` 会让断连日志退化成一个 code —— 而 `1001` 既可能是
 * `server stopping` 也可能是心跳超时，那正是这次事故里最缺的那一句。
 */
function closeWsBy(ws: Ws, code: number, reason: string, by: WsCloseBy): void {
  ws.data.closeCause = { by, code, reason };
  try {
    ws.close(code, reason);
  } catch {
    // 已经在关 / 已经关了：`close` 回调自己会把账报出去，这里不吞也不重试。
  }
}

/**
 * 断连的**唯一账目出口**（0.55）—— 每条事件 WS 连接关闭时打一行结构化事件。
 *
 * 级别按 `wsClosedLevel` 分档：正常关闭（客户端 1000/1001）debug，异常（1006/1011
 * 或服务端发起）warn，其余 info。事故里最贵的一句话是「连接断了，然后呢」——
 * 异常档保持 warn 保证它显眼；正常关闭是高频审计账，降 debug 不丢记录。
 * 一条连接一行，不做采样 —— 采样掉的那一条往往就是事故那条。
 *
 * 为什么不用新 RPC 方法查：第十条「勿增实体」。每条连接的生命周期在进程里只有一次，
 * 日志是它唯一自然的位置；事后要查就 grep `gateway.ws.closed` + `conn_id`。
 *
 * 字段（每条都在本文件里被真实累加过，没有"预留位"）：
 * - `conn_id`：连接短 id（8 hex），把同一连接的日志行串起来；不含 token/principal；
 * - `close_by`：谁关的 —— `client`（对端）/ `server_drain`（`stop()`）/ `server_backpressure`
 *   （1013 慢消费者）/ `server_protocol`（4400/4401 协议·鉴权·鉴权超时）/
 *   `server_heartbeat`（心跳超时）。`close_code` 单独报，不代替这一项：
 *   `1001` 既可能是 drain 也可能是心跳超时，靠 code 分不出来；
 * - `frames_sent` / `bytes_sent` / `epochs` / `backpressure_drops` / `last_seq_sent`：
 *   本连接的账（`WsConnStats`）；
 * - `session_id` / `run_id` / `timeline_epoch`：断在哪个订阅范围内、走的是哪套 seq。
 */
function logWsClosed(ws: Ws, code: number, reason: string): void {
  const stats = ws.data.stats;
  // open() 一定会建好这本账；没建说明这条连接连 open 都没走到（升级失败），
  // 那种情况没有连接可断，也就没有账要报。
  if (stats === undefined) return;
  const cause = ws.data.closeCause;
  let bufferedBytes = 0;
  try {
    bufferedBytes = ws.getBufferedAmount();
  } catch {
    // 已关的连接不保证还能读积压：读不到就报 0，别让日志自己抛。
  }
  logEvent(wsClosedLevel(code, cause?.by ?? 'client'), 'gateway.ws.closed', {
    conn_id: ws.data.connId ?? '-',
    close_by: cause?.by ?? 'client',
    close_code: code,
    ...(reason !== '' ? { close_reason: reason } : {}),
    ...(ws.data.sessionId !== undefined ? { session_id: ws.data.sessionId } : {}),
    ...(ws.data.runId !== undefined ? { run_id: ws.data.runId } : {}),
    timeline_epoch: ws.data.timelineEpoch === true,
    frames_sent: stats.frames_sent,
    bytes_sent: stats.bytes_sent,
    epochs: stats.epochs,
    backpressure_drops: stats.backpressure_drops,
    last_seq_sent: stats.last_seq_sent,
    duration_ms: ws.data.openedAt === undefined ? 0 : Date.now() - ws.data.openedAt,
    buffered_bytes: bufferedBytes,
  });
}

/**
 * WS 慢客户端硬关闭阈值（最终安全网）。
 *
 * 0.53 从 4 MiB 抬到 8 MiB：与 `replay-budget.ts#MAX_BUDGET_BYTES` 保持
 * 「单次回放预算 ≤ 硬关闭阈值」这条既有约束（环抬到 50000 条 + 更大预算属同批拍板）。
 * 代价**不是**常驻内存，而是慢客户端在被踢掉前允许堆的未发字节。
 */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/**
 * WS 事件背压：高水位开始丢事件，低水位补 gap（DECISION-009 §10.3.5）。
 *
 * 与 `MAX_BUFFERED_BYTES` 保持 1/2 比例同步抬（0.53：2→4 MiB）：回放预算涨到
 * 8 MiB 而水位停在 2 MiB 的话，一次大回放会自己把自己拆成 gap，等于白抬预算。
 */
const WS_BACKPRESSURE_HIGH = 4 * 1024 * 1024;
const WS_BACKPRESSURE_LOW = 1024 * 1024;
/**
 * 单次回放仍然是**有界**的：只回放最近这段历史，更早的区间用 gap 跳过。
 *
 * 环形缓冲默认 50000 条（`event-buffer.ts#DEFAULT_MAX_HISTORY`），单条
 * `tool.call.completed` 可达 MB 级；长驻 gateway 一次 `since=0` 全量回放可能是数百 MB。
 * 慢客户端必然触发背压丢帧 → gap → 重连 → 再全量回放，形成永远追不上最新事件的循环。
 *
 * 预算本身不再固定：`replay-budget.ts` 按「结构优先 + 尾部正文」动态推导
 * （`clamp(最新一轮地板 × 1.5, 1 MiB, 8 MiB)`），保证最新一轮的 `run.started`
 * 必在窗口内（客户端 `hasNewestRunStart()` 的既有依赖），同时保留 8 MiB 硬上限。
 * 预算之外更早的区间不再「不可恢复」：客户端带 `until_seq` 逐页回退（能力位
 * `events.replay-range`），每页同样受这里的预算约束 —— 分段，而不是把预算调大。
 * 更早的区间也可以走磁盘（`sessions.events`）回填，那才是「窗口之外」的兜底。
 */
/** `run_id → session_id` 归属映射上限（LRU）。 */
const RUN_SESSION_MAP_LIMIT = 5_000;

/**
 * 地板（最新一轮尾部）自身超过回放硬上限：进程内只提示一次。
 *
 * 这是**极端情形**（一轮内就写了几 MB 工具结果 + 正文），此时硬上限优先、退化为
 * 「有界连续后缀」，客户端靠 `until_seq` 分页回填把 `run.started` 找回来。留一条
 * warn 是让运维看得见「预算被这一轮吃掉了」，而不是静默降级。
 */
let replayFloorTruncatedWarned = false;

function consoleNoteReplayBudget(selection: ReplayBudgetSelection): void {
  if (!selection.floorTruncated || replayFloorTruncatedWarned) return;
  replayFloorTruncatedWarned = true;
  // 0.60：一行 key=value（`log-event.ts` 是唯一排版口），字段序写在 `EVENT_FIELDS`。
  logEvent('warn', 'gateway.replay.budget_truncated', {
    tail_bytes: selection.floorBytes,
    tail_lower_bound: selection.floorBytesIsLowerBound,
    budget_bytes: selection.budgetBytes,
    kept_events: selection.keptEvents,
    kept_bytes: selection.keptBytes,
    hint: 'clients backfill via until_seq',
  });
}

/** 事件自带的 `session_id`；没有时返回 undefined。 */
function eventSessionId(event: RunEvent): string | undefined {
  const data = event.data;
  if (data === null || typeof data !== 'object') return undefined;
  const value = (data as Record<string, unknown>).session_id;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** `types` 过滤：条目以 `*` 结尾时按前缀匹配，否则精确匹配；空数组 = 不过滤。 */
function matchesTypeFilter(types: readonly string[] | undefined, type: string): boolean {
  if (types === undefined || types.length === 0) return true;
  for (const pattern of types) {
    if (pattern.endsWith('*')) {
      if (type.startsWith(pattern.slice(0, -1))) return true;
    } else if (type === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * 事件可见性：`run_id` / `session_id` / `types` 全部 AND。
 *
 * `session_id` 归属 fail-closed：既没有 `data.session_id`、`resolveSession` 也命不中
 * 时不发送。
 *
 * `resolveSession` 必须与出站补齐（`withSessionAttribution`）是**同一个**解析结果
 * （`gateway.ts#resolveEventSession`）：只要判定为可见，出站副本就一定带
 * `data.session_id`，客户端不用自己再猜归属。分开维护两份映射时会出现「发得出去、
 * 客户端却挂不回会话」的帧（回放源里没有 `run.started`、全局 LRU 却知道归属）。
 */
function acceptsEvent(
  event: RunEvent,
  filter: {
    runId?: string;
    sessionId?: string;
    types?: readonly string[];
    inboxAgentId?: string;
  },
  resolveSession: (event: RunEvent) => string | undefined,
  options: { allowGlobal?: boolean } = {},
): boolean {
  if (filter.runId !== undefined && event.run_id !== filter.runId) return false;
  if (!matchesTypeFilter(filter.types, event.type)) return false;
  // inbox 统一批 §6.3：**仅限 agent.inbox.changed** 按「订阅会话的归属 agent」放行。
  // 归属由服务端 subscribe 时 resolve 派生（fail-closed，不信客户端自报）；放行的只是
  // inbox 元数据变更信号 —— 该 agent 的 inbox 内容本就经 agents.inbox{agent_id} 对任何
  // 已鉴权连接可读，事件可见性与 RPC 可见性对齐。其余帧的会话等值口径一字不改。
  if (
    event.type === 'agent.inbox.changed' &&
    filter.inboxAgentId !== undefined &&
    (event.data as Record<string, unknown>).agent_id === filter.inboxAgentId
  ) {
    return true;
  }
  if (filter.sessionId !== undefined) return resolveSession(event) === filter.sessionId;
  // 0.60：**没有会话作用域时的默认拒绝**。旧口径是「不传 session_id ⇒ 全发」，
  // 于是一个漏传 session_id 的订阅（旧客户端、代理丢了 query、降级路径、
  // 或者只是「连上了还没 subscribe」的那段时间）会把**所有会话**的事件灌给这个连接；
  // 客户端再按「当前会话」去盖章，就表现为「打开 A 会话看到 B 的事件」。
  //
  // 三档口径（可见面从窄到宽）：
  // 1. run_id / types 是**显式**的作用域（只关心某轮 / 某类信号），保留原语义；
  // 2. 两者都没给 = 进程级全局流（所有会话的正文与工具结果）：必须显式 opt-in
  //    （allow_global），否则一条都不发；
  // 3. 显式 opt-in 的连接按原语义全发（运维探针 / 单机调试）。
  //
  // 传了 session_id 的行为一个字不改：那是唯一能保证归属的订阅形态。
  if (filter.types === undefined || filter.types.length === 0) {
    if (options.allowGlobal !== true) return false;
  }
  return true;
}

/** 按 seq 顺序扫描一段回放源，重建 run → session 局部归属。 */
function buildRunSessions(items: readonly SeqEvent[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of items) {
    const sessionId = eventSessionId(item.event);
    if (sessionId !== undefined) map.set(item.event.run_id, sessionId);
  }
  return map;
}

let globalReplayDeniedWarned = false;

/**
 * 全局回放被拒的一次性提示（0.60）。
 *
 * 只打一次：这条路径在每次重连 / 每次 epoch 都会命中，打多了就是刷屏。
 * 值里只有 seq 与条数，没有会话 id，也没有事件正文。
 */
function noteGlobalReplayDenied(since: number, candidates: number): void {
  if (globalReplayDeniedWarned) return;
  globalReplayDeniedWarned = true;
  // 0.60：同上，走唯一排版口；`hint` 只点名称，不在日志里教命令。
  logEvent('warn', 'gateway.events.global_replay_denied', {
    since,
    candidates,
    hint: 'opt-in allow_global',
  });
}

const DEFAULT_PORT = 8642;
const DEFAULT_HOSTNAME = '127.0.0.1';
const DEFAULT_MAX_BODY = 1024 * 1024;

/**
 * DR15-1：`server.stop(true)` 的有界等待预算。Bun 1.3.9 的 stop promise 等活跃连接
 * 关完才 resolve（平台 0.58 先例实证），残余连接能把它永久挂死。正常关连接是毫秒级，
 * 5s 已极宽裕；到点 best-effort 推进退出链（listener 已闭，残余随 process.exit 终止）。
 */
const SERVER_STOP_TIMEOUT_MS = 5_000;

const BASE_FEATURES = [
  'events.replay',
  // 分段回放（additive `until_seq`）：客户端可逐页拉回有界窗口之外更早的区间。
  'events.replay-range',
  'events.session-filter',
  'permissions',
  'tools',
  'static',
  'runs.async',
];

/** 生成 32 字节随机令牌（base64url） */
function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/** 解析 since 查询参数 */
function parseSince(value: string | null): number {
  if (value === null) return 0;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 显式 opt-in 的布尔 query 参数（SSE 侧 allow_global）。
 *
 * 只认 truthy 的显式写法：缺省 / 空串 / 任意其它值都是 false —— 全局事件流是
 * **例外**，不能靠一个拼错的参数名碰运气拿到（与 acceptsEvent 的缺省拒绝同口径）。
 */
function readAllowGlobal(value: string | null): boolean {
  if (value === null) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/**
 * RPC 参数里的可选 seq：缺省 / 非整数 ⇒ `undefined`（= 该参数没给）。
 *
 * 与 `parseSince` 的区别只在「缺省」这一侧：`parseSince` 把「没给」折成 0（老语义
 * 「从 0 开始」），而 `after_timeline_seq` 的「没给」必须能和「给了 0」区分开 ——
 * 前者是**老订阅**（环形 seq），后者是**时间线订阅**（会话内 seq），两套编号不能混。
 */
function optionalSeq(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const seq = Math.floor(value);
  return seq >= 0 ? seq : undefined;
}

/**
 * 从 `events.subscribe` 的结果里取出时间线段（0.54 B1）。
 *
 * WS 侧发 hello 用的就是 handler 已经裁决 / 算好的那一份：这里**不重算**，也不重复
 * `lookup`（重复查盘会让 hello 与 res 对不上，还可能在中途发生归档推进而前后不一致）。
 * 形状不对 ⇒ 当作「没有时间线段」= 老 epoch（fail-safe：宁可走老回放，不发半截声明）。
 */
function timelineSegmentOf(result: unknown): TimelineHelloSegment | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const raw = (result as { timeline?: unknown }).timeline;
  if (raw === null || typeof raw !== 'object') return undefined;
  const segment = raw as Partial<TimelineHelloSegment>;
  if (
    typeof segment.start_seq !== 'number' ||
    typeof segment.end_seq !== 'number' ||
    typeof segment.count !== 'number' ||
    typeof segment.wal_head !== 'number' ||
    typeof segment.timeline_head !== 'number' ||
    // pub-i2：没有 `published_head` 就不能算「声明完整」——它是「这次会发到哪」的边界，
    // 缺了它 WS epoch 会退回「全部视为已发布」，在崩溃窗口里就是发多（账对不上）。
    typeof segment.published_head !== 'number'
  ) {
    return undefined;
  }
  const holes = Array.isArray(segment.holes)
    ? segment.holes.filter(
        (hole): hole is { from_seq: number; to_seq: number } =>
          typeof hole === 'object' &&
          hole !== null &&
          typeof (hole as { from_seq?: unknown }).from_seq === 'number' &&
          typeof (hole as { to_seq?: unknown }).to_seq === 'number',
      )
    : [];
  return {
    start_seq: segment.start_seq,
    end_seq: segment.end_seq,
    count: segment.count,
    timeline_head: segment.timeline_head,
    wal_head: segment.wal_head,
    published_head: segment.published_head,
    holes,
    tainted: segment.tainted === true,
    ...(segment.reset === true ? { reset: true } : {}),
  };
}

/** 构造 JSON 响应 */
function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

/** 构造协议错误响应 */
function errorJson(
  code: ProtocolError['code'],
  message: string,
  status: number,
  extra: Record<string, string> = {},
): Response {
  return json({ error: protocolError(code, message) }, status, extra);
}

/**
 * 浏览器请求是否同源：无 `Origin`（同源 GET / 非浏览器客户端）或与请求 URL 同源。
 * 跨源请求即使命中 `allowed_origins` 也不放行本机便利端点。
 */
function sameOriginRequest(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (origin === null || origin.trim() === '') return true;
  try {
    return new URL(origin).origin === new URL(req.url).origin;
  } catch {
    return false;
  }
}

/** 从请求体读取 JSON 对象（带大小上限） */
async function readJsonBody(
  req: Request,
  maxBytes: number,
  extra: Record<string, string> = {},
): Promise<Record<string, unknown> | Response> {
  const contentType = req.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().includes('application/json')) {
    return errorJson('invalid_request', 'Content-Type must be application/json', 415, extra);
  }
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    return errorJson('payload_too_large', `Request body exceeds ${maxBytes} bytes`, 413, extra);
  }
  let text: string;
  try {
    text = await req.text();
  } catch {
    return errorJson('invalid_request', 'Cannot read request body', 400, extra);
  }
  if (Buffer.byteLength(text) > maxBytes) {
    return errorJson('payload_too_large', `Request body exceeds ${maxBytes} bytes`, 413, extra);
  }
  if (text.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorJson('invalid_request', 'Request body must be a JSON object', 400, extra);
    }
    return parsed as Record<string, unknown>;
  } catch {
    return errorJson('invalid_request', 'Invalid JSON', 400, extra);
  }
}

/**
 * 0.52：**进程级**的在途 async 答案投放表（同一条运行时流上的同一个 requestId
 * 只允许有一次投放）。
 *
 * 为什么必须放在模块层而不是 gateway 闭包里：同一个进程里可以有**两个** gateway
 * 装配，它们共用同一条 `runtimeEvents`：
 * 1. `bootstrap()` 的本地 dispatcher（`createLocalRpcDispatcher` → `startGateway`，
 *    TUI / 本地 REPL 用，`src/bootstrap.ts:1576`）；
 * 2. `--serve` 的 gateway（`src/cli.ts` 的 `startGateway`）。
 *
 * 两者都会注入 `askAnswerDelivery`，因此都会注册 `onAsyncAskAnswered`；答案事件
 * 一 publish 到流上，两个交互注册表**各自**同步 settle 一次、各通知一次 —— 同一份
 * 答案拿到两个投放请求：成员 inbox 里出现两条同样的 user 消息、起两个 run
 * （`answer.delivered_at` 只在投放**成功之后**才写，两次投放都在写之前，谁也拦不住
 * 谁）。装配层没法「只注册一次」（两个装配都合法，且都可能单独存在：TUI 模式只有
 * 本地 dispatcher，`--serve` 模式两者并存），所以把「同一 requestId 只投一次」钉在
 * **进程级**：第二个调用直接拿到第一个的 promise。
 *
 * 跨进程 / 跨重启仍由记录里的 `answer.delivered_at` 兜底（投放前会从磁盘再确认
 * 一次，见 `alreadyDeliveredOnDisk`）。
 */
const asyncAnswerDeliveries = new WeakMap<object, Map<string, Promise<boolean>>>();

/** 取某条运行时流对应的投放表（同一条流 = 同一批 gateway 装配）。 */
function asyncAnswerDeliveryTable(stream: object): Map<string, Promise<boolean>> {
  let table = asyncAnswerDeliveries.get(stream);
  if (table === undefined) {
    table = new Map();
    asyncAnswerDeliveries.set(stream, table);
  }
  return table;
}

/**
 * 0.52：同一条运行时流上「能把投放标记落盘」的注册表（每个带 `interactionsDir`
 * 的 gateway 注册一个）。
 *
 * 为什么单独一张表：单飞只让**一个** gateway 去投放，而它可能恰是不带
 * `interactionsDir` 的那个装配（bootstrap 的本地 dispatcher，标记只能写内存）。
 * `delivered_at` 是跨进程 / 跨重启的唯一依据，必须落盘 —— 所以投放成功后把标记
 * 广播给同一条流上所有能落盘的注册表（`markAnswerDelivered` 本身幂等）。
 */
const asyncAnswerDeliveredWriters = new WeakMap<
  object,
  Set<(requestId: string, deliveredAt: number) => void>
>();

/** 登记一个标记写入者（只由带 `interactionsDir` 的 gateway 调用）。 */
function registerAnswerDeliveredWriter(
  stream: object,
  writer: (requestId: string, deliveredAt: number) => void,
): void {
  let writers = asyncAnswerDeliveredWriters.get(stream);
  if (writers === undefined) {
    writers = new Set();
    asyncAnswerDeliveredWriters.set(stream, writers);
  }
  writers.add(writer);
}

/** 启动本地服务网关 */
export function startGateway(opts: GatewayOptions): Gateway {
  const hub = opts.hub;
  if (
    hub === undefined ||
    typeof hub.subscribe !== 'function' ||
    typeof hub.subscribeSequenced !== 'function' ||
    typeof hub.stream !== 'function'
  ) {
    throw new Error('hub must be a TenantEventHub.');
  }
  const { session, runtime } = opts;
  const hostname = opts.hostname ?? DEFAULT_HOSTNAME;
  if (hostname.includes('/')) {
    throw new Error(`Invalid gateway hostname "${hostname}": must be a bare host or IP address.`);
  }

  const allowRemote = opts.allowRemote === true;
  const loopback = isLoopbackHostname(hostname);
  if (!loopback && !allowRemote) {
    throw new Error(
      `Refusing to listen on non-loopback hostname "${hostname}": ` +
        'set serve.allow_remote=true (and a gateway token + TLS) to expose the gateway.',
    );
  }
  // DECISION-014 §2.1：非回环必须 TLS，不提供明文逃生口。
  if (!loopback && (!opts.tls?.certFile || !opts.tls?.keyFile)) {
    throw new Error(
      `Remote mode requires TLS: configure serve.tls.cert_file and serve.tls.key_file ` +
        `when listening on non-loopback hostname "${hostname}". ` +
        'Plaintext remote listeners are not supported.',
    );
  }
  // 非回环必须提供显式 token；不允许依赖启动时自动生成的临时 token。
  const configuredToken =
    opts.token !== undefined && opts.token.trim().length > 0 ? opts.token : undefined;
  if (!loopback && configuredToken === undefined) {
    throw new Error(
      'Remote mode requires an explicit non-empty gateway token ' +
        '(serve.token, serve.tokens/admin_token, or VESSEL_GATEWAY_TOKEN).',
    );
  }
  const token = configuredToken ?? generateToken();

  const tlsMaterial = opts.tls ? loadTlsMaterial(opts.tls) : undefined;

  const defaultTenantId = opts.defaultTenantId ?? DEFAULT_TENANT_ID;
  const redactor: TraceRedactor = opts.redactor ?? createDefaultTraceRedactor();
  // 0.43：plugin 事件转发走 hub 的 raw fan-in；先过 gateway 的 redactor。
  if (opts.pluginHostManager !== undefined) {
    opts.pluginHostManager.attachEventSource(
      createHubPluginEventSource(hub, { redact: (event) => redactor.redact(event as RunEvent) }),
    );
  }
  const localPrincipal: TenantPrincipal = resolveLocalPrincipal(opts.auth, token);
  if (opts.version !== undefined && typeof opts.version !== 'string') {
    throw new Error('version must be a string.');
  }
  if (opts.auth !== undefined && typeof opts.auth.authenticate !== 'function') {
    throw new Error('auth.authenticate must be a function.');
  }
  if (opts.config !== undefined && typeof opts.config.snapshot !== 'function') {
    throw new Error('config.snapshot must be a function.');
  }
  if (opts.metricsControl?.reset !== undefined && typeof opts.metricsControl.reset !== 'function') {
    throw new Error('metricsControl.reset must be a function.');
  }
  if (
    opts.metricsControl?.rebuild !== undefined &&
    typeof opts.metricsControl.rebuild !== 'function'
  ) {
    throw new Error('metricsControl.rebuild must be a function.');
  }
  if (opts.trace?.readEvents !== undefined && typeof opts.trace.readEvents !== 'function') {
    throw new Error('trace.readEvents must be a function.');
  }
  if (opts.trace?.prune !== undefined && typeof opts.trace.prune !== 'function') {
    throw new Error('trace.prune must be a function.');
  }

  if (opts.durable !== undefined) {
    const store = opts.durable.store as { load?: unknown; list?: unknown } | undefined;
    if (!store || typeof store.load !== 'function' || typeof store.list !== 'function') {
      throw new Error('durable.store must provide load() and list().');
    }
    if (opts.durable.resume !== undefined && typeof opts.durable.resume !== 'function') {
      throw new Error('durable.resume must be a function.');
    }
  }
  if (opts.mcp !== undefined) {
    // q-mcp-config-write-surface：listServers 改可选（setServer 写面不依赖运行中 MCP 插件）；
    // 各 dep 存在时仍校验类型。
    if (opts.mcp.listServers !== undefined && typeof opts.mcp.listServers !== 'function') {
      throw new Error('mcp.listServers must be a function.');
    }
    if (opts.mcp.setServer !== undefined && typeof opts.mcp.setServer !== 'function') {
      throw new Error('mcp.setServer must be a function.');
    }
  }
  if (opts.metrics !== undefined && typeof opts.metrics !== 'function') {
    throw new Error('metrics must be a function.');
  }
  if (opts.feishu !== undefined && typeof opts.feishu.status !== 'function') {
    throw new Error('feishu.status must be a function.');
  }
  if (opts.evals !== undefined && typeof opts.evals.latest !== 'function') {
    throw new Error('evals.latest must be a function.');
  }
  if (opts.federation !== undefined) {
    const federation = opts.federation;
    if (
      typeof federation.enabled !== 'boolean' ||
      typeof federation.nodeId !== 'string' ||
      !Number.isFinite(federation.maxHops) ||
      !Array.isArray(federation.peers)
    ) {
      throw new Error('federation must provide enabled, nodeId, maxHops, and peers.');
    }
    if (
      federation.rateLimitPerMinute !== undefined &&
      (!Number.isInteger(federation.rateLimitPerMinute) ||
        federation.rateLimitPerMinute < 1 ||
        federation.rateLimitPerMinute > 600)
    ) {
      throw new Error('federation.rateLimitPerMinute must be an integer between 1 and 600.');
    }
    for (const peer of federation.peers) {
      if (
        typeof peer.nodeId !== 'string' ||
        typeof peer.teamId !== 'string' ||
        typeof peer.token !== 'string'
      ) {
        throw new Error('federation peers must provide nodeId, teamId, and token.');
      }
      if (peer.allowDirectory !== undefined && typeof peer.allowDirectory !== 'boolean') {
        throw new Error('federation peers allowDirectory must be a boolean.');
      }
      // q-federation-peer-alias：别名只用于出站寻址；这里只守形状（不校验唯一性 ——
      // 重复别名由地址解析侧 fail-loud，入站面不看它）。
      if (peer.name !== undefined && typeof peer.name !== 'string') {
        throw new Error('federation peers name must be a string.');
      }
    }
  }

  const features = [...BASE_FEATURES];
  if (opts.durable?.store && opts.durable.resume) features.push('durable-resume');
  if (opts.mcp?.listServers) features.push('mcp-status');
  if (tlsMaterial) features.push('tls');
  if (opts.evals) features.push('evals');
  // 能力位表达单执行面的真实可用性，而不是「resolver 存在」。
  const feishuChannel = opts.feishu;
  if (feishuChannel) features.push('feishu');
  if (opts.metrics) features.push('metrics');
  if (opts.config) features.push('config');
  // 时间线单游标契约（0.54 B1/B2）。**真可用才报**：需要 heads + 分页读两个端口都装配了
  // —— 否则客户端按位发 `after_timeline_seq` 会拿到 `timeline_unavailable`，那就是能力位撒谎。
  // （0.54 C 删掉了 `read_from` 回退开关：不存在「装配了但被切回旧源」这种状态了。）
  //
  // 报出来就承诺（客户端可据此删掉「试探 + 退回 since」的协商逻辑）：
  // - `events.subscribe{after_timeline_seq, session_id}` 可用；
  // - `hello` 带 `start_seq / end_seq / count / timeline_head / wal_head / published_head / holes`；
  // - 接受客户端帧 `{kind:'timeline_gap'}`（记录为 `timeline.gap_reported`）。
  // **不**承诺实时尾随（`publish` → 时间线 epoch 的推送要等 src/ 接线，届时另加一位）。
  if (opts.timelineHeads !== undefined && opts.timelineRead !== undefined) {
    features.push('timeline.cursor');
    // 0.55：显式 epoch 结束标记（`kind:'timeline-epoch-end'`）。
    //
    // 为什么**单开一位**而不是并进 `timeline.cursor`：能力位是承诺，而 0.54 的服务端
    // 报 `timeline.cursor` 却不发这一帧。客户端要删掉「400ms 空闲猜收尾」就必须有一个
    // 「这个服务端会显式收尾」的判据，并进旧位就等于**偷偷改**了它的承诺面（老服务端
    // 立刻变成"承诺了却做不到"）。取新串，老客户端忽略未知 feature，行为一字节不变。
    //
    // 承诺面（只在 `timeline.cursor` 之上**追加**，不改它已承诺的任何字段/帧）：
    // - 每个**时间线** epoch 整趟发完后发一帧
    //   `{kind:'timeline-epoch-end', session_id?, end_seq, count, has_more}`；
    // - 提前停（连接坏 / 撞背压硬阈值）**不发**这一帧 —— 那时"发完了"不是事实。
    features.push('timeline.epoch-end');
  }
  const protocolInfo: ProtocolInfo = {
    name: 'vessel.gateway',
    version: PROTOCOL_VERSION,
    min: PROTOCOL_VERSION,
    features,
  };
  const scheme = tlsMaterial ? 'https' : 'http';

  const nodeId = opts.nodeId ?? randomUUID();
  /** 0.9 事务代际：进程启动时生成一次，随 hello / peer 记录传播（重启即变化）。 */
  const incarnation = randomUUID().replace(/-/g, '').slice(0, 12);
  const startedAt = Date.now();
  /**
   * ADR-110 决定3：boot_commit＝本进程启动时运行的代码 checkout 的 git HEAD，
   * **boot 时冻结一次**（checkout 后续前进不改本进程身份）；无 git ⇒ undefined 不臆造。
   * 随 health.get node 暴露（additive），preflight deploy.running_commit 同源填充。
   */
  const bootCommit = resolveBootCommit();
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  // 0.12：可被 `reconfigure()` 热替换；后续请求在读取点看到新值。
  let allowedOrigins = normalizeAllowedOrigins(opts.allowedOrigins);
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const authTimeoutMs = opts.authTimeoutMs ?? 5_000;

  const sseClients = new Map<SseController, SseClientState>();
  const wsClients = new Set<Ws>();
  /** 0.48 M3：插件 WS（独立于事件连接；shutdown 时一并关闭）。 */
  const pluginWsClients = new Set<Ws>();

  /**
   * `run_id → session_id` 归属映射（LRU 5000）。
   *
   * 事件缺 `session_id` 时靠它把 run 生命周期事件归到会话订阅者；
   * 映射不到就不发（fail-closed），正文仍由 `sessions.get` 兜底。
   * 命中时还会把归属**补进出站副本**（见 `withSessionAttribution`），
   * 让订阅者不用自己再猜。
   */
  const runSessions = new Map<string, string>();
  /** 归属查询连续 miss 的 run id（有界负缓存，避免每条增量重扫执行面快照）。 */
  const unknownRunSessions = new Set<string>();

  function rememberRunSession(runId: unknown, sessionId: unknown): void {
    if (typeof runId !== 'string' || runId.length === 0) return;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    // 归属已确定：清掉负缓存，后续 miss 回填才有机会再试一次。
    unknownRunSessions.delete(runId);
    // Map 的插入顺序即 LRU：命中先删再插，溢出删最旧。
    if (runSessions.has(runId)) runSessions.delete(runId);
    runSessions.set(runId, sessionId);
    while (runSessions.size > RUN_SESSION_MAP_LIMIT) {
      const oldest = runSessions.keys().next().value;
      if (oldest === undefined) break;
      runSessions.delete(oldest);
    }
  }

  function rememberEventSession(event: RunEvent): void {
    const sessionId = eventSessionId(event);
    if (sessionId !== undefined) rememberRunSession(event.run_id, sessionId);
  }

  /**
   * 归属未命中时的**一次**只读回填（不阻塞发送路径）。
   *
   * LRU 只有 5000 条且**进程重启即清空**：gateway 重启时若有 run 正在跑，它的增量
   * （流式 delta / 工具事件）会因为映射未知被 fail-closed 丢掉，直到下一个带
   * `session_id` 的 `run.*` 事件把它补回来。这里在 miss 时读一次执行面的内存快照
   * （`runControl.snapshot()`，同步且有界）拿 `session_id` 并回填 LRU。
   *
   * 约束：只读、同步、best-effort —— 拿不到就返回 undefined（调用方继续 fail-closed），
   * 绝不把事件发送路径改成异步等待。命不中的 run id 记进有界负缓存，避免每条流式
   * 增量都重扫一遍快照。
   */
  function refillRunSession(runId: string): string | undefined {
    if (unknownRunSessions.has(runId)) return undefined;
    const control = opts.runControl;
    if (control === undefined) return undefined;
    let snapshot: RunControlSnapshotLike;
    try {
      snapshot = control.snapshot();
    } catch {
      return undefined;
    }
    const candidates = [...(snapshot.running ?? []), ...(snapshot.queued ?? [])];
    const hit = candidates.find((run) => run.run_id === runId);
    const sessionId = typeof hit?.session_id === 'string' ? hit.session_id : undefined;
    if (sessionId !== undefined) {
      rememberRunSession(runId, sessionId);
      return sessionId;
    }
    // 负缓存有界：溢出就清空，宁可多扫一次快照，也不让集合无限增长。
    if (unknownRunSessions.size >= RUN_SESSION_MAP_LIMIT) unknownRunSessions.clear();
    unknownRunSessions.add(runId);
    return undefined;
  }

  /**
   * 会话归属解析的**唯一**入口（过滤判定与出站补齐共用）。
   *
   * 优先级：事件自报 `data.session_id` > 回放期局部扫描映射 > 全局 LRU > 执行面
   * 快照回填。两级映射必须都在链路里：回放源可能裁掉了 `run.started`（`since` 在
   * run 中途、环形缓冲已把起点挤出去），此时全局 LRU / 快照仍然知道归属；反过来
   * 回放局部映射覆盖「本进程没见过 run.started 但缓冲区里有」的极端情况。
   *
   * 约束：只读、同步、best-effort。命中不了一律返回 undefined（fail-closed），
   * 调用方不许改成异步等待。
   */
  function resolveEventSession(
    event: RunEvent,
    replaySessions?: ReadonlyMap<string, string>,
  ): string | undefined {
    const direct = eventSessionId(event);
    if (direct !== undefined) return direct;
    const known = replaySessions?.get(event.run_id) ?? runSessions.get(event.run_id);
    return known ?? refillRunSession(event.run_id);
  }

  /**
   * 出站副本补齐会话归属（**只补不改**，缓冲里的原始事件不被修改）。
   *
   * 订阅按 `session_id` 过滤，但 `llm.stream.chunk` / `tool.call.*` 本体不带该字段：
   * 客户端拿不到归属就无法把事件挂回会话（分组被会话窗口过滤掉，表现为「run 在跑
   * 却看不到工具卡 / 思考 / 流式正文」）。归属用 `resolveEventSession` **同一份**
   * 解析结果，保证「发得出去的帧一定带 session_id」；解析不出来时原样返回，
   * `acceptsEvent` 继续 fail-closed —— 宁可不发，也不发错归属。
   */
  function withSessionAttribution(
    event: RunEvent,
    replaySessions?: ReadonlyMap<string, string>,
  ): RunEvent {
    if (eventSessionId(event) !== undefined) return event;
    const mapped = resolveEventSession(event, replaySessions);
    if (mapped === undefined) return event;
    const data = event.data;
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return event;
    return { ...event, data: { ...(data as Record<string, unknown>), session_id: mapped } };
  }

  /** `runs.start` 的返回值同样能建立归属（不等 `run.started` 事件到达）。 */
  function rememberRunsStartResult(method: string, result: unknown): void {
    if (method !== 'runs.start') return;
    if (result === null || typeof result !== 'object') return;
    const record = result as Record<string, unknown>;
    rememberRunSession(record.run_id, record.session_id);
  }

  /**
   * 0.52：在途的 async 答案投放（同一 requestId 只投一次）。
   *
   * 表在**模块层**按运行时流共享（见文件头的 `asyncAnswerDeliveries`）：同进程里
   * 并存的两个 gateway 装配（本地 dispatcher + `--serve`）共用一条流，因此共用
   * 一张表 —— 这是「同一次答案只投一次」的进程内硬保证。跨进程 / 跨重启由记录里的
   * `answer.delivered_at` 兜底（内存一份 + 投放前从磁盘重读一份）。
   */
  const answerDeliveries = (): Map<string, Promise<boolean>> =>
    asyncAnswerDeliveryTable(hub.stream() ?? hub);

  /**
   * 0.27：交互注册表（权限 / ask）。执行、调度、run 队列都不在 gateway：
   * 它只消费 `run.*` 事件并维护 pending / answered / orphaned。
   */
  const interactions = createInteractionsRegistry({
    eventsFor: () => hub.stream(),
    singleTenantId: defaultTenantId,
    ...(opts.interactionsDir !== undefined ? { interactionsDir: opts.interactionsDir } : {}),
    // 0.52：async ask 的第一次答案 → 投放（作为 user 消息进成员 inbox + 起新 run）。
    //
    // 这是**本 gateway 实例**唯一的注册点：`ask.respond` 的 handler 不再自己投，它只
    // `awaitAsyncAskDelivery(requestId)` 读结果。但同进程里可能有两个 gateway 装配
    // （bootstrap 的本地 dispatcher + `--serve` 的 gateway）都注册这一份 —— 所以
    // 「同一 requestId 只投一次」由模块层的 `asyncAnswerDeliveries` 单飞保证，
    // 见 `deliverAsyncAskAnswer`。别在这里之外再加第二条触发路径。
    ...(opts.askAnswerDelivery !== undefined
      ? { onAsyncAskAnswered: (record) => void deliverAsyncAskAnswer(record) }
      : {}),
  });
  /** 注册表的请求观察面：原始事件（hub 隔离订阅者异常）。 */
  const unsubscribeInteractions = hub.subscribe((event) => {
    interactions.handleEvent(event);
  });
  // 0.52：本装配能把投放标记落盘时登记为「标记写入者」——单飞可能把投放交给
  // 同进程里另一个不带 `interactionsDir` 的装配（标记只能写内存），那条路要靠
  // 这里把 `delivered_at` 补进文件，跨进程幂等才不会失效。
  if (opts.interactionsDir !== undefined) {
    registerAnswerDeliveredWriter(hub.stream() ?? hub, (requestId, deliveredAt) => {
      interactions.markAnswerDelivered(requestId, deliveredAt);
    });
  }
  /**
   * 0.14 P0：agents 注册表。只吃实时事件；live run 由方法层从控制面快照合并。
   * 在事件订阅处 ingest 脱敏/裁剪后的副本，与广播保持一致。
   */
  const agentRegistry = createAgentRegistry();
  /**
   * 本进程已受理的 durable resume（快速 409，不替代 core 校验）。
   * Addendum A §2：首个调用成功，后续（含重复）一律 run_already_running。
   */
  const resumedRuns = new Set<string>();

  const pluginHost = (): PluginHost | undefined => opts.pluginHost ?? runtime?.pluginHost;

  /**
   * 通用成员级工具（inbox 等所有 agent 都有的）：经 `opts.agent.commonToolSurface`
   * 透传执行内核的真实注册路径判据（与 `tools.list` 节点口径同源）。
   *
   * 工具权限统一规范：节点口径清单（capabilities.list / nodeInfo.capabilities.tools）
   * 与 `permissions.setToolPolicy` 的存在性校验都经此把通用成员工具纳入同一份权限面，
   * 不再按注册作用域分裂。读失败 / 老适配器没实现 ⇒ 空数组，退回纯全局工具口径。
   */
  const commonMemberToolEntries = (): Array<{ name: string; description?: string }> => {
    try {
      return opts.agent?.commonToolSurface?.() ?? [];
    } catch {
      return [];
    }
  };

  /**
   * config 视图里的当前 provider/model（`nodeInfo.capabilities` 的可选槽，doctor 等
   * 远端读侧据此显示节点实际模型）。nodeInfo 是同步的，而 `opts.config.snapshot`
   * 可能异步（bootstrap 注入）：构造时预热一次，每次 nodeInfo 再刷新；异步结果落缓存
   * 供下一次读，同步注入（cli serve）则恒读活值。未注入 config / 读取失败不填槽。
   * 值与 config.get 同源（snapshot 已脱敏；provider.name/model 非敏感键，不被掩码）。
   */
  let configProvider: string | undefined;
  let configModel: string | undefined;
  /**
   * q-error-e3（§3.8 B 桶，D9）：config 层读取失败 → 保留上一次值并标 stale。
   * 降级事件**边沿触发**（fresh→stale 一次），避免 nodeInfo 高频调用下无界刷屏；
   * 恢复成功即复位。通道 = logEvent 结构化行（E2 drain 证据同款，D7）。
   */
  let configCapabilitiesStale = false;
  const markCapabilitiesStale = (reason: string): void => {
    if (configCapabilitiesStale) return;
    configCapabilitiesStale = true;
    logEvent('warn', 'degradation.used', {
      component: 'gateway.capabilities',
      from: 'live',
      to: 'stale',
      reason,
    });
  };
  const refreshConfigCapabilities = (): void => {
    if (opts.config === undefined) return;
    const apply = (snapshot: ConfigSnapshotLike): void => {
      const provider = (snapshot.config as { provider?: { name?: unknown; model?: unknown } })
        .provider;
      configProvider =
        typeof provider?.name === 'string' && provider.name !== '' ? provider.name : undefined;
      configModel =
        typeof provider?.model === 'string' && provider.model !== '' ? provider.model : undefined;
      configCapabilitiesStale = false;
    };
    try {
      const result = opts.config.snapshot(defaultTenantId);
      if (result instanceof Promise) {
        void result.then(apply, (error: unknown) => {
          // 读取失败保留上一次的值（槽可选，不影响 health 形状）+ 审计降级。
          markCapabilitiesStale(
            `config snapshot read failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } else {
        apply(result);
      }
    } catch (error) {
      // 同步抛错同样只保留旧值 + 审计降级。
      markCapabilitiesStale(
        `config snapshot read threw: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  refreshConfigCapabilities();

  /**
   * 节点公开信息（单执行面）：运行态与工具面都来自本进程唯一 runtime /
   * plugin host。`node_id` / `pid` / `started_at` / `endpoint` / `role` 是进程级字段。
   */
  const nodeInfo = (): NodeInfo => {
    refreshConfigCapabilities();
    const snapshot = runtimeSnapshot();
    const scheduler =
      typeof snapshot?.scheduler === 'object' && snapshot.scheduler !== null
        ? (snapshot.scheduler as Record<string, unknown>)
        : undefined;
    const running = Array.isArray(scheduler?.running)
      ? (scheduler.running as Array<Record<string, unknown>>)
      : [];
    const activeRunId =
      typeof snapshot?.active_run_id === 'string' ? snapshot.active_run_id : undefined;
    // active_run_id 只带 run；session 从同一 run 的 running 记录补齐。
    const activeEntry =
      activeRunId === undefined ? undefined : running.find((entry) => entry.run_id === activeRunId);
    const current = activeEntry ?? running[0];
    const currentRunId =
      activeRunId ?? (typeof current?.run_id === 'string' ? current.run_id : undefined);
    const currentSessionId =
      typeof current?.session_id === 'string' ? current.session_id : undefined;

    let tools: string[] = [];
    try {
      tools = (pluginHost()?.listTools() ?? []).map((tool) => tool.name);
    } catch {
      tools = [];
    }
    // 工具权限统一规范：通用成员级工具（inbox 等）与全局工具同列（去重、宿主优先）。
    for (const entry of commonMemberToolEntries()) {
      if (!tools.includes(entry.name)) tools.push(entry.name);
    }

    return {
      node_id: nodeId,
      // 展示名总是字符串；未注入时回退 node_id（不改变寻址键）。
      name: opts.nodeName !== undefined && opts.nodeName !== '' ? opts.nodeName : nodeId,
      pid: process.pid,
      started_at: startedAt,
      endpoint: `${scheme}://${hostname}:${actualPort}`,
      role: 'standalone',
      status: currentRunId === undefined ? 'idle' : 'busy',
      ...(currentRunId !== undefined ? { current_run_id: currentRunId } : {}),
      ...(currentSessionId !== undefined ? { current_session_id: currentSessionId } : {}),
      // ADR-110 决定3：boot 冻结的代码 commit；无 git ⇒ 字段缺失（不臆造）。
      ...(bootCommit !== undefined ? { boot_commit: bootCommit } : {}),
      capabilities: {
        tools,
        // 可选槽：当前 config 的 provider/model（未注入 config 时不填）。
        ...(configProvider !== undefined ? { provider: configProvider } : {}),
        ...(configModel !== undefined ? { model: configModel } : {}),
        // q-error-e3（D9 + lead 红线⑤裁定）：注入 config 时恒报 source——正常读
        // 'config-layer'，读失败 'stale'（边沿触发降级事件保持）；'registry' 留 hardening。
        ...(opts.config !== undefined
          ? { source: configCapabilitiesStale ? ('stale' as const) : ('config-layer' as const) }
          : {}),
        max_concurrency: 1,
        protocol: PROTOCOL_VERSION,
      },
    };
  };

  // ── 事件广播：分配 seq → 扇出 ──────────────────

  function eventFrame(item: SeqEvent): ServerFrame {
    return buildEventFrame({
      nodeId,
      seq: item.seq,
      event: item.event,
      // 0.27：统一 run id —— job_id 与 core run id 同值，不再查映射。
      ...(item.event.run_id ? { jobId: item.event.run_id } : {}),
    });
  }

  function helloFrame(fromSeq: number, timeline?: TimelineHelloSegment): ServerFrame {
    // fromSeq 由回放窗口解析后传入；这里只取同一时刻的 latest / node 快照。
    // 时间线 epoch 例外：`from_seq` / `latest_seq` 也换成时间线的区间两端（见 frames.ts）。
    const latestSeq = timeline !== undefined ? timeline.end_seq : hub.latestSeq;
    const ts = Date.now();
    const node = nodeInfo();
    return buildHelloFrame({
      nodeId,
      protocol: protocolInfo,
      node,
      incarnation,
      fromSeq,
      latestSeq,
      ts,
      ...(timeline !== undefined ? { timeline } : {}),
    });
  }

  /**
   * 发一帧**已序列化**的文本。
   *
   * `byteLength` 是给「一次序列化、多个连接共用」的调用方的（时间线尾随的合并窗口、
   * 环形广播的出站捷径）：它们已经算过 UTF-8 字节数，重复 `Buffer.byteLength` 是白花
   * 的钱。缺省时自己量。
   */
  function sendFrameText(ws: Ws, text: string, byteLength?: number): boolean {
    if (ws.readyState !== 1) {
      wsClients.delete(ws);
      return false;
    }
    if (ws.getBufferedAmount() > MAX_BUFFERED_BYTES) {
      // 0.55：硬阈值拒发也是一次「背压丢了这一帧」——记进账再关，否则断连日志里
      // 只有 `1013 slow_consumer`，看不出究竟堆了多少、丢在第几帧。
      connStats(ws).backpressure_drops += 1;
      closeWsBy(ws, 1013, 'slow_consumer', 'server_backpressure');
      wsClients.delete(ws);
      return false;
    }
    try {
      ws.send(text);
      const stats = connStats(ws);
      stats.frames_sent += 1;
      // 按 UTF-8 字节计（帧里是中文时 `text.length` 会小于线上字节数，
      // 而排障要对的是"发了多少流量"）。
      stats.bytes_sent += byteLength ?? Buffer.byteLength(text, 'utf8');
      return true;
    } catch {
      wsClients.delete(ws);
      return false;
    }
  }

  function sendFrame(ws: Ws, frame: ServerFrame): boolean {
    const ok = sendFrameText(ws, JSON.stringify(frame));
    if (ok && frame.kind === 'event') connStats(ws).last_seq_sent = frame.seq;
    return ok;
  }

  /** 回放窗口预算与发送复用同一字符串，避免为算大小再序列化一次。 */
  function serializeEventFrame(item: SeqEvent): string {
    return JSON.stringify(eventFrame(item));
  }

  /**
   * **唯一的出站事件序列化点**（实时广播 / WS 回放 / SSE 回放共用）。
   *
   * 补齐只作用在出站副本上：环形缓冲里的原始事件一个字都不改（回放与落盘字节
   * 一致）。返回补齐后的事件与它的线上字符串——过滤判定用前者、发送用后者，
   * 两边不可能对同一个 run 得到不同的归属。
   */
  function outboundEventFrame(
    item: SeqEvent,
    replaySessions?: ReadonlyMap<string, string>,
  ): { event: RunEvent; encoded: string } {
    const event = withSessionAttribution(item.event, replaySessions);
    return { event, encoded: serializeEventFrame({ ...item, event }) };
  }

  function sendResult(ws: Ws, id: string, ok: boolean, result?: unknown, error?: ProtocolError) {
    sendFrame(ws, ok ? resultFrame({ nodeId, id, result }) : errorFrame({ nodeId, id, error }));
  }

  /**
   * 0.49 C5：读取端不按 tenant_id 过滤（单公司）。legacy id 的旧事件原样可见；
   * `all_tenants` 仍被接受，但不再参与可见性判断。
   *
   * `replaySessions` 是回放期按 seq 顺序扫描出的局部归属；缺省只用全局 LRU。
   * 无论哪种情况都走 `resolveEventSession`（与出站补齐同源），所以「可见」等价于
   * 「出站帧一定带 `session_id`」。
   */
  function wsAccepts(
    ws: Ws,
    event: RunEvent,
    replaySessions?: ReadonlyMap<string, string>,
  ): boolean {
    return acceptsEvent(
      event,
      {
        runId: ws.data.runId,
        sessionId: ws.data.sessionId,
        types: ws.data.types,
        inboxAgentId: ws.data.inboxAgentId,
      },
      (target) => resolveEventSession(target, replaySessions),
      { allowGlobal: ws.data.allowGlobal === true },
    );
  }

  /**
   * 发送一条事件；`encoded` 来自回放窗口时直接复用（不再序列化）。
   * 背压拒收与「缺口不再上 wire」的行为与实时广播一致。
   *
   * 缺省 `encoded` 也会经过唯一出站序列化点（补齐后编码），不会漏掉会话归属。
   */
  function sendEventToWs(
    ws: Ws,
    item: SeqEvent,
    replaySessions?: ReadonlyMap<string, string>,
    encoded?: string,
  ): void {
    // 时间线 epoch 的连接只收 `timeline_seq` 帧：环形缓冲的另一套编号一律不发给它
    // （ADR-105 §9 R7：一个 epoch 里只允许存在一套 seq）。
    if (ws.data.timelineEpoch === true) return;
    if (!wsAccepts(ws, item.event, replaySessions)) return;
    const inflight = ws.getBufferedAmount();
    if (!ws.data.backpressure.admit(item.seq, inflight)) {
      // 0.55：这一帧进了丢弃记账。0.54 的过渡期还会补发一帧 `gap` 把区间告诉客户端，
      // 那一帧已随 `timeline_source` 一起删除；**断连那一刻**也没有帧能说清丢了多少 ——
      // 所以本连接自己留一份数（`backpressure_drops`），进断连日志。
      connStats(ws).backpressure_drops += 1;
      return;
    }
    // 背压恢复：**只复位丢弃状态机**（`takeGap` 是复位点，不调用会让 `dropping` 永远为真）。
    // 不再往线上写缺口帧：连续性由客户端按 seq 自己判断（时间线 epoch 用 `hello.count` /
    // `holes`，老 epoch 用自己的 seq 连续性）。
    ws.data.backpressure.takeGap(inflight);
    const sent = sendFrameText(ws, encoded ?? outboundEventFrame(item, replaySessions).encoded);
    // 0.55：`encoded` 走的是**文本捷径**（不为算大小再序列化一次），所以这里要自己
    // 补一次 `last_seq_sent` —— 否则老 epoch 的连接断连日志里永远是 0（实测踩到过）。
    if (sent) connStats(ws).last_seq_sent = item.seq;
  }

  /**
   * 心跳时复位背压丢弃记账（**不发任何帧**）。
   *
   * `takeGap` 同时是丢弃状态机的复位点：不调用会让 `dropping` 永远为真、
   * 后续 `admit` 一直按「还在丢弃」处理。0.55 起它**只**做这件事：
   * 过渡期的 `gap` 帧已删除，缺口由客户端自己判断。
   */
  function drainWsGap(ws: Ws): void {
    ws.data.backpressure.takeGap(ws.getBufferedAmount());
  }

  function broadcastEvent(item: SeqEvent): void {
    // 出站副本补会话归属（缓冲里的原始事件不变）：订阅侧按 session_id 过滤时，
    // 流式增量 / 工具事件本来没有该字段，补齐后订阅者才能把它们挂回会话。
    // 走 `outboundEventFrame`（唯一出站序列化点），与回放帧同一份补齐。
    const outbound = outboundEventFrame(item);
    const attributed: SeqEvent = { ...item, event: outbound.event };
    for (const ws of [...wsClients]) {
      sendEventToWs(ws, attributed, undefined, outbound.encoded);
    }
    const sseFrame = `data: ${outbound.encoded}\n\n`;
    for (const [ctrl, state] of [...sseClients]) {
      // 回放期间由 pull 驱动，避免新事件插到历史事件前面。
      if (state.replay) continue;
      // 0.49 C5：SSE 读取端不做 tenant 过滤；`accepts` 只保留 run_id / types。
      if (state.accepts && !state.accepts(item.event)) continue;
      sendGatedSse(ctrl, state, item.seq, sseFrame);
    }
  }

  interface ReplayFrame {
    item: SeqEvent;
    encoded: string;
  }

  /**
   * 有界回放窗口：**结构优先 + 动态预算**（见 `replay-budget.ts`）。
   *
   * 输入必须是**过滤后**的事件（session_id / run_id / types 先过滤），这样
   * 窄订阅不会因为无关事件占满预算而拿不到自己的尾部。`encode` 的结果既用于
   * 计算字节数也用于发送。
   *
   * 与旧实现的差别只在**预算来源**：固定 1 MiB / 2000 条 → 由「最新一个
   * `run.started`（或 `user.message`）起的地板字节数 × 安全系数」动态推导
   * （clamp 到 1–4 MiB）。保留区仍是源的**连续后缀**、仍按 seq 升序、无重复。
   *
   * 0.54 B1：这里不再返回「被跳过的最后一条 seq」——跳过的区间不再编码成 `gap` 帧
   * （ADR-105 §9 R4），客户端按 `hello.start_seq` / `count` 与自己的游标对账。
   *
   * `encode` 惰性：`bytesAt` 只在真正需要算预算时才序列化一条事件 —— 找锚点只看
   * 类型，不会为了算窗口把整圈缓冲（可能数十 MB）编码一遍。
   */
  function tailReplayWindow(
    items: readonly SeqEvent[],
    encode: (item: SeqEvent) => string,
  ): { frames: ReplayFrame[]; budget: ReplayBudgetSelection } {
    const count = items.length;
    const encoded: (string | undefined)[] = new Array(count);
    const sizes: number[] = new Array(count).fill(-1);
    const sizeAt = (index: number): number => {
      const cached = sizes[index];
      if (cached !== undefined && cached >= 0) return cached;
      const item = items[index];
      if (item === undefined) return 0;
      const text = encode(item);
      encoded[index] = text;
      const bytes = Buffer.byteLength(text, 'utf8');
      sizes[index] = bytes;
      return bytes;
    };
    const budget = selectReplayBudgetWindow(
      {
        count,
        typeAt: (index) => items[index]?.event.type ?? '',
        bytesAt: sizeAt,
      },
      REPLAY_BUDGET_TUNING,
    );
    if (budget.startIndex < 0) return { frames: [], budget };
    const frames: ReplayFrame[] = [];
    for (let i = budget.startIndex; i < count; i += 1) {
      const item = items[i];
      if (item === undefined) continue;
      frames.push({ item, encoded: encoded[i] ?? encode(item) });
    }
    consoleNoteReplayBudget(budget);
    // 0.55：这里曾经还要算出「预算跳过的最后一条」（`skippedTo`）来组缺口帧。
    // `gap` 帧删除之后它没有任何读者（客户端按 seq 连续性自己发现），所以一起删了。
    return { frames, budget };
  }

  interface ReplayPlan {
    frames: ReplayFrame[];
    /** 本次 epoch 实际会发送的第一条 seq */
    fromSeq: number;
    replaySessions: Map<string, string>;
    /**
     * 本次预算分配的诊断（结构地板 / 动态预算 / 最大的那条事件）。
     *
     * 目前只落在计划对象上供内部排查：往 wire 上暴露需要协议字段（客户端在
     * `live-item-store` 那单里一起改），不在这一轮的范围内。
     */
    budget: ReplayBudgetSelection;
  }

  /**
   * 空窗口时的 `from_seq`：有 `until` = 「本页已覆盖到上界」（本段没有可发的事件），
   * 否则按旧语义「已追平 = latest + 1 / 空缓冲 = 0」。
   */
  function emptyFromSeq(until: number | undefined): number {
    if (until !== undefined) return until + 1;
    return hub.latestSeq === 0 ? 0 : hub.latestSeq + 1;
  }

  function planReplay(ws: Ws): ReplayPlan {
    // 分段回放（additive `until_seq`）：把回放源裁成 `since < seq <= until`。
    // 窗口仍然有界：预算由「最新一个 run.started 起的地板」动态推导并 clamp 到
    // 1–4 MiB，所以一页 = 一段更早的历史。回填页（`until` 有值）同样走这条路径，
    // 因此每页都是「结构优先 + 尾部正文」，不会退回到固定 1 MiB 的老口径。
    // 缺省 undefined 时与小会话的旧语义逐字节等价（预算不会低于旧下限 1 MiB）。
    const until = ws.data.until;
    const all = hub.since(ws.data.since);
    const source = until === undefined ? all : all.filter((item) => item.seq <= until);
    // 归属先按 seq 顺序扫描完整回放源：窗口裁剪后仍能识别 run.started。
    const replaySessions = buildRunSessions(source);
    const filtered = source.filter((item) => wsAccepts(ws, item.event, replaySessions));
    // 0.60：全局回放被**按设计**拒掉了，但不能静默 —— 这是「客户端以为自己在裸连
    // 全量流」的唯一可观测点（新的默认是缺省拒绝，见 acceptsEvent）。
    if (
      filtered.length === 0 &&
      source.length > 0 &&
      ws.data.sessionId === undefined &&
      ws.data.types === undefined &&
      ws.data.allowGlobal !== true
    ) {
      noteGlobalReplayDenied(ws.data.since, source.length);
    }
    // 编码时顺手补会话归属：客户端拿不到归属就无法把增量挂回会话。补齐与过滤共用
    // `resolveEventSession`，与实时广播走同一个出站序列化点（`outboundEventFrame`）。
    const window = tailReplayWindow(
      filtered,
      (item) => outboundEventFrame(item, replaySessions).encoded,
    );
    return {
      frames: window.frames,
      fromSeq: window.frames[0]?.item.seq ?? emptyFromSeq(until),
      replaySessions,
      budget: window.budget,
    };
  }

  /**
   * hello → 有界回放（hello 已由调用方按 epoch 语义先发）。
   *
   * **0.55：这里不再发缺口帧。** 过渡期的那一帧（只服务 `timeline_source: 'legacy'` 的
   * 老 epoch）已经随 `timeline_source` 一起删除：
   * - 时间线 epoch 从头到尾就没发过它：连续性由 `hello.count`（覆盖到
   *   `min(end_seq, published_head)`）+ `hello.holes`（写者声明的不可读区间）表达，
   *   缺一条就是客户端自己算错 → 客户端报 `timeline.gap_reported`（ADR-105 §9 R4）；
   * - 老 epoch 的「慢消费丢帧」由客户端自己按 seq 连续性发现（它本来就这么做），
   *   服务端不必再补一个自证的区间。
   *
   * 代价（写在这里，别以后当成 bug）：老 epoch 在背压丢帧时**不再**有服务端补发的
   * `gap` 帧；`gateway.ws.closed` 的 `backpressure_drops` 仍是那一帧的替代记账。
   */
  function sendReplay(ws: Ws, plan: ReplayPlan): void {
    for (const frame of plan.frames) {
      sendEventToWs(ws, frame.item, plan.replaySessions, frame.encoded);
    }
  }

  /** 连接级 epoch：鉴权成功后发 hello，再回放。 */
  function replayTo(ws: Ws): void {
    wsClients.add(ws);
    const plan = planReplay(ws);
    if (sendFrame(ws, helloFrame(plan.fromSeq))) connStats(ws).epochs += 1;
    sendReplay(ws, plan);
  }

  /** 订阅 epoch：每次成功的 `events.subscribe` 都重新发 hello；返回该 hello 的 from_seq。 */
  function resubscribeTo(ws: Ws): number {
    const plan = planReplay(ws);
    if (sendFrame(ws, helloFrame(plan.fromSeq))) connStats(ws).epochs += 1;
    sendReplay(ws, plan);
    return plan.fromSeq;
  }

  /**
   * 时间线 epoch（0.54 B1）：`hello` 带六字段声明 → 从时间线读一页 → 发帧。
   *
   * 三条与老回放**故意不同**的地方，都是为了「一个 epoch 只有一套 seq」：
   * 1. `from_seq` / `latest_seq` 也换成时间线区间两端（老客户端永远不会走到这条路径，
   *    因为它不发 `after_timeline_seq`）；
   * 2. 帧的 `seq` 是 `timeline_seq`，直接来自时间线记录，不经环形缓冲；
   * 3. 之后本连接**不再接收**环形广播（`sendEventToWs` 里按 `timelineEpoch` 短路）。
   *    实时尾随要等写者的 `publish` 接到装配层（ADR-105 §11.1 的已知缺口），
   *    在那之前宁可只给历史页，也不把两套 seq 混进同一路帧。
   *
   * 返回本次 epoch 实际会发送的第一条 seq（供 `res` 对齐）。
   */
  async function sendTimelineEpoch(ws: Ws, segment: TimelineHelloSegment): Promise<number> {
    const sessionId = ws.data.sessionId;
    const port = opts.timelineRead;
    // 0.55 P0-2：本趟是**建 epoch**，游标还没定稿 —— 实时尾随的记录先按住（见
    // `WsData.timelineArmed`），否则页里的历史与窗口里攒着的尾随会重复、乱序。
    ws.data.timelineArmed = false;
    ws.data.timelineHold = [];
    // 只发到**有效右端** = `min(end_seq, published_head)`：未发布尾部允许永远不推送
    // （pub-i2 的崩溃窗口产物）。
    const effectiveEnd = Math.min(segment.end_seq, segment.published_head);
    // 先**取够本 epoch 这一批**再发 hello：声明必须在发帧之前就确定，而声明只允许覆盖
    // 这一趟真的会送到的区间（分页；见 `declareEpochChunk` 的长注释）。
    const window: TimelineWireEvent[] = [];
    if (sessionId !== undefined && port !== undefined && effectiveEnd >= segment.start_seq) {
      let cursor = segment.start_seq - 1;
      let bytes = 0;
      while (
        window.length < TIMELINE_EPOCH_MAX_EVENTS &&
        bytes < TIMELINE_EPOCH_MAX_BYTES &&
        cursor < effectiveEnd
      ) {
        const page = await port.readPage(sessionId, {
          afterSeq: cursor,
          untilSeq: effectiveEnd,
          limit: TIMELINE_PAGE_LIMIT,
        });
        // 0.55 P0-2：页读是 async 的，期间发布的记录被按住了。按住的量到上界就**停止
        // 翻页**：用已经取到的部分做声明（`has_more` 自然为真，客户端续拉），既不会让
        // 按住队列无界、也不会丢那几条 —— 它们的 seq 一定 > 本次声明的 `end_seq`
        // （`effectiveEnd` 在翻页之前就定下了），下一趟/尾随都会送到。
        if ((ws.data.timelineHold?.length ?? 0) >= TIMELINE_TAIL_MAX_BATCH) break;
        const ordered = selectTimelinePage(page, cursor + 1, effectiveEnd, TIMELINE_PAGE_LIMIT);
        if (ordered.length === 0) break;
        for (const record of ordered) {
          if (cursor >= effectiveEnd) break;
          cursor = record.seq;
          window.push(record);
          bytes += approximateEventBytes(record);
          if (window.length >= TIMELINE_EPOCH_MAX_EVENTS || bytes >= TIMELINE_EPOCH_MAX_BYTES) {
            break;
          }
        }
      }
    }
    const declared = declareEpochChunk(segment, {
      lastSeq: window.length > 0 ? window[window.length - 1]?.seq : undefined,
      count: window.length,
    });
    // fail-open 兜底（见 `holdTimelineTail` 的硬上界）：按住的量已经撞线 ⇒ 那边已经把
    // 游标放开并把记录发出去了。此时**绝不能再发这一趟历史页**（那会把同一条 seq 发
    // 第二遍、并让「页在前、尾随在后」反过来）：直接收手，`res` 里的 `from_seq` 由
    // 当前游标推。
    // 这里显式放宽类型：本函数开头刚把它置成 false，但 `holdTimelineTail` 可能在
    // `await` 期间把它改回 true —— 控制流分析看不到这一点。
    if ((ws.data.timelineArmed as boolean | undefined) === true) {
      return (ws.data.afterTimeline ?? 0) + 1;
    }
    if (sendFrame(ws, helloFrame(declared.start_seq, declared))) connStats(ws).epochs += 1;
    ws.data.afterTimeline = declared.start_seq - 1;
    ws.data.timelineEpochEnd = declared.end_seq;
    // 发帧：逐条推进游标；背压/连接坏就停，**不把游标推过已发范围**
    // （客户端按自己的游标续拉，服务端不装作发过）。
    let sent = 0;
    for (const record of window) {
      if (!sendFrame(ws, timelineEventFrame(record))) {
        // 0.55：提前停 ⇒ **不发**结束标记。此处「这一趟没发完」是事实；
        // 发一个结束标记等于把两件事（发完了 / 发不动了）说成一件。
        // 游标仍然就位：按住的记录照常尝试（真坏的连接反正发不出去）。
        armTimelineTail(ws);
        return declared.start_seq;
      }
      ws.data.afterTimeline = record.seq;
      sent += 1;
    }
    // 0.55：整趟发完 ⇒ 显式结束标记。这是客户端删掉「400ms 空闲猜测」的事实来源：
    // `count` 与 `hello.count` 必然相等（整趟都发了），`has_more` 告诉它还要不要续拉。
    // 位置在最后一帧之后、`res` 之前（`res` 由 `handleWsMessage` 在 applyWsSubscribe
    // 返回后发），所以线上序列是 hello → event×N → timeline-epoch-end → res。
    sendFrame(
      ws,
      timelineEpochEndFrame({
        nodeId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        end: timelineEpochEnd({ declared, segment, sent }),
      }),
    );
    // 0.55 P0-2：历史页发完才放开尾随 —— 按住的那些按 seq 升序补发，页里已发过的
    // 由游标过滤掉。线上序列因此是 hello → event×N → epoch-end → event×M(尾随) → res。
    armTimelineTail(ws);
    return declared.start_seq;
  }

  /** 时间线记录 → 线上事件帧（与 `sessions.events` 的事件体同形，走同一个出站映射）。 */
  function timelineEventFrame(record: TimelineWireEvent): ServerFrame {
    return buildEventFrame({
      nodeId,
      seq: record.seq,
      event: {
        type: record.type,
        run_id: record.run_id ?? '',
        ts: record.ts,
        data: (record.data ?? {}) as RunEvent['data'],
      },
      ...(record.run_id !== undefined ? { jobId: record.run_id } : {}),
      ts: record.ts,
    });
  }

  /**
   * 时间线 epoch 每次会话最多发多少条 / 多少字节（B1 分页修复的上界）。
   *
   * 为什么需要上界：17 万条的会话不可能在一个 epoch 里送完（浏览器 + 背压 + 内存都扛不住），
   * 但**声明必须诚实** —— 所以「这一趟发多少」要有确定的预算，声明与发送共用一个数。
   *
   * 取值依据：一页 `TIMELINE_PAGE_LIMIT = 500`，4 页够跨过常规刷新（≤ 2000 条），
   * 又不会让单个 epoch 的 `hello` 之后出现长时间静默；2 MiB 与老回放预算的下界同一量级。
   * 超出的部分由客户端续拉（`end_seq < min(wal_head, published_head)` 即「还有更多」）。
   */
  const TIMELINE_EPOCH_MAX_EVENTS = 2000;
  const TIMELINE_EPOCH_MAX_BYTES = 2 * 1024 * 1024;

  /** 一条时间线事件的粗估字节数（只用于上面的预算闸门，不做精确计费）。 */
  function approximateEventBytes(record: TimelineWireEvent): number {
    return 96 + (record.run_id?.length ?? 0) + JSON.stringify(record.data ?? null).length;
  }

  // ── 时间线实时尾随：合并窗口（0.55 P0-2）─────────────────────────
  //
  // 0.54 的尾随是「**每条记录立刻扇出**」：发布点在写者 fsync 之后逐条回调，一次回调
  // 遍历一遍连接表。活跃 run 每秒几十上百条事件时，这条路径的代价按 (记录 × 订阅者)
  // 增长，全部压在**写者的 fsync 回调**上：
  //   - `[...wsClients]` 每条记录复制一次连接表；
  //   - `timelineEventFrame` + `JSON.stringify` 每条记录**每个连接**各做一次
  //     （实测 558 字节帧 ≈ 330ns/次，6 个订阅者就是 6 倍重复劳动）；
  //   - 每条记录一次定时器/事件循环往返，fsync 与 WS 写互相拉扯。
  //
  // 0.55 只改**驱动方式**，不改协议形状：仍然是「一条事件一帧」（老客户端、能力位、
  // `timeline-epoch-end.has_more`、`hello.count` 的语义一个字不动），但把「每条记录
  // 立刻发」换成「攒一个窗口（{@link TIMELINE_TAIL_FLUSH_MS}）再一次遍历发送」：
  //   - 发布回调退化成**入队 O(1)**，扇出从 fsync 路径上挪走；
  //   - 一个窗口内**连接表只快照一次**，外层连接 / 内层记录；
  //   - 每条记录的线上文本**只序列化一次**，同会话的所有连接共用（帧内容与连接无关）；
  //   - 每个连接内部仍按 `seq` 升序逐条发帧、逐条推进排他游标 ⇒ 顺序语义不变。
  // 代价是每个事件最多晚一个窗口（25ms）到客户端，远低于「体感卡」的量级。
  //
  // **不丢事件**是这个改动唯一的硬约束，所以队列**有界**（{@link TIMELINE_TAIL_MAX_BATCH}）：
  // 攒满就**立刻冲刷**（等于退回「即时逐条发送」，只是此刻已经攒的那些一起走），
  // 并记一次 `windows_cut_short` —— 宁可多跑几遍扇出，也不许丢或乱序。

  /** 合并窗口（ms）。25ms ≈ 40Hz 的扇出频率，比「每 fsync 一次」低一到两个数量级。 */
  const TIMELINE_TAIL_FLUSH_MS = 25;
  /**
   * 一个窗口最多攒多少条记录（队列上界）。
   *
   * 为什么按条数而不按字节：精确字节数要 `JSON.stringify(data)`，而**省掉那次序列化**
   * 正是本改动的收益之一 —— 不能在写者的 fsync 回调上把它再付一遍。记录对象本来就
   * 已在内存里（发布点交出来的就是它），256 条的上界对应的额外驻留量与环形缓冲
   * （默认 50000 条）比可以忽略。
   *
   * 为什么是 256（而不是更大/更小）—— 上界同时也是**延迟闸门**，实测三档：
   * - 256：一次 2000 条的突发（一次 fsync 逐条发布）最后一帧比老实现晚 55ms；
   * - 1024：写者回调少干一部分活（fsync 段再快 15ms），但最后一帧晚到 107ms；
   * - 更小（64）：每次突发都在写者回调里当场扇出，等于回到老行为。
   * 所以 256 是「fsync 段能省下 ~18%」与「尾帧延迟 ≤ 100ms」的折中。
   */
  const TIMELINE_TAIL_MAX_BATCH = 256;
  /**
   * 「按住」的硬上界（fail-open 线，见 `holdTimelineTail`）：正常路径永远到不了 ——
   * 翻页循环在 256 就停手；只有页读卡住/抛错时按住的量才会继续长。
   */
  const TIMELINE_TAIL_HOLD_HARD_MAX = 2048;

  /** 当前窗口里攒着的记录（顺序 = 发布顺序 = `seq` 升序）。 */
  let timelineTailBatch: (TimelineWireEvent & { session_id: string })[] = [];
  /** 本轮窗口的定时器（`undefined` = 没排）。`unref`：定时器不许拖住进程退出。 */
  let timelineTailTimer: ReturnType<typeof setTimeout> | undefined;

  /** 尾随扇出的账（排障用；断连日志里的 `backpressure_drops` 仍是按连接的账）。 */
  const timelineTailStats = {
    windows: 0,
    records: 0,
    max_batch: 0,
    /** 攒满被提前冲刷的窗口数（= 退回即时发送的次数；队列从不越界，也从不丢）。 */
    windows_cut_short: 0,
    /** 窗口里没有任何可发的时间线连接（整批跳过；记录本身已在盘上，客户端按游标拉）。 */
    windows_without_targets: 0,
    /** 每个连接上因背压/连接坏而停下的帧数（与 `WsConnStats.backpressure_drops` 同一现象）。 */
    send_failures: 0,
    /** 建 epoch 期间按住的量撞上硬上界（fail-open 放开尾随）的次数 —— 正常路径为 0。 */
    hold_overflows: 0,
  };
  let timelineTailOverflowLoggedAt = 0;
  let timelineTailHoldOverflowLoggedAt = 0;

  /**
   * 一条记录 → 线上文本。**每条记录只做一次**，与订阅者数无关（老实现是每个连接一次）。
   * 字节数顺手算好：`frames_sent` / `bytes_sent` 的记账要用，重复 `Buffer.byteLength`
   * 也要钱。
   */
  function encodeTimelineTail(record: TimelineWireEvent): { text: string; bytes: number } {
    const text = JSON.stringify(timelineEventFrame(record));
    return { text, bytes: Buffer.byteLength(text, 'utf8') };
  }

  /**
   * 一条记录发给**一个**连接：游标过滤 + 发帧 + 推进游标。返回是否发出。
   *
   * `encoded` 由调用方给（同一批里多个连接共用同一份文本），缺省自己序列化。
   */
  function sendTimelineTailRecord(
    ws: Ws,
    record: TimelineWireEvent,
    encoded?: { text: string; bytes: number },
  ): boolean {
    if (record.seq <= (ws.data.afterTimeline ?? 0)) return false;
    const payload = encoded ?? encodeTimelineTail(record);
    // 与 `sendEventToWs` 同一条文本捷径：不为算字节再序列化一次，`last_seq_sent`
    // 由这里自己补（`sendFrame` 才会替我们写）。
    if (!sendFrameText(ws, payload.text, payload.bytes)) {
      timelineTailStats.send_failures += 1;
      return false;
    }
    connStats(ws).last_seq_sent = record.seq;
    ws.data.afterTimeline = record.seq;
    return true;
  }

  /**
   * 建 epoch 期间的按住。**两道上界**，都是「绝不丢、绝不无界」的落点：
   *
   * 1. {@link TIMELINE_TAIL_MAX_BATCH}：`sendTimelineEpoch` 的翻页循环在每次 `await`
   *    之后检查它，到了就停止翻页（这一趟历史页短一点，`has_more` 让客户端续拉）；
   * 2. {@link TIMELINE_TAIL_HOLD_HARD_MAX}：页读卡住 / 抛错时按住的量还能继续长
   *    （只有写者在发布才会长 —— 而写者要的是同一块盘），到这条硬线就**放开尾随**
   *    （fail-open：先把按住的按序发出去，宁可让这个 epoch 的声明缺一段，也不留一个
   *    永不 arm 的连接在那里无限攒）。
   */
  function holdTimelineTail(ws: Ws, record: TimelineWireEvent & { session_id: string }): void {
    const hold = ws.data.timelineHold ?? [];
    if (hold.length >= TIMELINE_TAIL_HOLD_HARD_MAX) {
      const now = Date.now();
      if (now - timelineTailHoldOverflowLoggedAt >= 1_000) {
        timelineTailHoldOverflowLoggedAt = now;
        logEvent('warn', 'gateway.timeline_tail.hold_overflow', {
          session_id: record.session_id,
          seq: record.seq,
          held: hold.length,
        });
      }
      timelineTailStats.hold_overflows += 1;
      hold.push(record);
      ws.data.timelineHold = hold;
      armTimelineTail(ws);
      return;
    }
    hold.push(record);
    ws.data.timelineHold = hold;
  }

  /**
   * 游标就位：把建 epoch 期间按住的记录**按序**发出去，然后放开实时尾随。
   *
   * 顺序是硬约束：调用点必须在历史页各帧发完之后（页在前、尾随在后）。页里已经发过的
   * 那些在这里被 `sendTimelineTailRecord` 的游标判断过滤掉 —— 这就是「中途接入不重复、
   * 不丢、不乱序」的落点。
   */
  function armTimelineTail(ws: Ws): void {
    const hold = ws.data.timelineHold ?? [];
    ws.data.timelineHold = undefined;
    ws.data.timelineArmed = true;
    for (const record of hold) sendTimelineTailRecord(ws, record);
  }

  /**
   * 把一个窗口的记录扇给所有订阅者：**外层连接、内层记录**。
   *
   * 四条过滤/约束，每条都对应一个已实测的口径（与 0.54 逐条版逐字相同，只是挪到了
   * 批里）：
   * 1. `timelineEpoch !== true` ⇒ 不要（老 epoch 的连接在收环形广播，两套 seq 不许混）；
   * 2. `session_id` 不匹配 ⇒ 不要（发布点是**进程/租户级**扇出，不是按会话的）——
   *    这里先按 `session_id` 把连接分组，顺带让「没有订阅者的会话」整段跳过；
   * 3. `seq <= afterTimeline` ⇒ 不要（排他游标：历史页已经发过的绝不重发，端口也不做
   *    游标过滤 —— 那是连接自己的账）；
   * 4. 背压拒收 ⇒ 停在这一条、**不推进游标**（与历史页同一处理：宁可丢这一帧让客户端
   *    按 `count` 发现并报 `timeline.gap_reported`，也不能把游标推过去装作发过）。
   *
   * 正在建 epoch（`timelineArmed !== true`，游标还没定稿）的连接只按游标判一遍就拿去
   * **按住**，不发：现在发就是「历史页 + 尾随」的重复与乱序（见 `WsData.timelineArmed`）。
   *
   * **尾随帧不改本 epoch 的 `start_seq` / `end_seq` / `count` 声明**：那三个数是历史页
   * 那一段的账，区间外的帧客户端不计入期望（`pub-i2` 实测口径）。
   */
  function fanoutTimelineTailBatch(
    batch: readonly (TimelineWireEvent & { session_id: string })[],
  ): void {
    // 连接表一个窗口只快照一次（老实现：每条记录快照一次）。
    const bySession = new Map<string, Ws[]>();
    for (const ws of [...wsClients]) {
      if (ws.data.timelineEpoch !== true) continue;
      const sessionId = ws.data.sessionId;
      if (sessionId === undefined) continue;
      const list = bySession.get(sessionId);
      if (list === undefined) bySession.set(sessionId, [ws]);
      else list.push(ws);
    }
    if (bySession.size === 0) {
      timelineTailStats.windows_without_targets += 1;
      return;
    }
    for (const record of batch) {
      const targets = bySession.get(record.session_id);
      if (targets === undefined) continue;
      // 惰性序列化：这一条一个订阅者都不需要（全被游标挡住了）就一次都不序列化。
      let encoded: { text: string; bytes: number } | undefined;
      for (const ws of targets) {
        // 快照是窗口开头的：本窗口内被关掉/踢掉的连接不再重试（老实现每条记录重新
        // 快照一次，这里是同一口径的等价物）。
        if (!wsClients.has(ws)) continue;
        if (record.seq <= (ws.data.afterTimeline ?? 0)) continue;
        if (ws.data.timelineArmed !== true) {
          // 正在建 epoch：按住，等历史页发完再按序补发（见 `WsData.timelineArmed`）。
          holdTimelineTail(ws, record);
          continue;
        }
        encoded ??= encodeTimelineTail(record);
        sendTimelineTailRecord(ws, record, encoded);
      }
    }
  }

  /**
   * 冲刷当前窗口（幂等、同步、不可重入）。`reason` 只用于记账/日志，不影响发送。
   *
   * 三处调用点：定时器到期（`window`）、队列攒满（`cut_short`，同时也是「退回即时
   * 逐条发送」的落点）、`stop()`（`stop`，把手里最后的记录发出去）。
   */
  function flushTimelineTail(reason: 'window' | 'cut_short' | 'stop'): void {
    if (timelineTailTimer !== undefined) {
      clearTimeout(timelineTailTimer);
      timelineTailTimer = undefined;
    }
    if (timelineTailBatch.length === 0) return;
    const batch = timelineTailBatch;
    timelineTailBatch = [];
    timelineTailStats.windows += 1;
    timelineTailStats.records += batch.length;
    if (batch.length > timelineTailStats.max_batch) timelineTailStats.max_batch = batch.length;
    if (reason === 'cut_short') {
      timelineTailStats.windows_cut_short += 1;
      // 溢出是「窗口被撑满」的运维信号，不是丢事件（这一批照样全发）——
      // 每秒最多记一行，避免自己变成日志风暴。
      const now = Date.now();
      if (now - timelineTailOverflowLoggedAt >= 1_000) {
        timelineTailOverflowLoggedAt = now;
        logEvent('warn', 'gateway.timeline_tail.cut_short', {
          batch: batch.length,
          ...timelineTailStats,
        });
      }
    }
    try {
      fanoutTimelineTailBatch(batch);
    } catch (error) {
      // 扇出路径上的意外不许冒泡回发布点（那里连着写者的 fsync）——记录已持久，
      // 客户端按游标续拉即可。
      logEvent('error', 'gateway.timeline_tail.flush', {
        batch: batch.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 排一次窗口；已有定时器就不重复排（同窗口内的记录共用一次扇出）。 */
  function scheduleTimelineTailFlush(): void {
    if (timelineTailTimer !== undefined) return;
    const timer = setTimeout(() => {
      timelineTailTimer = undefined;
      flushTimelineTail('window');
    }, TIMELINE_TAIL_FLUSH_MS);
    // 尾随窗口不许成为「进程为什么退不掉」的原因。
    (timer as { unref?: () => void }).unref?.();
    timelineTailTimer = timer;
  }

  /** 发布回调的唯一落点：**入队 O(1)**（扇出已从这里挪到窗口里去）。 */
  function enqueueTimelineTail(record: TimelineWireEvent & { session_id: string }): void {
    timelineTailBatch.push(record);
    if (timelineTailBatch.length >= TIMELINE_TAIL_MAX_BATCH) {
      // 队列有界：攒满立刻冲刷（= 退回即时逐条发送，一条不丢、顺序不变）。
      flushTimelineTail('cut_short');
      return;
    }
    scheduleTimelineTailFlush();
  }

  /**
   * 订阅 hub 的脱敏 / 裁剪后事件（0.18）：agent registry → 广播。
   * 序号由 hub 分配，回放与实时读同一份副本。
   */
  const unsubscribe = hub.subscribeSequenced((item) => {
    const { event: safeEvent } = item;
    // 归属先更新再广播：同一批实时事件里 session_id 订阅者不落后。
    rememberEventSession(safeEvent);
    agentRegistry.ingest(safeEvent);
    broadcastEvent(item);
  });

  /**
   * 时间线 epoch 的实时尾随（0.54 B1 末块；0.55 改为合并窗口）：与 hub 订阅同一层
   * 订阅一次，进程级扇出 → 按会话分组 → 逐个连接按自己的排他游标过滤。
   *
   * 发布回调只做**入队**（O(1)）：真正的扇出在 {@link flushTimelineTail} 的窗口里，
   * 于是写者的 fsync 路径不再被连接表 / 序列化拖住（见上面那段注释）。
   *
   * 与 hub 那条**并存**、互不影响：老 epoch 走 `broadcastEvent`（环形 seq），
   * 时间线 epoch 走这里（`timeline_seq`），一个连接只会吃到其中一路
   * （`sendEventToWs` 与尾随窗口各自短路对方）。
   */
  const unsubscribeTimelineTail = opts.timelineTail?.((record) => {
    enqueueTimelineTail(record);
  });

  // ── 运行快照（只读控制面）─────────────────────

  /** 空快照：无控制面时的 wire 形状（`active_run_id` 不出现）。 */
  function emptyRuntimeSnapshot(): Record<string, unknown> {
    return {
      scheduler: {
        as_of: Date.now(),
        queued: [],
        running: [],
        stats: { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 },
      },
    };
  }

  /**
   * 0.27：运行态只读控制面 snapshot（scheduler 是唯一 live 事实源）。
   * 形状与原 engine 版一致；`active_run_id` = 首个 running run。
   */
  function runtimeSnapshot(): Record<string, unknown> {
    const control = opts.runControl;
    if (control === undefined) return emptyRuntimeSnapshot();
    let snapshot: RunControlSnapshotLike;
    try {
      snapshot = control.snapshot();
    } catch {
      return emptyRuntimeSnapshot();
    }
    const queued = snapshot.queued.map((run) => ({
      run_id: run.run_id,
      session_id: run.session_id,
      agent_id: run.agent_id,
      status: run.status,
      ...(run.queue_position !== undefined ? { queue_position: run.queue_position } : {}),
      ...(run.wait_reason !== undefined ? { wait_reason: run.wait_reason } : {}),
      ...(run.queued_at !== undefined ? { queued_at: run.queued_at } : {}),
    }));
    const running = snapshot.running.map((run) => ({
      run_id: run.run_id,
      session_id: run.session_id,
      agent_id: run.agent_id,
      status: run.status,
      ...(run.started_at !== undefined ? { started_at: run.started_at } : {}),
    }));
    const stats = snapshot.stats ?? {
      queued: queued.length,
      running: running.length,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const active = snapshot.running[0];
    return {
      ...(active !== undefined ? { active_run_id: active.run_id } : {}),
      scheduler: { as_of: snapshot.as_of, queued, running, stats },
    };
  }

  /** live run（queued + running）；无控制面 = 空。 */
  function liveRuns(): LiveRunSnapshotLike[] {
    const control = opts.runControl;
    if (control === undefined) return [];
    try {
      const snapshot = control.snapshot();
      return [...snapshot.queued, ...snapshot.running];
    } catch {
      return [];
    }
  }

  // ── 0.5 RPC 方法表（E10/E11；A-3 §10.1 v1.1） ──
  // 方法按域拆到 `gateway/methods/`；这里只负责组装，保持原方法顺序。

  /** 方法表在组装完成后才有值；capabilities.list 在调用时读取。 */
  let methodTable: RpcMethodTable;

  /**
   * 0.43：capabilities / manifest 看到的表 = 静态 + 当前动态 plugin 方法。
   * 静态重名时静态胜出（动态注册表本身不会产生静态名冲突）。
   */
  const currentMethodTable = (): RpcMethodTable => {
    const dynamic = opts.pluginHostManager?.rpc.list() ?? [];
    if (dynamic.length === 0) return methodTable;
    return {
      methods: [
        ...methodTable.methods,
        ...dynamic.filter((method) => !methodTable.byName.has(method.name)),
      ],
      byName: methodTable.byName,
    };
  };

  /**
   * additive（perf-rpc-tool）：RPC handler 计时注册表（进程内、有界）。
   *
   * 说明：**默认开启**，只存 `{method, duration_ms, ok}`（每方法最近 256 样本 / 最多
   * 256 方法），不存参数/结果/身份；读数出口 = `health.get().rpc_timing`。这是纯
   * 加法观测面，不改变任何 RPC 的方法表、参数或返回语义。
   */
  const rpcTiming = createRpcTimingRegistry();

  const configMethodsDeps = {
    defaultTenantId,
    version: opts.version,
    config: opts.config,
    // additive（perf-rpc-tool）：health.get 里回读 RPC handler 计时（服务端视角）。
    rpcTiming: () => rpcTiming.snapshot(),
    // A0（additive、只读）：timeline 范围读的进程内计数；缺省不注入 ⇒ 旧行为不变。
    timelineRangeRead: () => ({ ...timelineRangeReadCounters() }),
    // capability-approval M2：B 档写路径端口（缺省不注入 ⇒ 越键表写 not_supported）。
    ...(opts.capabilityApproval !== undefined
      ? { capabilityApproval: opts.capabilityApproval }
      : {}),
    runtimeSnapshot,
    methodTable: currentMethodTable,
    toolDescriptions,
    plugins,
    pluginCatalog: opts.pluginCatalog ?? (() => []),
    ...(opts.pluginHostManager !== undefined
      ? {
          pluginsContributions: () => opts.pluginHostManager?.contributionsFor() ?? {},
          pluginsMetadata: () => pluginMetadata(),
          pluginSettingSpec: (plugin: string) => opts.pluginHostManager?.settingSpecFor?.(plugin),
        }
      : {}),
    ...(opts.pluginsConfigSet !== undefined
      ? {
          pluginsConfigSet: async (
            plugin: string,
            key: string,
            value: string | number | boolean,
          ) => {
            const write = opts.pluginsConfigSet as (
              plugin: string,
              key: string,
              value: string | number | boolean,
            ) => Promise<void>;
            await write(plugin, key, value);
            broadcastPluginChanged();
          },
        }
      : {}),
    ...(opts.pluginsReload !== undefined
      ? {
          pluginsReload: async () => {
            const reload = opts.pluginsReload as () => Promise<PluginReloadResult>;
            const result = await reload();
            broadcastPluginChanged();
            return result;
          },
        }
      : {}),
    pluginHost,
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    clientCount: () => sseClients.size + wsClients.size,
    latestSeq: () => hub.latestSeq,
    protocolInfo,
    nodeInfo,
    startedAt,
    ...(opts.engineStatus !== undefined ? { engineStatus: opts.engineStatus } : {}),
  };
  // WS authz P0：canonical 谓词（设计稿 §2）。enabled 绑定 auth.enabled＋localOnly 豁免。
  const sessionAuthz: SessionAuthz = createSessionAuthz({
    enabled: opts.sessionAuthz?.enabled === true && opts.localOnly !== true,
    adminPrivateVisibility: opts.sessionAuthz?.adminPrivateVisibility,
    agent: opts.agent,
  });
  // run→session 解析（LRU＋durable store）；不可解析 ⇒ undefined ⇒ 订阅 fail-closed not_found。
  async function resolveRunSession(runId: string): Promise<string | undefined> {
    const known = runSessions.get(runId);
    if (known !== undefined) return known;
    const store = opts.durable?.store;
    if (store !== undefined) {
      try {
        const rec = await store.load(runId);
        if (rec?.session_id) return rec.session_id;
      } catch {
        // benign: 读失败按不可解析 fail-closed（不得回落全量，设计稿 §4④）。
      }
    }
    return undefined;
  }

  const observabilityMethodsDeps = {
    redactor,
    trace: opts.trace,
    sessionAuthz,
    resolveRunSession,
    // 0.54 C：`events.list` 的读源是时间线（`seq` = `timeline_seq`）。端口缺省 ⇒
    // `events.list` 返回 `not_supported`，**不**回落到旧 trace（那会让 seq 语义悄悄变回
    // per-run，正是本单要消灭的东西）。
    ...(opts.timelineRunEvents !== undefined ? { timelineRunEvents: opts.timelineRunEvents } : {}),
    metricsControl: opts.metricsControl,
    metrics: opts.metrics,
  };

  // M4 P1：engine.status 装配（auth.enabled 绑定已在装配缝完成；未注入 ⇒ 不装配 ⇒ 零暴露）。
  // 审计双 sink：JSONL 落盘（opts.engineAuditFile）＋总线 best-effort（publishDiagnostic 同口径）。
  const engineAudit =
    opts.engineWebControl !== undefined
      ? createEngineAudit({
          file: opts.engineAuditFile,
          publish: (record) => publishDiagnostic('engine.control.audit', 'engine', { ...record }),
        })
      : undefined;
  const engineMethods =
    opts.engineWebControl !== undefined && engineAudit !== undefined
      ? createEngineMethods({
          enabled: opts.engineWebControl.enabled,
          version: opts.version,
          methodTable: currentMethodTable,
          limiter: new MethodRateLimiter(),
          ratePerMinute: opts.engineWebControl.statusRatePerMinute ?? 30,
          audit: engineAudit,
        })
      : [];

  // capability-approval M5：ask 上级 agent 应答审计（与 engine-audit 同一 sink 机制：
  // JSONL 0600 落盘＋总线 best-effort）。缺省装配（未注入）⇒ 不建 sink ⇒ agent
  // 应答路径不可用（fail-closed 仅人类）。
  const askAgentAudit =
    opts.askAgentAnswer !== undefined
      ? createEngineAudit({
          file: opts.askAgentAnswer.auditFile,
          publish: (record) =>
            publishDiagnostic('ask.agent_answer.audit', 'interactions', { ...record }),
        })
      : undefined;

  const rpcMethods: RpcMethodDefinition[] = [
    // 顺序与拆分前一致：health → capabilities → config → sessions → runs →
    // events.list → events.subscribe → tools/plugins → metrics → mcp → trace →
    // tenants → interactions → evals → feishu → gateway。
    ...createConfigMethods(configMethodsDeps),
    // M4 P1：engine.status（只读；auth.enabled=false 时 engineMethods 为空数组，零暴露）。
    ...engineMethods,
    ...createSessionMethods({
      sessionAuthz,
      sessionFor: () => session,
      sessionData: opts.sessionData,
      runStoreFor: () => opts.durable?.store,
      compactRuntime: () => runtime,
      // 会话级用量（additive）：缺省不带该字段，旧装配行为不变。
      // F2：live 优先（注册表读数，与界面环 agents.tree.context_used 同源）、落盘兜底。
      // live 读数只是注册表一次 Map.get（不读盘），在尾水位缓存之外现查；缺省落盘端口时
      // 整个 live 优先不启用（旧装配行为一字不改）。
      ...(opts.contextUsage !== undefined
        ? {
            contextUsage: opts.contextUsage,
            liveContextUsage: (sessionId: string) => agentRegistry.contextUsage(sessionId),
          }
        : {}),
      // 请求组成快照（additive q-context-composition）：缺省 = 方法 not_supported。
      ...(opts.composition !== undefined ? { composition: opts.composition } : {}),
      // 「模型这一轮看到的系统消息」（additive）：缺省不带该字段，旧装配行为不变。
      ...(opts.systemContext !== undefined ? { systemContext: opts.systemContext } : {}),
      // 每张图的投递状态（additive 0.56）：缺省不带该字段，旧装配行为不变。
      ...(opts.imageDelivery !== undefined ? { imageDelivery: opts.imageDelivery } : {}),
      // 会话事件日志读取面（additive 0.53）：缺省 = `sessions.events` 返回 not_supported、
      // `sessions.get` 不带 `event_cursor`，旧装配行为一字不变。
      ...(opts.sessionEvents !== undefined ? { sessionEvents: opts.sessionEvents } : {}),
      // 0.54 A：timeline 四字段（additive）。缺省 ⇒ 四个一起缺省，旧装配行为一字不变。
      ...(opts.timelineHeads !== undefined ? { timelineHeads: opts.timelineHeads } : {}),
      // 0.54 B1：`sessions.events` 的读源（时间线；0.54 C 起是**唯一**读源，没有回退开关）。
      ...(opts.timelineRead !== undefined ? { timelineRead: opts.timelineRead } : {}),
      // CREATE-0.39：sessions.create|restart|activate 与 agents.* 共用同一注入面。
      ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    }),
    ...createRunMethods({
      defaultTenantId,
      // 闸1 C1：runs.list per-item / runs.get 同接 canonical 谓词。
      sessionAuthz,
      runControl: () => opts.runControl,
      requireRunControl: () => requireRunControl(),
      durable: () => opts.durable,
      reserveResume,
      releaseResume,
    }),
    ...createEventsMethods(observabilityMethodsDeps),
    {
      name: 'events.subscribe',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: {
          since: { type: 'integer', minimum: 0 },
          since_ts: { type: 'integer', minimum: 0 },
          run_id: { type: 'string' },
          // S1：按会话收敛（run_id 映射 + 事件自带 session_id）。
          session_id: { type: 'string' },
          // 条目以 `*` 结尾 = 前缀匹配；空数组等价于未提供。
          types: { type: 'array', items: { type: 'string' } },
          // 0.60：进程级全局流（不传 session_id、也不传 run_id / types）的显式 opt-in。
          // 缺省拒绝：漏传 session_id 的订阅不能再拿到所有会话的事件。
          allow_global: { type: 'boolean' },
          // 分段回放（additive）：只回放 `seq <= until_seq` 的区间，用于把有界窗口
          // 之外的更早历史分页拉回。缺省 = 原语义（从 since 到最新，仍有界）。
          until_seq: { type: 'integer', minimum: 0 },
          // 0.54 B1（ADR-105 §6）：**时间线订阅**的单游标。给了它就按会话内
          // `timeline_seq` 读（`hello` 带 `start_seq` / `end_seq` / `count` /
          // `timeline_head` / `wal_head` / `holes`），并要求同时给 `session_id`。
          // 与 `since` 互斥：两套编号不许混在一个游标里（ADR-105 §9 R7）。
          after_timeline_seq: { type: 'integer', minimum: 0 },
        },
      },
      result_schema: {
        type: 'object',
        required: ['subscribed', 'from_seq', 'latest_seq', 'mode'],
        properties: {
          subscribed: { type: 'boolean' },
          from_seq: { type: 'integer' },
          latest_seq: { type: 'integer' },
          mode: { type: 'string', enum: ['ws', 'stream'] },
          stream_url: { type: 'string' },
          // 0.54 B1：时间线段（additive）。0.55 起它的**存在**就是「这是时间线 epoch」的
          // 判据（`timeline_source` 字段已删除，见 `frames.ts#helloFrame` 的注释）。
          timeline: { type: 'object' },
        },
      },
      handler: async (params, ctx) => {
        const afterTimelineSeq = optionalSeq(params.after_timeline_seq);
        const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
        // P0：写订阅前 per-session 授权（设计稿 §2；WS 与 SSE stream_url 同源）。
        if (sessionAuthz.enabled) {
          const runIdParam = typeof params.run_id === 'string' ? params.run_id : undefined;
          if (params.allow_global === true && !sessionAuthz.canUseGlobal(ctx.principal)) {
            // brief「not_authorized」＝冻结码 forbidden（已鉴权无权限；不新增码，q-error-e1）。
            throw new RpcError('forbidden', 'allow_global requires an admin principal');
          }
          if (sessionId !== undefined) {
            await sessionAuthz.canReadSession(ctx.principal, sessionId);
          } else if (runIdParam !== undefined) {
            const runSession = await resolveRunSession(runIdParam);
            if (runSession === undefined) {
              throw new RpcError('not_found', 'Session not found', {
                resource: 'run',
                id: runIdParam,
              });
            }
            await sessionAuthz.canReadSession(ctx.principal, runSession);
          } else if (
            Array.isArray(params.types) &&
            params.types.length > 0 &&
            !sessionAuthz.canUseGlobal(ctx.principal)
          ) {
            throw new RpcError('forbidden', 'types-only subscription requires an admin principal');
          }
        }
        const mode = ctx.connection === 'ws' ? 'ws' : 'stream';
        // 0.60：SSE 的 stream_url 必须把**本次订阅的过滤条件**原样带上。
        // 旧实现只回 since —— HTTP 客户端照着它连 /v1/events，会拿到一条没有
        // session_id 的全量流（就是「串会话」最省事的那条路）。
        const streamUrl = (since: number): string => {
          const parts = [`since=${String(since)}`];
          const sid = typeof params.session_id === 'string' ? params.session_id : undefined;
          if (sid !== undefined && sid.length > 0)
            parts.push(`session_id=${encodeURIComponent(sid)}`);
          const rid = typeof params.run_id === 'string' ? params.run_id : undefined;
          if (rid !== undefined && rid.length > 0) parts.push(`run_id=${encodeURIComponent(rid)}`);
          const types = Array.isArray(params.types)
            ? params.types.filter((item): item is string => typeof item === 'string')
            : [];
          if (types.length > 0) parts.push(`types=${encodeURIComponent(types.join(','))}`);
          if (params.allow_global === true) parts.push('allow_global=1');
          return `/v1/events?${parts.join('&')}`;
        };
        const legacyResult = (since: number) => ({
          subscribed: true,
          from_seq: since + 1,
          latest_seq: hub.latestSeq,
          mode,
          ...(ctx.connection === 'http' ? { stream_url: streamUrl(since) } : {}),
        });
        // WS 路径由 applyWsSubscribe 用本次 epoch 实际的 hello 覆盖后再发 res
        // （窗口需要连接过滤，handler 里拿不到）；HTTP 路径没有 hello，返回下一期望序号。
        if (afterTimelineSeq === undefined) {
          return legacyResult(typeof params.since === 'number' ? params.since : 0);
        }
        // 0.55：旧格式会话（`events.ndjson` only）在这里**升级成协议错误码**，不降级成空段。
        // `lookup` 是 core 的读口，它会抛 `legacy_session_unsupported`；原样变成
        // `RpcError('legacy_session_unsupported')`，用户看到的是「去用 0.54 导出」。
        const headsForSession = async (): Promise<TimelineHeadsLike | undefined> => {
          if (opts.timelineHeads === undefined || sessionId === undefined) return undefined;
          try {
            return await opts.timelineHeads.lookup(sessionId);
          } catch (error) {
            if (isLegacySessionUnsupported(error)) {
              throw new RpcError(
                'legacy_session_unsupported',
                legacySessionUnsupportedMessage(error),
              );
            }
            throw error;
          }
        };
        const decision = decideTimelineSubscribe({
          afterTimelineSeq,
          sinceGiven:
            typeof params.since === 'number' ||
            typeof params.since_ts === 'number' ||
            typeof params.until_seq === 'number' ||
            typeof params.run_id === 'string' ||
            (Array.isArray(params.types) && params.types.length > 0),
          sessionId,
          headsInjected: opts.timelineHeads !== undefined,
          heads: await headsForSession(),
          readPortInjected: opts.timelineRead !== undefined,
        });
        if (decision.kind === 'legacy') {
          return legacyResult(typeof params.since === 'number' ? params.since : 0);
        }
        if (decision.kind === 'reject') {
          // 真 throw（main 已把这两个码补进根 `src/rpc/types.ts`，与 serve 的
          // `RpcErrorCode` 逐字同步）：WS 与 HTTP 拿到的是**同一个码**，
          // 不再有「WS 走错误帧、HTTP 走 result.reject」的两套形状。
          throw new RpcError(decision.code, decision.message);
        }
        const segment = timelineHello({ afterTimelineSeq, heads: decision.heads });
        // SSE 的时间线回放还没有实现（`GET /v1/events` 是同步 start 的流，页读是 async）：
        // 明确拒绝而不是给一个「只发页、不接实时尾」的半截流（main 已裁决保留 501）。
        if (ctx.connection === 'http') {
          throw new RpcError(
            'timeline_unavailable',
            '时间线回放只支持 WS：SSE（/v1/events）的时间线读路径未实现',
          );
        }
        return {
          subscribed: true,
          from_seq: segment.start_seq,
          latest_seq: segment.end_seq,
          mode,
          // 时间线 epoch 的判据就是这个 `timeline` 段（0.55 删掉了 `timeline_source`）。
          timeline: segment,
        };
      },
    },
    ...createToolMethods(configMethodsDeps),
    ...createPluginsMethods(configMethodsDeps),
    ...createMetricsMethods(observabilityMethodsDeps),
    ...createMcpMethods({ mcp: opts.mcp }),
    ...createTraceMethods(observabilityMethodsDeps),
    ...createInteractionMethods({
      // 0.27：交互状态唯一来源是 interactions registry（执行引擎已删除）。
      respondPermission: (requestId, decision, remember, scope, actor) =>
        interactions.respondPermission(requestId, decision, remember, scope, actor),
      respondAsk: (requestId, answers, actor, context) =>
        interactions.respondAsk(requestId, answers, actor, context),
      // q-human-notify P1：notify.ack（幂等收口为已读；不回流模型）。
      ackNotify: (requestId, actor) => interactions.ackNotify(requestId, actor),
      interactions: {
        interactionRecords: interactions.interactionRecords,
        pendingPermissions: interactions.pendingPermissions,
        pendingAsks: interactions.pendingAsks,
      },
      // 0.51 dev：headless / 超时挂起的 ask 答完之后，由这里把那个 run 续跑起来
      //（应答不再只是「被动记录」）。没有 durable 的装配保持只记录答案。
      resumeSuspendedAsk,
      // 0.52：async ask 的答案不走「续跑旧 run」（那个 run 早就结束了），
      // 而是把答案作为一条新 user 消息投给该成员并起一次新 run。
      // 注意这是**只读查询**：投放已由注册表的 `pending → answered` 迁移触发
      // （见本函数上方的 `onAsyncAskAnswered` 注册点），handler 只等结果填 `delivered`。
      ...(opts.askAnswerDelivery !== undefined ? { awaitAsyncAskDelivery } : {}),
      // capability-approval M5：agent 应答资格闸端口。权威源＝agent service
      // record（opts.agent.resolve：成员 id / 当前 Binding session），**非** serve
      // agents-registry 视图、**非**交互记录事件值（S1/S2）。三者任一缺省 ⇒ 不装配
      // ⇒ agent 应答路径不可用（fail-closed 仅人类）。
      ...(opts.askAgentAnswer !== undefined &&
      askAgentAudit !== undefined &&
      opts.agent !== undefined
        ? {
            askAgentAnswer: {
              enabled: opts.askAgentAnswer.enabled,
              resolveMember: async (memberIdOrSession: string) => {
                const status = await opts.agent?.resolve(memberIdOrSession);
                return status === undefined
                  ? undefined
                  : {
                      id: status.id,
                      ...(status.role !== undefined ? { role: status.role } : {}),
                      ...(status.parent_id !== undefined ? { parent_id: status.parent_id } : {}),
                    };
              },
              audit: askAgentAudit,
            },
          }
        : {}),
    }),
    ...createEvalMethods({ evals: opts.evals }),
    ...createFeishuMethods({ requireFeishu }),
    // 0.12：追加在表尾，不改变既有方法顺序（DECISION-023 §2.3）。
    ...createAdminMethods({
      reload: opts.reload,
      ...(opts.shutdown !== undefined ? { shutdown: opts.shutdown } : {}),
      ...(opts.shutdownOracle !== undefined ? { shutdownOracle: opts.shutdownOracle } : {}),
      ...(opts.gatewayStartedAt !== undefined
        ? { generationStartedAt: opts.gatewayStartedAt }
        : {}),
      ...(opts.shutdownLifecycleStage !== undefined
        ? { lifecycleStage: opts.shutdownLifecycleStage }
        : {}),
      ...(opts.drainAbort !== undefined ? { drainAbort: opts.drainAbort } : {}),
      ...(opts.selfRestart !== undefined ? { selfRestart: opts.selfRestart } : {}),
      ...(opts.restart !== undefined ? { restart: opts.restart } : {}),
      // 微批 2b：`gateway.restart` 受理落**同一** capability-audit sink（复用 B 档端口的
      // audit 入口，不新开 sink）；缺省不注入 = 不落审计，方法语义零变。
      ...(opts.capabilityApproval !== undefined
        ? {
            restartAudit: (entry: CapabilityAuditEntry) => opts.capabilityApproval?.audit(entry),
          }
        : {}),
    }),
    // 0.14 P0：agents 注册表（additive，排在表尾）。
    ...createAgentMethods({
      registry: agentRegistry,
      liveRuns,
      ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
      ...(opts.teams !== undefined ? { teams: opts.teams } : {}),
      ...(opts.modelRefError !== undefined ? { modelRefError: opts.modelRefError } : {}),
      // CREATE-0.39：`agents.create{keep_messages}` 按 `sessions.get().messages` 校验。
      ...(session !== undefined ? { sessionStore: () => session } : {}),
    }),
    // 0.19 S3：本地 Team 控制面（canonical teams.*；additive，排在表尾）。
    ...createTeamMethods({ teams: opts.teams }),
    // q-kanban-view：任务看板（canonical kanban.*；additive，排在表尾）。
    ...createKanbanMethods(opts.kanban ?? {}),
    // q-fleet-registry P2：机器级舰队聚合热读面（canonical platform.fleet.*；additive，表尾）。
    ...createFleetMethods(opts.fleet ?? {}),
    // q-async-bash-viz：异步 bash 作业只读观察面（canonical jobs.*；additive，排在表尾）。
    ...createJobMethods({ ...(opts.jobs !== undefined ? { jobs: opts.jobs } : {}) }),
    ...createSubscriptionMethods({
      ...(opts.subscription !== undefined ? { subscription: opts.subscription } : {}),
    }),
    // CONTRACT-hot-apply §7：permissions.setToolPolicy（additive，排在表尾）。
    ...createPermissionsMethods({
      ...(opts.permissions !== undefined ? { permissions: opts.permissions } : {}),
      pluginHost,
      // 工具权限统一规范：通用成员级工具（inbox 等）与全局工具一致可设策略。
      commonToolNames: () => commonMemberToolEntries().map((tool) => tool.name),
      // AX 自服务 · 自观：permissions.show{member_id} 的成员解析与工具面（additive）。
      ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    }),
    // 0.52：附件目录浏览（只读；additive，排在表尾）。
    // 允许根 / deny / realpath 都在装配层，serve 只出形状与稳定码。
    ...createAttachmentMethods({
      ...(opts.listAttachments !== undefined ? { list: opts.listAttachments } : {}),
      ...(opts.stageAttachment !== undefined ? { stage: opts.stageAttachment } : {}),
      ...(opts.previewAttachment !== undefined ? { preview: opts.previewAttachment } : {}),
    }),
    // q-media-image-card：内容寻址图片 blob 只读出口（GUI 缩略图 / 放大预览）。
    // 只有 sha256 + session_id 入参，没有路径面；会话可见性闸与 sessions.get 同源
    // （同一个 sessionFor），归属不命中 fail-closed（见 methods/images.ts）。
    // 闸1 C1：images.blob 同接 canonical 谓词（拒绝 ⇒ not_found，不泄漏存在性）。
    ...createImageMethods({ sessionFor: () => session, sessionAuthz }),
    // 批C 幽灵方法实化（additive，表尾；DECISION-023 §2.3）：未注入 applier ⇒ not_supported。
    ...createLifecycleMethods({
      ...(opts.nodeShutdown !== undefined ? { nodeShutdown: opts.nodeShutdown } : {}),
      ...(opts.nodeRestart !== undefined ? { nodeRestart: opts.nodeRestart } : {}),
      ...(opts.nodeUpdate !== undefined ? { nodeUpdate: opts.nodeUpdate } : {}),
      ...(opts.installService !== undefined ? { installService: opts.installService } : {}),
    }),
    // auth.whoami 读面（forge auth-whoami-rpc）：auth.enabled 闸（未启用零注册）；
    // node 事实缺省 nodeInfo 同源投影（additive，排在表尾）。
    ...createAuthMethods({
      enabled: opts.authWhoami?.enabled === true,
      node:
        opts.authWhoami?.node ??
        (() => {
          const info = nodeInfo();
          return { id: info.node_id, name: info.name, state: 'up' };
        }),
    }),
  ];

  methodTable = defineMethods(rpcMethods);
  const dispatcher = createRpcDispatcher({
    table: methodTable,
    ...(opts.pluginHostManager !== undefined ? { dynamic: opts.pluginHostManager.rpc } : {}),
    localPrincipal,
    makeContext: makeMethodContext,
    version: opts.version,
    describe: () => ({
      // gateway.manifest() 是 asm local dispatcher 的只读兼容入口（单执行面）。
      tools: toolDescriptions(),
      plugins: plugins(),
    }),
    // 结果校验只在 VESSEL_VALIDATE_RESULTS=1 时触发；事件 payload 只含 method/path。
    onResultInvalid: ({ method, path }) => {
      // 可观测性（DECISION-020 §R1.8）：只记 method/path，绝不打印结果 payload。
      logEvent('warn', 'rpc.result_invalid', { method, path });
      publishDiagnostic('rpc.result_invalid', 'rpc', { method, path });
    },
    // additive（perf-rpc-tool）：handler 计时入有界注册表；只喂 {method,duration,ok}。
    onTiming: (sample) => rpcTiming.record(sample),
  });
  let capabilityManifest: CapabilityManifest = dispatcher.manifest();
  const manifest = (): CapabilityManifest => {
    capabilityManifest = dispatcher.manifest();
    return capabilityManifest;
  };

  /**
   * P0-1：0.x legacy WS 方法 → canonical 方法名。
   * 统一交给 dispatcher，保证 principal / tenant / 权限检查与 HTTP RPC 一致。
   */
  const LEGACY_WS_METHOD_MAP: Readonly<Record<string, string>> = {
    'run.submit': 'runs.start',
    'run.get': 'runs.get',
    'run.cancel': 'runs.cancel',
    'permission.respond': 'permission.respond',
    'ask.respond': 'ask.respond',
  };

  /** canonical 错误码 → 0.4 legacy 错误码（保持旧客户端契约）。 */
  function legacyResponseCode(error: RpcErrorBody): ProtocolError['code'] {
    const details = error.details as { legacy_code?: unknown } | undefined;
    if (details && typeof details.legacy_code === 'string') {
      return details.legacy_code as ProtocolError['code'];
    }
    if (error.code === 'invalid_params') return 'invalid_request';
    if (error.code === 'conflict') return 'busy';
    return error.code as ProtocolError['code'];
  }

  async function handleWsMessage(ws: Ws, raw: string | Buffer): Promise<void> {
    let frame: ClientFrame;
    try {
      frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) as ClientFrame;
    } catch {
      sendResult(ws, '', false, undefined, protocolError('invalid_request', 'Invalid JSON frame'));
      return;
    }

    if (!ws.data.authed) {
      if (frame.kind !== 'auth') {
        closeWsBy(ws, 4401, 'auth required', 'server_protocol');
        return;
      }
      if (frame.v !== undefined && frame.v !== PROTOCOL_VERSION) {
        closeWsBy(ws, 4400, 'unsupported protocol', 'server_protocol');
        return;
      }
      // 0.55 P0：配了反代密钥后，首帧不带 token 不再自动获得匿名（本机）身份。
      const frameToken = typeof frame.token === 'string' && frame.token !== '' ? frame.token : null;
      if (frameToken === null && ws.data.proxyAuthed === false) {
        // 4401 reason 有长度限制（123 字节）：用简短标记代替整句提示。
        closeWsBy(ws, 4401, 'proxy_secret_missing', 'server_protocol');
        return;
      }
      const principal = resolvePrincipal(opts.auth, frameToken, token);
      if (!principal) {
        closeWsBy(ws, 4401, 'unauthorized', 'server_protocol');
        return;
      }
      ws.data.authed = true;
      ws.data.principal =
        ws.data.viaProxy === true ? { ...principal, channel: 'proxy' as const } : principal;
      if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
      if (typeof frame.since === 'number' && frame.since > 0) ws.data.since = frame.since;
      // P0：连接级 ?allow_global=1 仅 admin（upgrade 时 principal 未知，此处规范化；非静默空流）。
      if (sessionAuthz.enabled && ws.data.allowGlobal && !sessionAuthz.canUseGlobal(principal)) {
        ws.data.allowGlobal = false;
        sendResult(
          ws,
          '',
          false,
          undefined,
          protocolError('forbidden', 'allow_global requires an admin principal'),
        );
      }
      replayTo(ws);
      return;
    }

    ws.data.alive = true;
    if (frame.kind === 'pong') return;
    // 0.54 B1：客户端自报时间线缺口（`hello.count` 与实收对不上）。只记录，不改事实源。
    if (frame.kind === 'timeline_gap') {
      recordTimelineGapReport(ws, frame);
      return;
    }
    if (frame.kind !== 'req') {
      sendResult(ws, '', false, undefined, protocolError('invalid_request', 'Expected req frame'));
      return;
    }
    if (frame.method.startsWith('team.')) {
      sendResult(
        ws,
        frame.id,
        false,
        undefined,
        protocolError('method_not_allowed', 'Team protocol is 0.2 (not implemented in 0.1.0)'),
      );
      return;
    }

    const legacyMethod = LEGACY_WS_METHOD_MAP[frame.method];
    if (legacyMethod !== undefined) {
      const legacyRequest: RpcRequest = {
        v: PROTOCOL_VERSION,
        id: typeof frame.id === 'string' ? frame.id : '',
        method: legacyMethod,
        ...(frame.params !== undefined ? { params: frame.params } : {}),
      };
      const response = await dispatcher.dispatchFor(
        legacyRequest,
        ws.data.principal ?? localPrincipal,
        'ws',
      );
      if (!response.ok) {
        sendResult(
          ws,
          frame.id,
          false,
          undefined,
          protocolError(
            legacyResponseCode(response.error),
            response.error.message,
            response.error.details,
          ),
        );
        return;
      }
      rememberRunsStartResult(legacyMethod, response.result);
      // Web `getRun` 现有契约是裸 RunStatus；canonical runs.get 返回 { run }。
      const result =
        frame.method === 'run.get' &&
        response.result !== null &&
        typeof response.result === 'object' &&
        'run' in response.result
          ? (response.result as { run: unknown }).run
          : response.result;
      sendResult(ws, frame.id, true, result);
      return;
    }

    if (
      !methodTable.byName.has(frame.method) &&
      opts.pluginHostManager?.rpc.resolve(frame.method) === undefined
    ) {
      // 0.4 WS 兼容：未知方法保持 method_not_allowed（HTTP RPC 用 method_not_found，q-error-e1）
      sendResult(
        ws,
        frame.id,
        false,
        undefined,
        protocolError('method_not_allowed', `Unknown method: ${frame.method}`),
      );
      return;
    }

    const request: RpcRequest = {
      v: PROTOCOL_VERSION,
      id: typeof frame.id === 'string' ? frame.id : '',
      method: frame.method,
      ...(frame.params !== undefined ? { params: frame.params } : {}),
    };
    const response = await dispatcher.dispatchFor(
      request,
      ws.data.principal ?? localPrincipal,
      'ws',
    );
    if (response.ok) {
      rememberRunsStartResult(frame.method, response.result);
      let result = response.result;
      if (frame.method === 'events.subscribe') {
        // res 与刚发送的 hello 使用同一个 plan：不重复计算 / 序列化回放窗口。
        const fromSeq = await applyWsSubscribe(ws, frame.params, response.result);
        if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
          result = { ...(result as Record<string, unknown>), from_seq: fromSeq };
        }
      }
      sendResult(ws, frame.id, true, result);
    } else {
      sendResult(
        ws,
        frame.id,
        false,
        undefined,
        protocolError(
          response.error.code as ProtocolError['code'],
          response.error.message,
          response.error.details,
        ),
      );
    }
  }

  /**
   * 应用订阅过滤并发送新的 epoch；返回本次实际会发送的第一条 seq（供 res 对齐）。
   *
   * 0.54 B1：两个 epoch 形态 ——
   * - **老 epoch**（不带 `after_timeline_seq`）：环形缓冲回放，帧带进程级 hub seq；
   * - **时间线 epoch**（handler 已裁决通过、`result.timeline` 带声明）：帧带
   *   `timeline_seq`，只发历史页，环形广播不再进入本连接（见 `sendEventToWs`）。
   *
   * 裁决与 `lookup` 留在 handler 里（那里能拿到 `params` 与端口）；这里只负责
   * 「按已裁决的结果发帧」，不重复查盘、也不重复做一次可能前后不一致的判定。
   */
  async function applyWsSubscribe(ws: Ws, raw: unknown, result?: unknown): Promise<number> {
    const params =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    if (typeof params.since === 'number' && params.since >= 0) ws.data.since = params.since;
    ws.data.runId = typeof params.run_id === 'string' ? params.run_id : undefined;
    ws.data.sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
    // inbox 统一批 §6.3：会话订阅顺带解析归属 agent（subscribe 时一次，async 上下文
    // 合法；会话切换 = 重新 subscribe = 重新 resolve）。与 agents.inbox{session_id}
    // 同一套 resolve 规则；失败 / 无 agent 控制面 ⇒ undefined ⇒ 只收会话内帧。
    ws.data.inboxAgentId = undefined;
    if (ws.data.sessionId !== undefined && opts.agent !== undefined) {
      try {
        const resolved = await opts.agent.resolve(ws.data.sessionId);
        ws.data.inboxAgentId = resolved?.id;
      } catch (error) {
        // q-error-e3（§3.8 B 桶）：可选 inbox 变更信号降级——会话内帧不受影响。
        // 有界：每次 subscribe 失败一条（用户动作驱动）；结构化降级事件可观测。
        logEvent('warn', 'degradation.used', {
          component: 'gateway.ws_subscribe.inbox_agent',
          from: 'inbox+session',
          to: 'session-only',
          reason: `inbox agent resolve failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
    ws.data.types = Array.isArray(params.types)
      ? params.types.filter((item): item is string => typeof item === 'string')
      : undefined;
    // 0.60：进程级全局流必须显式 opt-in（缺省不发跨会话的正文 / 工具结果）。
    ws.data.allowGlobal = params.allow_global === true;
    // 空数组等价于未提供：修正旧实现「空数组拒收一切」的歧义。
    if (ws.data.types !== undefined && ws.data.types.length === 0) ws.data.types = undefined;
    // 回填页上界（additive `until_seq`）：一次性，用完即清 —— 下一次 subscribe 不带
    // 它就回到原语义（从 since 到最新），实时广播从来不受它约束。
    const untilParam = params.until_seq;
    ws.data.until = typeof untilParam === 'number' && untilParam >= 0 ? untilParam : undefined;
    const segment = timelineSegmentOf(result);
    if (segment !== undefined) {
      ws.data.timelineEpoch = true;
      return await sendTimelineEpoch(ws, segment);
    }
    // 切回老 epoch：清掉时间线游标，环形广播重新进入本连接。
    ws.data.timelineEpoch = false;
    ws.data.afterTimeline = undefined;
    // 0.55 P0-2：建 epoch 期间按住的尾随记录一并作废（它们属于被放弃的那个 epoch；
    // 记录还在盘上，切回时间线订阅时按游标重读，既不会丢也不会重）。
    ws.data.timelineArmed = undefined;
    ws.data.timelineHold = undefined;
    const fromSeq = resubscribeTo(ws);
    ws.data.until = undefined;
    return fromSeq;
  }

  /**
   * EventSource 无法设置 Authorization：仅 GET `/v1/events`（含 0.1 别名 `/events`）
   * 允许 query token。DECISION-020 §R1.8：其余 REST/SSE 一律拒绝 `?token=`。
   */
  function queryTokenAllowed(req: Request, path: string): boolean {
    return req.method === 'GET' && (path === '/v1/events' || path === '/events');
  }

  /**
   * REST/SSE 授权：Bearer 头优先；query token 只对 SSE `/v1/events` 生效。
   * WebSocket 不走这里：必须在首帧 `{kind:'auth',token,since}` 鉴权。
   */
  function principalForRequest(req: Request, url: URL, path: string): TenantPrincipal | null {
    const queryToken = queryTokenAllowed(req, path) ? url.searchParams.get('token') : null;
    const raw = extractToken(req.headers.get('authorization'), queryToken);
    return tagProxyChannel(resolvePrincipal(opts.auth, raw, token), req);
  }

  /**
   * AP-1/Q4（additive）：经平台代理（`x-vessel-via` 头存在）的请求打 `channel:'proxy'`。
   * 只用于**收紧**人类特权判定（`permission.respond`/`ask.respond` 等），不得用于放宽。
   */
  function tagProxyChannel(
    principal: TenantPrincipal | null,
    req: Request,
  ): TenantPrincipal | null {
    if (principal === null) return null;
    return req.headers.get('x-vessel-via') === null
      ? principal
      : { ...principal, channel: 'proxy' as const };
  }

  /** 只认 Authorization 头的请求（健康检查等非 EventSource 端点）。 */
  function headerPrincipal(req: Request): TenantPrincipal | null {
    const raw = extractToken(req.headers.get('authorization'), null);
    return tagProxyChannel(resolvePrincipal(opts.auth, raw, token), req);
  }

  function authorized(req: Request): boolean {
    return headerPrincipal(req) !== null;
  }

  /** 插件 HTTP 并发计数（key = pluginId:routeId）；按路由限额 fail-closed。 */
  const pluginHttpActive = new Map<string, number>();

  /** 0.48 M3：插件请求审计（CONTRACT-0.48 §4.8；不含 header/body/token/query）。 */
  function auditPluginRequest(
    provider: PluginHttpHostLike,
    route: PluginHttpRoute,
    method: string,
    kind: 'http' | 'ws',
    outcome: string,
    status: number,
    startedAt: number,
  ): void {
    provider.webSockets?.audit({
      event: 'plugin.http.request',
      data: {
        plugin: route.pluginId,
        route: route.id,
        method,
        kind,
        outcome,
        status,
        durationMs: Math.max(0, Date.now() - startedAt),
      },
    });
  }

  function httpOutcome(status: number): string {
    if (status < 400) return 'ok';
    if (status === 400) return 'invalid';
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'disabled';
    if (status === 503) return 'unavailable';
    return 'error';
  }

  /**
   * 0.48 M1/M3：插件 HTTP / WS 反代（CONTRACT-0.48 §3 / §4）。
   *
   * - 形态检查（§3.3）在鉴权前：普通请求命中 upgrade 路由 → 400；反之亦然；
   * - `auth: required` 走宿主 principal + scope；其余 auth 仅内置插件（路由表已校验）；
   * - 0.49 T3：单执行面，不再有 default-tenant 403；
   * - disabled → 404，unhealthy / invalid / 无 endpoint → 503；
   * - R6：`await resolve()` 后再 `srv.upgrade()`（Bun 1.3.9 实测允许）。
   */
  async function handlePluginHttpRoute(
    req: Request,
    url: URL,
    match: PluginHttpMatch,
    extra: Record<string, string>,
    srv: { upgrade(req: Request, options?: { data?: WsData }): boolean },
  ): Promise<Response | undefined> {
    const provider = opts.pluginHttp;
    if (provider === undefined || match.kind !== 'match') {
      return errorJson('not_found', `Not found: ${url.pathname}`, 404, extra);
    }
    const { route } = match;
    const startedAt = Date.now();
    const isUpgradeRequest = (req.headers.get('upgrade') ?? '').toLowerCase() === 'websocket';
    const requestKind: 'http' | 'ws' = isUpgradeRequest ? 'ws' : 'http';

    // §3.3 形态检查：升级请求命中非 upgrade 路由 / 普通请求命中 upgrade 路由。
    if (route.upgrade !== isUpgradeRequest) {
      auditPluginRequest(provider, route, req.method, requestKind, 'invalid', 400, startedAt);
      return route.upgrade
        ? errorJson('upgrade_required', 'WebSocket upgrade required', 400, extra)
        : errorJson('upgrade_not_allowed', 'WebSocket upgrade is not allowed', 400, extra);
    }

    if (route.auth === 'required') {
      const principal = principalForRequest(req, url, url.pathname);
      if (principal === null) {
        auditPluginRequest(
          provider,
          route,
          req.method,
          requestKind,
          'unauthorized',
          401,
          startedAt,
        );
        return errorJson('unauthorized', 'Missing or invalid token', 401, extra);
      }
      if (!hasPermission(principal.role, route.scope)) {
        auditPluginRequest(provider, route, req.method, requestKind, 'forbidden', 403, startedAt);
        return errorJson('forbidden', `Requires ${route.scope} permission`, 403, extra);
      }
    }

    const key = `${route.pluginId}:${route.id}`;
    const active = pluginHttpActive.get(key) ?? 0;
    if (route.limits.maxConnections !== null && active >= route.limits.maxConnections) {
      if (route.upgrade) provider.webSockets?.rejected(route.pluginId);
      auditPluginRequest(provider, route, req.method, requestKind, 'busy', 503, startedAt);
      return errorJson('busy', 'Plugin HTTP connection limit reached', 503, extra);
    }
    pluginHttpActive.set(key, active + 1);

    let handedOff = false;
    const releaseSlot = (): void => {
      const remaining = (pluginHttpActive.get(key) ?? 1) - 1;
      if (remaining <= 0) pluginHttpActive.delete(key);
      else pluginHttpActive.set(key, remaining);
    };

    try {
      const resolution = await provider.resolve(route.pluginId);
      if (resolution.kind === 'disabled') {
        auditPluginRequest(provider, route, req.method, requestKind, 'disabled', 404, startedAt);
        return errorJson('not_found', `Not found: ${url.pathname}`, 404, extra);
      }
      if (resolution.kind === 'unavailable') {
        auditPluginRequest(provider, route, req.method, requestKind, 'unavailable', 503, startedAt);
        return errorJson('internal', 'Plugin HTTP surface is unavailable', 503, extra);
      }

      if (!route.upgrade) {
        const response = await proxyPluginHttpRequest({
          request: req,
          url,
          route,
          target: resolution.target,
          cors: extra,
        });
        auditPluginRequest(
          provider,
          route,
          req.method,
          'http',
          httpOutcome(response.status),
          response.status,
          startedAt,
        );
        return response;
      }

      // M3：先 resolve 再 upgrade（R6 已实测允许）；连接关闭时才归还槽位。
      const connection = new PluginWsConnection({
        route,
        target: resolution.target,
        path: `${url.pathname}${url.search}`,
        headers: req.headers,
        releaseSlot,
        accounting: provider.webSockets,
      });
      const upgraded = srv.upgrade(req, {
        data: {
          authed: true,
          since: 0,
          alive: true,
          backpressure: new ClientBackpressure({
            high: WS_BACKPRESSURE_HIGH,
            low: WS_BACKPRESSURE_LOW,
          }),
          pluginWs: connection,
        },
      });
      if (!upgraded) {
        provider.webSockets?.rejected(route.pluginId);
        auditPluginRequest(provider, route, req.method, 'ws', 'invalid', 400, startedAt);
        return errorJson('invalid_request', 'WebSocket upgrade failed', 400, extra);
      }
      handedOff = true;
      auditPluginRequest(provider, route, req.method, 'ws', 'accepted', 101, startedAt);
      return undefined;
    } finally {
      if (!handedOff) releaseSlot();
    }
  }

  /** 方法级上下文（单执行面，无 tenant 作用域） */
  function makeMethodContext(
    _method: RpcMethodDefinition,
    _params: Record<string, unknown>,
    principal: TenantPrincipal,
    connection: RpcMethodContext['connection'],
  ): RpcMethodContext {
    return {
      principal,
      isAdmin: principal.role === 'admin',
      connection,
    };
  }

  /** 单执行面的 run 控制面；缺失保持 0.4 `no_runtime` 语义。 */
  function requireRunControl(): RunControlLike {
    if (opts.runControl !== undefined) return opts.runControl;
    throw new RpcError('forbidden', 'No runtime configured', { legacy_code: 'no_runtime' });
  }

  /** 飞书渠道未配置 → 0.4 not_found */
  function requireFeishu(): FeishuGatewayOptions {
    if (opts.feishu !== undefined) return opts.feishu;
    throw new RpcError('not_supported', 'Feishu channel is not enabled');
  }

  /** capabilities.list 的 tools（单执行面的 plugin host + 通用成员级工具，统一权限面） */
  function toolDescriptions(): Array<{ name: string; description?: string }> {
    let hostTools: Array<{ name: string; description?: string }> = [];
    try {
      hostTools = (pluginHost()?.listTools() ?? []).map((tool) => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
      }));
    } catch {
      hostTools = [];
    }
    // 去重、宿主优先：同名时以宿主定义为准，通用成员工具不顶掉宿主工具。
    const seen = new Set(hostTools.map((tool) => tool.name));
    const common = commonMemberToolEntries().filter((tool) => !seen.has(tool.name));
    return [...hostTools, ...common];
  }

  /** 单视图 plugins.list 数据源。 */
  function plugins(): Array<{ name: string; enabled: boolean }> {
    return opts.plugins?.() ?? [];
  }

  /** `plugins.list` 形状（含 E1 contributions）；`plugin.changed` 复用同一快照。 */
  function pluginListPayload(): {
    plugins: ReturnType<typeof mergePluginList>;
  } {
    return {
      plugins: mergePluginList(
        plugins(),
        opts.pluginHostManager?.contributionsFor(),
        pluginMetadata(),
      ),
    };
  }

  /** E10：manager 的 version / mode / status（与 plugins.list 同源）。 */
  function pluginMetadata(): ReturnType<typeof pluginListMetadata> {
    return pluginListMetadata(opts.pluginHostManager?.statuses() ?? []);
  }

  /** 0.43 E3：reload 后向单运行时流广播 `plugin.changed`（best-effort）。 */
  function broadcastPluginChanged(): void {
    const stream = hub.stream();
    if (stream === undefined) return;
    try {
      stream.publish({
        type: 'plugin.changed',
        run_id: 'plugin',
        data: pluginListPayload(),
        ts: Date.now(),
      });
    } catch {
      // 广播失败不影响 reload 结果
    }
  }

  // ── federation 入站与诊断事件 ──────────────────

  /** 诊断事件：投单运行时流；流不存在时直接丢弃——诊断失败不得影响主流程。 */
  function publishDiagnostic(type: string, runId: string, data: Record<string, unknown>): void {
    const stream = hub.stream();
    if (!stream) return;
    try {
      stream.publish({ type, run_id: runId, data, ts: Date.now() });
    } catch {
      // 诊断事件 best-effort
    }
  }

  /** 发布 federation 事件（core 内部 camelCase；gateway 边界统一转 snake_case） */
  function publishFederationEvent(type: string, data: Record<string, unknown>): void {
    publishDiagnostic(type, 'federation', data);
  }

  // gap 日志的同 session 60s 窗口折叠：客户端会自愈，窗口内的重复上报合并成
  // suppressed=N（丢的是重复，不是事实）。只折叠日志行；publishDiagnostic 不折叠，
  // 诊断面板保留每一次上报。key 没有 session 时退回连接 id。
  const gapLogFold = new Map<string, { at: number; suppressed: number }>();
  const GAP_LOG_FOLD_WINDOW_MS = 60_000;
  const GAP_LOG_FOLD_MAX_KEYS = 1_000;

  /**
   * 0.54 B1：接收客户端自报的时间线缺口（`timeline.gap_reported`）。
   *
   * 这是**唯一的接收/记录路径**：客户端按 ADR-105 §6 四条校验发现「收到的集合与
   * `hello.count` 对不上」时，在**同一条 WS 连接**上发一帧 `{kind:'timeline_gap', ...}`
   * —— 不新开 RPC 方法，因为这条报告要能在 RPC 通道本身出问题（订阅刚被拒 / 服务端正忙）
   * 时仍然送达，语义上也是「传输层事实」而不是一个控制面操作。
   *
   * 三条口径写死：
   * 1. **只记录，不改事实源**：不写 `holes`、不切读源。洞只能由写者**声明**
   *    （ADR-105 §6 / [unacked-queue-closure.md] §3：缺口只有两种解释 —— 写者声明的洞，
   *    或客户端自己算错），服务端不能靠客户端上报反推「磁盘上有洞」。
   * 2. **best-effort**：发布失败只吞在 `publishDiagnostic` 里，绝不反过来打断握手
   *    （诊断事件不得成为新的失败点）。
   * 3. 事件走 `observe` 档（只出现在观察面，不进聊天 / 团队时间线），payload 只带计数与
   *    seq，不带任何事件正文。
   */
  function recordTimelineGapReport(
    ws: Ws,
    frame: {
      session_id?: string;
      expected?: number;
      received?: number;
      start_seq?: number;
      end_seq?: number;
      after_timeline_seq?: number;
      check?: 1 | 2 | 3 | 4;
    },
  ): void {
    const sessionId =
      typeof frame.session_id === 'string' && frame.session_id.length > 0
        ? frame.session_id
        : ws.data.sessionId;
    const report: Record<string, unknown> = {
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
      ...(typeof frame.expected === 'number' ? { expected: frame.expected } : {}),
      ...(typeof frame.received === 'number' ? { received: frame.received } : {}),
      ...(typeof frame.start_seq === 'number' ? { start_seq: frame.start_seq } : {}),
      ...(typeof frame.end_seq === 'number' ? { end_seq: frame.end_seq } : {}),
      ...(typeof frame.after_timeline_seq === 'number'
        ? { after_timeline_seq: frame.after_timeline_seq }
        : {}),
      ...(frame.check !== undefined ? { check: frame.check } : {}),
      at: Date.now(),
    };
    const foldKey = sessionId ?? ws.data.connId ?? '-';
    const now = Date.now();
    const previous = gapLogFold.get(foldKey);
    if (previous !== undefined && now - previous.at < GAP_LOG_FOLD_WINDOW_MS) {
      previous.suppressed += 1;
    } else {
      // 无界 Map 是隐患：key 随 session 增长，超限整体清空（与 proxy 节流同策）。
      if (gapLogFold.size > GAP_LOG_FOLD_MAX_KEYS) gapLogFold.clear();
      gapLogFold.set(foldKey, { at: now, suppressed: 0 });
      logEvent('debug', 'timeline.gap_reported', {
        ...report,
        ...(previous !== undefined && previous.suppressed > 0
          ? { suppressed: previous.suppressed }
          : {}),
      });
    }
    // `run_id` 用诊断伪 run（与 `rpc.result_invalid` 的 `'rpc'` / 联邦事件的 `'federation'`
    // 同一范式）：它不是某次 run 的事件，绝不能混进会话里任何一个真实 run 的事件列表。
    // 会话归属靠 `data.session_id`（gateway 的出站归属以「事件自报」优先），所以它仍然
    // 会出现在那个会话的订阅流里 —— 只是不会被当成「s1 这个 run 的事件」。
    publishDiagnostic('timeline.gap_reported', 'timeline', report);
  }

  const federationRoute = createFederationRoute({
    ...(opts.federation !== undefined ? { federation: opts.federation } : {}),
    ...(opts.teams !== undefined ? { teams: opts.teams } : {}),
    ...(opts.pairing !== undefined ? { pairing: opts.pairing } : {}),
    publish: publishFederationEvent,
  });

  // ── 0.3 durable / MCP 端点 ─────────────────────

  /** core RunResumeError / 注入错误 → HTTP；未知 code 一律 500 */
  function resumeErrorResponse(error: unknown, extra: Record<string, string>): Response {
    const code = (error as { code?: unknown }).code;
    const message = error instanceof Error ? error.message : String(error);
    switch (code) {
      case 'run_not_found':
        return errorJson('run_not_found', message, 404, extra);
      case 'run_not_resumable':
        return errorJson('run_not_resumable', message, 409, extra);
      case 'run_stale_not_resumable':
        return errorJson('run_stale_not_resumable', message, 409, extra);
      case 'run_already_running':
        return errorJson('run_already_running', message, 409, extra);
      case 'run_store_required':
        return errorJson('durable_disabled', message, 503, extra);
      case 'agent_not_found':
        return errorJson('agent_not_found', message, 404, extra);
      default:
        return errorJson('internal', 'Failed to resume run', 500, extra);
    }
  }

  /**
   * 原子占位（在第一个 await 之前调用）：同一 run 只允许一个在途 resume。
   * 返回 false 表示已被占用 → 409 run_already_running。
   * 上限 1000，防 Set 无界增长。
   */
  function reserveResume(runId: string): boolean {
    if (resumedRuns.has(runId)) return false;
    resumedRuns.add(runId);
    while (resumedRuns.size > 1000) {
      const first = resumedRuns.keys().next();
      if (first.done) break;
      // 刚占位的在尾部，淘汰最旧的条目（极小概率淘汰到另一个在途 run）
      if (first.value === runId) break;
      resumedRuns.delete(first.value);
    }
    return true;
  }

  /** resume 失败时释放占位；成功占位保留，重复调用一律 conflict。 */
  function releaseResume(runId: string): void {
    resumedRuns.delete(runId);
  }

  /**
   * 在途的「挂起 ask 自动续跑」（0.51 dev）。
   *
   * 与 `resumedRuns` 分开：后者的语义是「本进程已受理过 `runs.resume`，后续一律
   * conflict」，而同一个 run 会因为下一次 ask 再次挂起、需要第二次续跑（resume 保持
   * run id 不变），所以自动路径只在「这次续跑还没跑完」期间占位，结束后释放。
   */
  const autoResuming = new Set<string>();

  /**
   * 该 session 现在是否已有 live run（queued / running）。
   *
   * 快照读不出来时按「没有」处理：单 run 的权威判据在 core，这里只是提前避开
   * 一次注定失败的 resume（失败也已 fail-closed）。
   */
  function hasLiveRunForSession(sessionId: string): boolean {
    const control = opts.runControl;
    if (control === undefined) return false;
    try {
      const snapshot = control.snapshot();
      return [...snapshot.queued, ...snapshot.running].some((run) => run.session_id === sessionId);
    } catch {
      // 快照读不出来时不赌：让 core 的单 run 守卫去判（那里是权威）。
      return false;
    }
  }

  /**
   * headless / 超时挂起的 ask 被回答后，尝试续跑那个 run（0.51 dev）。
   *
   * 全部前置都成立才受理，任何一条不成立都返回 `false`（**只记录答案**，
   * 不报错、不回滚、不重试）：
   * 1. durable 已启用且注入了 resume 适配器；
   * 2. checkpoint 能加载，且仍是 `interrupted`（`running` 说明别人已经在跑）；
   * 3. 记录与 checkpoint 指向同一个 session（防串台）；
   * 4. 该 session 没有别的 live run（同 session 并发会撞 core 的单 run 守卫）；
   * 5. 同一 run 没有在途的自动续跑（本进程内去重）。
   *
   * 答案如何进入被恢复的 run 不在这里：沿用既有 `--resume-run` 路径，
   * `startResume` 在 resume 前把已回答的 ask 作为 `source=ask_resume` 的
   * `user.message` 事件注入 session 日志（按 `request_id` 去重，ADR-082 Errata）。
   */
  async function resumeSuspendedAsk(record: StoredInteraction): Promise<boolean> {
    const durableStore = opts.durable;
    if (durableStore?.resume === undefined) return false;
    const runId = record.run_id;
    if (runId === '' || autoResuming.has(runId)) return false;
    autoResuming.add(runId);
    try {
      let checkpoint: DurableCheckpointLike | null = null;
      try {
        checkpoint = await durableStore.store.load(runId);
      } catch (error) {
        logEvent('warn', 'ask.respond.checkpoint_load_failed', {
          run_id: runId,
          message: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
      if (checkpoint === null) return false;
      // 只接管「已挂起、没人跑」的 run；resume 适配器自己也会再校验一次。
      if (checkpoint.status !== 'interrupted') return false;
      if (record.session_id !== undefined && record.session_id !== checkpoint.session_id) {
        return false;
      }
      if (hasLiveRunForSession(checkpoint.session_id)) return false;
      await durableStore.resume(runId);
      return true;
    } catch (error) {
      // fail-closed：答案已经落定，续跑失败不得冒泡到 RPC（也不重试）。
      logEvent('warn', 'ask.respond.resume_failed', {
        run_id: runId,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      autoResuming.delete(runId);
    }
  }

  /**
   * async ask 的答案投放：把答案作为一条 user 消息投给提问的成员，并起一次新 run。
   *
   * 全部前置不成立时返回 `false`（**只记录答案**，不报错、不回滚、不重试）：
   * 1. app 侧注入了投放实现（`askAnswerDelivery`）；
   * 2. 记录已 answered 且**尚未投放过**（`answer.delivered_at` 缺失 —— 内存一份、
   *    磁盘再确认一份，后者是跨进程 / 跨重启的那道兜底）；
   * 3. 记录带 `agent_id`（成员 bridge 补齐；没有归属就找不到投递目标）。
   *
   * 投放成功后才写 `delivered_at`：写失败只意味着下一次重复应答可能重复投递一次，
   * 而不写的话「投放 → 崩溃 → 重放」会稳定丢答案（选前者：多一条消息 vs 丢答案）。
   */
  function deliverAsyncAskAnswer(record: StoredInteraction): Promise<boolean> {
    const requestId = record.requestId;
    const deliveries = answerDeliveries();
    const deliveryKey = `${defaultTenantId}:${requestId}`;
    const existing = deliveries.get(deliveryKey);
    if (existing !== undefined) return existing;
    // 单飞登记必须发生在任务体的**任何 await 之前**：`Promise.resolve().then(…)` 把
    // 任务体推迟到下一个微任务，于是这里先 `set` 再让任务体开跑 —— 否则「调用方
    // 进来时表里还没有这一条」的窗口会让第二个调用者再投一次（进程里的第二个
    // gateway 装配就是这么进来的）。
    const task = Promise.resolve().then(async (): Promise<boolean> => {
      const deliver = opts.askAnswerDelivery;
      if (deliver === undefined) return false;
      const current = interactions.interactionRecords.get(requestId);
      const target = current ?? record;
      if (target.answer?.delivered_at !== undefined) return true;
      if (alreadyDeliveredOnDisk(requestId)) return true;
      if (target.agent_id === undefined || target.agent_id === '') return false;
      let delivered = false;
      try {
        // 同批合并（additive）：`answer.batch_id` 由 `ask.respond` 的 `batch_id` 落进记录，
        // 投放实现据此把同一次提交的多个答案合成一条消息 + 一次 run。
        const batchId = target.answer?.batch_id;
        delivered =
          (await deliver(target, batchId === undefined ? undefined : { batchId })) === true;
      } catch (error) {
        logEvent('warn', 'ask.answer.delivery_failed', {
          request_id: target.requestId,
          message: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
      if (delivered) markDeliveredEverywhere(target.requestId, Date.now());
      return delivered;
    });
    deliveries.set(deliveryKey, task);
    void task.finally(() => {
      if (deliveries.get(deliveryKey) === task) {
        deliveries.delete(deliveryKey);
      }
    });
    return task;
  }

  /**
   * 0.52：投放成功后落 `delivered_at`（本注册表 + 同一条流上能落盘的其它注册表）。
   *
   * 幂等：`markAnswerDelivered` 对已有标记直接返回 true；重复写只是多一次 persist。
   * 写失败不得让投放失败（答案已经进了成员 inbox）。
   */
  function markDeliveredEverywhere(requestId: string, deliveredAt: number): void {
    interactions.markAnswerDelivered(requestId, deliveredAt);
    const writers = asyncAnswerDeliveredWriters.get(hub.stream() ?? hub);
    if (writers === undefined) return;
    for (const writer of writers) {
      try {
        writer(requestId, deliveredAt);
      } catch {
        // 标记没写进去只意味着「下一次重复应答可能多投一次」，不阻断本次投放。
      }
    }
  }

  /**
   * 0.52：磁盘上的 `answer.delivered_at`（跨进程兜底的唯一判据）。
   *
   * 内存里的 `interactionRecords` 只在启动时与文件对齐：另一个 gateway 进程（或本
   * 进程重启前的自己）投完之后只把标记写进了文件。读不到 / 没 store 一律当作
   * 「没投过」——宁可多投一次也不丢答案。
   */
  function alreadyDeliveredOnDisk(requestId: string): boolean {
    const persisted = interactions.peekPersistedAnswer(requestId)?.answer?.delivered_at;
    if (persisted === undefined) return false;
    // 顺手把标记写进内存，后面的重复应答（`duplicate`）不必再读盘。
    interactions.markAnswerDelivered(requestId, persisted);
    return true;
  }

  /**
   * 0.52：**只读**这一次答案的投放状态（不触发投放）。
   *
   * 给 `ask.respond` 的返回体填 `delivered`：投放的唯一触发点是注册表的
   * `pending → answered` 迁移，而它在 `respondAsk` 内部（流上回声）已经同步跑过，
   * 表里一定已经有这一条 promise。
   * - 返回 promise：投放在途 / 已结束，等它拿真实结果；
   * - 返回 `undefined`：这次答案没有投放者（没注入实现 / 别的装配只记录答案）。
   */
  function awaitAsyncAskDelivery(requestId: string): Promise<boolean> | undefined {
    const inFlight = answerDeliveries().get(`${defaultTenantId}:${requestId}`);
    if (inFlight !== undefined) return inFlight;
    const record = interactions.interactionRecords.get(requestId);
    if (record?.answer?.delivered_at !== undefined) return Promise.resolve(true);
    if (alreadyDeliveredOnDisk(requestId)) return Promise.resolve(true);
    return undefined;
  }

  /** `/v1/durable/*`：只读 store，不写盘、不创建 run */
  async function handleDurable(
    req: Request,
    url: URL,
    path: string,
    extra: Record<string, string>,
    principal: TenantPrincipal,
  ): Promise<Response | null> {
    if (path !== '/v1/durable' && !path.startsWith('/v1/durable/')) return null;
    // P0-2/P1：durable store 是单执行面的。
    const durable = opts.durable;
    const missingStore = (): Response =>
      errorJson('durable_disabled', 'Durable runs are not enabled', 503, extra);

    if (path === '/v1/durable/runs') {
      if (req.method !== 'GET') {
        return errorJson('method_not_allowed', 'Method not allowed', 405, extra);
      }
      if (!durable) return missingStore();
      const statuses = parseStatusFilter(url.searchParams.get('status'));
      if (statuses === null) {
        return errorJson('invalid_request', 'Invalid status filter', 400, extra);
      }
      const limit = parseLimit(url.searchParams.get('limit'));
      if (limit === null) {
        return errorJson(
          'invalid_request',
          `limit must be an integer between 1 and ${MAX_DURABLE_LIMIT}`,
          400,
          extra,
        );
      }
      const sessionId = url.searchParams.get('session_id');
      if (sessionId !== null && sessionId.length === 0) {
        return errorJson('invalid_request', 'session_id must be a non-empty string', 400, extra);
      }
      try {
        const base = { limit, ...(sessionId !== null ? { session_id: sessionId } : {}) };
        const checkpoints =
          statuses.length === 0
            ? await durable.store.list(base)
            : (
                await Promise.all(statuses.map((status) => durable.store.list({ ...base, status })))
              ).flat();
        const runs = sortCheckpoints(dedupeCheckpoints(checkpoints))
          .slice(0, limit)
          .map(toRunSummary);
        return json({ runs }, 200, extra);
      } catch {
        return errorJson('internal', 'Failed to list durable runs', 500, extra);
      }
    }

    const resumeMatch = path.match(/^\/v1\/durable\/runs\/([^/]+)\/resume$/);
    if (resumeMatch) {
      if (req.method !== 'POST') {
        return errorJson('method_not_allowed', 'Method not allowed', 405, extra);
      }
      if (!durable) return missingStore();
      if (!durable.resume) {
        return errorJson(
          'durable_disabled',
          'Durable resume is not available in this mode',
          503,
          extra,
        );
      }
      // P0-2：resume 会启动 run，必须 write 及以上。
      if (!hasPermission(principal.role, 'write')) {
        return errorJson('forbidden', 'Durable resume requires write permission', 403, extra);
      }
      let runId: string;
      try {
        runId = decodeURIComponent(resumeMatch[1] ?? '');
      } catch {
        return errorJson('invalid_request', 'Invalid run id', 400, extra);
      }
      if (runId.length === 0 || runId.length > 256) {
        return errorJson('invalid_request', 'run id must be 1..256 characters', 400, extra);
      }
      // 原子占位必须在任何 await 之前：否则两个并发请求会同时通过检查。
      if (!reserveResume(runId)) {
        return errorJson(
          'run_already_running',
          `Run is already being resumed: ${runId}`,
          409,
          extra,
        );
      }

      let checkpoint: Awaited<ReturnType<typeof durable.store.load>>;
      try {
        checkpoint = await durable.store.load(runId);
      } catch (error) {
        // 预检失败必须释放占位，允许后续重试
        resumedRuns.delete(runId);
        return resumeErrorResponse(error, extra);
      }
      if (!checkpoint) {
        resumedRuns.delete(runId);
        return errorJson('run_not_found', `Run not found: ${runId}`, 404, extra);
      }
      if (!isResumableStatus(checkpoint.status)) {
        resumedRuns.delete(runId);
        return errorJson('run_not_resumable', `Run is not resumable: ${runId}`, 409, extra);
      }

      try {
        await durable.resume(runId);
      } catch (error) {
        // 适配器失败释放占位，允许重试
        resumedRuns.delete(runId);
        return resumeErrorResponse(error, extra);
      }
      return json({ run_id: runId, status: 'queued' }, 202, extra);
    }

    return errorJson('not_found', `Not found: ${path}`, 404, extra);
  }

  /** `/v1/mcp/*`：只读状态，未注入返回稳定 mcp_disabled */
  async function handleMcp(
    req: Request,
    path: string,
    extra: Record<string, string>,
    principal: TenantPrincipal,
  ): Promise<Response | null> {
    if (path !== '/v1/mcp' && !path.startsWith('/v1/mcp/')) return null;
    if (path !== '/v1/mcp/servers') {
      return errorJson('not_found', `Not found: ${path}`, 404, extra);
    }
    if (req.method !== 'GET') {
      return errorJson('method_not_allowed', 'Method not allowed', 405, extra);
    }
    try {
      return json(await callMethod('mcp.list', {}, principal), 200, extra);
    } catch (error) {
      if (error instanceof LegacyRpcError && error.code === 'not_found') {
        return errorJson('mcp_disabled', 'MCP status is not enabled', 503, extra);
      }
      return legacyErrorResponse(error, extra);
    }
  }

  // ── 0.4 metrics / feishu / evals 端点 ──

  const methodNotAllowed = (extra: Record<string, string>): Response =>
    errorJson('method_not_allowed', 'Method not allowed', 405, extra);

  /** `/v1/metrics`：只读快照 */
  async function handleMetrics(
    req: Request,
    path: string,
    extra: Record<string, string>,
    principal: TenantPrincipal,
  ): Promise<Response | null> {
    if (path !== '/v1/metrics') return null;
    if (req.method !== 'GET') return methodNotAllowed(extra);
    try {
      return json(await callMethod('metrics.get', { source: 'live' }, principal), 200, extra);
    } catch (error) {
      if (error instanceof LegacyRpcError && error.code === 'not_found') {
        return errorJson('metrics_disabled', 'Metrics are not enabled', 503, extra);
      }
      return legacyErrorResponse(error, extra);
    }
  }

  /** `/v1/channels/feishu`：只读状态，凭据二次掩码 */
  async function handleFeishu(
    req: Request,
    path: string,
    extra: Record<string, string>,
    principal: TenantPrincipal,
  ): Promise<Response | null> {
    if (path !== '/v1/channels/feishu') return null;
    if (req.method !== 'GET') return methodNotAllowed(extra);
    try {
      return json(await callMethod('feishu.status', {}, principal), 200, extra);
    } catch (error) {
      if (error instanceof LegacyRpcError && error.code === 'not_found') {
        return errorJson('channel_disabled', 'Feishu channel is not enabled', 503, extra);
      }
      return legacyErrorResponse(error, extra);
    }
  }

  const SAFE_SUITE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

  /** `/v1/evals/latest?suite=`：只读最近一次报告 */
  async function handleEvals(
    req: Request,
    url: URL,
    path: string,
    extra: Record<string, string>,
    principal: TenantPrincipal,
  ): Promise<Response | null> {
    if (path !== '/v1/evals/latest') return null;
    if (req.method !== 'GET') return methodNotAllowed(extra);
    const suite = (url.searchParams.get('suite') ?? '').trim();
    if (suite.length === 0) {
      return errorJson('invalid_request', 'suite is required', 400, extra);
    }
    if (!SAFE_SUITE_NAME.test(suite) || suite.includes('..')) {
      return errorJson('invalid_request', 'Invalid suite name', 400, extra);
    }
    try {
      return json(await callMethod('evals.latest', { suite }, principal), 200, extra);
    } catch (error) {
      if (error instanceof LegacyRpcError) {
        if (error.code === 'not_found') {
          return errorJson('eval_not_found', error.message, 404, extra);
        }
        if (error.code === 'invalid_request') {
          return errorJson('invalid_request', error.message, 400, extra);
        }
      }
      return errorJson('internal', 'Failed to read eval report', 500, extra);
    }
  }

  /** 轮询 peer 表，发布 join/left（失败只记录，不影响 v1） */
  /** 旧 REST 适配器的错误载体（保持 0.4 错误码） */
  class LegacyRpcError extends Error {
    constructor(
      readonly code: ProtocolError['code'],
      message: string,
    ) {
      super(message);
      this.name = 'LegacyRpcError';
    }
  }

  function legacyStatus(code: ProtocolError['code'] | RpcErrorCode, fallback = 400): number {
    switch (code) {
      case 'unauthorized':
        return 401;
      case 'forbidden':
        return 403;
      case 'not_found':
      case 'run_not_found':
      case 'eval_not_found':
        return 404;
      // CONTRACT-0.34-context C7：legacy REST 适配 canonical sessions.compact 时
      // 语义与 canonical 错误一致：会话不存在 = 404，压缩不可用 = 409。
      case 'session_not_found':
        return 404;
      case 'method_not_allowed':
        return 405;
      case 'conflict':
      case 'run_already_running':
      case 'data_locked':
      case 'compact_unavailable':
        return 409;
      case 'busy':
        return 429;
      case 'quota_exceeded':
      case 'payload_too_large':
        return code === 'quota_exceeded' ? 429 : 413;
      case 'expired':
      case 'run_ended':
        // 410 Gone：请求存在过，但已过期/已取消/所属 run 已结束。
        return 410;
      case 'internal':
        return 500;
      default:
        return fallback;
    }
  }

  function legacyErrorResponse(
    error: unknown,
    extra: Record<string, string>,
    fallback = 400,
  ): Response {
    if (error instanceof LegacyRpcError) {
      return errorJson(error.code, error.message, legacyStatus(error.code, fallback), extra);
    }
    if (error instanceof MethodError) {
      return errorJson(error.code, error.message, legacyStatus(error.code, fallback), extra);
    }
    return errorJson('internal', 'Gateway operation failed', 500, extra);
  }

  /** 旧 REST → canonical 方法；错误码映射回 0.4 */
  async function callMethod(
    method: string,
    params: Record<string, unknown>,
    principal: TenantPrincipal,
  ): Promise<unknown> {
    const response = await dispatcher.dispatchFor(
      { v: PROTOCOL_VERSION, id: randomUUID(), method, params },
      principal,
      'http',
    );
    if (response.ok) {
      rememberRunsStartResult(method, response.result);
      return response.result;
    }
    // 0.4 兼容：default tenant 未配置 session backend 时旧路径返回 invalid_request。
    if (
      response.error.code === 'internal' &&
      response.error.message === 'No session backend configured'
    ) {
      throw new LegacyRpcError('invalid_request', response.error.message);
    }
    const details = response.error.details as { legacy_code?: unknown } | undefined;
    const legacy =
      details && typeof details.legacy_code === 'string'
        ? (details.legacy_code as ProtocolError['code'])
        : response.error.code === 'invalid_params'
          ? 'invalid_request'
          : response.error.code === 'conflict'
            ? 'conflict'
            : (response.error.code as ProtocolError['code']);
    throw new LegacyRpcError(legacy, response.error.message);
  }

  /** POST /v1/rpc：信封校验 → dispatcher；方法错误 HTTP 200 + ok:false */
  async function handleRpc(
    req: Request,
    principal: TenantPrincipal,
    extra: Record<string, string>,
  ): Promise<Response> {
    const rpcFailure = (
      id: string,
      code: 'invalid_params' | 'payload_too_large',
      message: string,
      status: number,
    ): Response =>
      json({ v: PROTOCOL_VERSION, id, ok: false, error: { code, message } }, status, extra);

    let text: string;
    try {
      text = await req.text();
    } catch {
      return rpcFailure('', 'invalid_params', 'Failed to read request body', 400);
    }
    const bodyBytes = new TextEncoder().encode(text).byteLength;
    // file-ref-ux：`attachments.stage` 携带文件 base64（8 MiB 原始 ≈ 10.7 MiB），
    // 单独放宽到 12 MiB；其余方法仍按 maxBodyBytes。先按硬上限读入再按方法判，
    // 避免为 peek 方法名解析两遍大 JSON。
    const stageRpcMaxBody = 12 * 1024 * 1024;
    if (bodyBytes > Math.max(maxBodyBytes, stageRpcMaxBody)) {
      return rpcFailure('', 'payload_too_large', 'Request body too large', 413);
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return rpcFailure('', 'invalid_params', 'Invalid JSON', 400);
    }
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const method = (body as Record<string, unknown>).method;
      const limit = method === 'attachments.stage' ? stageRpcMaxBody : maxBodyBytes;
      if (bodyBytes > limit) {
        return rpcFailure('', 'payload_too_large', 'Request body too large', 413);
      }
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return rpcFailure('', 'invalid_params', 'Request body must be an object', 400);
    }
    const record = body as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : '';
    if (record.v !== PROTOCOL_VERSION) {
      return rpcFailure(id, 'invalid_params', 'v must be 1', 400);
    }
    if (id.length === 0) {
      return rpcFailure('', 'invalid_params', 'id is required', 400);
    }
    if (typeof record.method !== 'string' || record.method.length === 0) {
      return rpcFailure(id, 'invalid_params', 'method is required', 400);
    }

    const request: RpcRequest = {
      v: PROTOCOL_VERSION,
      id,
      method: record.method,
      ...(record.params !== undefined ? { params: record.params } : {}),
    };
    // M4 P1：engine.* 凭据闸——仅 Authorization Bearer。query token 已在入口拒（POST /v1/rpc），
    // node 不认 cookie；这里挡「回环匿名 admin 无 Bearer」路径（auth.enabled=true 但 node 未配
    // 显式 token 时 anonymous 仍成立）。denied 必记审计；未装配（auth 关）⇒ 不进此闸，零回归。
    if (engineAudit !== undefined && request.method.startsWith('engine.')) {
      if (!authorized(req)) {
        engineAudit.record({
          principalKey: principalAuditKey(principal),
          method: request.method,
          result: 'denied',
          reason: 'bearer_required',
        });
        return json(
          {
            v: PROTOCOL_VERSION,
            id,
            ok: false,
            error: {
              code: 'forbidden',
              message: 'engine.* requires Authorization: Bearer',
              details: { reason: 'bearer_required' },
            },
          },
          200,
          extra,
        );
      }
    }
    const response: RpcResponse = await dispatcher.dispatchFor(request, principal, 'http');
    if (response.ok) rememberRunsStartResult(request.method, response.result);
    return json(response, 200, extra);
  }

  function reconfigure(next: GatewayReconfigureOptions): void {
    // 先归一化再赋值：非法输入抛错时保留旧 allowlist（不做半更新）。
    if (next.allowedOrigins !== undefined) {
      allowedOrigins = normalizeAllowedOrigins(next.allowedOrigins);
    }
  }

  const serveOptions: Bun.Serve.Options<WsData> = {
    port: opts.port ?? DEFAULT_PORT,
    hostname,
    // 0 = 禁用空闲超时（已用 Bun 1.3.9 实测：SSE 12s 不中断）。
    // 事件流/WS 都是长连接；心跳仍负责穿透代理与检测死客户端。
    idleTimeout: opts.idleTimeout ?? 0,
    ...(tlsMaterial ? { tls: tlsMaterial } : {}),
    fetch: async (req, srv) => {
      const url = new URL(req.url);
      const path = url.pathname;
      const extra = corsHeaders(req, allowedOrigins);

      if (req.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: { Allow: 'GET, POST, OPTIONS', ...extra },
        });
      }

      if (!hostAllowed(req, hostname)) {
        return errorJson('invalid_host', 'Host header is not allowed', 403, extra);
      }
      // 0.61：显式凭据（Bearer token 与真实 token 比对通过）⇒ 跳过 Origin 白名单。
      // 依据是「谁在担保这个请求」：平台代理会为浏览器请求覆写 `Authorization`
      // （node token 不出网关），受信反代则由它自己校验来源；两者都不构成 CSRF 面 ——
      // 浏览器不会自动附加 Authorization。**cookie 路径没有这条豁免**（node 侧也不认 cookie）。
      if (!originAllowed(req, allowedOrigins, { credentialVerified: authorized(req) })) {
        return errorJson('forbidden_origin', 'Origin is not allowed', 403, extra);
      }

      const requestedProtocol =
        req.headers.get('x-vessel-protocol') ?? url.searchParams.get('protocol');
      if (requestedProtocol !== null && requestedProtocol !== String(PROTOCOL_VERSION)) {
        return errorJson(
          'unsupported_protocol',
          `Unsupported protocol version: ${requestedProtocol}`,
          426,
          extra,
        );
      }

      // 健康检查：/health 始终开放；远程模式下 /v1/health 也要求 token
      if (path === '/health' || path === '/v1/health') {
        if (path === '/v1/health' && allowRemote && !authorized(req)) {
          return errorJson('unauthorized', 'Missing or invalid token', 401, extra);
        }
        const base = {
          status: 'ok',
          clients: sseClients.size + wsClients.size,
          latest_seq: hub.latestSeq,
        };
        if (path === '/health') return json(base, 200, extra);
        return json(
          {
            ...base,
            protocol: protocolInfo,
            node: nodeInfo(),
            started_at: startedAt,
          },
          200,
          extra,
        );
      }

      // 0.35：本机 WebUI 自动连接。只在**回环 socket + 同源（或无 Origin）**时返回
      // 显式配置的 legacy token；永不下发启动时自动生成的临时 token，也不带任何 CORS 头。
      // 安全边界：本机任意进程都能直接拿到该 token（回环便利的固有代价）——这是
      // 本机使用便利，不是远程能力；远程监听仍必须显式 token + TLS。
      if (path === '/v1/local/token') {
        if (req.method !== 'GET') {
          return errorJson('method_not_allowed', 'Only GET is allowed', 405, { Allow: 'GET' });
        }
        if (!isLoopbackAddress(srv.requestIP(req)?.address)) {
          return errorJson('forbidden', 'Local token is only available on loopback', 403);
        }
        // 反代 / 通配监听时，客户端 IP 仍可能是回环；Host 也必须是回环，
        // 否则代理域名下的页面会拿到 token。
        const host = req.headers.get('host');
        let hostName: string | null = null;
        try {
          hostName = host === null ? null : new URL(`http://${host}`).hostname;
        } catch {
          hostName = null;
        }
        if (hostName === null || !isLoopbackHostname(hostName)) {
          return errorJson('forbidden', 'Local token requires a loopback Host', 403);
        }
        if (!sameOriginRequest(req)) {
          return errorJson('forbidden', 'Local token requires a same-origin request', 403);
        }
        // 只下发显式 legacy gateway token（serve.token / token_env / VESSEL_GATEWAY_TOKEN）。
        // `serve.tokens`-only 时 `auth.legacyToken` 是首条客户端 token，不在此暴露；
        // 未配置时内部生成的临时 token 也绝不泄露（404 让前端安静回退到手动表单）。
        const localToken = configuredToken;
        if (localToken === undefined) return json({ token: null }, 404);
        return json({ token: localToken }, 200);
      }

      const isWebSocket = (req.headers.get('upgrade') ?? '').toLowerCase() === 'websocket';

      // S7：federation 入站（独立 peer bearer；非该路径返回 null）。
      // q-fed-simple：pair 端点的无码同机判定需要 socket 事实（extra.peer_loopback）。
      const federationResponse = await federationRoute.handle(req, {
        ...extra,
        peer_loopback: isLoopbackAddress(srv.requestIP(req)?.address) ? '1' : '0',
      });
      if (federationResponse !== null) return federationResponse;

      // WS：/v1/events（/ws 为 0.1.0 兼容别名）。
      // ADR-053：token 不进 URL/query，只接受首帧 `{kind:'auth',token,since}`。
      // `?since=N` 仍保留为回放兼容参数；auth 首帧的 since 优先。
      if ((path === '/v1/events' || path === '/ws') && isWebSocket) {
        if (url.searchParams.has('token')) {
          return errorJson(
            'invalid_request',
            'WebSocket auth must use the first auth frame; token in query is not supported',
            400,
            extra,
          );
        }
        const upgraded = srv.upgrade(req, {
          data: {
            authed: false,
            since: parseSince(url.searchParams.get('since')),
            // 0.60：连接级回放也是「进程级全局流」，同样要显式 opt-in（?allow_global=1）。
            allowGlobal: readAllowGlobal(url.searchParams.get('allow_global')),
            alive: true,
            // 0.55 P0：反代密钥在 upgrade 时定值（首帧才带 token，来不及再判）。
            proxyAuthed: proxySecretAllowed(req, opts.proxySecret),
            viaProxy: req.headers.get('x-vessel-via') !== null,
            backpressure: new ClientBackpressure({
              high: WS_BACKPRESSURE_HIGH,
              low: WS_BACKPRESSURE_LOW,
            }),
          },
        });
        if (!upgraded) return errorJson('invalid_request', 'WebSocket upgrade failed', 400, extra);
        return;
      }

      // 0.48 M1：插件 HTTP 路由。插入点在 Host/Origin/protocol 与宿主路由之后、
      // 静态 SPA 之前；插件路径永不进入 serveStatic。冲突时路由表为空。
      // plugin-embed 契约 §4：`/plugins/<id>/ui/**` 是 embed 静态保留命名空间，
      // 动态路由永不命中这里（即使首段是可能绑定 `ui` 的 `:param`），保证平台
      // 代理白名单只会转发到静态服务。解码后再判，与 parsePath 的逐段解码一致。
      let pluginNamespacePath = path;
      try {
        pluginNamespacePath = decodeURIComponent(path);
      } catch {
        // 非法编码：保留原样，静态侧 parsePath 会拒。
      }
      const isPluginEmbedStaticPath = /^\/plugins\/[^/]+\/ui\//.test(pluginNamespacePath);
      if (opts.pluginHttp !== undefined && !isPluginEmbedStaticPath) {
        const pluginMatch = opts.pluginHttp.match(req.method, path);
        if (pluginMatch.kind === 'invalid') {
          return errorJson('invalid_request', 'Invalid request path', 400, extra);
        }
        if (pluginMatch.kind === 'match') {
          return handlePluginHttpRoute(req, url, pluginMatch, extra, srv);
        }
      }

      // 静态 web 公开（GET/HEAD；API 路径不参与）
      const isApiPath =
        path === '/v1' ||
        path.startsWith('/v1/') ||
        path === '/sessions' ||
        path === '/run' ||
        path === '/events' ||
        path === '/ws';
      if (!isApiPath && (req.method === 'GET' || req.method === 'HEAD')) {
        // 0.43：plugin UI 静态路由（在门户静态目录之前；未知 id / entry 直接 404）。
        if (path === '/plugins' || path.startsWith('/plugins/')) {
          // 懒激活：首次页面访问在取静态资源前 spawn（v1 不预激活）。
          const pluginId = pluginStaticId(path);
          if (pluginId !== null && opts.pluginHostManager !== undefined) {
            try {
              await opts.pluginHostManager.ensureActive(pluginId);
            } catch (error) {
              const code = pluginErrorCodeOf(error) ?? 'plugin_activation_failed';
              const unavailable =
                code === 'plugin_activation_failed' ||
                code === 'plugin_manifest_invalid' ||
                code === 'plugin_config_invalid';
              // 静态路由用 HTTP 语义：禁用 / 未知 404；激活期崩溃 503。
              // 契约错误码保留在 message 前缀，响应不泄漏 payload。
              return errorJson(
                unavailable ? 'not_found' : 'internal',
                `${code}: ${error instanceof Error ? error.message : String(error)}`,
                unavailable ? 404 : 503,
                extra,
              );
            }
          }
          const pluginResponse = await servePluginAsset(
            path,
            opts.pluginHostManager?.staticMounts() ?? [],
          );
          if (pluginResponse !== null) {
            for (const [key, value] of Object.entries(extra)) {
              pluginResponse.headers.set(key, value);
            }
            return pluginResponse;
          }
          return errorJson('not_found', `Not found: ${path}`, 404, extra);
        }
        const staticResponse = await serveStatic(path, opts.staticDir);
        if (staticResponse) {
          const contentType = staticResponse.headers.get('content-type') ?? '';
          if (contentType.includes('text/html')) {
            staticResponse.headers.set(
              'Content-Security-Policy',
              buildContentSecurityPolicy(req, allowedOrigins),
            );
          }
          for (const [key, value] of Object.entries(extra)) staticResponse.headers.set(key, value);
          return staticResponse;
        }
        // 非 API 的 GET/HEAD 不进入鉴权链：配了 staticDir（legacy `--serve`）时
        // 静态未命中可直接 404；拆分模式 node 不宿 WebUI（staticDir 置空），
        // `/`、SPA 与未知非 API 路径同样确定性 404，不要求 token（CONTRACT-0.49 §2.2/§5.1）。
        return errorJson('not_found', `Not found: ${path}`, 404, extra);
      }

      // DECISION-020 §R1.8：token 不进 URL（SSE EventSource 例外见上）。
      if (url.searchParams.has('token') && !queryTokenAllowed(req, path)) {
        return errorJson(
          'unauthorized',
          'token in query is only accepted for GET /v1/events; use Authorization: Bearer',
          401,
          extra,
        );
      }

      // 0.55 P0：反代密钥（opt-in）。配置之后，**无凭据**的请求不再因为「本监听在回环」
      // 被当成可信本机客户端；它必须由反代注入共享密钥头。带 token 的请求语义不变。
      if (opts.proxySecret !== undefined) {
        const rawToken = extractToken(
          req.headers.get('authorization'),
          queryTokenAllowed(req, path) ? url.searchParams.get('token') : null,
        );
        if (rawToken === null && !proxySecretAllowed(req, opts.proxySecret)) {
          // 文案必须能直接照做：说清缺哪个头、配置键叫什么、怎么走本机直连。
          return errorJson(
            'unauthorized',
            'proxy_secret_missing: 本监听要求反代密钥头 X-Vessel-Proxy-Secret（值取自 ' +
              'serve.proxy_secret_env 指向的环境变量）。反代 snippet: ' +
              'proxy_set_header X-Vessel-Proxy-Secret $vessel_proxy_secret; 本机直连请改用 ' +
              'Authorization: Bearer <serve.token>。',
            401,
            extra,
          );
        }
      }

      const principal = principalForRequest(req, url, path);
      if (!principal) {
        return errorJson('unauthorized', 'Missing or invalid token', 401, extra);
      }

      // 0.5：统一 RPC 入口（方法错误 HTTP 200 + ok:false）
      if (path === '/v1/rpc') {
        if (req.method !== 'POST') return methodNotAllowed(extra);
        return handleRpc(req, principal, extra);
      }

      // 0.3：durable / MCP（未注入 → 503 *_disabled）
      const durableResponse = await handleDurable(req, url, path, extra, principal);
      if (durableResponse) return durableResponse;
      const mcpResponse = await handleMcp(req, path, extra, principal);
      if (mcpResponse) return mcpResponse;

      // 0.4：metrics / feishu / evals（未注入 → 稳定错误码）
      const metricsResponse = await handleMetrics(req, path, extra, principal);
      if (metricsResponse) return metricsResponse;
      const feishuResponse = await handleFeishu(req, path, extra, principal);
      if (feishuResponse) return feishuResponse;
      const evalsResponse = await handleEvals(req, url, path, extra, principal);
      if (evalsResponse) return evalsResponse;

      // SSE：只读事件流（EventSource 无法带 header，使用 ?token=）
      if ((path === '/v1/events' || path === '/events') && req.method === 'GET') {
        // 0.54 B1：SSE 的时间线读路径没实现 —— 明确拒绝，不给半截流。
        // 理由：`start()` 是同步的，而时间线分页读是 async；更要紧的是「只发一页历史、
        // 不接实时尾」会让客户端把「这一页之后没有事件」当成事实。宁可报错。
        if (url.searchParams.get('after_timeline_seq') !== null) {
          return errorJson(
            'timeline_unavailable',
            'after_timeline_seq is WS-only: SSE timeline replay is not implemented (use WS)',
            501,
            extra,
          );
        }
        const since = parseSince(url.searchParams.get('since'));
        // 分段回放（additive，与 WS `until_seq` 同义）：只回放 `seq <= until_seq`。
        const until = parseSince(url.searchParams.get('until_seq')) || undefined;
        const sseRunId = url.searchParams.get('run_id') ?? undefined;
        const sseSessionId = url.searchParams.get('session_id') ?? undefined;
        const typeList = (url.searchParams.get('types') ?? '')
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        // 空列表等价于未提供；条目以 `*` 结尾按前缀匹配。
        const sseTypes = typeList.length > 0 ? typeList : undefined;
        // 0.60：进程级全局流必须显式 opt-in（同 WS 侧 allow_global）。
        const sseAllowGlobal = readAllowGlobal(url.searchParams.get('allow_global'));
        // P0：SSE 写订阅前同 WS 口径校验（设计稿 §3.1②；run_id 同校验，不可解析⇒not_found）。
        if (sessionAuthz.enabled) {
          const deny = (code: 'forbidden' | 'not_found', message: string) =>
            errorJson(code, message, code === 'forbidden' ? 403 : 404, extra);
          if (sseAllowGlobal && !sessionAuthz.canUseGlobal(principal)) {
            return deny('forbidden', 'allow_global requires an admin principal');
          }
          if (sseSessionId !== undefined || sseRunId !== undefined) {
            const target =
              sseSessionId ??
              (sseRunId !== undefined ? await resolveRunSession(sseRunId) : undefined);
            if (target === undefined) return deny('not_found', 'Session not found');
            try {
              await sessionAuthz.canReadSession(principal, target);
            } catch {
              return deny('not_found', 'Session not found'); // benign: fail-closed
            }
          } else if (sseTypes !== undefined && !sessionAuthz.canUseGlobal(principal)) {
            return deny('forbidden', 'types-only subscription requires an admin principal');
          }
        }
        // 回放期局部归属（在 start 里按 seq 顺序重建）；实时事件回落到全局 LRU。
        let sseReplaySessions: ReadonlyMap<string, string> = new Map();
        const accepts = (event: RunEvent): boolean => {
          // 0.49 C5：不按 tenant_id 过滤；run_id / session_id / types 过滤保留。
          // 与出站补齐共用 `resolveEventSession`（见 WS 侧同款注释）。
          return acceptsEvent(
            event,
            { runId: sseRunId, sessionId: sseSessionId, types: sseTypes },
            (target) => resolveEventSession(target, sseReplaySessions),
            { allowGlobal: sseAllowGlobal },
          );
        };
        let controller: SseController | undefined;
        let state: SseClientState | undefined;
        const stream = new ReadableStream<unknown>(
          {
            start(ctrl) {
              controller = ctrl;
              const clientState: SseClientState = {
                backpressure: new ClientBackpressure({
                  high: SSE_HIGH_WATER_FRAMES,
                  low: SSE_LOW_WATER_FRAMES,
                }),
                unacked: 0,
                onClose: () => sseClients.delete(ctrl),
                accepts,
              };
              state = clientState;
              sseClients.set(ctrl, clientState);

              // 先算窗口再写 hello：hello.from_seq 必须是本次实际会发送的第一条。
              // 分段回放（additive `until_seq`）：窗口终点裁到 until，窗口之后仍由
              // pull 一路拉到最新（SSE 本来就是前向分批回放，不是「尾部窗口之后就丢」）。
              // 窗口预算与 WS 侧同一份实现（`replay-budget.ts`）：结构优先 + 动态预算，
              // 两处调用点不允许各自维护一套口径。
              const source = hub.since(since);
              const bounded =
                until === undefined ? source : source.filter((item) => item.seq <= until);
              sseReplaySessions = buildRunSessions(bounded);
              const window = tailReplayWindow(
                bounded.filter((item) => accepts(item.event)),
                (item) => outboundEventFrame(item, sseReplaySessions).encoded,
              );
              const fromSeq = window.frames[0]?.item.seq ?? emptyFromSeq(until);
              writeSse(ctrl, clientState, 'retry: 3000\n\n');
              writeSse(ctrl, clientState, `data: ${JSON.stringify(helloFrame(fromSeq))}\n\n`);
              // 0.55：这里不再补发缺口帧（那一帧已随 `timeline_source` 删除）。
              // SSE 只有老路径，客户端按 seq 连续性自己判断漏了哪段。

              // 窗口内已序列化，pull 时直接复用；窗口外的新事件再按需序列化。
              const windowFrames = new Map<number, string>();
              for (const frame of window.frames) {
                windowFrames.set(frame.item.seq, `data: ${frame.encoded}\n\n`);
              }
              const cursor = window.frames[0]?.item.seq ?? hub.latestSeq + 1;
              clientState.replay = {
                // 有界回放：从保留窗口的第一条开始，而不是从 since 全量重放。
                cursor,
                batch: SSE_REPLAY_BATCH,
                accepts,
                // 窗口外的那一段同样走唯一出站序列化点（补齐 + 编码），
                // 不能直接 `serializeEventFrame(item)` —— 那会绕过会话归属补齐。
                encode: (item) =>
                  windowFrames.get(item.seq) ??
                  `data: ${outboundEventFrame(item, sseReplaySessions).encoded}\n\n`,
              };
              if (cursor > hub.latestSeq) clientState.replay = undefined;
            },
            pull() {
              if (!controller || !state) return;
              state.unacked = 0;
              pumpSseReplay(controller, state, hub);
              resetSseDropState(controller, state);
            },
            cancel() {
              if (controller) sseClients.delete(controller);
            },
          },
          { highWaterMark: SSE_HIGH_WATER_FRAMES },
        );
        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            ...extra,
          },
        });
      }

      // 会话列表（/sessions 为 0.1.0 兼容别名）
      if ((path === '/v1/sessions' || path === '/sessions') && req.method === 'GET') {
        try {
          return json(await callMethod('sessions.list', {}, principal), 200, extra);
        } catch (error) {
          return legacyErrorResponse(error, extra);
        }
      }

      // 工具列表（不含 handler）
      if (path === '/v1/tools' && req.method === 'GET') {
        try {
          return json(await callMethod('tools.list', {}, principal), 200, extra);
        } catch (error) {
          return legacyErrorResponse(error, extra);
        }
      }

      // 运行列表（内存内当前进程）
      if (path === '/v1/runs' && req.method === 'GET') {
        const sessionFilter = url.searchParams.get('session_id');
        try {
          return json(
            await callMethod(
              'runs.list',
              sessionFilter !== null ? { session_id: sessionFilter } : {},
              principal,
            ),
            200,
            extra,
          );
        } catch (error) {
          return legacyErrorResponse(error, extra);
        }
      }

      // 提交运行（异步；事件流负责结果）
      if (path === '/v1/runs' && req.method === 'POST') {
        const body = await readJsonBody(req, maxBodyBytes, extra);
        if (body instanceof Response) return body;
        try {
          return json(await callMethod('runs.start', body, principal), 202, extra);
        } catch (error) {
          return legacyErrorResponse(error, extra);
        }
      }

      // 运行状态 / 取消
      const runMatch = path.match(/^\/v1\/runs\/([^/]+)(\/cancel)?$/);
      if (runMatch) {
        const runId = decodeURIComponent(runMatch[1] ?? '');
        const isCancel = Boolean(runMatch[2]);
        if (isCancel && req.method === 'POST') {
          try {
            return json(await callMethod('runs.cancel', { run_id: runId }, principal), 200, extra);
          } catch (error) {
            return legacyErrorResponse(error, extra, 404);
          }
        }
        if (!isCancel && req.method === 'GET') {
          try {
            const result = (await callMethod('runs.get', { run_id: runId }, principal)) as {
              run?: unknown;
            };
            return json(result.run ?? result, 200, extra);
          } catch (error) {
            return legacyErrorResponse(error, extra, 404);
          }
        }
        return errorJson('method_not_allowed', 'Method not allowed', 405, extra);
      }

      // 权限应答
      const permissionMatch = path.match(/^\/v1\/permissions\/([^/]+)$/);
      if (permissionMatch && req.method === 'POST') {
        const requestId = decodeURIComponent(permissionMatch[1] ?? '');
        const body = await readJsonBody(req, maxBodyBytes, extra);
        if (body instanceof Response) return body;
        const decision = body.decision;
        if (decision !== 'allow' && decision !== 'deny') {
          return errorJson('invalid_request', "decision must be 'allow' or 'deny'", 400, extra);
        }
        try {
          return json(
            await callMethod(
              'permission.respond',
              {
                request_id: requestId,
                decision,
                ...(body.remember === true ? { remember: true } : {}),
                ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
              },
              principal,
            ),
            200,
            extra,
          );
        } catch (error) {
          return legacyErrorResponse(error, extra, 404);
        }
      }

      // ask（旧名 ask_user）应答（answers=[] 表示取消）
      const askMatch = path.match(/^\/v1\/ask\/([^/]+)$/);
      if (askMatch && req.method === 'POST') {
        const requestId = decodeURIComponent(askMatch[1] ?? '');
        const body = await readJsonBody(req, maxBodyBytes, extra);
        if (body instanceof Response) return body;
        if (!Array.isArray(body.answers)) {
          return errorJson('invalid_request', 'answers must be an array', 400, extra);
        }
        try {
          return json(
            await callMethod(
              'ask.respond',
              { request_id: requestId, answers: body.answers },
              principal,
            ),
            200,
            extra,
          );
        } catch (error) {
          return legacyErrorResponse(error, extra, 404);
        }
      }

      // 0.1.0 兼容：阻塞式 /run 已删除（0.27）。
      // gateway 不再持有 run 记录，无法等待终态；app 侧执行生命周期归 AgentService。
      // 旧客户端改用 `POST /v1/runs`（202 + 事件流）。
      if (path === '/run' && req.method === 'POST') {
        return errorJson(
          'method_not_allowed',
          'POST /run is removed; use POST /v1/runs (async) and subscribe to events',
          405,
          extra,
        );
      }

      return errorJson('not_found', `Not found: ${path}`, 404, extra);
    },
    websocket: {
      data: {} as WsData,
      open(ws) {
        if (ws.data.pluginWs !== undefined) {
          pluginWsClients.add(ws);
          ws.data.pluginWs.begin(ws);
          return;
        }
        // 0.55：从这一刻起这本账就存在了 —— 哪怕它一帧都没发出去就断，
        // `close` 里也要有一条能对得上「谁、什么时候、为什么」的记录。
        ws.data.openedAt = Date.now();
        ws.data.connId = randomBytes(4).toString('hex');
        connStats(ws);
        ws.data.alive = true;
        if (ws.data.authed) {
          replayTo(ws);
          return;
        }
        ws.data.authTimer = setTimeout(() => {
          if (!ws.data.authed) closeWsBy(ws, 4401, 'auth timeout', 'server_protocol');
        }, authTimeoutMs);
        const timer = ws.data.authTimer as { unref?: () => void };
        timer.unref?.();
      },
      message(ws, message) {
        if (ws.data.pluginWs !== undefined) {
          ws.data.pluginWs.message(message);
          return;
        }
        void handleWsMessage(ws, message);
      },
      close(ws, code, reason) {
        if (ws.data.pluginWs !== undefined) {
          pluginWsClients.delete(ws);
          ws.data.pluginWs.clientClose(code, reason);
          return;
        }
        if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
        wsClients.delete(ws);
        logWsClosed(ws, code, reason);
      },
      pong(ws) {
        if (ws.data.pluginWs !== undefined) {
          ws.data.pluginWs.pong();
          return;
        }
        ws.data.alive = true;
      },
    },
  };

  const localOnly = opts.localOnly === true;
  let server: Bun.Server<WsData> | undefined;
  if (!localOnly) {
    try {
      server = Bun.serve<WsData>(serveOptions);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to start gateway on ${hostname}:${opts.port ?? DEFAULT_PORT}: ${detail}`,
        { cause: error },
      );
    }
  }

  const actualPort = server?.port ?? (localOnly ? 0 : (opts.port ?? DEFAULT_PORT));

  // R-5 残余面根治（q-spawn-hardening）：node 主监听建立即清 HANDLE_FLAG_INHERIT。
  // 此前仅 hub/engine 池/agent-owner 接线，node 主监听漏网：WMI 失败回退路
  // （spawnDetachedClean → Bun.spawn detached）与运行期懒激活 plugin-host /
  // bash async 子进程都出生在本监听之后，未防护即继承本端口，node 非优雅死亡
  // 留僵尸端口。与 hub/server.ts 接线同形；localOnly 无监听（port 0）为 no-op。
  guardListenerInheritance(actualPort, server);

  // 心跳：WS 发 ping（客户端回 pong 或 {kind:'pong'}），SSE 发注释行。
  // 本地 dispatcher 无连接，不启动心跳。
  const heartbeat = localOnly
    ? undefined
    : setInterval(() => {
        for (const ws of [...wsClients]) {
          if (!ws.data.alive) {
            closeWsBy(ws, 1001, 'heartbeat timeout', 'server_heartbeat');
            wsClients.delete(ws);
            continue;
          }
          ws.data.alive = false;
          sendFrame(ws, { v: PROTOCOL_VERSION, kind: 'ping', node_id: nodeId, ts: Date.now() });
          // 心跳复位背压丢弃记账（0.54 B1 起不再补发 `gap` 帧，见 `drainWsGap`）。
          drainWsGap(ws);
        }
        for (const [ctrl, state] of [...sseClients]) {
          resetSseDropState(ctrl, state);
          writeSse(ctrl, state, ': ping\n\n');
        }
      }, heartbeatMs);
  (heartbeat as { unref?: () => void } | undefined)?.unref?.();

  /** 关闭路径的异常只记 stderr，不阻断后续清理 */
  function reportStopError(action: string, error: unknown): void {
    // 0.60：单行 key=value（同一套排版口），`action` 保留原始动作名以便对时间线。
    logEvent('error', 'gateway.stop.failed', { action, error });
  }

  function closeWsClients(): void {
    for (const ws of wsClients) {
      try {
        // 0.55：drain 也是「谁关的」的一种，走记账出口（`close_by: 'server_drain'`）。
        closeWsBy(ws, 1001, 'server stopping', 'server_drain');
      } catch (error) {
        reportStopError('close websocket', error);
      }
    }
    wsClients.clear();
  }

  /** 0.48 M3：关闭全部插件 WS（独立于事件连接）。 */
  function closePluginWsClients(): void {
    for (const ws of pluginWsClients) {
      try {
        ws.close(1001, 'server stopping');
      } catch (error) {
        reportStopError('close plugin websocket', error);
      }
    }
    pluginWsClients.clear();
  }

  function closeSseClients<T>(clients: Map<SseController, T>): void {
    for (const ctrl of clients.keys()) {
      try {
        ctrl.close();
      } catch (error) {
        reportStopError('close event stream', error);
      }
    }
    clients.clear();
  }

  async function shutdown(): Promise<void> {
    if (heartbeat !== undefined) clearInterval(heartbeat);

    // DR15-1：退出步永久进度日志（挂起时最后一条 start 即挂点；复验可实证哪步慢）。
    const emit: ShutdownStepEmit = (level, event, fields) => logEvent(level, event, fields);

    // 0.27：执行生命周期归 app / AgentService —— gateway 只退订、关连接。
    // 这里不再清队列、不中断 active run、不等终态。
    await runShutdownStep(emit, 'gateway.unsubscribe_flush', async () => {
      try {
        unsubscribe();
      } catch (error) {
        reportStopError('unsubscribe events', error);
      }
      try {
        unsubscribeTimelineTail?.();
      } catch (error) {
        reportStopError('unsubscribe timeline tail', error);
      }
      try {
        // 0.55：退订后把窗口里剩的**发出去**再关连接（发不出去也无所谓：记录已在盘上，
        // 客户端带游标重连就能拉到）。这一步必须早于 `closeWsClients`，否则每一帧都会
        // 撞上「连接已关」。
        flushTimelineTail('stop');
      } catch (error) {
        reportStopError('flush timeline tail', error);
      }
      try {
        unsubscribeInteractions();
      } catch (error) {
        reportStopError('unsubscribe interactions', error);
      }
    });

    await runShutdownStep(emit, 'gateway.close_clients', async () => {
      closeWsClients();
      closePluginWsClients();
      closeSseClients(sseClients);
    });

    if (server) {
      try {
        // DR15-1 挂点修复：Bun 1.3.9 的 server.stop(true) 会等「活跃连接」关完才
        // resolve（平台侧 0.58 先例实证：长连接不关就等不完）——残余 SSE/半闭 WS/
        // keep-alive HTTP 任何一条都能把退出链永久挂死（ISSUE-DR15-1：drain 成功 +
        // 监听已闭后进程不自死）。listener 在 stop() 发起时已关，quiesce 已由
        // beginDrain 保证，这里只是关连接：有界等待，到点 best-effort 推进后续
        // 退出步，残余连接随 process.exit 一起终止。
        await raceShutdownTimeout(
          emit,
          'gateway.server.stop',
          () => server.stop(true),
          SERVER_STOP_TIMEOUT_MS,
        );
      } catch (error) {
        reportStopError('stop http server', error);
      }
    }
  }

  let stopPromise: Promise<void> | undefined;

  return {
    port: actualPort,
    url: `${scheme}://${hostname}:${actualPort}`,
    token,
    nodeId,
    protocol: protocolInfo,
    tls: tlsMaterial !== undefined,
    reconfigure,
    notifyPluginChanged: broadcastPluginChanged,
    rpc: dispatcher.dispatch,
    rpcAs: (request, principal) => dispatcher.dispatchFor(request, principal, 'local'),
    manifest,
    stop() {
      stopPromise ??= shutdown();
      return stopPromise;
    },
  };
}
