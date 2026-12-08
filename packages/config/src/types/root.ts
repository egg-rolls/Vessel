/**
 * 根配置：VesselConfig / 分层 / 加载选项 / 用户配置 / 校验结果。
 * W1-4 纯移动自 types.ts（L1354-1548），零行为变更。
 */

import type {
  AgentConfig,
  AutoPruneConfig,
  ContextConfig,
  EmptyResponseConfig,
  EnvInjectionConfig,
  PluginConfig,
  SessionConfig,
  UpdateConfig,
  VisionConfig,
} from './agent.js';
import type { AskConfig } from './ask.js';
import type { AttentionConfig } from './attention.js';
import type { AuthConfig } from './auth.js';
import type { ConnectConfig, TransportConfig } from './connect.js';
import type { HubConfig } from './hub.js';
import type { MobileConfig } from './mobile.js';
import type {
  GuardrailConfig,
  HookConfig,
  ModelPriceResolver,
  ModelsConfig,
  PricingConfig,
  ProviderConfig,
  TerminationConfig,
  UsageLimitsConfig,
} from './models.js';
import type { GatewayConfig, NodeConfig } from './node.js';
import type { ObservabilityConfig, TimelineConfig, TraceConfig } from './observability.js';
import type {
  DurableConfig,
  EvalsConfig,
  FeishuConfig,
  HostConfig,
  KanbanConfig,
  LeaseConfig,
  McpServerConfig,
  SchedulerConfig,
} from './runtime.js';
import type { PermissionConfig, SecurityConfig } from './security.js';
import type { FederationConfig, TeamConfigInput } from './team.js';
import type { UiConfig } from './ui.js';

/** run 级 usage JSONL 段（q-gateway-run-level-usage-log；YAML `usage_log`）。 */
export interface UsageLogConfig {
  /** 总开关（缺省 true；低开销 additive）。 */
  enabled?: boolean;
  /** 保留天数（缺省 14；1–365）。 */
  retentionDays?: number;
  /** 单文件上限（缺省 64MB；溢出滚动 `-N.jsonl`）。 */
  maxFileBytes?: number;
  /** compaction 行的独立 kill-switch（缺省 true；另可由 `VESSEL_USAGE_LOG_COMPACTION=0` 热关）。 */
  compaction?: { enabled?: boolean };
}

/** Vessel 配置 */
export interface VesselConfig {
  apiKey?: string;
  /** 从该环境变量读取 apiKey（同层显式 apiKey 优先） */
  apiKeyEnv?: string;
  /** 全局数据根 */
  dataDir?: string;
  /**
   * 0.56：密钥文件路径（一个路径或路径列表）。配置里**只写路径，永远不写值**——
   * 值留在文件里，启动时注入进程环境。
   *
   * - 语法：`KEY=VALUE`（允许 `export ` 前缀、单双引号、`#` 注释、空行）；
   * - 优先级：**真实环境变量 > 文件**（显式 `export` 仍然赢），文件只填空缺的键；
   * - 相对路径按**进程 cwd** 解析；`~` 会展开；
   * - 显式配置的路径**读不到就报错**（不静默跳过）。
   *
   * 为什么不支持「配置里直接写 key」：那会绕过项目配置的密钥拦截与日志脱敏。
   */
  envFile?: string | string[];
  /** trace 配置；缺省消费 DEFAULT_TRACE_OPTIONS */
  trace?: TraceConfig;
  /**
   * 0.54：会话 timeline（ADR-105）；缺省消费 DEFAULT_TIMELINE_OPTIONS。
   * 唯一持久化出口：写不写由装配层 writesEventLog 单判据决定（dual_write 键已删，
   * 显式写它启动 fail-loud 拒收）。
   */
  timeline?: TimelineConfig;
  /** run 级 usage JSONL（q-gateway-run-level-usage-log）；缺省启用、14 天、64MB。 */
  usageLog?: UsageLogConfig;
  provider?: ProviderConfig;
  /** models 注册表（厂商 / 模型 / 别名元数据，无密钥值）；缺省 = 纯 legacy provider.* 行为 */
  models?: ModelsConfig;
  agent?: AgentConfig;
  guardrails?: GuardrailConfig[];
  hooks?: HookConfig[];
  limits?: UsageLimitsConfig;
  termination?: TerminationConfig;
  /** 0.51：opt-in 模型价格表；配置后 `total_cost` / `total_cost_limit` 才有意义。 */
  pricing?: PricingConfig;
  session?: SessionConfig;
  context?: ContextConfig;
  /**
   * 注入节奏框架（YAML `env_injection`）；缺省 = 内置默认表，零回归。
   * 字段名按 ADR-019 用 camelCase，loader 把 YAML 的 `env_injection` 映射过来。
   */
  envInjection?: EnvInjectionConfig;
  /** 0.56：视觉（kill switch / 预算 / 精度 / 预处理 / blob 生命周期）；缺省全部走默认值。 */
  vision?: VisionConfig;
  /** auto-gc P1：closed / 归档数据定时回收（YAML `auto_prune`）；缺省开启，显式 false 关。 */
  autoPrune?: AutoPruneConfig;
  /** 空响应兜底（q-empty-response）；缺省 = 启用、nudge 重试 2 次。 */
  emptyResponse?: EmptyResponseConfig;
  /** 0.6.1：工具权限免确认规则 */
  permission?: PermissionConfig;
  /**
   * capability-approval M5：ask 块（YAML `ask:`）。目前唯一键
   * `ask.agent_answer.enabled`＝非授权类 ask 的直接上级 agent 应答总开关，
   * **缺省 false（关）**；A 档精确键＋never_auto_approve 安全地板（见 types/ask.ts 头注）。
   */
  ask?: AskConfig;
  plugins?: PluginConfig[];
  update?: UpdateConfig;
  host?: HostConfig;
  scheduler?: SchedulerConfig;
  /** 0.34：两级 body/session 租约（TTL / 续租间隔） */
  lease?: LeaseConfig;
  transport?: TransportConfig;
  /** 0.6：`--connect` 客户端 token/CA */
  connect?: ConnectConfig;
  /** S9.4：多节点 attention（每节点独立人类 token，只从 env 读取） */
  attention?: AttentionConfig;
  /** 0.3：MCP servers，键为 server 名 */
  mcpServers?: Record<string, McpServerConfig>;
  /** 0.3：durable run（checkpoint / resume） */
  durable?: DurableConfig;
  /**
   * 0.55：`node:` 段（对应 `vessel node start`）—— gateway 监听、TLS、token、Origin allowlist。
   *
   * **`serve:` 段已移除**（0.55）：它是这个块的 0.3 时代旧名，而 `vessel serve` 命令
   * 0.49 就没了。loader 读到 `serve:` 直接报错，并按 `serve.<x>` → `node.<x>` 逐项给出
   * 改名提示 —— 绝不静默生效、也绝不静默丢弃。
   */
  node?: NodeConfig;
  /** 0.56：单一根密钥（派生 token 的来源） */
  security?: SecurityConfig;
  /** 0.49：平台 Gateway（与 `node:` 段分区，不共享 token 键） */
  gateway?: GatewayConfig;
  /**
   * engine 池 S1：本 node 的 tools-engine 形态（YAML `tools_engine.mode`）。
   * 缺省 child = 现态 per-node child supervisor（零回归）；pool = 共享池直连
   * （需 gateway.engine_pool.size>0 的池存在；双开关缺省关，回退 = 翻配置 + 重启）。
   */
  toolsEngine?: { mode?: 'child' | 'pool' };
  /**
   * 0.61：浏览器侧 **HTTP 访问控制**（谁能发 RPC），与 `auth.public_origins`
   * （`redirect_uri` 的来源选择）是两件事。
   *
   * ```yaml
   * http:
   *   allowed_origins:
   *     - http://127.0.0.1:*      # 回环通配端口（本机任意端口的 WebUI）
   *     - https://egg-rolls.top
   * ```
   *
   * 缺省（不写这一块）= 回落 `auth.public_origins` + 三条回环通配，老配置一字不改。
   * 条目口径与 `auth.public_origins` 相同：完整 origin，或回环 host 的端口通配；
   * 非回环写 `:*` 报错。
   */
  http?: { allowedOrigins?: string[] };
  /** S5：hub 控制面 */
  hub?: HubConfig;
  /** 0.4：eval harness */
  evals?: EvalsConfig;
  /** q-kanban-view：任务看板查看器；缺省板 = <cwd>/docs/dev/kanban/board.json */
  kanban?: KanbanConfig;
  /** 0.4：飞书渠道 */
  feishu?: FeishuConfig;
  /** 0.4：可观测性 */
  observability?: ObservabilityConfig;
  /** 0.8.5：UI 语言 */
  ui?: UiConfig;
  /** q-mobile-ui-restructure D-1：移动底导配置（YAML mobile.bottom_nav，string 携 JSON）。 */
  mobile?: MobileConfig;
  /** 0.19 S3：全局 Team 声明；tenant overlay 不允许覆盖 */
  teams?: TeamConfigInput[];
  /** S7：跨节点 team ↔ team；全局配置，tenant overlay 不允许 */
  federation?: FederationConfig;
  /** 0.56：WebUI 登录（GitHub OAuth，单用户） */
  auth?: AuthConfig;
  /**
   * M4 P1：引擎控制 web 面独立开关（YAML `engine_web_control`；缺省全关）。
   * `enabled` 默认 false；装配缝绑定 `auth.enabled`（auth 未启用 ⇒ 方法零暴露）。
   * `statusRatePerMinute`：engine.status 每 principal 每分钟上限（缺省 30，1..600）。
   * 启动期读取；翻转须重启（tools_engine 池开关先例）。P1 只读 status，无变更方法。
   */
  engineWebControl?: { enabled?: boolean; statusRatePerMinute?: number };
}

/**
 * 各层配置的快照（q-ax-config：`config explain` 用；additive）。
 * 每层是「该层实际贡献的键值」（_env 已解析、serve 块已摘除），
 * 不是合并后的结果；未设置的键不出现。env_file 不是独立配置层
 * （它注入环境变量，最终体现在 env 层），溯源由 explain 结合 envFiles 标注。
 */
export interface ConfigLayers {
  default: Partial<VesselConfig>;
  user: Partial<VesselConfig>;
  project: Partial<VesselConfig>;
  env: Partial<VesselConfig>;
  cli: Partial<VesselConfig>;
}

/** 配置加载选项 */
export interface ConfigLoadOptions {
  /** 项目配置文件路径（默认 ./vessel.yaml） */
  configPath?: string;
  /** 用户配置文件路径（默认 ~/.vessel/config.yaml） */
  userConfigPath?: string;
  /** 环境变量前缀（默认 VESSEL_） */
  envPrefix?: string;
  /** 环境变量来源；缺省 process.env（便于测试注入） */
  env?: Record<string, string | undefined>;
  /**
   * CLI 覆盖层（最高优先级）。生产路径由 CLI/外壳把显式 flag 组装成
   * `Partial<VesselConfig>` 后传入，loader 统一合并并标注 source=cli。
   */
  cliOverrides?: Partial<VesselConfig>;
  /**
   * @deprecated 与 `cliOverrides` 同义；保留仅为兼容旧调用方。
   * 同时提供时 `cliOverrides` 后应用（优先）。
   */
  defaults?: Partial<VesselConfig>;
  /**
   * q-ax-config（additive）：true 时在结果里附带 `layers`（各层贡献的键值快照），
   * 供 `vessel config explain` 做逐层溯源。缺省 false，不影响既有加载路径。
   */
  captureLayers?: boolean;
  /**
   * q-validator-totalcost-warning-merged-pricing（additive）：注入合并视图解析器，供
   * `validateConfig` 的 `limits.totalCostLimit` 判据与运行期计价同源。缺省不注入 ⇒
   * 回落 legacy 顶层判据（零回归）；装配层展示 warnings 的入口传 `modelPriceResolver`。
   */
  modelPrices?: ModelPriceResolver;
}

/** 用户级配置（~/.vessel/config.yaml） */
export interface UserConfig {
  /** API Key（唯一必填项） */
  apiKey?: string;
  /** 默认 provider */
  defaultProvider?: string;
  /** 默认模型 */
  defaultModel?: string;
  /** 多 provider Key */
  providers?: Record<string, { apiKey: string; baseUrl?: string; model?: string }>;
  /** models 注册表（元数据，无密钥值；与项目层深合并） */
  models?: ModelsConfig;
}

/** 配置校验结果 */
export interface ConfigValidationResult {
  valid: boolean;
  errors: ConfigValidationError[];
  warnings: ConfigValidationWarning[];
}

/** 配置校验错误 */
export interface ConfigValidationError {
  path: string;
  message: string;
  value?: unknown;
}

/** 配置校验警告 */
export interface ConfigValidationWarning {
  path: string;
  message: string;
  value?: unknown;
}
