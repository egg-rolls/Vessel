/**
 * 模型域配置：provider / 凭据 / 模型条目 / 计价 / 终止。
 * W1-4 纯移动自 types.ts（L10-158），零行为变更。
 */

/** Provider 配置 */
export interface ProviderConfig {
  name: string;
  apiKey?: string;
  /** 从该环境变量读取 apiKey（同层显式 apiKey 优先） */
  apiKeyEnv?: string;
  baseUrl?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /** 请求超时毫秒；<=0 关闭。缺省由 provider 插件决定（当前 120s） */
  timeoutMs?: number;
  /**
   * 空闲超时毫秒（q-provider-idle-timeout-forwarding·gap b）：流式期相邻 SSE chunk
   * 间隔超过此值即切（idle）；<=0 关闭空闲超时。缺省由 provider 插件决定（当前 120s·
   * DEFAULT_IDLE_TIMEOUT_MS）。core 装配面经 params.idle_timeout_ms 转发给插件工厂。
   */
  idleTimeoutMs?: number;
  /** 显式提示词缓存断点。anthropic 默认 true；OpenAI 兼容端点缺省按模型名自动（含 claude 才开），显式值覆盖 */
  promptCache?: boolean;
}

/**
 * 模型请求模式（两面重构 §6）：协议内的 wire 请求形状，与流式/思考正交。
 * - openai 系（openai / openai-compatible / gemini）：chat | responses；缺省 chat。
 * - anthropic：messages；缺省 messages。
 * `responses` 为保留枚举（本期校验报 unsupported_mode，待 Responses API 适配器另批）。
 */
export type RequestMode = 'chat' | 'responses' | 'messages';

/**
 * 凭证面实体（两面重构 §3）：认证端点，一等实体，可被任意多个模型共享。
 * 存储两处分裂：yaml 元数据（本类型，无密钥值）+ 加密库值（credentials.json 同 id，
 * AES-256-GCM 信封 v1 不变）。APIKEY 值只经 credential_set 写入加密库。
 */
export interface CredentialEntry {
  /** 请求地址*：必填 http(s) URL；写入时去尾斜杠。注册模型端点恒取此值（不回落协议默认）。 */
  baseUrl: string;
  /** 可选 env 间接来源（ADR-050 §4）；与加密库值并存时库值优先。 */
  apiKeyEnv?: string;
}

/** 模型级缺省请求参数（两面重构 §10.2）；优先级链 = 请求显式 > hook requestExtras > param > 全局 provider.*。 */
export interface ModelParamConfig {
  /** ∈ [0,2]；provider 构造缺省，请求显式覆盖 */
  temperature?: number;
  /** 正整数；provider 构造缺省，请求显式覆盖 */
  maxTokens?: number;
  /** ∈ (0,1]；构造缺省 + 请求体 top_p（hook 经 extra_params.top_p 覆盖） */
  topP?: number;
  /** true 强开 / false 强关 / 缺省 auto（语义继承旧 ModelEntry.promptCache） */
  promptCache?: boolean;
  /** 请求期经 mergeExtraParams 并入请求体（RESERVED_BODY_KEYS 保护）；绝不触碰 messages */
  extra?: Record<string, unknown>;
}

/** 模型元数据（两面重构 §10.3）：只展示/规划，永不进 wire 请求体。未知键读容忍（session-attrs D4 先例）。 */
export interface ModelInfoConfig {
  displayName?: string;
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: { vision?: boolean; thinking?: boolean; tools?: boolean };
  [key: string]: unknown;
}

/**
 * 模型面实体（两面重构 §4）：models.entries.<id> = 一个扁平模型条目。
 * id = 注册表内唯一键（ref 的主处理柄）= 唯一 vessel 侧名称（alias 已合并入条目键，
 * q-model-alias-key-merge）；wire 模型名是条目字段而非命名空间。
 * 端点定位公式：provider（协议适配）+ credential → 凭证.baseUrl（端点）+ 凭证值（认证）。
 */
export interface ModelEntry {
  /** 模型名称 = wire model id（请求体 model 字段）；缺省 = 条目键；可含 '/' */
  name?: string;
  /** 协议/SDK 适配类型（非品牌）；缺省 'openai'；取值 = 已注册 provider 工厂名（§5） */
  provider?: string;
  /** 模型请求模式（§6）；缺省按 provider 推导 */
  mode?: RequestMode;
  /** 访问凭证 ref → models.credentials.<id>（必填；legacy 合成条目除外） */
  credential: string;
  /** 价格四元组（可选；§10.1；出现时 input/output 必填） */
  pricing?: ModelPricingConfig;
  /** 缺省请求参数（可选；§10.2） */
  param?: ModelParamConfig;
  /** 元数据（可选；§10.3） */
  info?: ModelInfoConfig;
}

/**
 * models 块（两面重构）：凭证面 + 模型面元数据（无密钥值，user/project 层可叠）。
 * 缺省 = 纯 legacy provider.* 行为；旧配置由 synthesizeLegacyRegistry 折成
 * `legacy:<provider.name>` 合成凭证+条目，不改也能跑。
 * 旧 vendors/aliases 块已删除（§7 一次性迁移；出现即未知键错误 + 迁移指引）。
 */
export interface ModelsConfig {
  /** 有效默认 ref（条目键；alias 已合并入条目键）；必须命中注册条目（P0 起严格） */
  default?: string;
  /** 凭证名称（^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$；`legacy:` 前缀保留）→ 凭证元数据 */
  credentials?: Record<string, CredentialEntry>;
  /** 条目键（^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$；`legacy:` 前缀保留）→ 模型条目 */
  entries?: Record<string, ModelEntry>;
}

/** Guardrail 配置 */
export interface GuardrailConfig {
  name: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

/** Hook 配置 */
export interface HookConfig {
  name: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

/** 使用量限制配置 */
export interface UsageLimitsConfig {
  requestLimit?: number;
  inputTokensLimit?: number;
  outputTokensLimit?: number;
  totalCostLimit?: number;
}

/**
 * 单个模型的价格（0.51，opt-in）。
 *
 * 单位：用户自己的计价货币 / 每百万 token。Vessel 不内置任何厂商价格。
 * 缓存两项缺省时回落到 `inputPerMillion`（不猜测厂商倍率；建议显式配置）。
 */
export interface ModelPricingConfig {
  /** 非缓存输入（fresh input）单价 / 百万 token */
  inputPerMillion: number;
  /** 输出单价 / 百万 token */
  outputPerMillion: number;
  /** 缓存读取单价 / 百万 token；缺省 = inputPerMillion */
  cacheReadPerMillion?: number;
  /** 缓存写入单价 / 百万 token；缺省 = inputPerMillion */
  cacheWritePerMillion?: number;
}

/** 用量计价配置（0.51）；键为 provider.model 的精确值。 */
export interface PricingConfig {
  models: Record<string, ModelPricingConfig>;
}

/**
 * 合并视图解析器（DI 注入面，additive）：wire 名 → 价格四元组。
 *
 * 真值源实现＝装配层 `resolveModelPrices`（`src/observability/usage-pricing.ts`）；
 * config 包**不 import 实现**（依赖方向单向），只声明形状，由调用方按需注入。
 * 用途：`validateConfig` 的 `limits.totalCostLimit` 假警告判据须与运行期计价
 * **同源**（注册条目价格唯一源 = `entry.pricing`，按 wire 名 `entry.name ?? key`
 * 覆盖顶层 `pricing.models`）；未注入时调用方回落 legacy 顶层判据（零回归）。
 */
export type ModelPriceResolver = (
  pricing: PricingConfig | undefined,
  entries?: Record<string, ModelEntry>,
) => Record<string, ModelPricingConfig>;

/** 终止策略配置 */
export interface TerminationConfig {
  maxIterations?: number;
  maxRuntimeSeconds?: number;
}
