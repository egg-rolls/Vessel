/**
 * Metrics 聚合（0.4 C2；0.5 抽出累加器供 trace 重建复用）
 *
 * 只订阅既有事件，做进程内聚合；不新增事件、不改 runtime、不持久化。
 * 多 Host / 多进程不合并；一个 collector 绑定一个 EventStream。
 *
 * `updated_at = max(event.ts)`（无事件为 0），实时与 `rebuildMetrics` 必须一致。
 *
 * @module @vessel-agent/core/observability
 */

import type { EventStream, RunEvent, Unsubscribe } from '../types/event.js';
import type { Logger } from '../types/logging.js';
import type { LiveMetricsExtras } from './live-metrics.js';
import { QuantileBuckets } from './quantiles.js';

/** 进程内 metrics 快照（DECISION-009 §5.4.1 冻结形状；0.29 B3 只做 additive） */
export interface MetricsSnapshot {
  runs: { started: number; completed: number; failed: number; cancelled: number };
  tool_calls: { total: number; failed: number };
  llm: {
    requests: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /**
     * 缓存读取 token 累计（CONTRACT-0.29 §3）。
     *
     * **缺省 = 该批事件里没有任何缓存数据**（不支持缓存的 provider，§1.2）。
     * 不得用 0 表示「不支持」——0 只在 provider 明确报告了 0 时出现。
     * 比率是展示层派生量，不进快照（§2.2）。
     */
    cache_read_tokens?: number;
    /** 缓存写入 token 累计；缺省语义同 `cache_read_tokens` */
    cache_creation_tokens?: number;
    /**
     * opt-in 计价累计（0.51）。缺省 = 没有任何带 `cost` 的 `llm.response`
     * （未配置 pricing）；有值后按每个响应的成本累加。
     */
    total_cost?: number;
  };
  duration_ms: {
    total: number;
    max: number;
    avg: number;
    /**
     * O3 延迟分位（additive）：p50 / p95 / p99。
     *
     * 口径 = **有界分位桶**的桶上界（见 `quantiles.ts`），不是精确插值；缺省 =
     * 该批事件里没有任何时长样本（「没有数据」≠「分位是 0」）。只导分位，不导
     * per-run / per-key 样本（高基数铁律）。
     */
    p50?: number;
    p95?: number;
    p99?: number;
  };
  /**
   * O3 错误循环率（additive）：按 `run_id` 计**连续失败**，只导率与两个标量分子分母，
   * **不导 per-run_id**（高基数铁律；事故 11.6M 空烧的可观测信号）。
   *
   * - `failures`：终态为 `run.failed` 的事件数；
   * - `consecutive`：同一 `run_id` 上一次终态也是失败（无成功/取消间隔）的失败数；
   * - `rate`：`consecutive / failures`（`failures === 0` 时整块省略）。
   *
   * 内部 per-run 记忆是**有界**的（超出上限按最旧淘汰），所以率是近似累计值。
   */
  error_loop?: { failures: number; consecutive: number; rate: number };
  updated_at: number;
  /**
   * errors_total{code,category}（q-error-e3 §3.10，additive）。
   * 来源：`run.failed` / `tool.call.failed` 事件 envelope 的 error_code+category。
   * **缺省 = 没有任何带稳定码的错误事件**（省略字段，缺省快照逐字节不变）；
   * 按 code 字典序输出，实时与 rebuildMetrics 形状一致（ADR-047）。
   */
  errors?: Array<{ code: string; category: string; count: number }>;
  /**
   * degradations_total{component}（q-error-e3 §3.10，additive）。
   * 来源：事件流内的 `degradation.used`（data.component）；run 外组件的降级
   * 走结构化日志通道（D7），不入本计数。缺省 = 无降级事件（省略字段）。
   */
  degradations?: Array<{ component: string; count: number }>;
  /**
   * O3 live 维度（additive；**只在 live 事实源装配时出现**，trace 重建不含——
   * 瞬时事实不可从事件重放）。投影实现与口径见 `live-metrics.ts`。
   */
  engine?: LiveMetricsExtras['engine'];
  engine_pool?: LiveMetricsExtras['engine_pool'];
  runs_live?: LiveMetricsExtras['runs_live'];
  node_health?: LiveMetricsExtras['node_health'];
  degradation?: LiveMetricsExtras['degradation'];
}

/** 非负有限数字；其他值按 0 */
function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * O3：错误循环的 per-run 记忆上限。
 *
 * 只用于判「上一次终态是不是失败」，**不导出**；超出按最旧淘汰（Map 插入序），
 * 保证内存有界（run_id 是高基数键，绝不能无界留）。
 */
const ERROR_LOOP_TRACK_LIMIT = 1_024;

/** 累加器可选项（additive）：`logger` 只用于预算超界 warn，不参与聚合。 */
export interface MetricsAccumulatorOptions {
  logger?: Logger;
}

/**
 * 可选计数：字段缺失 / 非数字 / 负数 → `undefined`（= 没有数据）。
 *
 * 与 `nonNegative` 的区别是本函数**不把缺失折叠成 0**——缓存计数必须能区分
 * 「provider 不支持缓存」与「命中了 0 个 token」（CONTRACT-0.29 §1.2）。
 */
function optionalCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 读取事件 data 对象 */
function readData(event: RunEvent): Record<string, unknown> | undefined {
  const data = event.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  return data as Record<string, unknown>;
}

/** 读取嵌套对象字段 */
function readObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * 纯累加器：实时 collector 与 trace 重建共用，保证语义一致。
 */
export class MetricsAccumulator {
  /** 预算超界 warn 只打一次（budget 超界 warn 不阻断，A1 范式）。 */
  private budgetWarned = false;

  constructor(private readonly options: MetricsAccumulatorOptions = {}) {}

  private runs = { started: 0, completed: 0, failed: 0, cancelled: 0 };
  private toolCalls = { total: 0, failed: 0 };
  private llm: MetricsSnapshot['llm'] = {
    requests: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  };
  private duration = { total: 0, max: 0 };
  /** O3：时长分位桶（与 total/max/avg 同一批样本，O(1) 内存）。 */
  private readonly durationBuckets = new QuantileBuckets();
  /** O3：错误循环——同一 run_id 的上一次终态（有界记忆，见 ERROR_LOOP_TRACK_LIMIT）。 */
  private readonly lastTerminalByRun = new Map<string, 'failed' | 'other'>();
  private errorLoop = { failures: 0, consecutive: 0 };
  private updatedAt = 0;
  /** q-error-e3：errors_total{code,category}（键=code；空 map = 快照省略 errors 域） */
  private errors = new Map<string, { category: string; count: number }>();
  /** q-error-e3：degradations_total{component}（键=component） */
  private degradations = new Map<string, number>();

  /** 消费一个事件；未知类型只推进 updated_at */
  apply(event: RunEvent): void {
    if (typeof event.ts === 'number' && Number.isFinite(event.ts)) {
      this.updatedAt = Math.max(this.updatedAt, event.ts);
    }

    try {
      switch (event.type) {
        case 'run.started':
          this.runs.started += 1;
          break;
        case 'run.completed':
          this.runs.completed += 1;
          this.recordDuration(readData(event)?.duration_ms);
          this.recordTerminal(event, 'other');
          break;
        case 'run.failed':
          this.runs.failed += 1;
          this.recordDuration(readData(event)?.duration_ms);
          this.recordError(readData(event));
          this.recordTerminal(event, 'failed');
          break;
        case 'run.cancelled':
          this.runs.cancelled += 1;
          this.recordTerminal(event, 'other');
          break;
        case 'tool.call.started':
          this.toolCalls.total += 1;
          break;
        case 'tool.call.failed':
          this.toolCalls.failed += 1;
          this.recordError(readData(event));
          break;
        case 'llm.response':
          this.recordLlmResponse(readData(event));
          break;
        case 'degradation.used':
          this.recordDegradation(readData(event));
          break;
        default:
          return;
      }
    } catch {
      // Metrics 聚合不得影响事件投递
    }
  }

  /** 当前快照（每次返回新对象） */
  snapshot(): MetricsSnapshot {
    const runCount = this.runs.completed + this.runs.failed;
    const quantiles = this.durationBuckets.summary();
    const snapshot: MetricsSnapshot = {
      runs: { ...this.runs },
      tool_calls: { ...this.toolCalls },
      llm: { ...this.llm },
      duration_ms: {
        total: this.duration.total,
        max: this.duration.max,
        avg: runCount > 0 ? this.duration.total / runCount : 0,
        // O3：无样本即省略（缺省快照逐字节不变）。
        ...(quantiles.p50 !== undefined ? { p50: quantiles.p50 } : {}),
        ...(quantiles.p95 !== undefined ? { p95: quantiles.p95 } : {}),
        ...(quantiles.p99 !== undefined ? { p99: quantiles.p99 } : {}),
      },
      updated_at: this.updatedAt,
    };
    // O3：错误循环率（只导率 + 分子分母；无失败事件整块省略）。
    if (this.errorLoop.failures > 0) {
      snapshot.error_loop = {
        failures: this.errorLoop.failures,
        consecutive: this.errorLoop.consecutive,
        rate: this.errorLoop.consecutive / this.errorLoop.failures,
      };
    };
    // q-error-e3：空 map 省略字段（缺省快照逐字节不变）；字典序保证重建形状一致。
    if (this.errors.size > 0) {
      snapshot.errors = [...this.errors.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([code, { category, count }]) => ({ code, category, count }));
    }
    if (this.degradations.size > 0) {
      snapshot.degradations = [...this.degradations.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([component, count]) => ({ component, count }));
    }
    return snapshot;
  }

  /** 清零计数与时长样本 */
  reset(): void {
    this.runs = { started: 0, completed: 0, failed: 0, cancelled: 0 };
    this.toolCalls = { total: 0, failed: 0 };
    this.llm = { requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    this.duration = { total: 0, max: 0 };
    this.durationBuckets.reset();
    this.lastTerminalByRun.clear();
    this.errorLoop = { failures: 0, consecutive: 0 };
    this.budgetWarned = false;
    this.updatedAt = 0;
    this.errors = new Map();
    this.degradations = new Map();
  }

  private recordDuration(value: unknown): void {
    const duration = nonNegative(value);
    this.duration.total += duration;
    if (duration > this.duration.max) this.duration.max = duration;
    // O3：只有事件**真的带了**有限非负 duration_ms 才进分位桶；缺省 / 非法值按
    // `nonNegative` 折成 0 计入 total/max/avg（既有口径逐字不变），但不得进桶——
    // 否则「没报时长」会被算成「1ms 内跑完」，分位就撒谎了。
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      this.durationBuckets.observe(value);
    }
  }

  /**
   * O3：记一次终态，维护「同一 run_id 连续失败」计数。
   *
   * 只在**终态**事件上更新（`run.started` 不清记忆）——重试同一个 run_id 会再次
   * `run.started`，若在 started 清记忆则循环永远计不到连续。`run_id` 缺失/空的事件
   * 不入记忆（无法归属），但失败数仍计入分母（诚实：分母 = 全部失败事件）。
   */
  private recordTerminal(event: RunEvent, outcome: 'failed' | 'other'): void {
    if (outcome === 'failed') {
      this.errorLoop.failures += 1;
      if (this.lastTerminalByRun.get(event.run_id) === 'failed') {
        this.errorLoop.consecutive += 1;
      }
    }
    if (typeof event.run_id !== 'string' || event.run_id.length === 0) return;
    // 刷新插入序（最近用过的排最后），超限淘汰最旧一条。
    this.lastTerminalByRun.delete(event.run_id);
    this.lastTerminalByRun.set(event.run_id, outcome);
    if (this.lastTerminalByRun.size > ERROR_LOOP_TRACK_LIMIT) {
      const oldest = this.lastTerminalByRun.keys().next();
      if (!oldest.done) this.lastTerminalByRun.delete(oldest.value);
      if (!this.budgetWarned) {
        // 预算超界：warn 一次、不阻断（率继续累计，只是最旧的 run 记忆被淘汰）。
        this.budgetWarned = true;
        this.options.logger?.warn('metrics.error_loop_budget_exceeded', {
          limit: ERROR_LOOP_TRACK_LIMIT,
        });
      }
    }
  }

  /** q-error-e3：envelope error_code+category 计数；无稳定码的事件不入 errors_total。 */
  private recordError(data: Record<string, unknown> | undefined): void {
    const code = data?.error_code;
    if (typeof code !== 'string' || code.length === 0) return;
    const category = typeof data?.category === 'string' ? data.category : 'unknown';
    const entry = this.errors.get(code);
    if (entry) {
      entry.count += 1;
    } else {
      this.errors.set(code, { category, count: 1 });
    }
  }

  /** q-error-e3：degradation.used 按 component 计数（缺 component 归 'unknown'）。 */
  private recordDegradation(data: Record<string, unknown> | undefined): void {
    const component =
      typeof data?.component === 'string' && data.component.length > 0 ? data.component : 'unknown';
    this.degradations.set(component, (this.degradations.get(component) ?? 0) + 1);
  }

  private recordLlmResponse(data: Record<string, unknown> | undefined): void {
    this.llm.requests += 1;

    const usage = readObject(data?.usage);
    if (!usage) return;

    const prompt = nonNegative(usage.prompt_tokens);
    const completion = nonNegative(usage.completion_tokens);
    const total =
      typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
        ? nonNegative(usage.total_tokens)
        : prompt + completion;

    this.llm.prompt_tokens += prompt;
    this.llm.completion_tokens += completion;
    this.llm.total_tokens += total;

    // 缓存计数（0.29 B3）：只有事件真的带了该字段才累加，全部缺失时保持 undefined。
    const cacheRead = optionalCount(usage.cache_read_input_tokens);
    if (cacheRead !== undefined) {
      this.llm.cache_read_tokens = (this.llm.cache_read_tokens ?? 0) + cacheRead;
    }
    const cacheCreation = optionalCount(usage.cache_creation_input_tokens);
    if (cacheCreation !== undefined) {
      this.llm.cache_creation_tokens = (this.llm.cache_creation_tokens ?? 0) + cacheCreation;
    }

    // 0.51：成本是装配层 opt-in 的派生字段；只有事件真的带了 `cost` 才累加，
    // 全部缺失时保持 undefined（= 未配置价格表）。
    const cost = optionalCount(data?.cost);
    if (cost !== undefined) {
      this.llm.total_cost = (this.llm.total_cost ?? 0) + cost;
    }
  }
}

/**
 * 订阅既有事件并聚合 metrics。
 *
 * 消费事件：`run.started` / `run.completed` / `run.failed` / `run.cancelled` /
 * `tool.call.started` / `tool.call.failed` / `llm.response` /
 * `degradation.used`（q-error-e3 additive：errors/degradations 计数）。
 */
export class MetricsCollector {
  private unsubscribe?: Unsubscribe;
  private readonly accumulator: MetricsAccumulator;

  constructor(events: EventStream, options: MetricsAccumulatorOptions = {}) {
    this.accumulator = new MetricsAccumulator(options);
    this.unsubscribe = events.subscribe((event) => this.accumulator.apply(event));
  }

  /** 当前快照（每次返回新对象） */
  snapshot(): MetricsSnapshot {
    return this.accumulator.snapshot();
  }

  /** 清零计数与时长样本；保持订阅 */
  reset(): void {
    this.accumulator.reset();
  }

  /** 退订；不关闭 event stream。幂等。 */
  dispose(): void {
    if (!this.unsubscribe) return;
    this.unsubscribe();
    this.unsubscribe = undefined;
  }
}
