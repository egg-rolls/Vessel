/**
 * Metrics 网关边界（0.4 W2，DECISION-009 §5.4.1）。
 *
 * gateway 只读：asm 注入 core `MetricsCollector.snapshot()`（或等价函数）。
 * 类型是冻结契约的结构镜像，不 import core 新模块。
 *
 * @module @vessel-agent/serve/metrics
 */

/** 进程内聚合快照（与 core `MetricsSnapshot` 字段一致） */
export interface MetricsSnapshot {
  runs: { started: number; completed: number; failed: number; cancelled: number };
  tool_calls: { total: number; failed: number };
  llm: {
    requests: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** 缓存读取累计；缺省 = 没有任何缓存数据（CONTRACT-0.29 §1.2，不是 0） */
    cache_read_tokens?: number;
    /** 缓存写入累计；缺省语义同 `cache_read_tokens` */
    cache_creation_tokens?: number;
    /** opt-in 计价累计（0.51）；缺省 = 未配置 pricing。 */
    total_cost?: number;
  };
  duration_ms: {
    total: number;
    max: number;
    avg: number;
    /** O3 延迟分位（有界分位桶的桶上界）；缺省 = 没有时长样本。 */
    p50?: number;
    p95?: number;
    p99?: number;
  };
  updated_at: number;
  /** O3 错误循环率（只导率 + 分子分母，不导 per-run_id）；缺省 = 无失败事件。 */
  error_loop?: { failures: number; consecutive: number; rate: number };
  /** errors_total{code,category}（q-error-e3 §3.10 additive）；缺省 = 无带稳定码的错误事件 */
  errors?: Array<{ code: string; category: string; count: number }>;
  /** degradations_total{component}（q-error-e3 §3.10 additive）；缺省 = 无降级事件 */
  degradations?: Array<{ component: string; count: number }>;
  /**
   * O3 live 维度（additive；只在 live 事实源装配时出现，trace 重建不含）。
   * 缺省 = 该维度未装配 / 读失败（不报假零）。
   */
  engine?: {
    restarts: number;
    /** ★F1 熔断先导 gauge：重启预算尽（= state==='suspended'，R-33 兼容旧读数）。 */
    disabled: boolean;
    transport_active: boolean;
    /** R-33 additive：三态可用性（running/degraded/suspended）。 */
    state?: 'running' | 'degraded' | 'suspended';
    unavailable_rejections?: number;
  };
  engine_pool?: {
    size: number;
    members_total: number;
    restarts_total: number;
    disabled: boolean;
    status_counts: Record<string, number>;
    members: Array<{ slot: number; status: string; restarts: number; owned: boolean }>;
    truncated: boolean;
  };
  runs_live?: { queued: number; running: number };
  node_health?: {
    probes_total: number;
    probes_up: number;
    up_rate: number;
    latency_ms: { count: number; p50?: number; p95?: number; p99?: number; max: number };
  };
  degradation?: {
    timeline_range_read: { hits: number; degraded: number; rate: number };
    /** R4 水位去重计数（**进程内、重启归零**；additive，缺省 = 不导出）。 */
    fact_watermark?: {
      trusted: number;
      degraded: number;
      lines_skipped: number;
      wal_bytes_skipped: number;
    };
  };
}

/** gateway 注入面；缺省 = metrics 端点关闭 */
export type MetricsProvider = () => MetricsSnapshot;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * 可选计数：缺失 / 非法 → `undefined`。
 *
 * 缓存计数**不能**按 0 归一化：`undefined` 表示「该批事件没有缓存数据」
 * （provider 不支持缓存），0 表示「provider 报告命中/写入 0 个 token」。
 * 折叠成 0 会让 Web 面板把「不可用」显示成 0%（CONTRACT-0.29 §1.2 / §2.2）。
 */
function toOptionalCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/** 可选数值（成本是小数，不能 floor）；缺失 / 非法 → undefined。 */
function toOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * q-error-e3：errors/degradations 计数数组归一化——非法条目丢弃，
 * 空/缺失 → undefined（wire 省略，缺省快照逐字节不变）。
 */
function toErrorCounts(value: unknown): MetricsSnapshot['errors'] {
  if (!Array.isArray(value)) return undefined;
  const out: NonNullable<MetricsSnapshot['errors']> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (typeof entry.code !== 'string' || entry.code.length === 0) continue;
    if (typeof entry.category !== 'string') continue;
    out.push({ code: entry.code, category: entry.category, count: toCount(entry.count) });
  }
  return out.length > 0 ? out : undefined;
}

function toDegradationCounts(value: unknown): MetricsSnapshot['degradations'] {
  if (!Array.isArray(value)) return undefined;
  const out: NonNullable<MetricsSnapshot['degradations']> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (typeof entry.component !== 'string' || entry.component.length === 0) continue;
    out.push({ component: entry.component, count: toCount(entry.count) });
  }
  return out.length > 0 ? out : undefined;
}

// ── O3 live 维度归一化（全部「缺失 / 形状非法 → 省略」，绝不抛） ──────────

/** 池成员行硬顶：wire 上不允许无界数组（与 core 侧导出上限同口径）。 */
const POOL_MEMBER_WIRE_CAP = 64;

/** 池成员状态白名单（标签基数有界 = 6；未知状态丢弃）。 */
const POOL_STATUSES: readonly string[] = [
  'starting',
  'ready',
  'draining',
  'disabled',
  'adopted',
  'external',
];

function toErrorLoop(value: unknown): MetricsSnapshot['error_loop'] {
  if (!isRecord(value)) return undefined;
  const failures = toCount(value.failures);
  if (failures === 0) return undefined; // 无失败事件 = 无错误循环（不报假零）。
  return {
    failures,
    consecutive: toCount(value.consecutive),
    rate: toNumber(value.rate),
  };
}

function toEngine(value: unknown): MetricsSnapshot['engine'] {
  if (!isRecord(value)) return undefined;
  if (typeof value.disabled !== 'boolean' || typeof value.transport_active !== 'boolean') {
    return undefined; // gauge 必须是真值；缺一个布尔就不认这个块（不猜）。
  }
  const rejections = toOptionalCount(value.unavailable_rejections);
  const state =
    value.state === 'running' || value.state === 'degraded' || value.state === 'suspended'
      ? value.state
      : undefined;
  return {
    restarts: toCount(value.restarts),
    disabled: value.disabled,
    transport_active: value.transport_active,
    ...(state !== undefined ? { state } : {}),
    ...(rejections !== undefined ? { unavailable_rejections: rejections } : {}),
  };
}

function toEnginePool(value: unknown): MetricsSnapshot['engine_pool'] {
  if (!isRecord(value)) return undefined;
  if (typeof value.disabled !== 'boolean' || typeof value.truncated !== 'boolean') return undefined;
  const statusCounts: Record<string, number> = {};
  if (isRecord(value.status_counts)) {
    for (const status of POOL_STATUSES) {
      const count = toCount(value.status_counts[status]);
      if (count > 0) statusCounts[status] = count;
    }
  }
  const members: NonNullable<MetricsSnapshot['engine_pool']>['members'] = [];
  if (Array.isArray(value.members)) {
    for (const entry of value.members.slice(0, POOL_MEMBER_WIRE_CAP)) {
      if (!isRecord(entry)) continue;
      if (typeof entry.status !== 'string' || !POOL_STATUSES.includes(entry.status)) continue;
      if (typeof entry.owned !== 'boolean') continue;
      members.push({
        slot: toCount(entry.slot),
        status: entry.status,
        restarts: toCount(entry.restarts),
        owned: entry.owned,
      });
    }
  }
  return {
    size: toCount(value.size),
    members_total: toCount(value.members_total),
    restarts_total: toCount(value.restarts_total),
    disabled: value.disabled,
    status_counts: statusCounts,
    members,
    truncated: value.truncated,
  };
}

function toRunsLive(value: unknown): MetricsSnapshot['runs_live'] {
  if (!isRecord(value)) return undefined;
  return { queued: toCount(value.queued), running: toCount(value.running) };
}

function toNodeHealth(value: unknown): MetricsSnapshot['node_health'] {
  if (!isRecord(value)) return undefined;
  // 零探测 = 没有数据（watcher 需求驱动：没有 health 订阅就不探测）⇒ 省略，不报「up 率 0%」。
  if (toCount(value.probes_total) === 0) return undefined;
  const latency = isRecord(value.latency_ms) ? value.latency_ms : {};
  const p50 = toOptionalNumber(latency.p50);
  const p95 = toOptionalNumber(latency.p95);
  const p99 = toOptionalNumber(latency.p99);
  return {
    probes_total: toCount(value.probes_total),
    probes_up: toCount(value.probes_up),
    up_rate: toNumber(value.up_rate),
    latency_ms: {
      count: toCount(latency.count),
      ...(p50 !== undefined ? { p50 } : {}),
      ...(p95 !== undefined ? { p95 } : {}),
      ...(p99 !== undefined ? { p99 } : {}),
      max: toNumber(latency.max),
    },
  };
}

function toDegradation(value: unknown): MetricsSnapshot['degradation'] {
  if (!isRecord(value)) return undefined;
  const range = isRecord(value.timeline_range_read) ? value.timeline_range_read : undefined;
  if (range === undefined) return undefined;
  const factWatermark = isRecord(value.fact_watermark) ? value.fact_watermark : undefined;
  return {
    timeline_range_read: {
      hits: toCount(range.hits),
      degraded: toCount(range.degraded),
      rate: toNumber(range.rate),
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

/** 归一化 provider 返回值：缺字段按 0，非法条目丢弃，绝不抛给调用方。 */
export function normalizeMetricsSnapshot(input: unknown): MetricsSnapshot {
  const root = isRecord(input) ? input : {};
  const runs = isRecord(root.runs) ? root.runs : {};
  const toolCalls = isRecord(root.tool_calls) ? root.tool_calls : {};
  const llm = isRecord(root.llm) ? root.llm : {};
  const duration = isRecord(root.duration_ms) ? root.duration_ms : {};
  const cacheRead = toOptionalCount(llm.cache_read_tokens);
  const cacheCreation = toOptionalCount(llm.cache_creation_tokens);
  const totalCost = toOptionalNumber(llm.total_cost);
  const errors = toErrorCounts(root.errors);
  const degradations = toDegradationCounts(root.degradations);
  // O3 additive 维度：整块缺失 / 形状非法 → 省略（wire 逐字节不变）。
  const errorLoop = toErrorLoop(root.error_loop);
  const engine = toEngine(root.engine);
  const enginePool = toEnginePool(root.engine_pool);
  const runsLive = toRunsLive(root.runs_live);
  const nodeHealth = toNodeHealth(root.node_health);
  const degradation = toDegradation(root.degradation);
  const p50 = toOptionalNumber(duration.p50);
  const p95 = toOptionalNumber(duration.p95);
  const p99 = toOptionalNumber(duration.p99);
  return {
    runs: {
      started: toCount(runs.started),
      completed: toCount(runs.completed),
      failed: toCount(runs.failed),
      cancelled: toCount(runs.cancelled),
    },
    tool_calls: {
      total: toCount(toolCalls.total),
      failed: toCount(toolCalls.failed),
    },
    llm: {
      requests: toCount(llm.requests),
      prompt_tokens: toCount(llm.prompt_tokens),
      completion_tokens: toCount(llm.completion_tokens),
      total_tokens: toCount(llm.total_tokens),
      // 缺省即省略：wire 上不出现 0，调用方能区分「无数据」与「数据为 0」。
      ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
      ...(cacheCreation !== undefined ? { cache_creation_tokens: cacheCreation } : {}),
      ...(totalCost !== undefined ? { total_cost: totalCost } : {}),
    },
    duration_ms: {
      total: toNumber(duration.total),
      max: toNumber(duration.max),
      avg: toNumber(duration.avg),
      ...(p50 !== undefined ? { p50 } : {}),
      ...(p95 !== undefined ? { p95 } : {}),
      ...(p99 !== undefined ? { p99 } : {}),
    },
    updated_at: toCount(root.updated_at),
    // q-error-e3：缺省即省略（无错误/降级事件时 wire 形状逐字节不变）。
    ...(errors !== undefined ? { errors } : {}),
    ...(degradations !== undefined ? { degradations } : {}),
    ...(errorLoop !== undefined ? { error_loop: errorLoop } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(enginePool !== undefined ? { engine_pool: enginePool } : {}),
    ...(runsLive !== undefined ? { runs_live: runsLive } : {}),
    ...(nodeHealth !== undefined ? { node_health: nodeHealth } : {}),
    ...(degradation !== undefined ? { degradation } : {}),
  };
}
