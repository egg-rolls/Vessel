/**
 * Vessel 配置类型定义
 * @module @vessel-agent/config
 *
 * 所有字段使用 camelCase（ADR-019）。config loader 自动将 YAML 的 snake_case 映射过来。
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
} from './types/agent.js';
import type {
  GuardrailConfig,
  HookConfig,
  ModelsConfig,
  PricingConfig,
  ProviderConfig,
  TerminationConfig,
  UsageLimitsConfig,
} from './types/models.js';
import type { GatewayConfig, NodeConfig } from './types/node.js';
import type { ObservabilityConfig, TimelineConfig, TraceConfig } from './types/observability.js';
import type {
  DurableConfig,
  EvalsConfig,
  FeishuConfig,
  HostConfig,
  KanbanConfig,
  LeaseConfig,
  McpServerConfig,
  SchedulerConfig,
} from './types/runtime.js';

export * from './types/agent.js';
export * from './types/models.js';
export * from './types/node.js';
export * from './types/observability.js';
export * from './types/runtime.js';
export * from './types/serve.js';

/**
 * 0.62：OAuth 登录后端（`github_oauth` / `microsoft_oauth` / `gitee_oauth` /
 * 以后新增的 provider 共用同一字段形状）。
 *
 * `kind` 是**开放取值**：合法值由登录策略注册表决定
 * （`packages/config/src/auth-strategies/`），不在这里枚举 —— 加一个 provider
 * 只加一个策略文件 + 注册一行，不改这个文件，也不改校验器的白名单。
 */
export interface OAuthBackendConfig {
  /** 后端种类。缺省即 github_oauth（兼容 0.56 P1 的写法）。未知值在校验期报错。 */
  kind?: string;
  /** OAuth App 的 client id（非密钥）。 */
  clientId?: string;
  /**
   * client_secret 的**环境变量名**（不是值）。密钥永不进配置、日志、错误文案。
   * 约定：github 用 VESSEL_GITHUB_OAUTH_SECRET，microsoft 可用 MS_CLIENT_SECRET。
   */
  clientSecretEnv?: string;
  /**
   * 单用户白名单（**语义按 kind 走**，见策略的 `allowUserIdsShape`）：
   * - github：数值 user id；
   * - microsoft：Graph `/v1.0/me` 的 `id`（GUID，大小写不敏感）；
   * - gitee：数值 id 或用户名。
   */
  allowUserIds?: Array<number | string>;
  /** 登录按钮文案；缺省按 provider 给（如「Sign in with GitHub」）。 */
  label?: string;
}

/** 0.56 名称的兼容别名。 */
export type GitHubOAuthBackendConfig = OAuthBackendConfig;

/**
 * 0.56 P2：口令后端（自建、离线可用；可选 TOTP 第二因子）。
 *
 * 口令 hash **不在配置里**，两条合法来源：
 * 1. `passwordHashEnv` 指向的环境变量（argon2id PHC 串，适合 IaC / 容器）；
 * 2. `<dataDir>/auth/credentials.json`，由一次性引导码在浏览器里设置。
 *
 * 两条都没有时，启动会打印**一次性引导码**（单次 + 10 分钟 TTL）；不生成任何默认口令。
 */
export interface PasswordBackendConfig {
  kind: 'password';
  /** 单用户登录名；缺省 `admin`。只用于展示与按账户限流。 */
  username?: string;
  /** 口令 hash（argon2id）所在环境变量名；设置后不需要引导码。 */
  passwordHashEnv?: string;
  /** TOTP base32 密钥所在环境变量名；设置后登录必须再给一个验证码。 */
  totpSecretEnv?: string;
  /** 登录按钮 / 表单文案覆盖。 */
  label?: string;
}

/** 一个登录后端。 */
export type AuthBackendConfig = OAuthBackendConfig | PasswordBackendConfig;

/** 0.56：WebUI 登录（`auth` 块）。未配置 = 不启用，行为与 0.55 一致。 */
export interface AuthConfig {
  /** 显式开关；false = 忽略 backends，退回今天的行为。 */
  enabled?: boolean;
  /**
   * 公网 origin（如 `https://egg-rolls.top`），`redirect_uri` 的来源。
   * 只接受 scheme://host[:port]，不许带路径/查询/凭据。
   *
   * 0.60：语义等价于「只有一个元素的 `publicOrigins`」；两者同时出现时合并去重。
   */
  publicOrigin?: string;
  /**
   * 0.60：**并列**的公网来源白名单（不是通配）。线上域名与回环直连可以并存：
   *
   * ```yaml
   * auth:
   *   public_origins:
   *     - https://egg-rolls.top
   *     - http://127.0.0.1:8642
   * ```
   *
   * 每条必须是完整 origin（scheme + host[:port]，无路径、无尾斜杠）；
   * 非 https 的只允许 loopback / 私网地址。登录时选哪一个由**受信边缘**决定
   * （`X-Forwarded-*` 只在反代密钥成立时被采信），`redirect_uri` 只能是
   * 「选中的来源 + 固定路径」。
   */
  publicOrigins?: string[];
  /** 额外允许的 Host（反代保留原始 Host 但域名与 publicOrigin 不同时用）。 */
  allowedHosts?: string[];
  /**
   * 受信代理地址（精确地址或 `10.0.` 前缀）；缺省只信回环 socket。
   * 只有来自这些地址的请求，其 Host / X-Forwarded-Proto 才被采信。
   */
  trustedProxies?: string[];
  /** 登录后端列表。 */
  backends?: AuthBackendConfig[];
  /** 会话生命周期与落盘。 */
  session?: AuthSessionConfig;
  /**
   * 0.63：**本机直连免登录**开关（缺省 `false`，安全默认）。
   *
   * `true` 时，「回环 socket + 回环 Host + 未被证明是受信反代」的请求算作本机直连，
   * 平台数据面不再要求身份（`/platform/rpc`、`/nodes/**`）。
   *
   * ```yaml
   * auth:
   *   allow_loopback_anonymous: true   # 单机开发可接受；共享机 / 公网部署不要开
   * ```
   *
   * 代价：**同一台机器上的任何进程**都能不经登录读写数据。它只影响「是否要求身份」，
   * 不参与 Origin 白名单（`http.allowed_origins`）、Bearer 凭据闸与 CSRF 闸的判定 ——
   * 那三道闸的次序与严格性不变。
   */
  allowLoopbackAnonymous?: boolean;
}

/** 0.56：会话基座的可配置项。 */
export interface AuthSessionConfig {
  /** 空闲超时（分钟，滑动）；缺省 30。 */
  idleMinutes?: number;
  /** 绝对超时（小时）；缺省 12。 */
  absoluteHours?: number;
  /** 会话摘要是否落盘（只存 sha256，重启后仍需重新登录才会换 id）；缺省 true。 */
  persist?: boolean;
}

/** Transport 配置（0.2；0.22.1 只剩 in-process） */
export interface TransportConfig {
  kind?: 'in-process';
  /** 缺省复用 VESSEL_GATEWAY_TOKEN / gateway token */
  token?: string;
}

/** 0.6：`--connect` 客户端配置（token/CA；URL 仍走 CLI/env） */
export interface ConnectConfig {
  /** gateway token；建议改用 tokenEnv */
  token?: string;
  /** 从该环境变量读取 token */
  tokenEnv?: string;
  /** 自签/私有 CA 文件（PEM） */
  caFile?: string;
}

/**
 * 多节点 attention 的节点（S9.4）。
 *
 * token 只从 `tokenEnv` 指向的环境变量读取，**不接受内联 token**；
 * 每节点独立凭据，不与 `connect` / `node` 的 token 互相回退。
 */
export interface AttentionNodeConfig {
  /** `--node <name>` 选择器；同一配置内唯一 */
  name: string;
  /** 节点 gateway URL（非回环必须 https） */
  url: string;
  /** 人类 token（gateway / team token）所在环境变量名 */
  tokenEnv?: string;
  /** 期望的 node_id；配置后使用前用 `health.get` 校验 */
  nodeId?: string;
  /** 自签/私有 CA 文件（PEM） */
  caFile?: string;
}

/** 多节点 attention 配置（S9.4） */
export interface AttentionConfig {
  nodes?: AttentionNodeConfig[];
}

/**
 * Team 声明（0.19 S3）。
 *
 * 全局配置；tenant overlay 不允许声明 `teams`。
 */
export interface TeamConfigInput {
  /** Team 名；可选，缺省由装配层决定 */
  name?: string;
  /**
   * Team 工作区路径（必填）。
   * validator 只做 trim + `path.resolve` 归一化去重；存值保持 trim 后的原文，
   * `~` 展开由装配层负责。
   */
  workspace: string;
  /** 自由文本：这个 Team 是什么、找谁、怎么用（0.21 additive） */
  description?: string;
  /** Team 策略；顶层键开放，`permission` / `budget` 由 `parseTeamPolicy` 校验 */
  policy?: Record<string, unknown>;
}

/**
 * S7：跨节点 team ↔ team 的 peer 声明（全局配置）。
 *
 * - `nodeId` / `teamId` 是对端身份；`localTeamId` 只用于入站映射。
 * - token 来源二选一：`tokenEnv`（环境变量名）或 `tokenSecret: true`
 *   （node SecretStore，key `peer:<nodeId>:<teamId>`；自动配对写入）。明文 token 不接受。
 * - `url` 在 `direction` 含 `out` 时必填；非回环必须 https。
 * - YAML 写 `node_id` / `team_id` / `local_team_id` / `token_secret`，loader 递归转 camelCase。
 */
export interface FederationPeerConfig {
  nodeId: string;
  teamId: string;
  url?: string;
  tokenEnv?: string;
  /** q-fed-simple：token 从 node federation SecretStore 解析（与 tokenEnv 二选一）。 */
  tokenSecret?: boolean;
  caFile?: string;
  direction?: 'in' | 'out' | 'both';
  localTeamId?: string;
  /** 入站 team-info 目录查询开关（0.21 additive；缺省 false） */
  allowDirectory?: boolean;
}

/** S7：跨节点 federation（缺省关闭；不做自动发现）。 */
export interface FederationConfig {
  enabled?: boolean;
  /**
   * q-fed-simple：平台密钥库不可用时允许 AES-256-GCM 0600 文件回退
   * （`<dataDir>/federation/`）。缺省 true；显式 false 则 fail-closed。
   * 只影响 `tokenSecret` peer 的 SecretStore，与 hub.allowFileSecrets 无关。
   */
  allowFileSecrets?: boolean;
  /** 节点间跨越次数上界；缺省 4，1..16 */
  maxHops?: number;
  /**
   * 每 peer 入站速率上限（0.21 additive）。
   * 缺省 60；合法范围 1..600（无“不限制”值）。
   */
  rateLimitPerMinute?: number;
  peers?: FederationPeerConfig[];
}

/** 无人值守权限策略；缺省 hold。没有 allow-after。 */
export interface TeamPermissionPolicy {
  unattended?: 'hold' | 'deny-after';
  /** deny-after 必填；1..86400 秒 */
  denyAfterSeconds?: number;
}

/** 环检测参数；不可关闭，只能调阈值。 */
export interface TeamBudgetCyclePolicy {
  /** 同一有向边在一个 `cooldownSeconds` 窗口内允许的次数；缺省 2，>= 1 */
  maxRepeats?: number;
  /** 滑动窗口长度（秒），也是越界后的重试间隔；缺省 60，>= 1（0 等于关掉检测） */
  cooldownSeconds?: number;
}

/** 预算限额；缺省 = 不限。 */
export interface TeamBudgetPolicy {
  maxHops?: number;
  maxTurns?: number;
  maxTokens?: number;
  maxWallClockSeconds?: number;
  /** 0 < x < 1；缺省 0.8 */
  warningThreshold?: number;
  cycle?: TeamBudgetCyclePolicy;
}

/** 接收侧对跨节点入站报文的同意策略（0.21 起无全员 fan-out）。 */
export interface TeamFederationPolicy {
  /**
   * `principal` = 按地址投递给单个 present 成员（缺省）；
   * `log` = 只写 Team 日志，忽略 principal。
   */
  accept?: 'principal' | 'log';
}

/** 解析后的 Team policy 视图；`policy` 顶层仍允许其它键。 */
export interface TeamPolicy {
  permission?: TeamPermissionPolicy;
  budget?: TeamBudgetPolicy;
  /** dispatch 在 resume 失败后是否允许自动创建 agent；缺省 false（手改别名 `allow_auto_create`） */
  allowAutoCreate?: boolean;
  /** S7.2：跨节点接收策略；缺省 log。 */
  federation?: TeamFederationPolicy;
  [key: string]: unknown;
}

/** S5：hub TLS 配置；cert/key 必须成对 */
export interface HubTlsConfig {
  certFile?: string;
  keyFile?: string;
}

/** S5：hub 监听地址 */
export interface HubListenConfig {
  hostname?: string;
  port?: number;
}

/**
 * S5 / S5.1：hub 控制面配置。
 *
 * - `dataDir` 必须与 gateway 的 `dataDir` 不同；
 * - `direction: 'node'` = gateway 出站加入 hub；
 * - `url` / `caFile` / `joinCodeEnv` 只在 node 角色使用；
 * - `token` 明文不接受，只允许 `tokenEnv` / SecretStore。
 */
export interface HubConfig {
  dataDir?: string;
  /** `gateway start` 是否自动拉起本地 Hub；缺省 true。`direction: 'node'` 时忽略。 */
  autoStart?: boolean;
  direction?: 'node';
  /** node → hub 出站：hub 基址（join 的缺省 URL）。 */
  url?: string;
  /** node → hub 出站：hub TLS CA 路径。 */
  caFile?: string;
  /** `vessel hub join` 缺 `--code` 时读取的 env 名。 */
  joinCodeEnv?: string;
  listen?: HubListenConfig;
  allowRemote?: boolean;
  tls?: HubTlsConfig;
  allowedOrigins?: string[];
  tokenEnv?: string;
  /**
   * 0.55 P0：反代共享密钥的环境变量名（opt-in）。
   *
   * 配置后，hub 只把「回环 peer **且** 带 `X-Vessel-Proxy-Secret`」的请求当成可信本机
   * （目录 / WS 目录流 / 删节点都走这条判定）。不配 = 旧行为（回环即可信）。
   * 与 `node.proxy_secret_env` / `gateway.proxy_secret_env` 同机制，密钥不要跨用途复用。
   */
  proxySecretEnv?: string;
  allowFileSecrets?: boolean;
  pairingTtlSeconds?: number;
  /**
   * 0.61：hub 签发的 node token 有效期（天，1–365，缺省 30）。
   *
   * 只影响**新签发**的 token（已有记录不会被改写）。开发机上的 node 可以写长，
   * 免得每 30 天回去敲一次 `vessel hub join-code`。
   */
  tokenTtlDays?: number;
}

/** 配置来源（叶子级追踪） */
export type ConfigSource = 'cli' | 'env' | 'project' | 'user' | 'default';

/** 叶子键（camelCase 点路径）→ 来源 */
export type ConfigSources = Record<string, ConfigSource>;

/**
 * 脱敏后的来源映射：敏感路径（`node.tokens.*` / `*.apiKey` / `*.token`）
 * 的值是 `<set>` 而不是来源标签。
 */
export type RedactedConfigSources = Record<string, ConfigSource | '<set>'>;

/** 配置快照（A-3 §10.6；web 使用结构镜像或注入，不 import 本包） */
export interface ConfigSnapshot {
  schema_version: 1;
  /** 已脱敏 */
  config: VesselConfig;
  /** 基础层来源（敏感路径已脱敏） */
  sources: RedactedConfigSources;
  paths: { user: string; project: string };
}

/**
 * 0.56：单一根密钥（`<dataDir>/root-secret`）的覆盖点。
 *
 * 只读环境变量名，**不接受内联密钥**（避免密钥落盘到 config）。
 */
export interface SecurityConfig {
  /**
   * 根密钥所在环境变量名。
   *
   * 未配置（或变量为空）→ 使用 `<dataDir>/root-secret`（首次启动自动生成 0600）；
   * 配置后该环境变量**优先于文件**，值可以是 base64（恰好 32 字节）或 ≥32 字节的
   * 原始字符串。用途是容器 / systemd 只注入密钥、不落盘的部署形态。
   */
  rootSecretEnv?: string;
}

/** 权限配置（0.6.1；交互确认与免确认规则） */
export interface PermissionConfig {
  /**
   * 免确认工具名列表（精确匹配）。交互 REPL 的 "always" 也会写回这里，
   * 重启后继续生效。`ask` 由运行时始终免确认（历史配置里的旧名 `ask_user` 会被
   * 换算成 `ask`，老规则不失效）。
   */
  autoApprove?: string[];
  /**
   * 自动放行的例外键（0.27）：工具名或 `tool.action`。命中时即使工具在
   * `autoApprove` / 默认放行中也必须确认。YAML 别名 `never_auto_approve`
   * 由 loader 的 snake_case → camelCase 映射自动转换。
   */
  neverAutoApprove?: string[];
  /**
   * 桥可达性拒绝名单（tools-engine P2 O2）：精确工具名（别名经同一 TOOL_NAME_ALIASES
   * 表解析）。命中 → vessel call_tool 桥拦截（稳定 reason，run 继续）；**只影响桥可达性，
   * 不影响新会话直调**。vessel 自身在代码层硬排除，config 不可覆盖；缺省 [] = 无拒绝。
   * YAML 别名 `bridge_deny` 由 loader 的 snake_case → camelCase 映射自动转换。
   */
  bridgeDeny?: string[];
}

/** 状态栏位置（0.13）：top / bottom / both / none */
export type UiStatusBars = 'top' | 'bottom' | 'both' | 'none';

/** UI 输出详略（0.14；默认 normal） */
export type UiVerbosity = 'minimal' | 'normal' | 'debug';

/** 错误展示层级（0.14；默认 user） */
export type UiErrorLevel = 'user' | 'all';

/**
 * 地址显示风格（q-addr-display；默认 name）。
 * name = 各段能用名就用名；compact = principal 名 + node 短 id + team 名；
 * full = 各段原样（full uuid）。只影响显示层，路由地址恒 canonical full-id。
 * 值与 `packages/agent/src/address-display.ts` 的 ADDRESS_STYLES 同步
 * （config 包不依赖 agent 包，方向是 core ← packages ← src，两处都是 leaf 定义）。
 */
export type UiAddressStyle = 'name' | 'compact' | 'full';

/**
 * 消息显示（q-msg-visibility）：时间线七类消息里可配置的五类，每类独立 toggle。
 * 用户消息 / AI 正文恒显，不在此列。缺省值 = 现行默认行为（未配置不改变观感）。
 *
 * 兼容映射：`system` 未配置时回退旧键 `ui.showInternalEvents`（存量配置无损）；
 * 解析口在 Web `state/message-visibility.ts`，消费方不各自读旧键。
 */
export interface MessageVisibilityConfig {
  /** 思考过程（默认 true）。渲染侧开关；verbosity minimal 档仍隐藏（档位语义保留）。 */
  reasoning?: boolean;
  /** 工具卡片（默认 true）。关闭 ≡ minimal 对工具的处理：失败卡仍显（失败永不静默）。 */
  tools?: boolean;
  /** 环境信息卡（`vessel:notice`；默认 true）。 */
  environment?: boolean;
  /** 来源卡（`vessel:source`；默认 true）。被 agent 卡吸收的折叠路径不受影响。 */
  source?: boolean;
  /** 系统信息（默认 false）。未配置时回退 `ui.showInternalEvents`；verbosity debug 仍一并放开。 */
  system?: boolean;
}

/**
 * 会话卡地址子标题的树深度配色（depth-color；YAML 键 `depth_color`）。
 *
 * 算法：`hue(depth) = (rootHue + depth × hueStep) mod 360`（黄金角轮转，无限不饱和），
 * 颜色 = OKLCH(L_theme, C_theme, hue)，浏览器原生 `oklch()` 自带 gamut 映射（保 L/H 降 C）。
 * 全部可选、缺省即现状锚点：light depth0 逐字节 = 现 accent-ink #086b56（零回归）。
 *
 * L 值域是**对比度护栏**（WCAG AA ≥4.5:1，全 360 色相 × 全 C 值域实证）：light ≤0.51、dark ≥0.73；
 * 非法值由 validator / config.set 拒绝（invalid_params），不依赖 UI 提示。
 * C 值域 [0, 0.37]：gamut 映射只降 C 不动 L，对比度包络不变。
 */
export interface UiDepthColorConfig {
  /** 总开关（默认 true）；false = 全部地址档回 accent-ink（现状）。 */
  enabled?: boolean;
  /** 根色相（度，[0, 360)；默认 172.6 = 现 accent-ink 两档实测色相）。 */
  rootHue?: number;
  /** 每层色相步进（度，[0, 360]；默认 137.508 ≈ 黄金角 360/φ²；0/360 = 不轮转）。 */
  hueStep?: number;
  /** light 档 OKLCH L（[0.30, 0.51]；默认 0.4714 = 现 accent-ink 精确 L）。 */
  lightnessLight?: number;
  /** light 档 OKLCH C（[0, 0.37]；默认 0.0887 = 现 accent-ink 精确 C）。 */
  chromaLight?: number;
  /** dark 档 OKLCH L（[0.73, 0.95]；默认 0.85，区分度优先 D2；下界 0.73 由全 C 值域压力实证锁定）。 */
  lightnessDark?: number;
  /** dark 档 OKLCH C（[0, 0.37]；默认 0.13）。 */
  chromaDark?: number;
}

/** UI 配置（0.8.5；0.11 clearOnStart；0.11.1 showReasoning；0.13 statusBars；0.14 可见性；0.15 askUser） */
export interface UiConfig {
  /** UI 语言；'zh-CN' | 'en'，非法值由消费方归一化回退 */
  language?: string;
  /**
   * 输出详略（0.14；默认 normal）。
   * minimal = 只保留结果，normal = 现有行为，debug = 额外诊断。
   */
  verbosity?: UiVerbosity;
  /**
   * 是否在事件流中展示 `llm.request` / `hook.*` / `agent.*` 等内部事件
   * （0.14；默认 false，保持 0.13 行为）。
   *
   * q-msg-visibility 起由 `messageVisibility.system` 接管（未配置新键时本键继续生效，
   * 兼容映射见 MessageVisibilityConfig）；本键保留给存量配置与脚本写路径。
   */
  showInternalEvents?: boolean;
  /**
   * 消息显示（q-msg-visibility；YAML 键 `message_visibility`）：五类消息独立 toggle。
   * 缺省 = 现行默认行为；`system` 未配置时回退 `showInternalEvents`。
   */
  messageVisibility?: MessageVisibilityConfig;
  /**
   * 列表里是否展示「已归档 Team / 已停用 agent」（0.51；默认 false = 隐藏）。
   *
   * 为什么默认隐藏：这两类对象都是「等待被 prune 移除」的残留物，默认视图里列出来
   * 只会拉长扫描路径。隐藏**不是**删除：直接 URL 仍可打开（打开时带待移除提示），
   * 打开这个开关后它们回到列表并带「已归档 · 待移除 / 已停用 · 待移除」标记。
   */
  showArchived?: boolean;
  /**
   * 会话卡片列表是否展示「已退休会话」（q-retired-session-toggle；默认 false = 隐藏）。
   *
   * 退休会话 = rotate 之前的旧身体会话（`session.agent.primary === false`，旧 gateway
   * 回落 roster `body_history` 反查）。默认隐藏因为它们不再代表能派活的对象，混在列表里
   * 只拉长扫描路径。隐藏**不是**删除：搜索与直接 URL 仍可打开；打开开关后回到列表，
   * 灰色子标题现状保留。与 showArchived 分工：那个管「已归档 Team / 已停用 agent」，
   * 这个管 retired body 的会话。
   */
  showRetiredSessions?: boolean;
  /**
   * 错误展示层级（0.14；默认 user：只展示 run/tool/permission 级错误）。
   * all = 同时展示 internal / process 级错误。
   */
  errorLevel?: UiErrorLevel;
  /**
   * 进入交互 REPL 时是否发送 ANSI 清屏（默认 true）。
   * 不写入默认配置；消费方按 `!== false` 处理。
   */
  clearOnStart?: boolean;
  /**
   * 是否把模型思考流（`reasoning_delta`）发布给 UI（默认 false）。
   * 不写入默认配置；消费方按 `=== true` 处理，避免思维链默认外泄。
   */
  showReasoning?: boolean;
  /**
   * 状态栏位置（默认由消费方决定）。
   * YAML 键为 `status_bars`；非法值由 validator 拒绝，不做静默回退。
   */
  statusBars?: UiStatusBars;
  /**
   * 时间线卡片（工具 / 系统消息 / 排队）是否默认展开（YAML 键 expand_cards；默认 false）。
   *
   * 只有纯信息卡听这个开关；带可操作控件（权限 / ask / 确认）的卡片一律默认展开。
   * 用户在某张卡片上手动开合后，以手动状态为准。
   */
  expandCards?: boolean;
  /**
   * 地址显示风格（q-addr-display；YAML 键 `address_style`；默认 name）。
   * 影响面：runtime 来源行 / federation 抬头显示行 / web 路由副行与来源卡。
   * 非法值由 validator 拒绝；消费方缺省按 name（`normalizeAddressStyle`）。
   */
  addressStyle?: UiAddressStyle;
  /**
   * 会话卡地址子标题的树深度配色（depth-color；YAML 键 `depth_color`）。
   * 缺省 = 启用、黄金角轮转、light depth0 与现 accent-ink 逐字节一致（零回归）。
   * 值域护栏见 UiDepthColorConfig；非法值由 validator 拒绝。
   */
  depthColor?: UiDepthColorConfig;
  /**
   * 是否注册 `ask` 工具（0.15；YAML 键 `ui.ask_user`，键名未随工具改名而变）。
   *
   * 默认由入口决定：交互 REPL（TTY）与 `gateway start` / `--serve` 为 true，
   * `--run` / headless / 管道为 false。显式 `false` 关闭；显式 `true` 也不会在
   * 无客户端的 headless 入口注册（否则只能等 120s 超时）。
   */
  askUser?: boolean;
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
   * 0.54：会话 timeline（ADR-105）；缺省消费 DEFAULT_TIMELINE_OPTIONS
   * （`dualWrite: true` = 双写默认开；显式 `false` 才退回旧链路）。
   */
  timeline?: TimelineConfig;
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
  /** 0.19 S3：全局 Team 声明；tenant overlay 不允许覆盖 */
  teams?: TeamConfigInput[];
  /** S7：跨节点 team ↔ team；全局配置，tenant overlay 不允许 */
  federation?: FederationConfig;
  /** 0.56：WebUI 登录（GitHub OAuth，单用户） */
  auth?: AuthConfig;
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
