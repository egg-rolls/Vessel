/**
 * usage-log 三钩子的**纯逻辑层**（q-gateway-run-level-usage-log·slice 2a）
 *
 * 只做「事件/调用 → UsageLogEntry」的组装与内存关联，**不订阅、不接线**（接线＝slice 2b）：
 * - run 终态：`run.completed|failed|cancelled` ⇒ `trigger='run'`，tokens 逐字段取事件
 *   `data.usage`（`run.completed` 的 usage 即 RunRecord 累计；`failed/cancelled` 由接线侧
 *   传入 RunRecord 的 usage，缺失即 `unknown`，**不得 0 冒充**）。
 * - `models` 聚合：`llm.request.data.model` 逐条记入 per-run Set（**终态后清理**，防泄漏）；
 *   多值 ⇒ `model_mixed`（写入器侧自动把 `cost_estimate` 置 null）。
 * - title：`run_id`＝同会话**最近 completed run**（无则 null）。
 * - compaction：`run_id`＝该会话**在飞 run**（`run.started` 记录、终态清理；无则 null）。
 * - **绝不冒泡**：每个钩子整体 try/catch ⇒ `usage.log.hook_failed` 降级事件，主流程零感知。
 *
 * @module vessel/observability/usage-log-hooks
 */

import type { UsageChunkPhase, UsageLogEntry, UsageLogWriter, UsagePromptTag } from './usage-log';
import type { UsageLogPricing } from './usage-pricing';

/** 事件最小形状（只读字段，便于探针用合成事件驱动）。 */
export interface UsageHookEvent {
  type: string;
  data?: Record<string, unknown> | undefined;
  /** 事件时间（ms）；title 归因的确定性并列判定要用，缺省按「更早」处理。 */
  ts?: number | undefined;
}

export interface TitleUsageInput {
  session_id?: string | null;
  agent_id?: string | null;
  team_id?: string | null;
  model?: string | null;
  usage?:
    | {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      }
    | undefined;
  finish_reason?: string | null;
  duration_ms?: number | null;
  /** 打标，缺省 `'title'`（§7.B-3：调用点显式给，不解析文本）。 */
  prompt_tag?: UsagePromptTag | null;
}

export interface CompactionUsageInput extends TitleUsageInput {
  chunk_index?: number;
  chunk_total?: number;
  chunk_phase?: UsageChunkPhase;
}

export interface UsageLogHooksDeps {
  writer: UsageLogWriter;
  emit?: (level: 'warn' | 'info', event: string, fields: Record<string, unknown>) => void;
  /** per-run 模型集合的上限（默认 2000；超出按插入序淘汰，防泄漏）。 */
  maxTrackedRuns?: number;
  /** 会话关联表上限（`lastCompletedBySession`／`activeRunBySession`，默认 2000 FIFO）。 */
  maxTrackedSessions?: number;
  /**
   * 计价端口（slice3b·可选）。缺省 ⇒ `pricing='unknown'`、`cost_estimate=null`。
   *
   * 只在 run 终态、**单模型**且能拿到 token 时计价；多模型（model_mixed）或无 token
   * 一律 unknown（写入器侧同样强制 `model_mixed ⇒ cost=null`）。
   */
  pricing?: UsageLogPricing;
}

export interface UsageLogHooks {
  /** 订阅侧调用（run 生命周期 / llm.request / 模型聚合）。 */
  onEvent(event: UsageHookEvent): void;
  /** title 生成完成后调用（接线侧传 response.usage）。 */
  noteTitle(input: TitleUsageInput): void;
  /** 每次压缩 provider 调用后调用（分块/归并各一次）。 */
  noteCompaction(input: CompactionUsageInput): void;
  /** 当前跟踪中的 run 数（泄漏自检/探针断言用）。 */
  trackedRuns(): number;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function usageOf(data: Record<string, unknown> | undefined): {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cache_hits: { read?: number; creation?: number } | null;
  usage_source: 'provider' | 'record' | 'unknown';
} {
  const usage = data?.usage;
  if (typeof usage !== 'object' || usage === null) {
    return {
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      cache_hits: null,
      usage_source: 'unknown',
    };
  }
  const record = usage as Record<string, unknown>;
  const input = num(record.prompt_tokens);
  const output = num(record.completion_tokens);
  const total = num(record.total_tokens);
  // 缓存命中（provider 侧字段名不统一，两种都认；都没有 ⇒ null·不填 0）。
  const read = num(record.cache_read_input_tokens);
  const creation = num(record.cache_creation_input_tokens);
  const cache_hits =
    read === null && creation === null
      ? null
      : { ...(read === null ? {} : { read }), ...(creation === null ? {} : { creation }) };
  const any = input !== null || output !== null || total !== null;
  // 终态若显式标了来源（core 将来在 failed/cancelled 携带 RunRecord.usage 时用），照用。
  const declared = data?.usage_source;
  const declaredSource: 'provider' | 'record' | 'unknown' | null =
    declared === 'provider' || declared === 'record' || declared === 'unknown' ? declared : null;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: total,
    cache_hits,
    usage_source: declaredSource ?? (any ? 'provider' : 'unknown'),
  };
}

/**
 * 截断聚合载荷读取（`q-run-truncation-token-metrics` slice2·`9afe6115`）。
 *
 * 事件带 `data.context` ⇒ **照抄**（此处 `0` 是真实值：表示已度量且为零）；
 * 不带该字段（旧节点/未升级）⇒ 五项全 `null`（**未度量·禁 0 冒充**）。
 * `projection_mode` 只认 `'placeholder'|'passthrough'`，其余值不采信（不自造第三值）。
 */
function contextOf(data: Record<string, unknown> | undefined): {
  retained_context_tokens: number | null;
  tool_truncated_tokens: number | null;
  tool_truncations: number | null;
  placeholder_cleared_tokens: number | null;
  projection_mode: 'placeholder' | 'passthrough' | null;
} {
  const raw = data?.context;
  if (typeof raw !== 'object' || raw === null) {
    return {
      retained_context_tokens: null,
      tool_truncated_tokens: null,
      tool_truncations: null,
      placeholder_cleared_tokens: null,
      projection_mode: null,
    };
  }
  const ctx = raw as Record<string, unknown>;
  const mode = ctx.projection_mode;
  return {
    retained_context_tokens: num(ctx.retained_context_tokens),
    tool_truncated_tokens: num(ctx.tool_truncated_tokens),
    tool_truncations: num(ctx.tool_truncations),
    placeholder_cleared_tokens: num(ctx.placeholder_cleared_tokens),
    projection_mode: mode === 'placeholder' || mode === 'passthrough' ? mode : null,
  };
}

/**
 * run 终态的计价判定（slice3b）。
 *
 * 只有「单模型 ＋ 有 token ＋ 该 wire 名有价目」才出金额；其余一律
 * `pricing='unknown'`＋`cost_estimate=null`＋`price_version=null`（**禁 0**）。
 */
function priceRun(
  pricing: UsageLogPricing | undefined,
  models: string[] | undefined,
  usage: {
    input_tokens: number | null;
    output_tokens: number | null;
    cache_hits: { read?: number; creation?: number } | null;
  },
): {
  cost_estimate: number | null;
  pricing: 'known' | 'unknown';
  price_version: string | null;
  unpriced_requests: number | null;
} {
  const unknown = {
    cost_estimate: null,
    pricing: 'unknown' as const,
    price_version: null,
    unpriced_requests: null,
  };
  if (pricing === undefined || models === undefined || models.length !== 1) return unknown;
  // main 闸2 必修③：**两数齐备才计价**。缺任一 ⇒ unknown（全 null）。此前把 null 当 0 计价
  // 会得 `pricing='known'`＋`unpriced_requests:0`＝**漏算冒充已计价**，比不写更糟。
  if (usage.input_tokens === null || usage.output_tokens === null) return unknown;
  const model = models[0];
  if (model === undefined) return unknown;
  const amount = pricing.costOf(model, {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    cache_read_input_tokens: usage.cache_hits?.read,
    cache_creation_input_tokens: usage.cache_hits?.creation,
  });
  if (amount === undefined) return unknown;
  return {
    cost_estimate: amount,
    pricing: 'known',
    price_version: pricing.version,
    unpriced_requests: 0,
  };
}

export function createUsageLogHooks(deps: UsageLogHooksDeps): UsageLogHooks {
  const maxTrackedRuns = deps.maxTrackedRuns ?? 2000;
  /**
   * 会话级关联表的上限（`lastCompletedBySession`／`activeRunBySession` 共用）。
   *
   * 与 `modelsByRun`（2000 FIFO）同款策略：不设界就是**长跑进程的泄漏面**——
   * 每次新 session 都会往两张表插一条，而 session 可能永远不再回来。超限按插入序淘汰
   * 最旧一条（被淘汰的会话下次 title/compaction 归因退回 null，宁缺不臆造）。
   * 终态仍会主动清 `activeRunBySession`，淘汰只是兜底。
   */
  const maxTrackedSessions = deps.maxTrackedSessions ?? 2000;
  /** runId → 该 run 出现过的模型（插入序）。 */
  const modelsByRun = new Map<string, Set<string>>();
  /**
   * sessionId → 最近 completed run。
   *
   * 带上 ts：同一 session 的 completed 事件若 `ts` 并列，**按 `run_id` 字典序取定值**
   * （§7.B-2 确定性要求，避免墙钟同毫秒时归因 flaky）。
   */
  const lastCompletedBySession = new Map<string, { ts: number; runId: string }>();
  /** sessionId → 在飞 run。 */
  const activeRunBySession = new Map<string, string>();

  /** 插入并做 FIFO 淘汰（两张 session 表共用，避免各自漏界）。 */
  const rememberSession = <T>(map: Map<string, T>, sessionId: string, value: T): void => {
    map.set(sessionId, value);
    if (map.size <= maxTrackedSessions) return;
    const oldest = map.keys().next().value;
    if (typeof oldest === 'string') map.delete(oldest);
    deps.emit?.('info', 'usage.log.session_evicted', { cap: maxTrackedSessions });
  };

  const guard = (name: string, fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      deps.emit?.('warn', 'usage.log.hook_failed', {
        hook: name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const track = (runId: string, model: string | null): void => {
    if (model === null) return;
    const set = modelsByRun.get(runId) ?? new Set<string>();
    set.add(model);
    modelsByRun.set(runId, set);
    if (modelsByRun.size > maxTrackedRuns) {
      const oldest = modelsByRun.keys().next().value;
      if (typeof oldest === 'string') modelsByRun.delete(oldest);
    }
  };

  const modelsFor = (runId: string): string[] | undefined => {
    const set = modelsByRun.get(runId);
    if (set === undefined || set.size === 0) return undefined;
    return [...set];
  };

  const runLine = (event: UsageHookEvent): void => {
    const data = event.data;
    const runId = str(data?.run_id);
    if (runId === null) return;
    const sessionId = str(data?.session_id);
    const models = modelsFor(runId);
    const usage = usageOf(data);
    const context = contextOf(data);
    const priced = priceRun(deps.pricing, models, usage);
    const entry: UsageLogEntry = {
      trigger: 'run',
      run_id: runId,
      session_id: sessionId,
      agent_id: str(data?.agent_id),
      team_id: str(data?.team_id),
      model: models !== undefined ? (models[models.length - 1] ?? null) : null,
      ...(models !== undefined && models.length > 1 ? { models } : {}),
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      total_tokens: usage.total_tokens,
      cache_hits: usage.cache_hits,
      prompt_tag: null,
      usage_source: usage.usage_source,
      ...priced,
      ...context,
      duration_ms: num(data?.duration_ms),
      // ① 真值只在 RunRecord.metadata.tool_calls_count；事件若给 `tool_calls`／
      //    `tool_calls_count` 才落，否则 **null**——绝不拿 `iterations`（＝LLM 请求数）
      //    冒名顶替（main 闸2 必修·错标）。
      tool_calls: num(data?.tool_calls) ?? num(data?.tool_calls_count) ?? null,
      // ② `finish_reason` 真值来自 provider 响应；run 终态事件**不带**它（实查
      //    execution-unit.ts grep 0）⇒ 缺失即 null，**不写死 'stop'**（main 闸2 必修·编造）。
      finish_reason: str(data?.finish_reason),
    };
    deps.writer.record(entry);
    modelsByRun.delete(runId);
    if (event.type === 'run.completed' && sessionId !== null) {
      const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : 0;
      const prev = lastCompletedBySession.get(sessionId);
      const newer = prev === undefined || ts > prev.ts || (ts === prev.ts && runId > prev.runId); // 并列 ⇒ run_id 排序取定值
      if (newer) rememberSession(lastCompletedBySession, sessionId, { ts, runId });
    }
    if (sessionId !== null && activeRunBySession.get(sessionId) === runId) {
      activeRunBySession.delete(sessionId);
    }
  };

  return {
    trackedRuns: () => modelsByRun.size,
    onEvent(event: UsageHookEvent): void {
      guard('onEvent', () => {
        switch (event.type) {
          case 'run.started': {
            const runId = str(event.data?.run_id);
            const sessionId = str(event.data?.session_id);
            if (runId !== null && sessionId !== null)
              rememberSession(activeRunBySession, sessionId, runId);
            return;
          }
          case 'llm.request': {
            const runId = str(event.data?.run_id);
            if (runId !== null) track(runId, str(event.data?.model));
            return;
          }
          case 'run.completed':
          case 'run.failed':
          case 'run.cancelled':
            runLine(event);
            return;
          default:
            return;
        }
      });
    },
    noteTitle(input: TitleUsageInput): void {
      guard('noteTitle', () => {
        const sessionId = input.session_id ?? null;
        const usage = usageOf({ usage: input.usage });
        deps.writer.record({
          trigger: 'title',
          run_id:
            sessionId === null ? null : (lastCompletedBySession.get(sessionId)?.runId ?? null),
          session_id: sessionId,
          agent_id: input.agent_id ?? null,
          team_id: input.team_id ?? null,
          model: input.model ?? null,
          prompt_tag: input.prompt_tag ?? 'title',
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          total_tokens: usage.total_tokens,
          cache_hits: usage.cache_hits,
          usage_source: usage.usage_source,
          duration_ms: input.duration_ms ?? null,
          finish_reason: input.finish_reason ?? null,
        });
      });
    },
    noteCompaction(input: CompactionUsageInput): void {
      guard('noteCompaction', () => {
        const sessionId = input.session_id ?? null;
        const usage = usageOf({ usage: input.usage });
        deps.writer.record({
          trigger: 'compaction',
          run_id: sessionId === null ? null : (activeRunBySession.get(sessionId) ?? null),
          session_id: sessionId,
          agent_id: input.agent_id ?? null,
          team_id: input.team_id ?? null,
          model: input.model ?? null,
          chunk_index: input.chunk_index ?? 0,
          chunk_total: input.chunk_total ?? 1,
          chunk_phase: input.chunk_phase ?? 'chunk',
          prompt_tag: input.prompt_tag ?? (input.chunk_phase === 'reduce' ? 'reduce' : 'chunk'),
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          total_tokens: usage.total_tokens,
          cache_hits: usage.cache_hits,
          usage_source: usage.usage_source,
          duration_ms: input.duration_ms ?? null,
          finish_reason: input.finish_reason ?? null,
        });
      });
    },
  };
}
