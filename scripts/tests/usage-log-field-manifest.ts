/**
 * usage-log 行字段清单（**测试用单一真源**）。
 *
 * 为什么带 `line`：只看「key 集合与清单全等」是可以被绕过的——把编造的字段同时补进
 * 清单，集合断言照样绿。所以每条还钉住「该字段名出现在 `src/observability/usage-log.ts`
 * 的**哪一行**」，由 `usage-log-no-fabrication.test.ts` 逐行读源码核对字面量。
 *
 * 维护约定：**改 payload 的字段/行号 ⇒ 同步改这里**（行号漂移会被测试抓红，属于预期）。
 *
 * @module scripts/tests/usage-log-field-manifest
 */

/** 行字段落盘的唯一真源文件（payload 构造处）。 */
export const PAYLOAD_SOURCE = 'src/observability/usage-log.ts';

export interface FieldSpec {
  /** JSON 里的键名。 */
  readonly key: string;
  /** 该键在 `PAYLOAD_SOURCE` 中的 1-based 行号。 */
  readonly line: number;
}

/** 任何 trigger 都会落的字段（32 项·顺序与 payload 构造顺序一致，便于人工对照）。 */
export const BASE_FIELDS: readonly FieldSpec[] = [
  { key: 'schema_version', line: 312 },
  { key: 'ts', line: 313 },
  { key: 'trigger', line: 314 },
  { key: 'run_id', line: 315 },
  { key: 'session_id', line: 316 },
  { key: 'agent_id', line: 317 },
  { key: 'team_id', line: 318 },
  { key: 'provider', line: 319 },
  { key: 'model', line: 320 },
  { key: 'prompt_tag', line: 325 },
  { key: 'input_tokens', line: 326 },
  { key: 'output_tokens', line: 327 },
  { key: 'total_tokens', line: 328 },
  { key: 'cache_hits', line: 329 },
  { key: 'cost_estimate', line: 331 },
  { key: 'pricing', line: 332 },
  { key: 'unpriced_requests', line: 334 },
  { key: 'price_version', line: 335 },
  { key: 'retained_context_tokens', line: 337 },
  { key: 'tool_truncated_tokens', line: 338 },
  { key: 'tool_truncations', line: 339 },
  { key: 'placeholder_cleared_tokens', line: 340 },
  { key: 'projection_mode', line: 341 },
  { key: 'usage_source', line: 342 },
  { key: 'duration_ms', line: 343 },
  { key: 'tool_calls', line: 344 },
  { key: 'finish_reason', line: 348 },
];

/** 条件字段：只在相应形态出现（**不得**无条件出现）。 */
export const CONDITIONAL_FIELDS: readonly FieldSpec[] = [
  { key: 'models', line: 321 },
  { key: 'model_mixed', line: 321 },
  { key: 'chunk_index', line: 322 },
  { key: 'chunk_total', line: 323 },
  { key: 'chunk_phase', line: 324 },
];

/**
 * 每行都必须能落到 payload 源码里的字段全集（`BASE ∪ 条件`）。
 *
 * 用于 (b)：逐字段回读源码行验字面量——它不看行内容，所以**不受变体影响**。
 */
export const ALL_FIELDS: readonly FieldSpec[] = [...BASE_FIELDS, ...CONDITIONAL_FIELDS].sort(
  (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
);

/** `finish_reason` 的源端枚举所在文件（值域从源码解析，不在这里硬编码第二份）。 */
export const FINISH_REASON_SOURCE = 'packages/core/src/types/provider.ts';
