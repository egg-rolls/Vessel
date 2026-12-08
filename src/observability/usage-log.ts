/**
 * run 级 usage JSONL（q-gateway-run-level-usage-log）
 *
 * 目标：让成本**可归因**——每个 run 一行、run 之外的模型调用（title／compaction）各一行，
 * 缺失一律 `null` + `usage_source='unknown'`，**绝不估算冒充实际**。
 *
 * 硬约束（设计 §5/§6/§7）：
 * - **禁正文**：只接受白名单键；`content/messages/prompt/response/tool_arguments` 等一律拒写
 *   （越界即 `usage.log.degraded{reason:'schema_violation'}`）。
 * - **best-effort**：写失败只记一次降级事件并**进程内熔断**，绝不冒泡到 run。
 * - **不写三路径**：只写 `<dataDir>/usage/`。
 * - 落盘：`usage/YYYY-MM-DD.jsonl`（**UTC** 日界）；超 `maxFileBytes` 滚动 `-2.jsonl`…；
 *   保留 `retentionDays`（缺省 14 天）后清扫自产文件。
 * - **compaction kill-switch 真热**：每行写入前都读一次
 *   `VESSEL_USAGE_LOG_COMPACTION`（`0`/`false` ⇒ 跳过）与 `usageLog.compaction.enabled`，
 *   零重启即可分钟级止血。
 *
 * @module vessel/observability/usage-log
 */

import { appendFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectionRuntimeMode } from '../../packages/core/src/index';

/** 行 schema 版本：加字段不破老读者（每行都带）。 */
export const USAGE_LOG_SCHEMA_VERSION = 1;

/** 拒绝键上报上限（每键一次；超限后不再发事件，行仍照旧拒写）。 */
const REJECTED_KEY_REPORT_MAX = 16;
/** compaction 行的热旁路（每次写入前读一次；`0`/`false` 即停记）。 */
export const USAGE_LOG_COMPACTION_ENV = 'VESSEL_USAGE_LOG_COMPACTION';
/** 保留天数缺省（backend-steward 裁：14）。 */
export const USAGE_LOG_DEFAULT_RETENTION_DAYS = 14;
/** 单文件上限缺省（backend-steward 裁：64MB）。 */
export const USAGE_LOG_DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;

export type UsageTrigger = 'run' | 'title' | 'compaction' | 'notify-wake' | 'other';
export type UsageChunkPhase = 'chunk' | 'reduce';
/**
 * 压缩/命名请求的打标（§7.B-3：**由调用点显式传入，不解析文本、不落正文**）。
 *
 * 值域与 stub `system_head` 前缀一一对照，A9/A11 以它为主断言，stub join 作旁证。
 * `run` 行恒 `null`。
 */
export type UsagePromptTag = 'title' | 'chunk' | 'reduce';

/** 一行 usage（写入器只认这些键；越界键一律拒写）。 */
export interface UsageLogEntry {
  trigger: UsageTrigger;
  run_id?: string | null;
  session_id?: string | null;
  agent_id?: string | null;
  team_id?: string | null;
  provider?: string | null;
  model?: string | null;
  /** run 内切换过模型时给出全部模型（≥2 个即 model_mixed）。 */
  models?: string[];
  chunk_index?: number;
  chunk_total?: number;
  chunk_phase?: UsageChunkPhase;
  /** 打标（title/chunk/reduce）；run 行缺省 null。 */
  prompt_tag?: UsagePromptTag | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  cache_hits?: { read?: number; creation?: number } | null;
  cost_estimate?: number | null;
  pricing?: 'known' | 'unknown';
  unpriced_requests?: number | null;
  /**
   * 价目版本（slice3 预留位）。
   *
   * 未计价 / 无版本 ⇒ `null`（**禁 0**、禁用 `''` 冒充）。
   */
  price_version?: string | null;
  /**
   * ── 截断度量（§9·slice3 预留位，**归 `q-run-truncation-token-metrics` slice2 产聚合**）──
   *
   * 本卡只**预留字段位**：聚合接入前恒 `null`（**禁 0 冒充**——0 表示「已度量且为零」，
   * null 表示「未度量」，两者语义不同）。
   * - `retained_context_tokens`＝Σ`keptTokens`（含 `originalUnknown` 行）
   * - `tool_truncated_tokens`＝Σ`droppedTokens`（`originalUnknown` 不计）
   * - `tool_truncations`＝count(`droppedTokens>0`)
   * - `placeholder_cleared_tokens` 口径由聚合卡定稿；
   * - `projection_mode` 值域 **`ProjectionRuntimeMode`＝`'placeholder' | 'passthrough'`**
   *   （对齐 `packages/core/src/context/context-manager.ts`·backend-steward 定稿，**不自造第三值**）。
   */
  retained_context_tokens?: number | null;
  tool_truncated_tokens?: number | null;
  tool_truncations?: number | null;
  placeholder_cleared_tokens?: number | null;
  projection_mode?: ProjectionRuntimeMode | null;
  /**
   * `provider`＝run 内 provider 累计（当前唯一有生产者的一档）；
   * `record`＝终态直接取 `RunRecord.usage` 快照（**当前无生产者**：`run.failed|cancelled`
   *   的 data 实查不含 usage，见 §11.4 决策记录）；`unknown`＝没拿到数字。
   */
  usage_source?: 'provider' | 'record' | 'unknown';
  duration_ms?: number | null;
  tool_calls?: number | null;
  finish_reason?: string | null;
}

/** 写入器的配置面（`config.usageLog` 的形状；全字段可缺省）。 */
export interface UsageLogConfigLike {
  enabled?: boolean;
  retentionDays?: number;
  maxFileBytes?: number;
  compaction?: { enabled?: boolean };
}

export interface UsageLogWriterDeps {
  dataDir: string;
  config?: UsageLogConfigLike;
  /** 降级/告警出口（装配层注入 events.emit；缺省静默，仍熔断）。 */
  emit?: (level: 'warn' | 'info', event: string, fields: Record<string, unknown>) => void;
  now?: () => number;
  env?: Record<string, string | undefined>;
}

export interface UsageLogWriter {
  /** 记一行（best-effort·异步内部排队；调用方无需 await）。 */
  record(entry: UsageLogEntry): void;
  /** 当前是否启用（供上层短路，避免无谓构造）。 */
  enabled(): boolean;
  /** compaction 行当前是否启用（热读 env + 配置）。 */
  compactionEnabled(): boolean;
  /** 测试/退出前收口：等已排队的 append 完成。 */
  flush(): Promise<void>;
}

const ALLOWED_KEYS = new Set([
  'schema_version',
  'ts',
  'trigger',
  'run_id',
  'session_id',
  'agent_id',
  'team_id',
  'provider',
  'model',
  'models',
  'model_mixed',
  'chunk_index',
  'chunk_total',
  'chunk_phase',
  'prompt_tag',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cache_hits',
  'cost_estimate',
  'pricing',
  'unpriced_requests',
  'price_version',
  'retained_context_tokens',
  'tool_truncated_tokens',
  'tool_truncations',
  'placeholder_cleared_tokens',
  'projection_mode',
  'usage_source',
  'duration_ms',
  'tool_calls',
  'finish_reason',
]);

/** 入口白名单＝payload 白名单去掉「写入器自己填」的键（`schema_version/ts/model_mixed`）。 */
const ALLOWED_INPUT_KEYS = new Set(
  [...ALLOWED_KEYS].filter(
    (key) => key !== 'schema_version' && key !== 'ts' && key !== 'model_mixed',
  ),
);

/** `provider/model` ⇒ provider；不含 `/` ⇒ `null`（**不猜**）。 */
export function parseProvider(model: string | null | undefined): string | null {
  if (typeof model !== 'string') return null;
  const slash = model.indexOf('/');
  if (slash <= 0) return null;
  return model.slice(0, slash);
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function createUsageLogWriter(deps: UsageLogWriterDeps): UsageLogWriter {
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;
  const enabled = deps.config?.enabled !== false;
  const compactionCfg = deps.config?.compaction?.enabled !== false;
  const retentionDays = clampInt(
    deps.config?.retentionDays,
    USAGE_LOG_DEFAULT_RETENTION_DAYS,
    1,
    365,
  );
  const maxFileBytes = clampInt(
    deps.config?.maxFileBytes,
    USAGE_LOG_DEFAULT_MAX_FILE_BYTES,
    1024,
    512 * 1024 * 1024,
  );
  const dir = join(deps.dataDir, 'usage');

  let dirReady = false;
  let degraded = false;
  let sweptDay = '';
  let pending: Promise<void> = Promise.resolve();
  /** 已上报过的拒绝键（每键一次·上限 `REJECTED_KEY_REPORT_MAX`·防日志刷屏）。 */
  const rejectedKeys = new Set<string>();

  const degrade = (reason: string, detail?: string): void => {
    if (!degraded) {
      degraded = true;
      deps.emit?.('warn', 'usage.log.degraded', {
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
    }
  };

  const reportRejectedKey = (key: string, trigger: UsageLogEntry['trigger']): void => {
    // 未知入口键 ⇒ 整行拒写（契约：越界即降级）。这里额外点名**是哪个键**，
    // 否则「新加字段忘进白名单」只会表现为神秘丢行。每键只报一次（防刷屏）。
    if (rejectedKeys.size >= REJECTED_KEY_REPORT_MAX || rejectedKeys.has(key)) return;
    rejectedKeys.add(key);
    deps.emit?.('warn', 'usage.log.rejected_key', { key, trigger });
  };

  const compactionEnabled = (): boolean => {
    if (!compactionCfg) return false;
    const flag = (env[USAGE_LOG_COMPACTION_ENV] ?? '').trim().toLowerCase();
    if (flag === '0' || flag === 'false' || flag === 'off') return false;
    return true;
  };

  const sweep = async (day: string): Promise<void> => {
    if (sweptDay === day) return;
    sweptDay = day;
    const cutoff = midnight(now()) - retentionDays * 24 * 60 * 60 * 1000;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const m = /^(\d{4}-\d{2}-\d{2})(?:-\d+)?\.jsonl$/.exec(name);
      if (m === null || m[1] === undefined) continue;
      const fileDay = Date.parse(`${m[1]}T00:00:00.000Z`);
      if (!Number.isFinite(fileDay) || fileDay >= cutoff) continue;
      await rm(join(dir, name), { force: true }).catch(() => undefined);
    }
  };

  const pickFile = async (day: string): Promise<string> => {
    for (let index = 1; index <= 99; index += 1) {
      const name = index === 1 ? `${day}.jsonl` : `${day}-${index}.jsonl`;
      const path = join(dir, name);
      try {
        const info = await stat(path);
        if (info.size < maxFileBytes) return path;
      } catch {
        return path;
      }
    }
    return join(dir, `${day}-99.jsonl`);
  };

  const append = async (payload: Record<string, unknown>): Promise<void> => {
    if (!dirReady) {
      await mkdir(dir, { recursive: true });
      dirReady = true;
    }
    const at = typeof payload.ts === 'string' ? Date.parse(payload.ts) : now();
    const day = utcDay(Number.isFinite(at) ? at : now());
    await sweep(day);
    const file = await pickFile(day);
    await appendFile(file, `${JSON.stringify(payload)}\n`, 'utf8');
  };

  const normalize = (entry: UsageLogEntry): Record<string, unknown> | null => {
    if (entry.trigger === 'compaction' && !compactionEnabled()) return null;
    // 入口白名单：正文类键（content/messages/prompt/response/tool_arguments…）一律拒写。
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_INPUT_KEYS.has(key)) {
        reportRejectedKey(key, entry.trigger);
        return null;
      }
    }
    const ts = new Date(now()).toISOString();
    const models = entry.models !== undefined && entry.models.length > 1 ? entry.models : undefined;
    const modelMixed = models !== undefined;
    const model =
      entry.model ?? (models === undefined ? null : (models[models.length - 1] ?? null));
    const provider = entry.provider ?? parseProvider(model);
    const usageSource: 'provider' | 'record' | 'unknown' =
      entry.usage_source ??
      (typeof entry.input_tokens === 'number' || typeof entry.output_tokens === 'number'
        ? 'provider'
        : 'unknown');
    // 计价（slice3 预留）：`pricing` 与 `unpriced_requests` 同源，避免「unknown 却说 0 条未定价」。
    const pricing: 'known' | 'unknown' = modelMixed
      ? 'unknown'
      : (entry.pricing ?? (entry.cost_estimate == null ? 'unknown' : 'known'));
    const payload: Record<string, unknown> = {
      schema_version: USAGE_LOG_SCHEMA_VERSION,
      ts,
      trigger: entry.trigger,
      run_id: entry.run_id ?? null,
      session_id: entry.session_id ?? null,
      agent_id: entry.agent_id ?? null,
      team_id: entry.team_id ?? null,
      provider,
      model,
      ...(models === undefined ? {} : { models, model_mixed: modelMixed }),
      ...(entry.chunk_index === undefined ? {} : { chunk_index: entry.chunk_index }),
      ...(entry.chunk_total === undefined ? {} : { chunk_total: entry.chunk_total }),
      ...(entry.chunk_phase === undefined ? {} : { chunk_phase: entry.chunk_phase }),
      prompt_tag: entry.prompt_tag ?? null,
      input_tokens: entry.input_tokens ?? null,
      output_tokens: entry.output_tokens ?? null,
      total_tokens: entry.total_tokens ?? null,
      cache_hits: entry.cache_hits ?? null,
      // model_mixed ⇒ 不能按末段模型计价（backend-steward 裁 1）。
      cost_estimate: modelMixed ? null : (entry.cost_estimate ?? null),
      pricing,
      // 未计价（pricing='unknown'）⇒ null，不写 0（0 表示「已计价且无未定价请求」）。
      unpriced_requests: entry.unpriced_requests ?? (pricing === 'unknown' ? null : 0),
      price_version: entry.price_version ?? null,
      // §9 截断度量：聚合由 `q-run-truncation-token-metrics` slice2 产出；接入前恒 null。
      retained_context_tokens: entry.retained_context_tokens ?? null,
      tool_truncated_tokens: entry.tool_truncated_tokens ?? null,
      tool_truncations: entry.tool_truncations ?? null,
      placeholder_cleared_tokens: entry.placeholder_cleared_tokens ?? null,
      projection_mode: entry.projection_mode ?? null,
      usage_source: usageSource,
      duration_ms: entry.duration_ms ?? null,
      tool_calls: entry.tool_calls ?? null,
      // main 闸2 必修①：run 终态事件**不带** finish_reason（实查 execution-unit.ts grep 0），
      // 缺失即 null；此前写入器统一兜 `'unknown'`，会让「没测到」看起来像「测到了 unknown」
      // ——同样是编造，一并去掉。
      finish_reason: entry.finish_reason ?? null,
    };
    for (const key of Object.keys(payload)) {
      if (!ALLOWED_KEYS.has(key)) return null;
    }
    return payload;
  };

  return {
    enabled: () => enabled,
    compactionEnabled,
    record(entry: UsageLogEntry): void {
      if (!enabled) return;
      let payload: Record<string, unknown> | null;
      try {
        payload = normalize(entry);
      } catch (error) {
        degrade('normalize_failed', error instanceof Error ? error.message : String(error));
        return;
      }
      if (payload === null) {
        if (entry.trigger !== 'compaction') degrade('schema_violation');
        return;
      }
      if (degraded) return; // 熔断：本进程不再尝试
      pending = pending
        .then(() => append(payload))
        .catch((error: unknown) => {
          degrade('append_failed', error instanceof Error ? error.message : String(error));
        });
    },
    flush: () => pending,
  };
}

function midnight(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
