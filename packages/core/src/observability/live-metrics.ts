/**
 * live metrics 组合（O3：engine / node / run 观测导出）。
 *
 * ## 它做什么
 *
 * 在**读取时**（pull）把已经存在的事实投影进 `MetricsSnapshot` 的 additive 字段：
 * engine supervisor 的 restarts / disabled / transport.active、engine 池成员状态、
 * scheduler 的 queued / running、node 健康探测的 up 率与延迟分布、timeline 范围读的
 * 降级率。**零新聚合器**：除 node 探测延迟的分位桶（复用 `quantiles.ts`）外，
 * 这里不持有任何状态——每次 snapshot 重新读事实源。
 *
 * ## 为什么在 MetricsProvider live 面扩展
 *
 * 事实分散在三个 owner（tools-engine supervisor / gateway pool supervisor /
 * node-health-watch / scheduler），而 metrics 的 live 读面已经存在（`metrics.get`
 * live + `/v1/metrics`）。在这里投影 = 一个出口、不新增端点、不新增 RPC。
 *
 * ## 铁律
 *
 * - **高基数一律率 / 分位**：不导 per-run_id / per-target / per-member-id；
 *   池成员行用**槽位序号**（`slot`）作标签且行数**限池大小**（超出只给 `truncated`）。
 * - **缺省即省略**：事实源没装配 / 读失败 ⇒ 该块整块不出现在快照里（不是 0）。
 *   监控读面必须永远可响应（与 `PrometheusRegistry.render` 的「坏指标跳过」同口径）。
 *
 * @module @vessel-agent/core/observability
 */

import { timelineRangeReadCounters } from '../timeline/read-port.js';
import { timelineFactWatermarkCounters } from '../timeline/wal.js';
import type { Logger } from '../types/logging.js';
import type { MetricsSnapshot } from './metrics.js';
import type { QuantileSummary } from './quantiles.js';

/** engine 池成员状态（与 `PoolSupervisor.members()` 的 status 同枚举，结构化镜像）。 */
export type EnginePoolMemberStatus =
  | 'starting'
  | 'ready'
  | 'draining'
  | 'disabled'
  | 'adopted'
  | 'external';

/** 池成员事实（只取导出需要的三个字段；**不导 id / port**——respawn 换 id 会造成标签抖动）。 */
export interface EnginePoolMemberFacts {
  status: EnginePoolMemberStatus;
  restarts: number;
  owned: boolean;
}

export interface EnginePoolFacts {
  /** 配置的池大小 = 导出成员行的上限（external 不占池规模，但计入 members_total）。 */
  size: number;
  members: readonly EnginePoolMemberFacts[];
}

/** engine child supervisor 事实（`EngineSupervisor` 的只读投影）。 */
export interface EngineHealthFacts {
  restarts: number;
  /** ★F1 熔断先导 gauge：重启预算尽 → true。 */
  disabled: boolean;
  transport_active: boolean;
  /** fail-closed 拒绝计数（`ENGINE_ERROR.unavailable`）；缺省 = 该 owner 未计数。 */
  unavailable_rejections?: number;
}

/** scheduler live 事实（`Scheduler.stats()` 的两个瞬时量）。 */
export interface RunLiveFacts {
  queued: number;
  running: number;
}

/** node 健康探测聚合（分布非 per-target）。 */
export interface NodeHealthFacts {
  probes_total: number;
  probes_up: number;
  up_rate: number;
  latency_ms: QuantileSummary;
}

export interface TimelineRangeReadFacts {
  hits: number;
  degraded: number;
}

/** live 事实源；全部可选——缺省 = 该维度不导出（不报假零）。 */
export interface LiveMetricsSources {
  /** 导出预算超界时 warn 一次（不阻断，A1 范式）；缺省 = 静默截断。 */
  logger?: Logger;
  engine?: () => EngineHealthFacts | undefined;
  enginePool?: () => EnginePoolFacts | undefined;
  runs?: () => RunLiveFacts | undefined;
  nodeHealth?: () => NodeHealthFacts | undefined;
  /** 缺省 = core 的 `timelineRangeReadCounters()`（已导出，O3 只派生率不新建计数）。 */
  timeline?: () => TimelineRangeReadFacts;
  /** 缺省 = core 的 `timelineFactWatermarkCounters()`（R4 的水位去重计数；进程内、重启归零）。 */
  factWatermark?: () => TimelineFactWatermarkFacts;
}

/**
 * R4 水位去重计数（`timelineFactWatermarkCounters()` 的形状）。
 *
 * - `trusted` / `degraded`：整份读时水位「可信 / 不可信」的命中次数；
 * - `lines_skipped`：累计**跳过解析**的 `wal.log` 行数（归档副本已提供那批）；
 * - `wal_bytes_skipped`：累计**跳过读取**的 `wal.log` 字节数（尾窗自证成立时整段不读）。
 *
 * **全部是进程内计数、重启归零。**
 */
export interface TimelineFactWatermarkFacts {
  trusted: number;
  degraded: number;
  lines_skipped: number;
  wal_bytes_skipped: number;
}

/** 池成员导出行（标签 = 槽位序号，基数为池大小）。 */
export interface EnginePoolMemberExport {
  slot: number;
  status: EnginePoolMemberStatus;
  restarts: number;
  owned: boolean;
}

export interface EnginePoolExport {
  size: number;
  members_total: number;
  restarts_total: number;
  /** 任一成员 disabled（池级熔断先导 gauge）。 */
  disabled: boolean;
  /** 六态计数（标签基数有界 = 6）。 */
  status_counts: Record<EnginePoolMemberStatus, number>;
  /** 成员行；行数 ≤ size（超出的只体现在 members_total / truncated）。 */
  members: EnginePoolMemberExport[];
  truncated: boolean;
}

/** live 维度在快照上的 additive 形状（trace 重建不含这些：瞬时事实不可从事件重放）。 */
export interface LiveMetricsExtras {
  engine?: {
    restarts: number;
    disabled: boolean;
    transport_active: boolean;
    unavailable_rejections?: number;
  };
  engine_pool?: EnginePoolExport;
  runs_live?: { queued: number; running: number };
  node_health?: {
    probes_total: number;
    probes_up: number;
    up_rate: number;
    latency_ms: QuantileSummary;
  };
  /** 降级率（派生量，不新建计数）。 */
  degradation?: {
    timeline_range_read: { hits: number; degraded: number; rate: number };
    /**
     * R4 水位去重的可读面（additive，缺省 = 不导出）。
     *
     * **口径：进程内计数、进程重启归零** —— 不是累计值，别拿两次重启/两次 scrape 相减当
     * 「总共跳过了多少」；要算区间量只能用同一次进程生命周期内的两次读数相减。
     */
    fact_watermark?: TimelineFactWatermarkFacts;
  };
}

/** 池成员导出行硬顶（size 不可信时的兜底；正常池大小是个位数）。 */
const POOL_MEMBER_EXPORT_HARD_CAP = 64;

/** 导出预算超界 warn 只打一次（scrape 可以很密，不能每拍刷日志）。 */
let poolBudgetWarned = false;

const POOL_STATUSES: readonly EnginePoolMemberStatus[] = [
  'starting',
  'ready',
  'draining',
  'disabled',
  'adopted',
  'external',
];

function emptyStatusCounts(): Record<EnginePoolMemberStatus, number> {
  const counts = {} as Record<EnginePoolMemberStatus, number>;
  for (const status of POOL_STATUSES) counts[status] = 0;
  return counts;
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * 读一个事实源；抛错 ⇒ undefined（该块省略）。
 *
 * benign: 监控读面必须永远可响应——事实源读失败时「不报这个维度」是诚实的缺省，
 * 把 `metrics.get` / `/v1/metrics` 打成 internal 不是（与 PrometheusRegistry 同口径）。
 */
function readSource<T>(read: (() => T | undefined) | undefined): T | undefined {
  if (read === undefined) return undefined;
  try {
    return read();
  } catch {
    return undefined; // benign: 见函数 doc——读失败即省略该维度，不谎报 0。
  }
}

function projectPool(facts: EnginePoolFacts): EnginePoolExport {
  const counts = emptyStatusCounts();
  let restartsTotal = 0;
  for (const member of facts.members) {
    counts[member.status] = (counts[member.status] ?? 0) + 1;
    restartsTotal += toCount(member.restarts);
  }
  const size = toCount(facts.size);
  const rowCap = Math.min(Math.max(size, 0), POOL_MEMBER_EXPORT_HARD_CAP);
  const members: EnginePoolMemberExport[] = facts.members.slice(0, rowCap).map((member, slot) => ({
    slot,
    status: member.status,
    restarts: toCount(member.restarts),
    owned: member.owned === true,
  }));
  return {
    size,
    members_total: facts.members.length,
    restarts_total: restartsTotal,
    disabled: counts.disabled > 0,
    status_counts: counts,
    members,
    truncated: facts.members.length > members.length,
  };
}

/**
 * 把 live 事实投影进快照（不改动累加器域；每次返回新对象）。
 *
 * `sources` 全部缺省时仍会派生 timeline 降级率（core 进程内计数，恒可读）。
 */
export function composeLiveMetrics(
  base: MetricsSnapshot,
  sources: LiveMetricsSources = {},
): MetricsSnapshot {
  const out: MetricsSnapshot = { ...base };

  const engine = readSource(sources.engine);
  if (engine !== undefined) {
    out.engine = {
      restarts: toCount(engine.restarts),
      disabled: engine.disabled === true,
      transport_active: engine.transport_active === true,
      ...(engine.unavailable_rejections !== undefined
        ? { unavailable_rejections: toCount(engine.unavailable_rejections) }
        : {}),
    };
  }

  const pool = readSource(sources.enginePool);
  if (pool !== undefined) {
    const projected = projectPool(pool);
    out.engine_pool = projected;
    if (projected.truncated && !poolBudgetWarned) {
      // 预算超界：warn 一次、不阻断（超出部分只体现在 members_total / truncated）。
      poolBudgetWarned = true;
      sources.logger?.warn('metrics.pool_export_budget_exceeded', {
        size: projected.size,
        members_total: projected.members_total,
        exported_rows: projected.members.length,
      });
    }
  }

  const runs = readSource(sources.runs);
  if (runs !== undefined) {
    out.runs_live = { queued: toCount(runs.queued), running: toCount(runs.running) };
  }

  const nodeHealth = readSource(sources.nodeHealth);
  // 零探测（没有 health 订阅 ⇒ watcher 需求驱动不探测）不是「up 率 0%」——整块省略。
  if (nodeHealth !== undefined && toCount(nodeHealth.probes_total) > 0) {
    out.node_health = {
      probes_total: toCount(nodeHealth.probes_total),
      probes_up: toCount(nodeHealth.probes_up),
      up_rate: nodeHealth.up_rate,
      latency_ms: nodeHealth.latency_ms,
    };
  }

  const timeline = readSource(sources.timeline ?? timelineRangeReadCounters);
  if (timeline !== undefined) {
    const hits = toCount(timeline.hits);
    const degraded = toCount(timeline.degraded);
    const attempts = hits + degraded;
    // R4 的水位去重计数（**进程内、重启归零**）：additive，读失败即整块省略，不谎报 0。
    const factWatermark = readSource(sources.factWatermark ?? timelineFactWatermarkCounters);
    out.degradation = {
      timeline_range_read: {
        hits,
        degraded,
        // 尝试总数为 0 ⇒ 率 0（没有发生范围读就没有降级；分子分母同为空）。
        rate: attempts > 0 ? degraded / attempts : 0,
      },
      ...(factWatermark === undefined
        ? {}
        : {
            fact_watermark: {
              trusted: toCount(factWatermark.trusted),
              degraded: toCount(factWatermark.degraded),
              lines_skipped: toCount(factWatermark.lines_skipped),
              wal_bytes_skipped: toCount(factWatermark.wal_bytes_skipped),
            },
          }),
    };
  }

  return out;
}
