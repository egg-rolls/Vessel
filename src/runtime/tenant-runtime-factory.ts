/**
 * 每 tenant 执行面（0.5 A-6 / DECISION-010 §13.2）。
 *
 * `buildTenantRuntime()` 构造一个 tenant 的独立 bundle：
 *   config / provider / session / runStore / 共享 pluginHost + plugins /
 *   trace / metrics / redactor / sessionControl / feishu / MCP。
 * Stage 4：bundle 不持长期 WorkingContext / ExecutionUnit；profile 注册到传入的
 * per-node `Runtime`，`bundle.runtime` 是按 session 解析 EU 的门面。
 *
 * 一个 node 恰好构造一个 bundle（`--serve` 与本地模式共用），它是唯一执行面：
 * 单 EventStream / SessionStore / PluginHost / MetricsControl / scheduler。
 *
 * @module vessel/tenant-runtime-factory
 */

import { join } from 'node:path';
import { createInboxMemberBodyContribution, type ModelRefErrorInfo } from '@vessel-agent/agent';
import {
  deriveSessionMeta,
  FileProjectionCache,
  isPlaceholderTitle,
} from '@vessel-agent/core/session';
import type { EngineClient } from '@vessel-agent/engine-client';
import {
  type ConfigSources,
  DEFAULT_TIMELINE_OPTIONS,
  type DefaultModelIdentity,
  type EnvInjectionConfig,
  isSensitiveKey,
  publishConfigLoaded,
  resolveEnvCadence,
  resolveEnvChannel,
  type VesselConfig,
} from '../../packages/config/src/index';
import {
  alignMessageSeqs,
  appendCompactionIndex,
  appendCompactionStub,
  buildCompactionIndexEntry,
  type CompactionIndexEntry,
  type ContextSummarizer,
  createDefaultTraceRedactor,
  createProjectionCursor,
  createResumeMarkerRegistry,
  createRunJournalFactory,
  createSessionBreaker,
  type EventStream,
  estimateTokens,
  extendProjection,
  formatCompactionStub,
  InProcessScheduler,
  installPluginsIntoHost,
  type LLMProvider,
  type Logger,
  MemoryPluginHost,
  MemoryWorkingContext,
  type Message,
  NON_BLOCKING_TOOLS,
  noopLogger,
  type Plugin,
  type PluginHost,
  type PluginSurfaceKind,
  type ProjectionCursor,
  type ResumeMarkerRegistryState,
  type RunEvent,
  type RunJournalFactory,
  type RunnableAgent,
  type RunRecordStore,
  type Runtime,
  type RuntimePermissionConfig,
  type Scheduler,
  type SessionStore,
  sessionDirPath,
  startDeadline,
  type TenantPaths,
  type TenantRuntimeProfile,
  type TraceRedactor,
} from '../../packages/core/src/index';
import { TimelineEventLog } from '../../packages/core/src/timeline/read-port';
import {
  type PluginHostManager,
  runShutdownStep,
  type ShutdownStepEmit,
} from '../../packages/serve/src/index';
import { ownerSelfCard } from '../agent/self-card';
import type { FeishuChannelLike, MetricsControlLike } from '../cli/control-plane-types';
import { startupConfigActor } from '../config/config-actor';
import { emptyResponsePolicyOf } from '../config/empty-response-settings';
import { normalizeLegacyToolName } from '../config/legacy-tool-names';
import { DEFAULT_NEVER_AUTO_APPROVE, mergeNeverAutoApprove } from '../config/permission-defaults';
import { visionSettingsOf } from '../config/vision-settings';
import { resolveDataDir } from '../data/data-paths';
import { resolveAgentCwd } from '../data/path-resolution';
import { reportShutdownFailure } from '../gateway/shutdown-report';
import type { MockScenarioName } from '../mock/scenarios';
import {
  createEventStream,
  createMetricsCollector,
  disposeMetrics,
  type MetricsFactory,
} from '../observability/observability-wiring';
import { noteStartup, noteStartupMax, timeStartup } from '../observability/startup-timing';
import {
  composeTraceRedactors,
  installTrace,
  pruneTenantTrace,
  type TraceControl,
  type TraceRecorderFactory,
} from '../observability/trace-wiring';
import type { UsageChunkPhase } from '../observability/usage-log';
import { createUsageLogRecorder, type UsageLogControl } from '../observability/usage-log-wiring';
import { createUsagePricing } from '../observability/usage-pricing';
import { createFeishuFromConfig, stopFeishuChannel } from '../plugin/feishu-wiring';
import { installMcp, type McpControl, type McpPluginLike } from '../plugin/mcp-wiring';
import {
  buildPluginConfigMap,
  declarativePluginEntries,
  withPluginConfig,
} from '../plugin/plugin-config';
import { registerInProcessPluginEntries } from '../plugin/plugin-host-assembly';
import { type PluginDescriptor, PluginLoader } from '../plugin/plugin-loader';
import { resolvePluginSelection, warnExternalPluginsOnce } from '../plugin/plugin-selection';
import { FileLeaseService } from '../run/lease-service';
import { closeRunRecordStore, createRunRecordStore } from '../run/run-record-store-factory';
import { createSessionControl, type SessionControl } from '../session/session-control';
import { createSessionStore } from '../session/session-factory';
import { withSessionWriteLock } from '../session/session-lock-runtime';
import {
  createTimelineDualWrite,
  createTimelineLegacyBroadcastGate,
  type TimelineDualWrite,
  type TimelineLegacyBroadcastGate,
  type TimelinePublication,
} from '../session/timeline-dual-write';
import { createTimelineSessionLog, type TimelineSessionLog } from '../session/timeline-session-log';
import { createMcpEngineFromConfig, type McpEngineShell } from '../tools-engine/mcp-engine-wiring';
import { syncBasicToolsEngineWiring, syncCallbackToolsEngineWiring } from '../tools-engine/wiring';
import { createProvider } from './provider-factory';
import { includeReasoningFor, liveIncludeReasoningFor } from './reasoning';

/** 构造一个 tenant 执行面的输入 */
export interface BuildTenantRuntimeOptions {
  tenantId: string;
  /**
   * Stage 4：per-node Runtime。tenant profile 注册到它，per-session EU 经
   * `getOrCreateExecutionUnit` 取得；bundle 不再自己构造 ExecutionUnit。
   */
  runtime: Runtime;
  /** 已合并 tenant overlay 的配置 */
  config: VesselConfig;
  /**
   * 活配置 env_injection getter（P2 热加载）：EU 的 envCadence / envChannel 端口每请求
   * 求值 ⇒ 热改 env_injection 下一请求生效（修启动快照冻结）。缺省 ⇒ 读 options.config
   * 快照（旧 caller 零回归）。
   */
  getEnvInjection?: () => EnvInjectionConfig | undefined;
  /**
   * 活配置 getter（q-subscription-script，hot-gate 同族修复）：doc-subscription 插件
   * 安装配置注入 liveConfig（cadence / channel / scripts 每请求求值）。缺省 ⇒ 插件读
   * install 快照（旧 caller 零回归）。
   */
  getLiveConfig?: () => VesselConfig | undefined;
  tenantPaths: TenantPaths;
  /** config.loaded 事件的来源（缺省空） */
  configSources?: ConfigSources;
  /** 用户/项目配置路径（config.get.paths） */
  configPaths?: { user: string; project: string };
  /** tenant overlay 命中的叶子键（config snapshot） */
  tenantOverlayKeys?: string[];
  /** session 写锁（0.15）；缺省 memory 后端关闭，其余开启 */
  sessionLocks?: boolean;
  /**
   * 是否安装 trace（本地写意图）。false 时不创建 trace / 不写 events。
   * 默认 false：仅供 --serve 的只读执行面显式开启。
   */
  writeTrace?: boolean;
  /** 启动前按 trace 保留策略 prune；默认 false（本地 bootstrap 自己处理） */
  pruneTrace?: boolean;
  useMock?: boolean;
  /** mock 场景（仅 useMock）；缺省时 provider-factory 走 MemoryLLMProvider */
  mockScenario?: MockScenarioName;
  headless?: boolean;
  /**
   * ask：交互 REPL、serve/gateway 与 headless（落盘后挂起）都注册。
   * `ui.askUser: false` 可关闭（0.15）。
   */
  registerAskUser?: boolean;
  loader?: PluginLoader;
  nodeId: string;
  /** host owner 的初始 sessionId；缺省随机 UUID（serve 每 tenant 独立） */
  sessionId?: string;
  metricsFactory?: MetricsFactory;
  traceFactory?: TraceRecorderFactory;
  /** 共享 / 注入的 ext redactor；缺省从 loader 加载 */
  redactor?: TraceRedactor;
  /** 诊断 logger（0.10 R2-14）；缺省 noop，CLI / serve 注入 stderr logger */
  logger?: Logger;
  clock?: () => number;
  loadMcpModule?: () => Promise<unknown | null>;
  loadFeishuModule?: () => Promise<unknown | null>;
  feishuTransport?: unknown;
  /**
   * 0.28 F2：渠道成员被 TTL 回收后复活所需的 Team id。
   * Team 由 bootstrap 的 `createAgentServiceWiring` 在 bundle 之后才建出来，
   * 所以这里是晚绑定 getter（与 localHuman / localMember 同口径）；缺省不复活。
   */
  resolveFeishuTeamId?: () => string | undefined;
  /**
   * 0.28：飞书渠道执行面所需的 `AgentService`，同样是晚绑定 getter。
   * bundle（含渠道）先于 `createAgentServiceWiring` 构造；渠道在 `start()` 时求值。
   * 缺省时渠道 `start()` 保持显式失败（禁止静默降级）。
   */
  resolveFeishuService?: () => unknown;
  /**
   * tools-engine P2：engine-client（装配层注入）。installPluginsIntoHost 之后按白名单
   * 就地换转发 handler + 喂注册表；缺省 = 不接线（in-process 直执行，库用法零变化）。
   */
  engineClient?: EngineClient;
}

/** 一个 tenant 的完整执行面 */
export interface TenantRuntimeBundle {
  tenantId: string;
  config: VesselConfig;
  tenantPaths: TenantPaths;
  configSources: ConfigSources;
  configPaths?: { user: string; project: string };
  tenantOverlayKeys: string[];
  provider: LLMProvider;
  providerName: string;
  /** 启动时的 provider 模型快照（装配期一次性消费；热应用后的活值读 config / profile） */
  providerModel: string;
  /**
   * 启动时的缺省模型身份 ref（第 6 修 SPAWN-02）：宿主缺省 / spawn 继承用它，
   * 展示面用 providerModel（wire）。热应用后的活值经 applyDefaultModel 下发。
   */
  providerModelRef: string;
  providerBaseUrl: string;
  /**
   * 节点缺省模型热应用入口（P0-1 D4 批准；P1-w2d 泛化到 provider/models 全域，
   * 装配层内部字段，不上 wire、不进 core）。原地改已注册 owner profile 的 `.model`：
   * **新 EU** 创建时即用新值；live EU 的 model 是构造期只读快照（前缀不变量），
   * 续接 run 仍用旧值，换模型须 rotate / 重启。`next` = 校验通过的重载配置：
   * 提供时同步重建 registry 快照 + 清 provider 缓存（多厂商路由 / 凭证 / promptCache
   * 随下一具 body/EU/run 生效）；缺省时只改 profile.model（兼容旧调用点）。
   * 不同步 `providerModel` 字段：它只在装配期被解构一次（bootstrap），无运行期消费者。
   */
  applyProviderModel: (model: string, next?: VesselConfig) => void;
  /**
   * P3 收紧（两面重构 §11.1）：ModelRef 纯校验（gateway agents/sessions 参数闸）。
   * 未命中注册表且无 legacy 透传 → 结构化错误（code/ref/message/candidates）；
   * mock 模式缺省。q-error-e2（§3.6）：string 拍扁改结构化透传。
   */
  validateModelRefDetailed?: (ref: string) => ModelRefErrorInfo | undefined;
  /**
   * 缺省模型身份热应用预览（第 6 修 SPAWN-03）：registry 存在时注入，
   * config scope 用它按运行期同口径（legacyPresent 单向闸）解析 from/to 身份；
   * mock 模式缺省（runner 回落只读保守口径）。
   */
  previewDefaultModel?: (next: VesselConfig) => DefaultModelIdentity | undefined;
  /**
   * P1-w2d（w1a 接缝）：install 之后对 capabilityManifest 非空的 in-process 插件调
   * `registerInProcessPlugin`，把 RPC / 贡献面登记进宿主 PluginRpcRegistry。
   * 由装配层在 `createPluginHostManager` 之后调用（cli gateway / bootstrap local）；
   * generic 接线，不依赖具体插件包存在。`config` 用于 enabled / trust_ui 判定。
   * 返回已登记插件的 `plugins.list` 基础行（name = descriptor.name，与 contributions
   * 键 manifest.id 一致是契约 §1 承重）：provider 类能力插件不在 bundle.plugins 里，
   * 调用方须把这些行并入 base 列表并按 name 去重，否则贡献面没有行可合并。
   */
  registerInProcessPlugins: (
    manager: PluginHostManager,
    config: VesselConfig,
  ) => Array<{ name: string; enabled: boolean }>;
  /**
   * 生命周期审计（q-plugin-lifecycle §6.1）：install 期实际登记的注册面（插件名 → 种类集）。
   * 真源 = 宿主注册行为；catalog / 热应用据此推导 per-capability 生命周期。
   * provider / 工厂类不经 installPluginsIntoHost，缺省（推导按结构判据 restart）。
   */
  pluginSurfaces: ReadonlyMap<string, ReadonlySet<PluginSurfaceKind>>;
  /** tenant 独立事件流（trace / metrics 只订阅它） */
  events: EventStream;
  /** runtime 事件出口；与 tenant 流同一实例 */
  runtimeEvents: EventStream;
  session: SessionStore;
  pluginHost: PluginHost;
  /**
   * 0.27：每 tenant 唯一 `InProcessScheduler`（spec §5.1）。
   * 装配层只在这里构造一次；`AgentService` 的所有执行都经它的 executor。
   */
  scheduler: Scheduler;
  /**
   * per-session 门面：每次 run/resume 按 session_id 解析本 tenant 的
   * ExecutionUnit（Stage 4）。不再是一个长期存活的 EU 实例。
   */
  runtime: RunnableAgent;
  /** ADR-098 C2：本 tenant 的租约服务；memory 后端 / 关闭 sessionLocks 时缺省 */
  leaseService?: FileLeaseService;
  /** 0.34 Stage 3：seeded create（seed=compact）压缩摘要器（与 tenant 上下文共用） */
  summarizer?: ContextSummarizer;
  /** 0.34 S4 / R7：按 session 取带熔断的摘要器（与 `summarizer` 同分桶） */
  summarizerForSession?: (sessionId: string) => ContextSummarizer;
  runStore?: RunRecordStore;
  /**
   * 0.52 S1a：进程退出时武装的续跑标记注册表。
   *
   * 退出路径把标记 arm 进来后，RunJournal 每次保存会话状态都会把它合并回去，
   * 避免 settle 期间被打断 run 的终态保存把标记冲掉。
   */
  resumeMarkers: ResumeMarkerRegistryState;
  /**
   * 0.52 S1c：启动恢复要在「卡片被准入」之后清掉 `resume_after_restart`，
   * 而标记的唯一写口是 RunJournal —— 装配层把工厂一起交出来，
   * 启动侧只用 `transient({ runId: 'manual' }).saveSessionState()` 这一条。
   */
  journalFactory: RunJournalFactory;
  /**
   * 0.18：会话事件**唯一持久化端口**（0.54 stop-write：时间线实现，`events.ndjson` 不再写）。
   *
   * 需要「写 + 读」的几处（停摆会话终态 / 通知注入 / ask 恢复 / 种子消息 / 会话删除）拿它。
   */
  eventLog?: TimelineSessionLog;
  /**
   * 0.54 stop-write：会话事件的**只读口**（`TimelineEventLog`，类型上没有 `append`）。
   *
   * 读方（EU 历史投影 / idle 压缩 / 读回判定 / 两张卡 / `sessions.events` / `event_cursor`）
   * 只拿它；写入只有 `journalFactory` 一条路。memory 后端或只读执行面 ⇒ 字段不存在。
   */
  timelineLog?: TimelineEventLog;
  /**
   * 0.54 A：会话 timeline 双写旁路（ADR-105 §11）。
   *
   * 缺省（没有事件日志 / memory 后端，即 writesEventLog=false）⇒ 字段不存在 ⇒
   * `sessions.get.event_cursor` **不带** timeline 四字段（不报假零）。
   */
  timelineDualWrite?: TimelineDualWrite;
  trace?: TraceControl;
  metrics?: MetricsControlLike;
  /**
   * q-gateway-run-level-usage-log（slice 2b）：run 级 usage 写入器控制面。
   * `usageLog.enabled=false` ⇒ 字段不存在（与 trace/metrics 同风格：关掉即无句柄）。
   */
  usageLog?: UsageLogControl;
  /** 组合后的 redactor（core 默认 + ext）；live hub / gateway 使用同一实例 */
  redactor: TraceRedactor;
  /** 0.18：未组合的 ext redactor；factory 透传给所有 tenant（缺省无 ext） */
  extRedactor?: TraceRedactor;
  sessionControl: SessionControl;
  /** 本 bundle 使用的插件扫描器（0.12：`gateway.reload` 刷新缓存） */
  pluginLoader: PluginLoader;
  plugins: Plugin[];
  mcpPlugin?: McpPluginLike;
  mcp?: McpControl;
  /** tools-engine P2 批次 2：engine 模式 host shell（bootstrap onReady 重启对账用）。 */
  mcpShell?: McpEngineShell;
  feishu?: FeishuChannelLike;
  /**
   * 幂等关闭。`drain: false` 用于调用方已先 `await gateway.stop()` 的场景：
   * gateway 已完成 interrupt('shutdown') + 5s 等待，避免重复限时等待。
   */
  close(options?: { drain?: boolean }): Promise<void>;
}

function tenantSessionsDbPath(tenantRoot: string): string {
  return join(tenantRoot, 'sessions.db');
}

/**
 * C4（AI 命名）：命名约束写在 system 提示词里，输出再经 `sanitizeGeneratedTitle` 清洗。
 * 不新增配置键；模型 / 超时沿用当前 tenant provider。
 */
const SESSION_TITLE_SYSTEM_PROMPT =
  'Give this conversation a title: 3-7 words, at most 40 characters. ' +
  "Make it imperative and follow the user's language. " +
  'No quotes, no markdown, no trailing punctuation. Do not answer the question. ' +
  'Reply with the title only.';

/**
 * C4：命名请求的完成预算（金丝雀终验 issue-②）。
 *
 * 此前是 64：reasoning 模型（deepseek-reasoner / 思考模式 qwen 等）的思维链与正文
 * **共用** max_tokens 预算，64 token 全被思考耗尽 → `content` 为空 → 清洗得空串 →
 * 静默放弃，会话永远卡在 Untitled。标题正文本身 ≤40 字符，2048 给思维链留足余量
 * （与压缩 reduce 的 SUMMARIZER_REDUCE_MAX_TOKENS 同量级）；即便仍被耗尽 / 超时，
 * 下面还有派生标题兜底，不再静默放弃。
 */
const SESSION_TITLE_MAX_TOKENS = 2048;
/**
 * C4：命名请求的截止时间。命名是 run.completed 后的 fire-and-forget 补名，不阻塞
 * run 终态；reasoning 模型首 token 延迟高，5s 经常不够（超时 = 又一条静默放弃路径），
 * 放宽到与压缩摘要同口径的 15s。
 */
const SESSION_TITLE_TIMEOUT_MS = 15_000;

/**
 * per-session 摘要器缓存上限（slice 2b）。
 *
 * 每 session 一个绑定 `session_id` 的摘要器（compaction 行归因用）；摘要器本身是
 * 闭包，但缓存若随历史 session 无限增长就是泄漏。超限按插入序淘汰最旧一条——
 * 被淘汰的 session 下次压缩时重建（熔断状态随之重置，与「会话久未活动」同义）。
 */
const SUMMARIZER_SESSION_CACHE_MAX = 512;

/** 去掉首尾引号 / 反引号（含中英文引号） */
function stripWrappingQuotes(value: string): string {
  return value
    .replace(/^["'`“”‘’]+/, '')
    .replace(/["'`“”‘’]+$/, '')
    .trim();
}

/**
 * C4：清洗 AI 生成的标题 —— trim → 去首尾引号 / 反引号 → 去 `Title:` 前缀
 * → 折叠空白 → 去句末标点 → 按码点截 40。返回空串表示放弃（保留派生标题）。
 *
 * 入参容错：provider 可能给 undefined / null（无 content），一律当空串放弃，
 * 绝不把非字符串值 stringify 成 'undefined' 落库。清洗后若仍是占位 / 脏值
 * （空 / 'Untitled' / 'undefined' / 'null'）同样放弃 —— 这些绝不能成为会话名。
 */
export function sanitizeGeneratedTitle(raw: string | undefined | null): string {
  if (typeof raw !== 'string') return '';
  let title = stripWrappingQuotes(raw);
  title = title.replace(/^title\s*[:：]\s*/i, '').trim();
  // `Title: "Foo"` 这类组合：去前缀后再剥一次引号。
  title = stripWrappingQuotes(title);
  title = title.replace(/\s+/g, ' ').trim();
  title = title.replace(/[.,;:!?。，；：！？…]+$/u, '').trim();
  const codePoints = Array.from(title);
  title = (codePoints.length > 40 ? codePoints.slice(0, 40).join('') : title).trim();
  return isPlaceholderTitle(title) ? '' : title;
}

/**
 * C4：命名输入 —— 首条真实 user 消息（跳过 `vessel:` 注入与压缩摘要），
 * 取前 500 码点；没有可用输入返回 undefined。
 */
function firstUserInputForTitle(messages: Message[]): string | undefined {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    if (message.compaction_summary === true) continue;
    if (message.name?.startsWith('vessel:') === true) continue;
    const input = Array.from(message.content).slice(0, 500).join('').trim();
    if (input !== '') return input;
  }
  return undefined;
}

/** 单条消息渲染上限（字符）；超出只保留前缀，避免单条工具结果独占分块预算。 */
const SUMMARIZER_MAX_MESSAGE_CHARS = 12_000;
const SUMMARIZER_MAX_CHUNK_TOKENS = 48_000;
const SUMMARIZER_MIN_CHUNK_TOKENS = 2_000;
const SUMMARIZER_PARTIAL_MAX_TOKENS = 1024;
const SUMMARIZER_REDUCE_MAX_TOKENS = 2048;
/** C3：单次摘要请求的上限；超时由 provider 请求自身取消，不阻塞请求组装。 */
const SUMMARIZER_TIMEOUT_MS = 15_000;

/**
 * 压缩摘要的固定段落，按此顺序输出。
 *
 * 为什么固定：压缩后模型只能看到一条 system 摘要，段落稳定才能快速定位
 * 「正在做什么 / 卡在哪 / 关键值是多少」；部分摘要与 reduce 也沿用同一模板，
 * 合并时不会因段落漂移丢信息。摘要文本本身原样进入摘要消息与
 * `message.compaction` 事件，这里只约束模型输出，不做二次改写。
 */
const SUMMARY_SECTIONS = [
  '目标',
  '当前用户要求（原话）',
  '约束',
  '已完成',
  '进行中',
  '阻塞',
  '决策',
  '相关文件',
  '下一步',
  '关键值',
] as const;

/** 组装摘要提示：任务说明 + 固定段落 + 必须保留的事实。 */
function summaryPrompt(task: string): string {
  return [
    task,
    'Output only the summary. Use exactly these sections in this order, each as a markdown heading "## <section>"; write "（未提及）" under a section with no content:',
    SUMMARY_SECTIONS.map((section) => `## ${section}`).join('\n'),
    "Under 当前用户要求（原话）, quote the user's most recent explicit request as close to their original wording as possible.",
    'Preserve decisions, file paths, tool names and results, and open tasks. Put concrete values (ids, counts, thresholds, paths, versions) under 关键值.',
  ].join(' ');
}

const SUMMARY_SYSTEM_PROMPT = summaryPrompt('Summarize the conversation for context compaction.');
const PARTIAL_SYSTEM_PROMPT = summaryPrompt(
  'Summarize this part of a longer conversation for context compaction.',
);
const REDUCE_SYSTEM_PROMPT = summaryPrompt(
  'Combine the ordered partial summaries into one conversation summary for context compaction.',
);

/**
 * 渲染一条消息。`reasoning_content` 不进入摘要（与事件流一致）。
 * tool 结果与 assistant 的工具调用必须带上标识，否则摘要丢失工具名/参数。
 */
function renderSummarizerMessage(message: Message): string {
  const content = message.content ?? '';
  let rendered: string;
  if (message.role === 'tool') {
    rendered = `[tool:${message.tool_call_id ?? ''}] ${content}`;
  } else if (message.role === 'assistant') {
    const calls = (message.tool_calls ?? []).map(
      (call) => `[tool_call:${call.function?.name ?? ''}] ${call.function?.arguments ?? ''}`,
    );
    rendered = [`[assistant] ${content}`, ...calls].join('\n');
  } else {
    rendered = `[${message.role}] ${content}`;
  }
  return rendered.length > SUMMARIZER_MAX_MESSAGE_CHARS
    ? `${rendered.slice(0, SUMMARIZER_MAX_MESSAGE_CHARS)}\n[truncated]`
    : rendered;
}

/** 按渲染后文本的估算 token 分组；单条超出预算时独占一块。 */
function chunkSummarizerTranscript(rendered: string[], budget: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentTokens = 0;
  for (const text of rendered) {
    const tokens = estimateTokens(text);
    if (current.length > 0 && currentTokens + tokens > budget) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(text);
    currentTokens += tokens;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** 截断到估算 token 预算（预算按 token，字符数不固定）。 */
function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

/** C3：把当前窗口的已有摘要并入 system 提示，要求合并而非重写。 */
function withPreviousSummary(system: string, previous: string | undefined): string {
  if (previous === undefined || previous.trim() === '') return system;
  return `${system}\n\nMerge the existing summary; do not drop its facts.\n\nExisting summary:\n${previous}`;
}

/**
 * 一次摘要 provider 调用的用量样本（slice 2b 接线；**只度量，不改摘要行为**）。
 *
 * `chunk_total` 按**本次压缩的 provider 调用总数**计：单块=1；多块=`chunks + 1`（含 reduce），
 * `chunk_index` 从 0 递增，reduce 为最后一条。
 */
export interface SummarizerUsageSample {
  model: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  chunk_index: number;
  chunk_total: number;
  chunk_phase: UsageChunkPhase;
}

/**
 * 用当前 provider 生成真实上下文摘要（0.6.1 E3，0.14.4 分块）。
 *
 * 单块：一次摘要调用（输出预算见 C3；有旧摘要时合并）。
 * 多块：每块一次部分摘要（≤1024），再 reduce 一次（同一输出预算，只在此合并旧摘要）。
 * 分块失败写占位标记继续；reduce 失败拼接部分摘要；全部失败返回空串，
 * 由 core 回退占位摘要。
 *
 * **不改 `ContextSummarizer` 类型/签名**（契约 §3 注）：用量注入走**本模块私有**的
 * `createSummarizerCore`，对外的 `createContextSummarizer` 签名保持 `(resolve)` 不变；
 * 需要归因的装配点用 `createUsageReportingSummarizer`（同文件新符号，零跨包。
 *
 * `onUsage`：每次 provider.chat 返回后回调一次用量样本，**不参与摘要结果**；
 * 回调抛错被吞掉（度量绝不改变压缩行为）。
 */
function createSummarizerCore(
  resolve: () => { provider: LLMProvider; model: string },
  onUsage?: (sample: SummarizerUsageSample) => void,
): ContextSummarizer {
  const summarize = async (
    system: string,
    user: string,
    maxTokens: number,
    phase: { chunk_index: number; chunk_total: number; chunk_phase: UsageChunkPhase },
  ): Promise<string> => {
    // P1-w2d：消费与 EU 同一 resolveModel 结果（mock 为常量闭包）——默认模型热应用
    // 后压缩跟随同一厂商，不加独立压缩模型字段（契约 §2.5）。
    const { provider, model } = resolve();
    // 0.64：摘要调用很可能发生在「只有这一次挂起的 await」的时刻（上下文压缩期间
    // 没有别的定时器），`AbortSignal.timeout` 在这种空闲事件循环里可能不触发 ⇒ 挂死。
    const deadline = startDeadline(SUMMARIZER_TIMEOUT_MS);
    try {
      const response = await provider.chat({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: maxTokens,
        temperature: 0,
        signal: deadline.signal,
      });
      if (onUsage !== undefined) {
        try {
          onUsage({
            model,
            ...(response.usage !== undefined ? { usage: response.usage } : {}),
            chunk_index: phase.chunk_index,
            chunk_total: phase.chunk_total,
            chunk_phase: phase.chunk_phase,
          });
        } catch {
          // 度量绝不改变压缩行为（钩子内部另行降级）。
        }
      }
      return typeof response.content === 'string' ? response.content : '';
    } finally {
      deadline.dispose();
    }
  };

  return async (messages, options) => {
    const rendered = messages.map(renderSummarizerMessage);
    const chunkBudget = Math.min(
      SUMMARIZER_MAX_CHUNK_TOKENS,
      Math.max(SUMMARIZER_MIN_CHUNK_TOKENS, Math.floor(options.maxTokens / 8)),
    );
    const chunks = chunkSummarizerTranscript(rendered, chunkBudget);
    if (chunks.length === 0) return '';

    // C3：输出预算随被移除内容的规模增长；无 removedTokens 时沿用旧上限。
    const maxOutputTokens =
      options.removedTokens !== undefined
        ? Math.max(2048, Math.min(8192, Math.floor(options.removedTokens / 8)))
        : Math.max(128, Math.min(options.maxTokens, SUMMARIZER_REDUCE_MAX_TOKENS));

    if (chunks.length === 1) {
      try {
        return await summarize(
          withPreviousSummary(SUMMARY_SYSTEM_PROMPT, options.previousSummary),
          chunks[0]?.join('\n\n') ?? '',
          maxOutputTokens,
          { chunk_index: 0, chunk_total: 1, chunk_phase: 'chunk' },
        );
      } catch {
        return '';
      }
    }

    const partials: string[] = [];
    let succeeded = 0;
    for (const [index, chunk] of chunks.entries()) {
      try {
        partials.push(
          await summarize(
            PARTIAL_SYSTEM_PROMPT,
            chunk.join('\n\n'),
            SUMMARIZER_PARTIAL_MAX_TOKENS,
            // +1：多块时最后还有一次 reduce，总量按「本次压缩的 provider 调用数」计。
            { chunk_index: index, chunk_total: chunks.length + 1, chunk_phase: 'chunk' },
          ),
        );
        succeeded += 1;
      } catch {
        partials.push(`[partial summary unavailable: chunk ${index + 1}]`);
      }
    }
    if (succeeded === 0) return '';

    const joined = partials.join('\n\n');
    try {
      return await summarize(
        withPreviousSummary(REDUCE_SYSTEM_PROMPT, options.previousSummary),
        joined,
        maxOutputTokens,
        { chunk_index: chunks.length, chunk_total: chunks.length + 1, chunk_phase: 'reduce' },
      );
    } catch {
      return truncateToTokenBudget(joined, maxOutputTokens);
    }
  };
}

/**
 * 真实上下文摘要器（对外签名不变：`ContextSummarizer` 契约）。
 *
 * 需要按调用归因用量（usage-log slice 2b）时用 `createUsageReportingSummarizer`。
 */
export function createContextSummarizer(
  resolve: () => {
    provider: LLMProvider;
    model: string;
  },
): ContextSummarizer {
  return createSummarizerCore(resolve);
}

/**
 * 带用量回调的摘要器（usage-log slice 2b·additive 新符号）。
 *
 * 与 `createContextSummarizer` 同一实现；差别只有每次 provider.chat 后回调样本。
 * 之所以另开一个符号而不是加形参：契约定「不改 `ContextSummarizer` 签名」，且
 * 回调需要 `chunk_phase` 这类只有摘要闭包内部才知道的阶段信息。
 */
export function createUsageReportingSummarizer(
  resolve: () => { provider: LLMProvider; model: string },
  onUsage: (sample: SummarizerUsageSample) => void,
): ContextSummarizer {
  return createSummarizerCore(resolve, onUsage);
}

/** 每 tenant 的上下文配置（含真实 summarizer）；供 owner 与成员共用。 */
function contextConfigFor(config: VesselConfig, summarizer: ContextSummarizer | undefined) {
  return {
    maxTokens: config.context?.maxTokens,
    maxMessages: config.context?.maxMessages,
    autoCompact: config.context?.autoCompact,
    compactThreshold: config.context?.compactThreshold,
    // q-tool-result-whitelist：原样透传（undefined ⇒ core 内置默认；显式 [] ⇒ 关闭）。
    ...(config.context?.toolResultWhitelist !== undefined
      ? { toolResultWhitelist: config.context.toolResultWhitelist }
      : {}),
    ...(summarizer !== undefined ? { summarizer } : {}),
  };
}

/**
 * 0.8.2 Wave 2B1：runtime 共用的 resolved 权限配置。
 *
 * 老配置兼容：用户 YAML 的 `auto_approve` / `never_auto_approve` 里可能仍写着工具**旧名**
 * （`ask_user` / `pii.reveal`）—— 统一由 `normalizeLegacyToolName` 换算成现行名。
 *
 * 表在 `src/legacy-tool-names.ts`（适配层），真源是 core 的
 * `packages/core/src/runtime/tool-name.ts::TOOL_NAME_ALIASES`（注册表的别名解析与这里同源）。
 * 不换算的后果正是 L-011 那类事故的另一面：注册侧改了、选择侧不认，而且没有报错，
 * 用户当年选的「always / never」静默失效。
 */
export function resolveRuntimePermission(
  config: VesselConfig,
  headless: boolean,
): RuntimePermissionConfig {
  return {
    default: headless ? 'allow' : 'ask',
    // E7：配置持久化的 always 规则 + 运行时始终免确认的非阻塞工具（NON_BLOCKING_TOOLS
    // 单一真源，core permission-policy；perm-F3：运行期 never 豁免与写入面 guard 同源）。
    autoApprove: [
      ...new Set([
        ...(config.permission?.autoApprove ?? []).map(normalizeLegacyToolName),
        ...NON_BLOCKING_TOOLS,
      ]),
    ],
    // 0.27 配置级保险 + q-never-safety-floor 安全地板：显式配置只增不删——
    // mergeNeverAutoApprove 恒并入 DEFAULT_NEVER_AUTO_APPROVE（perm-F1 单源，含 pii_reveal），
    // 显式列表（含空数组）不再能移除安全键；热应用（replaceRules 整体替换）从这里取
    // union 后集合，必须与成员 wiring 同源。
    neverAutoApprove: mergeNeverAutoApprove(config.permission?.neverAutoApprove).map(
      normalizeLegacyToolName,
    ),
  };
}

/** `drainActiveRuns` 结果：无 run / 已终态 / 超时 / 运行时无 interrupt */
export type DrainOutcome = 'idle' | 'interrupted' | 'timeout' | 'unsupported';

export interface DrainActiveRunsOptions {
  /** active run id 集合；run 终态事件由订阅方删除 */
  activeRuns: Set<string>;
  /** ExecutionUnit.interrupt */
  interrupt?: (reason: 'shutdown') => void;
  logger: Logger;
  tenantId: string;
  timeoutMs?: number;
  /** 测试注入：等待下一次轮询 */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * 0.10 R2-18：关闭前的软中断。调用方先 `interrupt('shutdown')`（checkpoint 落
 * interrupted，可 `--resume-run`），再限时等待 active run 从集合中消失。
 * 超时只 warning，不阻断关闭。
 */
export async function drainActiveRuns(options: DrainActiveRunsOptions): Promise<DrainOutcome> {
  if (options.activeRuns.size === 0) return 'idle';
  if (!options.interrupt) {
    options.logger.warn('shutdown drain: no interrupt hook for active runs', {
      runs: options.activeRuns.size,
    });
    return 'unsupported';
  }

  options.interrupt('shutdown');

  const timeoutMs = options.timeoutMs ?? 5000;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;

  while (options.activeRuns.size > 0 && now() < deadline) {
    await sleep(25);
  }
  if (options.activeRuns.size > 0) {
    options.logger.warn('shutdown drain timed out', {
      runs: [...options.activeRuns],
    });
    return 'timeout';
  }
  return 'interrupted';
}

/**
 * 把一次 timeline 发布还原成事件流里的 `RunEvent`（ADR-105 §3 I2 的新发布点）。
 *
 * 形状与旧链路广播的事件同形（`type` / `run_id` / `ts` / `data`）：UI 与订阅者不需要知道
 * 这条事件是从哪条链路来的。**不写 `seq` 字段** —— `RunEvent.seq` 是 trace 的 run 内序号，
 * timeline seq 是会话内持久序号，两者不是一套编号（ADR-105 §9 R7），混用会造出第二套 seq。
 */
function publicationToRunEvent(publication: TimelinePublication): RunEvent {
  const data = publication.data;
  return {
    type: publication.type,
    run_id: publication.run_id,
    ts: publication.ts,
    data: (data === undefined || data === null ? {} : data) as RunEvent['data'],
  };
}

/**
 * 构造一个 tenant 的独立执行面。
 * 失败时释放本函数获取的锁；调用方负责释放传入的锁。
 */
export async function buildTenantRuntime(
  options: BuildTenantRuntimeOptions,
): Promise<TenantRuntimeBundle> {
  const { tenantId, config, tenantPaths } = options;
  const useMock = options.useMock ?? false;
  const headless = options.headless ?? false;
  const loader = options.loader ?? new PluginLoader();
  const logger = options.logger ?? noopLogger;

  const backend = config.session?.backend ?? 'file';
  if (options.pruneTrace === true) {
    try {
      await pruneTenantTrace({ config, tenantPaths });
    } catch (error) {
      console.warn(
        `⚠ Failed to prune trace for tenant "${tenantId}": ${
          error instanceof Error ? error.message : error
        }`,
      );
    }
  }

  // ADR-098 C2：SessionLease 接管 session 级写排他；memory 后端或无写意图时缺省
  // 不创建（EU / 事件日志端口缺省为 no-op，行为等同现状）。
  const leaseConfig = (config as { lease?: { ttlMs?: number; renewMs?: number } }).lease;
  const sessionLocksEnabled = options.sessionLocks ?? backend !== 'memory';
  const leaseService = sessionLocksEnabled
    ? new FileLeaseService({
        tenantDir: tenantPaths.root,
        tenantId,
        ...(leaseConfig?.ttlMs !== undefined ? { ttlMs: leaseConfig.ttlMs } : {}),
        ...(leaseConfig?.renewMs !== undefined ? { renewMs: leaseConfig.renewMs } : {}),
        logger,
      })
    : undefined;

  const runStore = createRunRecordStore(config, {
    tenantRunsDir: tenantPaths.runs_dir,
    tenantId,
  });
  // §7.4 legacyPresent：provider.* 有非 default 层来源（与 registry-store 同口径）。
  const legacyPresent = Object.entries(options.configSources ?? {}).some(
    ([key, source]) => (key === 'provider' || key.startsWith('provider.')) && source !== 'default',
  );
  const resolvedProvider = await timeStartup(
    'runtime.provider',
    // q-credential-hot-reload：活配置端口透传 registry wiring（reasoning-unify
    // getLiveConfig 同族）⇒ legacy 链凭证热改下一请求生效，不依赖 applyConfig 差分。
    createProvider(
      config,
      loader,
      useMock,
      options.mockScenario,
      legacyPresent,
      options.getLiveConfig,
    ),
  );
  const { provider, providerName, providerModel, providerModelRef, providerBaseUrl, registry } =
    resolvedProvider;
  // 0.51：opt-in 计价；两面重构 §10.1 合并视图（entry.pricing 按 wire 名覆盖 pricing.models）。
  const pricing = createUsagePricing(config.pricing, config.models?.entries);

  // q-gateway-run-level-usage-log（slice 2b）：写入器 + 三钩子；事件订阅在 `events`
  // 建好后挂（`usageLog.attach`）。`usageLog.enabled=false` ⇒ undefined（零副作用）。
  const usageLog = createUsageLogRecorder({ config, dataDir: tenantPaths.root });

  // P1-w2d：summarizer 与 EU 消费同一 resolveModel（默认热应用后压缩跟随）；
  // mock 无 registry → 常量闭包，与今天逐字等价。
  const resolveSummarizerModel =
    registry !== undefined
      ? () => registry.resolveModel(undefined)
      : () => ({ provider, model: providerModel });
  const summarizer = createContextSummarizer(resolveSummarizerModel);
  // R7：熔断按 session 分桶；owner / 成员共享同一份计数，`force` 由 core 传入。
  //
  // slice 2b：compaction 行要能归因到会话 ⇒ 每 session 一个**绑定了 session_id** 的
  // 摘要器；熔断状态仍与旧实现同口径（同 session 多次取用共享一份）。缓存按插入序
  // 上限淘汰，避免长跑进程按历史 session 数无限增长。usage 关掉时退回单实例（旧路径
  // 逐字等价，零多余分配）。
  const sharedSummarizerForSession =
    usageLog === undefined ? createSessionBreaker(summarizer) : undefined;
  const summarizerBySession = new Map<string, ContextSummarizer>();
  const summarizerForSession = (sessionId: string): ContextSummarizer => {
    if (sharedSummarizerForSession !== undefined) return sharedSummarizerForSession(sessionId);
    const cached = summarizerBySession.get(sessionId);
    if (cached !== undefined) return cached;
    const hooks = usageLog?.hooks;
    const base =
      hooks === undefined
        ? summarizer
        : createUsageReportingSummarizer(resolveSummarizerModel, (sample) => {
            hooks.noteCompaction({ ...sample, session_id: sessionId });
          });
    const withBreaker = createSessionBreaker(base)(sessionId);
    if (summarizerBySession.size >= SUMMARIZER_SESSION_CACHE_MAX) {
      const oldest = summarizerBySession.keys().next().value;
      if (typeof oldest === 'string') summarizerBySession.delete(oldest);
    }
    summarizerBySession.set(sessionId, withBreaker);
    return withBreaker;
  };
  // 0.54 B（ADR-105 §3 I2 端到端）：timeline 写入开启时，旧链路的广播**降级为发送缓冲**。
  //
  // 顺序有讲究：闸门必须在 `events` 第一次被交出去之前包好，否则早退的订阅者会拿到
  // 未受控的流。R1 E-N2：闸门与写者**同一判据** `writesEventLog`（dualWrite 键已删，
  // 显式写它的安装由 config 校验启动 fail-loud 拒收）——部分 timeline 块（如只调
  // chunkFlushMs）不再让闸门缺席 ⇒ 双发 / I2 旁路消除。
  const timelineOptions = config.timeline ?? DEFAULT_TIMELINE_OPTIONS;
  const writesEventLog = options.writeTrace === true && backend !== 'memory';
  // 只有「真会装双写端口」时才装闸门：没有事件日志 / memory 后端 ⇒ 一个都不建。
  const broadcastGate: TimelineLegacyBroadcastGate | undefined = writesEventLog
    ? createTimelineLegacyBroadcastGate({ logger })
    : undefined;
  const rawEvents = createEventStream(config);
  const events: EventStream =
    broadcastGate !== undefined ? broadcastGate.wrap(rawEvents) : rawEvents;
  // q-gateway-run-level-usage-log（slice 2b）：run 生命周期 / `llm.request` 由事件流驱动
  // （compaction·title 两行不经过事件流，改在调用点直接落）。退订 + 收口在 close() 里。
  usageLog?.attach(events);
  // 0.27（spec §5.1）：每 tenant 唯一 scheduler，装配层只在此处构造。
  // 所有 body / owner / 成员的执行都经它的 executor，不再有第二套队列。
  // 未配置项沿用 core 缺省（无并发上限 / 队列 100 / per-body 串行），符合 spec §5.1「默认无上限」。
  // 注意：`DEFAULT_SCHEDULER_OPTIONS.maxConcurrency` 仍是 1（0.2 遗留），这里**不用**它兜底。
  const scheduler = new InProcessScheduler({
    ...(config.scheduler?.maxConcurrency !== undefined
      ? { maxConcurrency: config.scheduler.maxConcurrency }
      : {}),
    ...(config.scheduler?.maxQueueSize !== undefined
      ? { maxQueueSize: config.scheduler.maxQueueSize }
      : {}),
    ...(config.scheduler?.perBodySerial !== undefined
      ? { perBodySerial: config.scheduler.perBodySerial }
      : {}),
    events,
  });

  // 0.10 R2-18：只跟踪真实在跑的 run（包装 `ExecutionUnit.run/resume`），
  // 不从事件推断——测试 / gateway 也会发布合成的 run.started，按事件跟踪会让
  // shutdown 白等 5s。
  const activeRuns = new Set<string>();
  let activeRunSeq = 0;
  const trackActive = <T>(promise: Promise<T>): Promise<T> => {
    activeRunSeq += 1;
    const token = `inflight-${activeRunSeq}`;
    activeRuns.add(token);
    void promise
      .finally(() => {
        activeRuns.delete(token);
      })
      .catch(() => {
        // 原 promise 的拒绝由调用方处理；这里只为清理跟踪标记
      });
    return promise;
  };

  // 事件流由 cli 的 `createGatewayEventHub({ streams: [...] })` 直接消费，
  // bundle 不再向 hub 注册（T3 单流）。
  const session = createSessionStore(config.session, {
    tenantSessionsDir: tenantPaths.sessions_dir,
    tenantSessionsDbPath: tenantSessionsDbPath(tenantPaths.root),
    tenantId,
  });
  // 0.54 stop-write：**会话事件的唯一持久化落点 = 时间线**。
  //
  // `sessions/<id>/events.ndjson` 从 0.54 起就不再被写；0.55 连它的读写代码一起删掉了
  // （旧格式会话 = `legacy_session_unsupported`，见 `timeline/legacy-format.ts`），
  // `SessionEventLog` 这份实现也不存在了。所以装配层没有任何旧日志对象可建。
  //
  // `timeline.dual_write` 键已随 R1 E-N2 删除：时间线是**唯一**落盘口，没有「关」的
  // 状态。显式写它的安装由 config 校验在启动时 fail-loud 拒收（validateTimeline，
  // readFrom 已删键同先例），装配层不再需要 warn「ignored」。
  // 0.54（ADR-105 §3 I2）：`onPublish` 是**唯一的对外发布出口** —— 写者在 WAL/块
  // fsync 之后才回调它，所以「UI 能看见的事件」的可见性由 timeline 的持久化决定。
  // `publicationGate` 把那条广播扣成发送缓冲：写者 fsync 之后才放行给 UI。
  const timelineDualWrite: TimelineDualWrite | undefined = writesEventLog
    ? createTimelineDualWrite({
        sessionsDir: tenantPaths.sessions_dir,
        ...(timelineOptions.chunkFlushMs !== undefined
          ? { chunkFlushMs: timelineOptions.chunkFlushMs }
          : {}),
        ...(timelineOptions.archiveIntervalMs !== undefined
          ? { archiveIntervalMs: timelineOptions.archiveIntervalMs }
          : {}),
        // 发布点：写者 fsync 之后回调 ⇒ 发到**底层**事件流（不能回到闸门，否则自我循环）。
        onPublish: (publication) => {
          try {
            rawEvents.publish(publicationToRunEvent(publication));
          } catch {
            // 发布通道失败不影响落盘（数据已 fsync；实现侧还会再兜一层指标）
          }
        },
        ...(broadcastGate !== undefined ? { publicationGate: broadcastGate } : {}),
        logger,
      })
    : undefined;
  timelineDualWrite?.installExitFlush();
  /**
   * 0.54 stop-write：**读口**（没有 `append`）。
   *
   * 所有读链路（EU 的 `loadStoredHistory` / `archiveReadbackAvailability`、idle 压缩、
   * `context_usage` / `system_context` 两张卡、`sessions.events`、`event_cursor`）从这里
   * 读；写入只有 `journalFactory`（经时间线写者）。
   *
   * `settle` 接双写旁路的 `flushSession`：块级 WAL 的活动块在内存里，不等它封块就读会
   * 少一段在飞 chunk。旧格式会话会抛 `legacy_session_unsupported` —— 读口自己吞掉并降级为
   * 「直接读磁盘」，随后由 `read()` / `heads()` 自己把这条错误报给用户（不能当成空会话）。
   */
  const timelineLog: TimelineEventLog | undefined = writesEventLog
    ? new TimelineEventLog({
        dir: tenantPaths.sessions_dir,
        logger,
        ...(timelineDualWrite !== undefined
          ? {
              settle: async (sessionId?: string) => {
                if (sessionId === undefined) return;
                await timelineDualWrite.flushSession(sessionId);
              },
            }
          : {}),
      })
    : undefined;
  /**
   * 0.54 stop-write：**唯一持久化端口**（读口 + 时间线写者拼起来的 `SessionEventLogPort`）。
   *
   * 需要写的几处（停摆会话终态 / 通知注入 / ask 恢复 / 种子消息 / 会话删除）拿它；
   * EU 的读路径只拿上面那个没有 `append` 的读口 —— 权限差别在类型上。
   */
  const eventLog: TimelineSessionLog | undefined =
    timelineLog !== undefined
      ? createTimelineSessionLog({
          read: timelineLog,
          ...(timelineDualWrite !== undefined ? { dualWrite: timelineDualWrite } : {}),
        })
      : undefined;
  const sessionControl = createSessionControl({
    session,
    paths: tenantPaths,
    events,
    ...(runStore ? { runStore } : {}),
    ...(eventLog ? { eventLog } : {}),
  });

  // ── 插件 ──────────────────────────────────────
  const declarativePlugins = declarativePluginEntries(config);
  /** E1：插件名 → 安装配置（显式 plugins[].config 覆盖声明式条目） */
  const pluginConfigs = buildPluginConfigMap(
    config.plugins,
    declarativePlugins,
    resolveAgentCwd(config),
    resolveDataDir(config),
    config.envInjection,
    options.getLiveConfig,
  );
  const pluginSelection = resolvePluginSelection(
    loader,
    config.plugins,
    Boolean(process.env.VESSEL_DEBUG),
    declarativePlugins,
  );
  // 默认集里的外部插件以完整进程权限运行：启动时告警一次（stderr）。
  warnExternalPluginsOnce(pluginSelection.external);
  const defaultPluginNames = pluginSelection.names;

  const plugins: Plugin[] = [];
  // P1-w2d：capabilityManifest 非空的 in-process 插件（非 provider 类；provider 类由
  // wiring 收集）——install 后经 bundle.registerInProcessPlugins 登记 RPC / 贡献面。
  const inProcessCapabilityPlugins: Array<{ descriptor: PluginDescriptor; plugin: Plugin }> = [];
  const pluginLoadEvents: Array<{
    type: 'plugin.loaded' | 'plugin.failed';
    data: Record<string, unknown>;
  }> = [];
  for (const name of defaultPluginNames) {
    const descriptor = loader.list().find((candidate) => candidate.name === name);
    const category = descriptor?.category ?? 'unknown';
    // 逐个插件计时（明细行里一条一个 key）：插件全是动态 import，谁慢要能指名道姓。
    const pluginStartedAt = performance.now();
    const plugin = await loader.load(name);
    noteStartup(`plugin.load.${name}`, performance.now() - pluginStartedAt);
    noteStartupMax(`plugin.load.max`, performance.now() - pluginStartedAt);
    if (plugin) {
      // E1：配置在 install 时透传（host 路径直接传；非 host 路径见 ExecutionUnit）。
      // 航司装配边界（airline S1，设计稿 §2）：managementOnly 纯管理插件留航司行政，
      // 不入执行 pluginHost 安装名单（tools/blocks 不进 run）；管理面 RPC/贡献面仍经
      // 下方 inProcessCapabilityPlugins 收集 → registerInProcessPluginEntries 双面桥
      // 现链登记（单 manager / 单 reloader 不变，零第二 config→execution 路径）。
      if (descriptor?.managementOnly !== true) {
        plugins.push(plugin);
      }
      // 收集原始 plugin（withPluginConfig 包装不透传 rpc）；登记发生在 manager 创建后。
      if (descriptor?.mode === 'in-process' && descriptor.capabilityManifest !== undefined) {
        inProcessCapabilityPlugins.push({ descriptor, plugin });
      }
      pluginLoadEvents.push({
        type: 'plugin.loaded',
        data: {
          name: plugin.name,
          category,
          version: plugin.version ?? descriptor?.version ?? '',
        },
      });
    } else {
      pluginLoadEvents.push({
        type: 'plugin.failed',
        data: { name, category, reason: 'load_failed' },
      });
    }
  }

  // 0.15：ui.askUser=false 按 tenant 关闭（overlay 生效）；无客户端入口不会传 true。
  if (options.registerAskUser === true && config.ui?.askUser !== false) {
    const { createAskUserTool } = await import('../../packages/tui/src/renderer/ask-user');
    // capability-approval M4：ask authority 分类的 A 档**同源引用**（单源注入，禁第二份清单）：
    // - credentialPaths ← basic-tools DEFAULT_DENY_PATHS + 配置 deny_paths（read/edit/bash 同一份边界）；
    // - neverAutoApprove ← DEFAULT_NEVER_AUTO_APPROVE（perm-F1 单一真源）；
    // - isSensitiveKey ← packages/config/secrets.ts（redact-secrets 写面自守同源）。
    // 与 basic-tools 边界同口径：install 期快照（热更 deny_paths 不追溯已装工具）。
    const { DEFAULT_DENY_PATHS } = await import(
      '../../plugins/tools/basic-tools/src/path-boundary'
    );
    const { parseBasicToolsConfig } = await import('../../plugins/tools/basic-tools/src/config');
    const basicToolsConfig = parseBasicToolsConfig(pluginConfigs['basic-tools']);
    const askAuthorityRefs = {
      credentialPaths: [...DEFAULT_DENY_PATHS, ...(basicToolsConfig.denyPaths ?? [])],
      neverAutoApprove: DEFAULT_NEVER_AUTO_APPROVE,
      isSensitiveKey,
    };
    plugins.push({
      name: 'ask-user',
      version: '0.1.0',
      description: 'Ask-user interactive tool (ADR-029)',
      install(host) {
        host.registerTool(createAskUserTool({ authorityRefs: askAuthorityRefs }));
      },
    });
  }
  // q-human-notify P1：notify 工具（「通知」形，fire-and-forget）。复用同一客户端入口信号
  // （registerAskUser），独立配置开关 ui.notify（镜像 ui.askUser，缺省 allow）。
  if (options.registerAskUser === true && config.ui?.notify !== false) {
    const { createNotifyUserTool } = await import('../../packages/tui/src/renderer/notify-user');
    plugins.push({
      name: 'notify-user',
      version: '0.1.0',
      description: 'Notify-user fire-and-forget tool (q-human-notify P1)',
      install(host) {
        host.registerTool(createNotifyUserTool());
      },
    });
  }
  // runtime 共用的 resolved 权限配置（0.8.2 Wave 2B1）。
  const permission = resolveRuntimePermission(config, headless);

  // ── Runtime ───────────────────────────────────
  const limits = config.limits ?? {};
  const termination = {
    maxIterations: config.termination?.maxIterations,
    maxRuntimeSeconds: config.termination?.maxRuntimeSeconds,
  };
  // 0.50：默认 system 完全由用户掌握。未配置时为空串，不注入任何内置 base system
  // 文本；Self Card 仍由 composeRunSystemPrompt 生成。
  const systemPrompt = config.agent?.systemPrompt ?? '';

  const contextFactory = () => new MemoryWorkingContext(contextConfigFor(config, summarizer));

  // ── Stage 4：tenant 范围内只安装一次插件 ──────────
  // 插件安装原本在 ExecutionUnit 构造内；改成 per-session EU 后，同一 tenant 的
  // 多个 EU 共享一个 PluginHost，安装/init/dispose 只发生一次。
  const finalPluginHost = new MemoryPluginHost();
  const installedPlugins = await timeStartup(
    'runtime.plugin-install',
    installPluginsIntoHost({
      host: finalPluginHost,
      plugins: plugins.map((plugin) => withPluginConfig(plugin, pluginConfigs[plugin.name])),
      publish: (event) => events.publish(event),
      logger,
    }),
  );
  noteStartup('plugin.count', installedPlugins.plugins.length);
  // 0.51 期 0：`inbox` 的成员面贡献（空壳，`tools()` 返回空数组 ⇒ 工具面与 0.50 逐字相同）。
  // 注册在 tenant 宿主上而不是 body 上，是因为 `MemberExecutionHost` 握的就是这一个宿主：
  // spawn 直接 `getMemberBodyContributions()` 读，零新增透传（报告 §3.2）。
  // 期 1 由 `plugins/inbox/inbox` 用自己的 install() 注册同名贡献，这里那行随之删掉。
  finalPluginHost.registerMemberBodyContribution(createInboxMemberBodyContribution());

  // ── tools-engine P2：白名单转发接线（install 之后；seams 契约 §3.4）──────────
  // wireTool 就地换 handler（def 身份不变），不注册新工具 ⇒ spawn 顺序不变式不受影响
  // （vessel / agent 注册与 body spawn 都在其后）。boundary/config 用本次安装配置重建。
  // pushRegistry 失败只记日志：engine disabled 时工具 fail-closed，不静默回退 in-process。
  if (options.engineClient !== undefined) {
    syncBasicToolsEngineWiring(options.engineClient, finalPluginHost, pluginConfigs['basic-tools']);
    // 批次 3：ask（ask-user 插件）/ recall / pii_reveal（guardrail-pii 插件）恒 callback。
    syncCallbackToolsEngineWiring(options.engineClient, finalPluginHost);
    try {
      await options.engineClient.pushRegistry();
    } catch (error) {
      logger.warn('tools-engine registry push failed at assembly', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 铁律 1：持久端口只到 Runtime 工厂层；EU 经 journal 写入。
  // 成员 run 与 tenant run 共用同一工厂 → 成员 run 同样写 RunRecord。
  // 0.52 S1a：进程退出时武装的续跑标记（每 tenant 一份，与工厂同寿命）。
  // 装进工厂后，**任何一次**会话状态保存都会把标记合并回去（settle 期间终态保存不会
  // 把 drain 先写下的标记覆盖掉）。
  const resumeMarkers = createResumeMarkerRegistry();
  // 0.56 send-first：投影续算快照的落盘口（`sessions/<id>.projection.json`）。
  // 与事件日志同目录、与会话壳并列；它是**缓存**（写失败只记日志，读坏就当没有），
  // 但它是「重启后第一条消息不再整份读」的唯一依据，所以必须由装配层给到 EU。
  const projectionCache = new FileProjectionCache({
    dir: tenantPaths.sessions_dir,
    logger,
  });
  const journalFactory = createRunJournalFactory({
    ...(eventLog !== undefined ? { eventLog } : {}),
    session,
    ...(runStore !== undefined ? { runStore } : {}),
    ...(leaseService !== undefined
      ? { fenceOf: (kind, key) => leaseService.fenceOf(kind, key) }
      : {}),
    logger,
    resumeMarkers,
    projectionCache,
    ...(timelineDualWrite !== undefined ? { timelineDualWrite } : {}),
  });

  // profile 提成 const 引用：core `registerProfile` 存的就是这个对象，`materializeOptions`
  // 在 **EU 创建时**读 `profile.model`。`provider.model` 热应用（P0-1 D4）只能**原地改**
  // 它的 `.model`（见 bundle.applyProviderModel）——同 tenant 重新注册不同 profile 会抛
  // `tenant_profile_conflict`。live EU 的 model 是构造期快照，改 profile 只影响新 EU。
  const ownerProfile: TenantRuntimeProfile = {
    tenantId,
    providerFactory: () => provider,
    model: providerModel,
    // P1-w2d（w1a D4 接缝）：注入 resolveModel 后 materializeOptions 的 provider/model
    // 取解析结果（多厂商路由 + delegating wrapper）；mock 无 registry → 不注入，
    // 走 legacy providerFactory() + model 路径，与今天逐字等价。
    ...(registry !== undefined ? { resolveModel: registry.resolveModel } : {}),
    // 插件已由装配层安装到共享 host；EU 不重复安装。
    plugins: [],
    pluginHostFactory: () => finalPluginHost,
    limits,
    termination,
    ...(pricing !== undefined ? { pricing } : {}),
    // 0.56：视觉的运行期设置（能力在 provider.vision 上，由 provider 插件挂）。
    // 没有 `enable` 这个键：支持即直通；`disabled` 是出事时的 kill switch（不是默认门）。
    ...(visionSettingsOf(config) !== undefined ? { vision: visionSettingsOf(config) } : {}),
    // q-empty-response：空响应兜底（nudge 重试）。缺省不注入 = core 内置缺省（启用、
    // 2 次）；显式配置才覆盖。owner + 成员的新 EU 生效（与 vision 同快照语义）。
    ...(emptyResponsePolicyOf(config) !== undefined
      ? { emptyResponse: emptyResponsePolicyOf(config) }
      : {}),
    // 注入粒度框架：EU notice producer 的检测节奏 / 投递通道端口。P2：读 live getter
    // （缺省回退 config 快照）⇒ 热改 env_injection 下一请求生效。缺省配置走内置默认表
    // （全 request / model+ui）⇒ gate 恒放行、通道恒 model+ui，零回归。
    envCadence: (scope) =>
      resolveEnvCadence(scope, options.getEnvInjection?.() ?? config.envInjection),
    envChannel: (scope) =>
      resolveEnvChannel(scope, options.getEnvInjection?.() ?? config.envInjection),
    // 0.11.1：`ui.showReasoning` 显式 opt-in（默认 false，行为同 0.11.0）。
    // q-reasoning-truth-source-unify：静态值仅作兜底；活端口读 getLiveConfig
    // （envCadence/envChannel 热加载同族）⇒ 热改 ui.showReasoning 下一请求生效，
    // 免 restart 快照。单一真相源 = ui.showReasoning（frontend toggle 写它读它，
    // backend includeReasoning 读它；ADR-077 默认发射策略不动）。
    includeReasoning: includeReasoningFor(config),
    resolveIncludeReasoning: liveIncludeReasoningFor(options.getLiveConfig, config),
    context: {
      ...(config.context?.maxTokens !== undefined ? { maxTokens: config.context.maxTokens } : {}),
      ...(config.context?.autoCompact !== undefined
        ? { autoCompact: config.context.autoCompact }
        : {}),
      // q-tool-result-whitelist：构造期注入（重启生效）；缺省 ⇒ core 内置默认。
      ...(config.context?.toolResultWhitelist !== undefined
        ? { toolResultWhitelist: config.context.toolResultWhitelist }
        : {}),
      // q-context-composition：构造期注入（重启生效）；缺省 ⇒ EU 默认开。
      ...(config.context?.compositionRecord !== undefined
        ? { compositionRecord: config.context.compositionRecord }
        : {}),
      summarizer,
    },
    systemPrompt,
    permission,
    journalFactory,
  };
  options.runtime.registerProfile(ownerProfile);

  // 0.15 E9：主 agent 的 Self Card（成员由 AgentService 注入）。
  const selfCard = ownerSelfCard(config, providerModel, {
    askUser: options.registerAskUser === true,
  });

  /** 本 bundle 已服务过的 session（关闭时逐个 retire）。 */
  const servedSessionIds = new Set<string>();

  const executionUnitFor = (sessionId: string) =>
    options.runtime.getOrCreateExecutionUnit({
      tenantId,
      sessionId,
      events,
      session,
      // 0.54 stop-write：EU 拿的是**只读口**（没有 `append`）—— 它只读历史、判读回、
      // 合并写 `index.json`；写入的唯一入口是 journal（经时间线写者）。
      ...(timelineLog !== undefined ? { eventLog: timelineLog } : {}),
      ...(leaseService !== undefined ? { leaseService } : {}),
      // 0.56 ctx-recall：压缩索引（`<sessionDir>/compactions.ndjson`）的落点。
      compactionIndexDir: tenantPaths.sessions_dir,
      pluginHost: finalPluginHost,
      plugins: [],
      // tenant EU 仍用完整 context 配置（maxMessages / compactThreshold 不进 profile 形状）；
      // profile 的 `context` 只是成员路径的缺省值。
      contextFactory: () =>
        new MemoryWorkingContext(
          contextConfigFor(config, summarizerForSession?.(sessionId) ?? summarizer),
        ),
      overrides: { selfCard },
    });

  /**
   * C6：idle session（无 live EU）的等价瞬态压缩路径。
   * 不启动 Run、不注入用户消息；从事件日志/缓存播种，压缩后经 transient journal
   * 写 `message.compaction` 与 SessionState，下一次 run/resume 直接读压缩后的缓存。
   */
  const compactIdleSession = async (
    sessionId: string,
  ): Promise<{ removed: number; remaining: number; messages: Message[] }> => {
    const state = await session.load(sessionId);
    if (state === null) throw new Error('compact_unavailable');
    const workingContext = new MemoryWorkingContext(
      contextConfigFor(config, summarizerForSession?.(sessionId) ?? summarizer),
    );
    workingContext.setSessionId(sessionId);
    let history: Message[] = state.messages ?? [];
    /** 0.56 ctx-recall：投影游标（压缩索引要按 seq 定位被替换的消息）。 */
    let projection: ProjectionCursor | undefined;
    if (timelineLog !== undefined) {
      await timelineLog.flush(sessionId);
      const stored = await timelineLog.read(sessionId);
      // 0.54：这条路径的产物会经 `saveSessionState` 写回 `SessionState.messages`
      // （见下面的 `journal.saveSessionState`），所以必须取原文视图，不能把清集替换的
      // 占位物化进盘上。模型视图由请求构建层按段冻结集合自己替换。
      // 0.56：用游标而不是 `projectMessages` —— 同一套折叠，但多一份与消息平行的 seq 记录
      // （压缩索引的区间来源，见 `ProjectionCursor.messageSeqs`）。
      if (stored.length > 0) {
        const cursor = createProjectionCursor({ applyClearedReplacements: false });
        extendProjection(cursor, stored);
        projection = cursor;
        history = cursor.messages;
      }
    }
    let prependedBaseSystem = false;
    if (
      !history.some(
        (message) => message.role === 'system' && message.compaction_summary !== true,
      ) &&
      systemPrompt !== ''
    ) {
      workingContext.add({ role: 'system', content: systemPrompt, timestamp: Date.now() });
      prependedBaseSystem = true;
    }
    for (const message of history) workingContext.add(message);
    /**
     * 与**窗口**逐位对齐的 seq（对不上 ⇒ `undefined`，索引如实记 unmapped）。
     *
     * 窗口前面可能补了一条基底 system（它不来自任何事件）⇒ 整份右移一位；
     * 对不齐就别用（错位的区间读出来是别人的历史）。
     */
    const aligned = alignMessageSeqs(
      history,
      projection?.messages ?? [],
      projection?.messageSeqs ?? [],
    );
    const windowLength = workingContext.messages.length;
    const windowSeqs =
      projection !== undefined && aligned.length + (prependedBaseSystem ? 1 : 0) === windowLength
        ? prependedBaseSystem
          ? [undefined, ...aligned]
          : aligned
        : [];
    const tokensBefore = workingContext.tokenCount;
    const removed = workingContext.compactAsync
      ? await workingContext.compactAsync()
      : workingContext.compact();
    const remaining = workingContext.messages.length;
    const messages = workingContext.messages;
    if (removed > 0) {
      const journal = journalFactory.transient({ runId: 'manual', events, sessionId });
      const report = workingContext.lastCompaction;
      const summary = [...messages]
        .reverse()
        .find((message) => message.role === 'system' && message.compaction_summary === true);
      const ts = summary?.timestamp ?? Date.now();
      // ── 0.56 ctx-recall：索引（这条 idle 路径与 EU 里的段起点压缩是同一个段边界，
      // 同样要能读回；否则「用户在两次 run 之间点压缩」就等于静默丢一条通道）。
      let compaction: CompactionIndexEntry | undefined;
      let nextCompactions: CompactionIndexEntry[] = state.compactions ?? [];
      if (summary !== undefined) {
        const indices = report?.removed_indices ?? [];
        const removedSeqs: (number | undefined)[] = [];
        for (let offset = 0; offset < removed; offset += 1) {
          const index = indices[offset];
          const aligned = index === undefined ? undefined : windowSeqs[index];
          removedSeqs.push(aligned);
        }
        const nextId =
          nextCompactions.reduce((max, entry) => Math.max(max, entry.compaction_id), 0) + 1;
        compaction = buildCompactionIndexEntry({
          compaction_id: nextId,
          at: ts,
          reason: 'manual',
          summary: summary.content,
          removedSeqs,
          tokens_before: tokensBefore,
          tokens_after: workingContext.tokenCount,
        });
        nextCompactions = [...nextCompactions, compaction];
        // stub 只在这里写一次；摘要正文从此冻结（重放逐字节一致）。
        appendCompactionStub(messages, formatCompactionStub(nextCompactions));
      }
      journal.appendFact({
        type: 'context.compacted',
        run_id: 'manual',
        data: {
          run_id: 'manual',
          session_id: sessionId,
          removed,
          remaining,
          reason: 'manual',
          ...(report?.degraded !== undefined ? { degraded: report.degraded } : {}),
          ...(compaction !== undefined ? { compaction } : {}),
        },
        ts,
      });
      if (summary !== undefined) {
        const cleared = report?.cleared_tool_call_ids ?? [];
        journal.appendFact({
          type: 'message.compaction',
          run_id: 'manual',
          data: {
            run_id: 'manual',
            session_id: sessionId,
            removed,
            remaining,
            kept: messages.filter((message) => message.role !== 'system').length,
            reason: 'manual',
            message: { ...summary, timestamp: ts },
            ...(cleared.length > 0 ? { cleared_tool_call_ids: cleared } : {}),
            ...(report?.degraded !== undefined ? { degraded: report.degraded } : {}),
          },
          ts,
        });
      }
      if (compaction !== undefined) {
        await appendCompactionIndex(
          sessionDirPath(tenantPaths.sessions_dir, sessionId),
          compaction,
        ).catch(() => false);
      }
      await journal.saveSessionState({
        ...state,
        messages,
        updated_at: Date.now(),
        ...(nextCompactions.length > 0 ? { compactions: nextCompactions } : {}),
      });
    }
    return { removed, remaining, messages };
  };

  // Stage 4：bundle.runtime 是 per-session 门面，不再是单个长期存活的 EU。
  // `id` / `applyPermissionRules` 让既有热应用装配（按结构解析 live runtime）继续命中
  // 本 tenant 已建的 EU，不新增公开 RPC/事件。
  const executionFacade: RunnableAgent & {
    readonly id: string;
    applyPermissionRules(rules: RuntimePermissionConfig): void;
    /** C6：手动压缩；有 live EU 用 EU，idle session 走等价瞬态路径。 */
    compactContext?(
      sessionId: string,
    ): Promise<{ removed: number; remaining: number; messages?: Message[] }>;
  } = {
    id: `tenant:${tenantId}`,
    events,
    pluginHost: finalPluginHost,
    applyPermissionRules(rules) {
      for (const sessionId of servedSessionIds) {
        options.runtime.getExecutionUnit({ tenantId, sessionId })?.applyPermissionRules(rules);
      }
    },
    async compactContext(sessionId) {
      // C6：有 live EU（含成员 EU）走 EU；idle session 走等价瞬态路径，
      // 不为它新造 EU（避免 agentId 绑定冲突与目录残留）。
      const unit = options.runtime.getExecutionUnit({ tenantId, sessionId });
      if (unit !== undefined) return unit.compactContext(sessionId);
      return compactIdleSession(sessionId);
    },
    async run(input, sessionId, opts) {
      const targetSession = sessionId ?? options.sessionId ?? 'default';
      servedSessionIds.add(targetSession);
      const unit = await executionUnitFor(targetSession);
      return trackActive(unit.run(input, targetSession, opts));
    },
    async resumeRun(runId, opts) {
      if (runStore === undefined) throw new Error(`durable_disabled: ${runId}`);
      const record = await runStore.load(runId);
      if (record === null) throw new Error(`run_not_found: ${runId}`);
      servedSessionIds.add(record.session_id);
      const unit = await executionUnitFor(record.session_id);
      // 调用方负责按 agent_id 路由；门面只处理 tenant EU。
      return trackActive(unit.resumeRun(record, opts));
    },
    async resumeSession(sessionId, input, opts) {
      servedSessionIds.add(sessionId);
      const unit = await executionUnitFor(sessionId);
      return trackActive(unit.resumeSession(sessionId, input, opts));
    },
    async dispose() {
      // 生命周期归 ControlPlane（bundle.close 逐个 retire）；门面不销毁共享 EU。
    },
  };

  // 0.15：run/resumeRun 的跨进程写锁。memory 后端不落盘，无需锁。
  const lockedRuntime = withSessionWriteLock(executionFacade, {
    tenantDir: tenantPaths.root,
    enabled: options.sessionLocks ?? backend !== 'memory',
  });

  // ── Trace ─────────────────────────────────────
  const extRedactor = options.redactor ?? (await loadRedactSecrets(loader));
  const redactor = composeTraceRedactors(createDefaultTraceRedactor(), extRedactor);
  const trace =
    options.writeTrace === true
      ? installTrace({
          events,
          config,
          tenantPaths,
          ...(extRedactor ? { redactor: extRedactor } : {}),
          ...(options.traceFactory ? { factory: options.traceFactory } : {}),
        })
      : undefined;

  // asm 事件：不含值、不含密钥。
  try {
    const nowTs = options.clock ?? Date.now;
    // R-34（q-r34-missing-faces）：启动装配趟也发一次三元组（actor/changed/applied/
    // outcome）——**同一条 config.loaded 加字段，不是再发第二条**（唯一 publish 点·
    // publishConfigLoaded 单出口·投递失败不阻断启动）。process-start = 本进程装配
    // 写主体（kind 级确证，不回落 main/human）；装配即生效面 ⇒ applied:true。
    publishConfigLoaded(
      events,
      {
        sources: [...new Set(Object.values(options.configSources ?? {}))],
        keys: Object.keys(config),
        actor: startupConfigActor(),
        changed: [],
        applied: true,
        outcome: 'applied',
      },
      nowTs(),
    );
    for (const event of pluginLoadEvents) {
      events.publish({ type: event.type, run_id: 'plugins', data: event.data, ts: nowTs() });
    }
  } catch {
    // 事件投递失败不阻断启动
  }

  // ── MCP ───────────────────────────────────────
  let mcpPlugin: McpPluginLike | undefined;
  let mcpControl: McpControl | undefined;
  let mcpShell: McpEngineShell | undefined;
  if (config.mcpServers && Object.keys(config.mcpServers).length > 0) {
    if (options.engineClient !== undefined) {
      // tools-engine P2 批次 2：连接/传输/pending 在 engine worker；host 壳 = 注册权威 +
      // 控制面代理（createMcpControl 单实现不变，cli applier/toggle 零改动）。
      const wiring = await createMcpEngineFromConfig({
        config,
        events,
        tenantId,
        loader,
        ...(options.loadMcpModule ? { loadModule: options.loadMcpModule } : {}),
        client: options.engineClient,
        host: finalPluginHost,
        logger,
      });
      if (wiring) {
        mcpPlugin = wiring.plugin;
        mcpControl = wiring.control;
        mcpShell = wiring.plugin;
      }
    } else {
      const wiring = await installMcp(
        {
          config,
          events,
          tenantId,
          loader,
          ...(options.loadMcpModule ? { loadModule: options.loadMcpModule } : {}),
        },
        finalPluginHost,
      );
      if (wiring) {
        mcpPlugin = wiring.plugin;
        mcpControl = wiring.control;
      }
    }
  }

  // ── Feishu / Metrics ───────────────
  const feishuChannel = await createFeishuFromConfig({
    config,
    provider,
    model: providerModel,
    pluginHost: finalPluginHost,
    session,
    events,
    tenantId,
    env: {},
    ...(runStore ? { runStore } : {}),
    contextFactory,
    ...(options.feishuTransport !== undefined ? { transport: options.feishuTransport } : {}),
    ...(options.resolveFeishuTeamId !== undefined
      ? { resolveTeamId: options.resolveFeishuTeamId }
      : {}),
    ...(options.resolveFeishuService !== undefined
      ? { resolveService: options.resolveFeishuService }
      : {}),
    loader,
    ...(options.loadFeishuModule ? { loadModule: options.loadFeishuModule } : {}),
  });

  const metrics = createMetricsCollector(events, config, options.metricsFactory, logger);

  // ── C4：AI 命名（ControlPlane 元数据写，与 sessions.rename 同一 save 路径） ──
  // 订阅本 tenant 事件流（含成员转发事件）；fire-and-forget，失败只 warn，
  // 不阻塞 run 终态，也不写 SessionEventLog。
  const titleGenerationInFlight = new Set<string>();
  const generateSessionTitle = async (sessionId: string): Promise<void> => {
    try {
      const state = await session.load(sessionId);
      if (state === null) return;
      // 已确定命名（人工 rename / 创建时按成员身份命名 / 上一次 AI 命名）⇒ 自动
      // 命名永不覆盖。没有 marker 的是 legacy 数据，走下面的占位判定，无需迁移。
      if (state.title_source === 'manual' || state.title_source === 'generated') return;
      const messages = state.messages ?? [];
      const derivedTitle = deriveSessionMeta(messages).title;
      // 真实（非占位）且不等于当前派生标题 ⇒ 是 legacy 路径有意写下的名字，保留。
      // 占位标题（空 / 'Untitled' / 'undefined' / 'null'）= 尚未命名 ⇒ 必须走 AI
      // 补名。此前这里把落壳的 'Untitled' 当成「已有名字」直接 return，导致空壳
      // 会话永远卡在 'Untitled'（用户报的 undefined / Untitled 根因之一）。
      if (!isPlaceholderTitle(state.title) && state.title !== derivedTitle) return;
      const input = firstUserInputForTitle(messages);
      if (input === undefined) return;
      // 0.64：AI 起标题是后台补的，触发时事件循环经常是空的 —— 用会真正触发的截止时间。
      const deadline = startDeadline(SESSION_TITLE_TIMEOUT_MS);
      const titleStartedAt = Date.now();
      let aiTitle = '';
      let titleUsage:
        | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
        | undefined;
      let titleFinish: string | null = null;
      try {
        const response = await provider.chat({
          model: providerModel,
          messages: [
            { role: 'system', content: SESSION_TITLE_SYSTEM_PROMPT },
            { role: 'user', content: input },
          ],
          max_tokens: SESSION_TITLE_MAX_TOKENS,
          temperature: 0.2,
          signal: deadline.signal,
        });
        aiTitle = sanitizeGeneratedTitle(response.content);
        // slice 2b：title 行与 run 行同口径——tokens 缺失即 unknown，不填 0。
        titleUsage = response.usage;
        titleFinish = response.finish_reason ?? null;
      } catch (error) {
        // 失败不再静默放弃：warn 之后走下面的派生标题兜底。
        logger.warn('session title generation failed', {
          session_id: sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        deadline.dispose();
      }
      // 请求已发出即记一行（成功/失败都记；tokens 未知 ⇒ usage_source='unknown'）。
      // 只度量，不参与命名判定；钩子内部 try/catch，绝不冒泡。
      usageLog?.hooks.noteTitle({
        session_id: sessionId,
        model: providerModel,
        // §7.B-3：打标由调用点显式给（不解析文本、不落正文）。
        prompt_tag: 'title',
        ...(titleUsage !== undefined ? { usage: titleUsage } : {}),
        finish_reason: titleFinish,
        duration_ms: Date.now() - titleStartedAt,
      });
      // 生成窗口内可能人工 rename / 已有另一次命名：写前重读，保住人工标题。
      const current = await session.load(sessionId);
      if (current === null) return;
      if (current.title_source === 'manual' || current.title_source === 'generated') return;
      const currentDerived = deriveSessionMeta(current.messages ?? []).title;
      if (!isPlaceholderTitle(current.title) && current.title !== currentDerived) return;
      // 兜底（金丝雀终验 issue-②）：AI 无产出（reasoning 耗尽预算 / 超时 / 空响应）时
      // 用派生标题（首条用户话语截断，与读侧 deriveSessionMeta 同口径）补名，
      // 不再让会话静默卡在 Untitled。兜底标题**不标 generated**：它等于派生标题，
      // 下一次 run.completed 仍会通过上面的守卫，AI 命名可重试；人工标题不受影响。
      const title =
        aiTitle !== '' ? aiTitle : isPlaceholderTitle(currentDerived) ? '' : currentDerived;
      if (title === '') return;
      if (aiTitle === '') {
        logger.warn('session title generation produced no output; using derived title fallback', {
          session_id: sessionId,
        });
      }
      await session.save({
        ...current,
        title,
        ...(aiTitle !== '' ? { title_source: 'generated' as const } : {}),
        updated_at: Date.now(),
      });
      events.publish({
        type: 'session.titled',
        run_id: 'session',
        data: { session_id: sessionId, title },
        ts: Date.now(),
      });
    } catch (error) {
      logger.warn('session title generation failed', {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const unsubscribeTitles = events.subscribe((event) => {
    if (event.type !== 'run.completed') return;
    if (providerName === 'mock') return;
    const data = event.data as Record<string, unknown>;
    const sessionId = typeof data.session_id === 'string' ? data.session_id : undefined;
    if (sessionId === undefined) return;
    if (titleGenerationInFlight.has(sessionId)) return;
    titleGenerationInFlight.add(sessionId);
    void generateSessionTitle(sessionId).finally(() => {
      titleGenerationInFlight.delete(sessionId);
    });
  });

  let closed = false;
  const SHUTDOWN_DRAIN_TIMEOUT_MS = 5000;

  /** 关闭失败统一出口：logger.error + `shutdown.failed`（不阻断后续步骤） */
  const report = (step: string, error: unknown): void => {
    reportShutdownFailure({
      events,
      logger,
      step,
      error,
      tenantId,
      ...(options.clock ? { now: options.clock } : {}),
    });
  };

  /**
   * 0.10 R2-18：有在跑 run 时先 `interrupt('shutdown')`（checkpoint 落 interrupted，
   * 可 `--resume-run`），限时等待终态；超时记录 warning 后继续关闭。
   */
  const drain = async (): Promise<void> => {
    try {
      await drainActiveRuns({
        activeRuns,
        logger,
        tenantId,
        timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
        interrupt: (reason: 'shutdown') => {
          // Stage 4：每个 session 一个 EU；逐个软中断（checkpoint 落 interrupted）。
          for (const sessionId of servedSessionIds) {
            options.runtime.getExecutionUnit({ tenantId, sessionId })?.interrupt?.(reason);
          }
        },
      });
    } catch (error) {
      report('runtime.interrupt', error);
    }
  };

  const close = async (closeOptions: { drain?: boolean } = {}): Promise<void> => {
    if (closed) return;
    closed = true;

    // DR15-1：退出步永久进度日志（挂起时最后一条 start 即挂点；复验实证哪步慢）。
    const emit: ShutdownStepEmit = (level, event, fields) => {
      if (level === 'warn') logger.warn(event, fields);
      else logger.info(event, fields);
    };

    // 先中断 / 等待在跑 run，再进入关闭顺序。
    // serve 路径已由 gateway.stop() 完成 drain，调用方传 drain:false 避免二次 5s。
    if (closeOptions.drain !== false) await drain();

    // 关闭顺序：feishu → metrics → MCP → runtime → trace
    // → runStore → session。全部 await，异常逐段隔离，后续步骤仍会执行。
    // 0.9：MCP 是工厂式插件，不在 runtime 的 `plugins` 数组里，
    // `ExecutionUnit.dispose()` 触达不到；它的 dispose() 只是 close() 的
    // 幂等别名（ext 0.9），因此这里保留显式 close —— 不要为接 dispose
    // 而改安装顺序（DECISION-019 A）。
    await runShutdownStep(emit, 'bundle.feishu.stop', () =>
      stopFeishuChannel(feishuChannel, (error) => report('feishu.stop', error)),
    );

    disposeMetrics(metrics);

    const mcp = mcpPlugin;
    if (mcp) {
      try {
        await runShutdownStep(emit, 'bundle.mcp.close', () => mcp.close());
      } catch (error) {
        report('mcp.close', error);
      }
    }

    // Stage 4：per-session EU 由 Runtime 目录持有；逐个 retire（dispose + 移出目录）。
    // retire 幂等；单条失败不阻断其余条目与后续关闭步骤。
    await runShutdownStep(emit, 'bundle.runtime.retire', async () => {
      for (const sessionId of servedSessionIds) {
        try {
          await options.runtime.retireExecutionUnit({ tenantId, sessionId });
        } catch (error) {
          report('runtime.retire', error);
        }
      }
      servedSessionIds.clear();
    });

    // 插件在 EU 之外安装（tenant host 共享），随 bundle 关闭一起 dispose。
    try {
      await runShutdownStep(emit, 'bundle.plugin.dispose', () => installedPlugins.dispose());
    } catch (error) {
      report('runtime.plugin.dispose', error);
    }

    if (trace) {
      await runShutdownStep(emit, 'bundle.trace.close', async () => {
        try {
          await trace.flush();
        } catch (error) {
          report('trace.flush', error);
        }
        try {
          await trace.close();
        } catch (error) {
          report('trace.close', error);
        }
      });
    }

    await runShutdownStep(emit, 'bundle.runStore.close', () =>
      closeRunRecordStore(runStore, (error) => report('runStore.close', error)),
    );

    if (timelineDualWrite !== undefined) {
      // 尽力而为：`closeAll` 自带 300ms 上限，关不掉也不拖住退出（数据在旧链路里）。
      try {
        await runShutdownStep(emit, 'bundle.timeline.close', () => timelineDualWrite.closeAll());
      } catch (error) {
        report('timelineDualWrite.close', error);
      }
    }

    if (eventLog) {
      try {
        // 时间线写者有自己的关闭路径（`closeAll`，带 300ms 上限）；这个端口没有额外句柄。
        await runShutdownStep(emit, 'bundle.eventLog.flush', async () => {
          await eventLog.flush?.();
        });
      } catch (error) {
        report('eventLog.flush', error);
      }
    }

    // q-gateway-run-level-usage-log（slice 2b）：退订 + 收口已排队 append（幂等，不抛）。
    if (usageLog !== undefined) {
      await runShutdownStep(emit, 'bundle.usageLog.close', () => usageLog.close());
    }

    try {
      session.close?.();
    } catch (error) {
      report('session.close', error);
    }

    unsubscribeTitles();
  };

  return {
    tenantId,
    config,
    tenantPaths,
    configSources: options.configSources ?? {},
    ...(options.configPaths ? { configPaths: options.configPaths } : {}),
    tenantOverlayKeys: options.tenantOverlayKeys ?? [],
    provider,
    providerName,
    providerModel,
    providerModelRef,
    providerBaseUrl,
    // 原地改引用（不能重新注册：同 tenant 不同 profile 会抛 tenant_profile_conflict）。
    // next 提供时同步重建 registry 快照 + 清缓存（P1-w2d 泛化；live EU 不动，下一具生效）。
    applyProviderModel: (model, next) => {
      ownerProfile.model = model;
      if (next !== undefined) registry?.applyConfig(next);
    },
    ...(registry !== undefined
      ? { validateModelRefDetailed: registry.validateModelRefDetailed }
      : {}),
    ...(registry !== undefined ? { previewDefaultModel: registry.previewDefaultModel } : {}),
    // provider 类能力插件（model-registry）由 wiring 收集；显式启用时 selection 的
    // 显式分支不排除 provider 类，同一插件会再进通用装载名单——两条路各持同一
    // descriptor/plugin（同 loader 缓存 + ESM 单实例）。去重单实现在装配层
    // registerInProcessPluginEntries（按 name 只登记一次，防 plugin_id_conflict 崩溃）。
    registerInProcessPlugins: (manager, pluginConfig) =>
      registerInProcessPluginEntries({
        manager,
        entries: [...inProcessCapabilityPlugins, ...(registry?.inProcessPlugins ?? [])],
        config: pluginConfig,
      }),
    pluginSurfaces: installedPlugins.surfaces,
    events,
    runtimeEvents: events,
    session,
    pluginHost: finalPluginHost,
    scheduler,
    runtime: lockedRuntime,
    ...(leaseService !== undefined ? { leaseService } : {}),
    summarizer,
    ...(summarizerForSession !== undefined ? { summarizerForSession } : {}),
    ...(runStore ? { runStore } : {}),
    resumeMarkers,
    journalFactory,
    ...(eventLog ? { eventLog } : {}),
    ...(timelineLog !== undefined ? { timelineLog } : {}),
    ...(timelineDualWrite !== undefined ? { timelineDualWrite } : {}),
    ...(trace ? { trace } : {}),
    ...(metrics ? { metrics } : {}),
    ...(usageLog !== undefined ? { usageLog } : {}),
    redactor,
    ...(extRedactor ? { extRedactor } : {}),
    sessionControl,
    pluginLoader: loader,
    plugins,
    ...(mcpPlugin ? { mcpPlugin } : {}),
    ...(mcpControl ? { mcp: mcpControl } : {}),
    ...(mcpShell ? { mcpShell } : {}),
    ...(feishuChannel ? { feishu: feishuChannel } : {}),
    close,
  };
}

/** ext redact-secrets 的结构镜像 */
interface RedactSecretsModuleLike {
  createTraceRedactor(config?: unknown): TraceRedactor;
}

/** 动态加载 ext redactor；缺失只 warn，不阻断启动 */
async function loadRedactSecrets(loader: PluginLoader): Promise<TraceRedactor | undefined> {
  try {
    const mod = (await loader.loadModule('redact-secrets')) as RedactSecretsModuleLike | null;
    if (!mod || typeof mod.createTraceRedactor !== 'function') {
      console.warn('⚠ redact-secrets unavailable; trace uses the core default redactor.');
      return undefined;
    }
    return mod.createTraceRedactor();
  } catch (error) {
    console.warn(
      `⚠ Failed to load redact-secrets: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}
