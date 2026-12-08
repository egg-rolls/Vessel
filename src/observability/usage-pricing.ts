/**
 * opt-in 用量计价（0.51）。
 *
 * 用户配置 `pricing.models.<provider.model>` 的四项单价（计价货币 / 百万 token），
 * 装配层把它编译成 core 的 `UsagePricing` 端口。没有配置 / 模型未命中时返回
 * `undefined` ⇒ core 记一次**未计价**（阶段 1 M1）：`stats.totalCost` 保持 `null`、
 * 记录层不写 `total_cost`，`total_cost_limit` 显式不生效（绝不拿 0 比较）。
 *
 * **必须按分项计价，不能拿累计 token × 一个单价**：
 * - `prompt_tokens` 已含缓存（CONTRACT-0.29 U1），其中 cache read 与 cache write
 *   的单价和 fresh input 不同；
 * - 缓存单价低但 agentic loop 会反复读同一前缀，绝对金额并不小。
 *
 * fresh input = `prompt_tokens - cache_read - cache_creation`（Anthropic 的
 * `prompt_tokens` 同时含两类缓存；OpenAI 兼容端点没有 cache_creation）。
 *
 * 同一份合并视图有两个消费者，**必须同源**（否则用户「设了价格」只有一半生效）：
 * - `createUsagePricing` → core 端口 → run `total_cost` / `llm.response.cost`；
 * - `usagePluginPrices` → usage 插件 `settings.prices` → usage 页金额。
 *
 * @module vessel/usage-pricing
 */

import type { ModelEntry, ModelPriceResolver, PricingConfig } from '@vessel-agent/config';
import type { Usage, UsagePricing } from '@vessel-agent/core';

const PER_MILLION = 1_000_000;

type ModelPrice = NonNullable<ModelEntry['pricing']>;

/** 非负有限数；负值 / NaN / 缺省按 0。 */
function nonNegative(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 合并视图：wire 名 → 价格四元组。
 *
 * 两面重构 §10.1 合并视图：注册模型价格唯一源 = entry.pricing（按 wire 名覆盖
 * 顶层 pricing.models 同名键）；顶层块降级为 legacy / 未注册 wire 的兜底（H8）。
 * 同 wire 名多 entry 价格不同 → 确定性取条目键序首个（H4；写前校验已 warning）。
 * 模型名按 wire 字符串精确匹配（D7：usage 聚合键无 entry/vendor 维度）。
 */
export function resolveModelPrices(
  pricing: PricingConfig | undefined,
  entries?: Record<string, ModelEntry>,
): Record<string, ModelPrice> {
  const models: Record<string, ModelPrice> = { ...(pricing?.models ?? {}) };
  const entryWires = new Set<string>();
  for (const [key, entry] of Object.entries(entries ?? {})) {
    if (entry.pricing === undefined) continue;
    const wire = entry.name ?? key;
    if (entryWires.has(wire)) continue;
    entryWires.add(wire);
    models[wire] = entry.pricing;
  }
  return models;
}

/**
 * DI 注入面：把合并视图按 config 包声明的 `ModelPriceResolver` 形状导出，供
 * `validateConfig` 的 `limits.totalCostLimit` 判据同源使用。类型等价由本标注经 tsc
 * 证明（`NonNullable<ModelEntry['pricing']>` ≡ `ModelPricingConfig`）；本文件不新增
 * 任何计价语义（签名与语义不变）。
 */
export const modelPriceResolver: ModelPriceResolver = resolveModelPrices;

/**
 * 价格四元组 → 实际生效的四项单价。
 *
 * 缓存单价缺省回落到 input 单价：宁可高估，不把已产生的成本算成 0；不猜厂商
 * 倍率（Anthropic 写缓存可能 >1x，建议显式配置 cacheWritePerMillion）。
 */
function ratesOf(price: ModelPrice): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
} {
  const input = nonNegative(price.inputPerMillion);
  return {
    input,
    output: nonNegative(price.outputPerMillion),
    cacheRead: nonNegative(price.cacheReadPerMillion ?? input),
    cacheWrite: nonNegative(price.cacheWritePerMillion ?? input),
  };
}

/**
 * 由配置生成计价表；没有配置任何模型时返回 undefined（保持旧行为）。
 */
export function createUsagePricing(
  pricing: PricingConfig | undefined,
  entries?: Record<string, ModelEntry>,
): UsagePricing | undefined {
  const models = resolveModelPrices(pricing, entries);
  if (Object.keys(models).length === 0) return undefined;

  return {
    costOf(model: string, usage: Usage): number | undefined {
      const price = models[model];
      if (price === undefined) return undefined;

      const rates = ratesOf(price);
      const prompt = nonNegative(usage.prompt_tokens);
      const cacheRead = nonNegative(usage.cache_read_input_tokens);
      const cacheWrite = nonNegative(usage.cache_creation_input_tokens);
      const freshInput = Math.max(0, prompt - cacheRead - cacheWrite);
      const completion = nonNegative(usage.completion_tokens);

      return (
        (freshInput * rates.input +
          cacheRead * rates.cacheRead +
          cacheWrite * rates.cacheWrite +
          completion * rates.output) /
        PER_MILLION
      );
    },
  };
}

/** usage 插件 `settings.prices` 的一行（snake_case；四项必填，见插件 parsePrice）。 */
export interface UsagePluginPrice {
  input_per_1m: number;
  output_per_1m: number;
  cache_read_per_1m: number;
  cache_write_per_1m: number;
}

/**
 * usage 插件价格表（wire 名 → 单价），与 `createUsagePricing` 同源同语义。
 *
 * 为什么在装配层派生：usage 插件是子进程，只拿到 `plugins[].config`；而用户在 UI
 * 唯一能设价的地方是 model-registry 条目（`models.entries.<key>.pricing`），它从不
 * 进 `plugins[].config` —— 两条价格源不通就是「设了价格但 usage 查不到消费」的根因。
 * 装配层本来就在编译这份合并视图（见 `createUsagePricing`），这里只是把同一份
 * 派生成插件认识的形状，不让插件反向依赖 config resolver。
 *
 * 形状约束：插件 `parsePrice` 要求四项都是非负有限数（缺项即拒绝激活），所以缓存
 * 单价在这里就按 `costOf` 的同一回落规则补齐，不把缺省留给插件猜。
 */
export function usagePluginPrices(
  pricing: PricingConfig | undefined,
  entries?: Record<string, ModelEntry>,
): Record<string, UsagePluginPrice> {
  const table: Record<string, UsagePluginPrice> = {};
  for (const [model, price] of Object.entries(resolveModelPrices(pricing, entries))) {
    const rates = ratesOf(price);
    table[model] = {
      input_per_1m: rates.input,
      output_per_1m: rates.output,
      cache_read_per_1m: rates.cacheRead,
      cache_write_per_1m: rates.cacheWrite,
    };
  }
  return table;
}

/** usage-log 计价端口（**与 core／usage 插件同源**：同一份 `resolveModelPrices` 合并视图）。 */
export interface UsageLogPricing {
  /**
   * 价目表稳定指纹（`p1:<8hex>`），价目未配置时 `null`。
   *
   * 为什么是派生指纹而不是配置键：`PricingConfig` **没有** version 字段（实查
   * `packages/config/src/types/models.ts:144`），本卡不新增配置面（不新增 RPC/配置键），
   * 又必须让「同一笔钱是按哪份价目算的」可追溯——于是对合并视图求稳定哈希：
   * 价目一改指纹就变，同价目永远同指纹，可跨进程/跨机比对。
   */
  version: string | null;
  /** 单模型计价；该 wire 名无价目 ⇒ `undefined`（**未定价，调用方必须写 null、禁 0**）。 */
  costOf(model: string, usage: Usage): number | undefined;
}

/** 合并视图 → 稳定指纹（FNV-1a·32bit·按模型名排序，与顺序无关）。 */
function priceTableVersion(models: Record<string, ModelPrice>): string {
  const lines = Object.keys(models)
    .sort()
    .map((model) => {
      const price = models[model];
      if (price === undefined) return model;
      return [
        model,
        price.inputPerMillion,
        price.outputPerMillion,
        price.cacheReadPerMillion ?? '-',
        price.cacheWritePerMillion ?? '-',
      ].join(':');
    });
  let hash = 0x811c9dc5;
  for (const ch of lines.join('\n')) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `p1:${hash.toString(16).padStart(8, '0')}`;
}

/**
 * usage-log 计价（slice3b）。
 *
 * 复用 `createUsagePricing`（不复制任何费率/回落规则）：四项单价里
 * `inputPerMillion` 是 **cache-miss（fresh input）** 单价，`cacheReadPerMillion`／
 * `cacheWritePerMillion` 各自单列，`costOf` 里按
 * `prompt_tokens - cache_read - cache_creation` 拆出 fresh input 后分别计价——
 * **不与 cache-hit 混算**（混算会把命中读成 miss，金额系统性偏高）。
 *
 * `cache_break_cost` 口径（本卡不落字段·只记前提）：约等于
 * `post_truncation_input_tokens × input 单价`，其前提是「截断点之后的上下文在每次
 * 请求里都会作为 fresh input 重算一次」；命中缓存的场景应改用 `cacheReadPerMillion`，
 * 两者不可互换。
 */
export function createUsageLogPricing(config: {
  pricing?: PricingConfig;
  models?: { entries?: Record<string, ModelEntry> };
}): UsageLogPricing | undefined {
  const models = resolveModelPrices(config.pricing, config.models?.entries);
  if (Object.keys(models).length === 0) return undefined;
  const compiled = createUsagePricing(config.pricing, config.models?.entries);
  if (compiled === undefined) return undefined;
  const version = priceTableVersion(models);
  return { version, costOf: (model, usage) => compiled.costOf(model, usage) };
}
