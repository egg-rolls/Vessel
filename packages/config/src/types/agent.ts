/**
 * Agent 域配置：可见性 / 会话 / 上下文 / 环境注入 / 插件 / 更新。
 * W1-4 纯移动自 types.ts（L159-414），零行为变更。
 */

import type { EnvCadence, EnvChannel } from '@vessel-agent/core/types/env-cadence';
import type { TerminationConfig, UsageLimitsConfig } from './models.js';

/** 成员可见性（0.16；默认 private） */
export type AgentVisibility = 'private' | 'team' | 'tenant';

/** Agent 配置 */
export interface AgentConfig {
  name?: string;
  systemPrompt?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** 是否注册 canonical `agent` 工具并启动 AgentService（默认 false） */
  enabled?: boolean;
  /** spawn 成员的默认可见性（默认 private） */
  defaultVisibility?: AgentVisibility;
  /** 成员回复是否允许触发父级新一轮（默认 false） */
  followReplies?: boolean;
  /** 成员限额；缺省继承顶层 limits */
  limits?: UsageLimitsConfig;
  /** 成员终止策略；缺省继承顶层 termination */
  termination?: TerminationConfig;
  /** 成员权限模式；缺省交互 bridge、headless allow */
  permissionMode?: 'bridge' | 'allow' | 'deny';
  /** deny 模式保留的只读工具（默认 ['read']） */
  readOnlyTools?: string[];
  /** 主 agent（owner）成员 ID（默认 main） */
  ownerId?: string;
  /**
   * 临时 agent 空闲回收 TTL（小时，默认 2，0 = 关闭；D5）。
   *
   * 只回收 `role === 'temporary'` 且仍在册的 agent；`member`（含 `main`）永不回收。
   * 回收可逆：`reinstate` 会原地复活同一具 body（session 继续可续接）。
   */
  temporaryTtlHours?: number;
  /**
   * 每个成员持久化收件箱的消息条数上限（0.32；默认 200）。
   *
   * 超出时按最旧裁剪（`AgentInboxStore` 的 `maxMessages`）。缺省不写入配置，
   * 由 store 使用 `DEFAULT_MAX_INBOX_MESSAGES`。
   */
  inboxMaxMessages?: number;
  /**
   * Team 内 present 成员上限（q-team-limit-config；默认 100，正整数 ≥1）。
   *
   * peer + contractor 都计入；计数口径 = `membership === 'present'`（含已 closed
   * 但未离册的成员——closed 计数语义另议，本键只放开上限）。装配层在构造
   * AgentService 时注入（与 temporaryTtlHours 同口径），修改后需重启生效。
   */
  teamMemberLimit?: number;
  /**
   * 默认工作目录（0.11.1，DECISION-022 §2.4）。
   * 支持 `~`；相对路径按进程 cwd 解析为绝对路径（由装配层解析，validator 只校验类型）。
   * 优先级：工具参数 `cwd` > `agent.cwd` > `process.cwd()`。
   */
  cwd?: string;
}

/** 会话配置 */
export interface SessionConfig {
  /** 存储后端：file（0.5 默认）/ sqlite / memory */
  backend?: 'sqlite' | 'file' | 'memory';
  /** sqlite = 数据库文件路径；file = 目录；memory 忽略 */
  storagePath?: string;
  /** @deprecated 0.1.0 未消费；保留仅为兼容旧配置 */
  maxHistory?: number;
}

/** 上下文配置 */
export interface ContextConfig {
  maxTokens?: number;
  maxMessages?: number;
  autoCompact?: boolean;
  compactThreshold?: number;
  /**
   * 工具结果压缩白名单（q-tool-result-whitelist；YAML `context.tool_result_whitelist`）。
   *
   * 命中的工具结果抗 trim 不抗 compaction：请求视图保持原文，段边界 compaction 照常收尾。
   * 缺省语义：键缺省 ⇒ core 内置默认（inbox read + agent read）；显式 [] ⇒ 关闭；
   * 显式列表 ⇒ 整体替换（不合并）。一期 YAML-only（照 modules 先例）：不走 config.set /
   * CLI set，WebUI 只读展示；构造期注入，重启生效。
   */
  toolResultWhitelist?: { tool: string; action?: string }[];
  /**
   * 请求组成快照开关（q-context-composition；YAML `context.composition_record`）。
   *
   * 每次真实 LLM 请求落一条 `context.composition` 事实事件：请求视图的 token
   * 按成分分解（system / 历史 user/assistant/tool / 占位 / 环境卡 / 图片 / 摘要 /
   * 工具声明 / 开销），供 `sessions.composition` introspection 与上下文增长分析。
   * 缺省 = 开（快照只有几百字节，价值/成本比高）；显式 false = 关（不算不发）。
   * 构造期注入，重启生效（同 toolResultWhitelist 先例）。
   */
  compositionRecord?: boolean;
}

/**
 * 环境信息注入节奏框架（YAML 键 `env_injection`，loader 自动映射为 camelCase）。
 *
 * 轴 A 检测节奏：`request` = 每 LLM 请求前检测；`run` = 每 run 首次请求前检测；
 * `off` = 整段静默（不产事件、不注入；P2）。抑制去重（轴 B）恒开，与本配置无关。
 * 缺省 = 内置默认表（`DEFAULT_ENV_CADENCE`，= 今天节奏，零回归）。`trim` / `model`
 * 由前缀不变量 / EU 生命周期钉死为 run，配 `request` 会被校验拒绝（不静默钳制）；
 * `off` 允许（D6：静默不破坏前缀，只是模型不知情，UI 文案警示）。
 *
 * 轴 C 投递通道（P2，D5 完整交付全词表，派生自 DEFAULT_ENV_CADENCE）：`model+ui`
 * （缺省 = 现状）/ `ui-only`（UI 可见 = 事件广播，模型不注入）。`off` 时通道被忽略。
 */
export interface EnvInjectionConfig {
  /** 内置默认表未收录的 scope 的兜底节奏；都缺省时回落 'run'。 */
  default?: EnvCadence;
  /** 按 scope 覆盖节奏；键必须在 DEFAULT_ENV_CADENCE 里（拒未知词，防 typo）。 */
  scopes?: Partial<Record<string, EnvCadence>>;
  /** 按 scope 覆盖投递通道（轴 C）；键必须在 DEFAULT_ENV_CADENCE 里；缺省 model+ui。 */
  channels?: Partial<Record<string, EnvChannel>>;
}

/**
 * 空响应兜底配置（q-empty-response；YAML `empty_response`；全部可选）。
 *
 * 模型偶发「空内容 + 无工具调用 + 终止原因」时，core loop 不再把空串当终稿，
 * 而是追加一条「继续你的任务」nudge 重新轮询（限次防死循环）。缺省即启用：
 * 不写本段 = enabled=true、maxRetries=2、nudge 用 core 内置文案。
 * 映射到 core `EmptyResponsePolicy`（src/empty-response-settings.ts）。
 */
export interface EmptyResponseConfig {
  /** 总开关；缺省 true。false = 空响应直接当终稿（修复前行为，零回归开关）。 */
  enabled?: boolean;
  /**
   * 无感重试；缺省 true。空响应丢弃空轮、用已有 transcript 原样重调（零注入零疤痕）；
   * 连续空耗尽 maxRetries 后升级一次 nudge 打破空模式。false = 直接走 nudge 注入路径。
   */
  seamless?: boolean;
  /** 重试上限（不含首次响应；seamless 重调 / nudge 共用）；缺省 2，范围 0–10；0 = 不重试。 */
  maxRetries?: number;
  /** nudge 文案（以 user 消息追加）；缺省 core `DEFAULT_EMPTY_RESPONSE_NUDGE`。 */
  nudge?: string;
}

/**
 * 视觉配置（0.56，P0；全部可选）。
 *
 * **故意没有 `enable` 这个键**：决策 1 = 「模型支持视觉就直接发」，所以能力问
 * `provider.vision`（插件的 `VisionBackend` 描述符），配置只提供**运行期**的几件事：
 * 出事时一键退回（`disabled`）、预算（token 预算 / 张数）、精度意图。`disabled` 是**闸**，不是默认门。
 */
export interface VisionConfig {
  /**
   * 全局 kill switch（等价于 `VESSEL_DISABLE_VISION=1`）：一律不内联、`[refs]` 尾注回落
   * 0.55 老文案、记一条 `vision.disabled` 事件（**不是静默**）。默认 `false`。
   */
  disabled?: boolean;
  /**
   * 单请求最多几张图（**显式硬上限**，与 token 预算推导值、后端描述符取 `min`）。
   * 缺省不设 = 由 token 预算推导（①B：`imageTokenBudgetRatio` / `maxImageTokens`）。
   */
  maxImagesPerRequest?: number;
  /**
   * 图片 token 预算占上下文窗口（`context.maxTokens`）的比例（[0, 1]）；缺省 0.05。
   * 仅在 `maxImageTokens` 未设时生效；0 = 不内联任何图。窗口越大允许图越多，
   * 最终仍夹在后端描述符安全 cap（32）以下。修改后需重启节点生效。
   */
  imageTokenBudgetRatio?: number;
  /**
   * 图片 token 预算绝对值（覆盖比例推导）；缺省不设。0 = 不内联任何图。
   * 预算 ÷ 单图 token（后端描述符，openai-compat 1024）= 张数上限。
   */
  maxImageTokens?: number;
  /** 精度意图（必须落在后端 `detailLevels()` 里，否则不带）；缺省不传。 */
  detail?: string;
  /**
   * 上传后预处理：P0 = `none`（identity，交给 provider 自动缩到 ~1300²）。
   *
   * **一旦不等于 `none`**，「产出新字节必须写回 `refs.sha256`」立刻从建议变成硬约束
   * （P1）：不写回 = 每轮重新编码 = 前缀守卫必报 `prompt.prefix_changed`。
   */
  preprocess?: string;
  /** 孤儿 blob 的宽限窗（小时，上限 168）；缺省 24。 */
  orphanGraceHours?: number;
  /** 孤儿 blob 的死线（天）；缺省 30。 */
  imageBlobTtlDays?: number;
  /**
   * blob GC 的定时开关（0.56 P1）。**缺省开**：不开的话「没人用的图」永远占着磁盘，
   * 而池上限（2 GiB）触顶会让新图不再内联 —— 那是静默降级。
   *
   * 显式 `false` 才关；关掉之后 `blobGc*` 其它键不生效。
   */
  blobGcEnabled?: boolean;
  /** GC 间隔（小时，夹到 [1, 168]）；缺省 6。 */
  blobGcIntervalHours?: number;
  /**
   * 只报不删（dry-run）。缺省 `false`：**进程启动后的第一趟无论如何都是 dry-run**
   * （见 `image-blob-gc.ts`），这个键是「一直只看不删」的长期开关。
   */
  blobGcDryRun?: boolean;
}

/**
 * auto-gc P1（环3）：closed / 归档 team 数据的定时自动回收（YAML `auto_prune`）。
 *
 * 判据与 CLI `vessel prune` 完全同源（状态判据：归档 team ∪ closed；`olderThanHours`
 * 只是可选时间叠加，与 `--older-than` 同一个 `olderThanMs` 入口）。缺省**开启**
 * （用户裁定：系统应自清洁；安全性由保护不变量保证——状态判据硬前提 / live 守卫 /
 * main 与活成员零触碰 / 首趟 dry-run）；显式 `false` 才关。自动模式比 CLI 保守，
 * 缺省叠加 7d 判老（D2），保住 closed 成员的 reinstate 复活窗口。缺省不写入
 * DEFAULT_CONFIG（trace 先例），由消费方 `startAutoPrune` 解析缺省。
 */
export interface AutoPruneConfig {
  /** 自动回收总开关；缺省 true（系统自清洁；保护不变量保安全）。显式 false 才关。 */
  enabled?: boolean;
  /** 调度间隔（小时）；缺省 24，消费方夹取 [1, 168]（同 blob GC 夹取风格）。 */
  intervalHours?: number;
  /**
   * 时间叠加（小时）：只清归档 / 停用时刻早于它的对象；缺省 168（7d）。
   * 0 = 纯状态判据（与 CLI 缺省同口径；closed 即删，复活窗口消失）。
   */
  olderThanHours?: number;
  /**
   * true = 永久 dry-run（只报不删，观察模式）；缺省 false。
   * 无论此键如何，**进程启动后的第一趟永远 dry-run**（同 blob GC）。
   */
  dryRun?: boolean;
}

/**
 * 0.48 M4：外部插件扩展面授权（CONTRACT-0.48 §5）。
 * 只做 allow/deny；路由 / 命令定义仍只来自 manifest。
 */
export interface PluginExposeConfig {
  /** `contributes.http[].id`；不接受 `true` 简写。 */
  http?: string[];
  /** `contributes.cli[].path.join('.')`。 */
  cli?: string[];
}

/** 插件配置 */
export interface PluginConfig {
  name: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** 0.48 M4：manifest 声明面的显式授权；内置插件忽略，外部插件缺省全关。 */
  expose?: PluginExposeConfig;
  /**
   * plugin-embed 契约 §1：内嵌 UI 的显式信任确认（独立于进程权限）。
   * 缺省 = isolated；`embedded` 还需哈希锁（TOFU）一致才生效。builtin 忽略。
   */
  trust_ui?: 'embedded';
}

/** 自动更新配置 */
export interface UpdateConfig {
  /** REPL 启动后台检查（默认 true） */
  autoCheck?: boolean;
  /** 更新通道（默认 latest） */
  channel?: 'latest' | 'beta';
  /** 自定义清单源；缺省用 GitHub Release */
  source?: string;
}
