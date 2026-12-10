/**
 * RPC handler 计时聚合（perf-rpc-tool additive 埋点 · 零 IO · 零接口行为变更）。
 *
 * 目的：把「客户端墙钟」拆成「服务端 handler 时间 + 传输/排队时间」。R-02／R-03 的
 * 生产读数不可判，一半原因就是这两个数混在一起（见
 * `docs/dev/ops/r02-r03-readings-2026-12-10.md` 原因 3／4）。
 *
 * 边界：
 * - 纯内存，有界（每方法样本数 cap ＋ 方法数 cap）——不随采样时长涨内存；
 * - 只记 `{method, duration_ms, ok}`，不记参数 / 结果 / token；
 * - 不注入（`onTiming` 缺省）分发器一行都不走这里 ⇒ 行为逐字节不变。
 *
 * @module @vessel-agent/serve/rpc-timing
 */

/** 一次 handler 计时样本（分发器在 handler 返回/抛错后产生）。 */
export interface RpcTimingSample {
  method: string;
  duration_ms: number;
  ok: boolean;
}

/** 单方法聚合读数（分位 = 最近秩 nearest-rank，与 policy 阈值同口径）。 */
export interface RpcTimingMethodSnapshot {
  method: string;
  count: number;
  errors: number;
  min_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

/** 快照（`methods` 按 p95 降序，便于直接看最慢的 handlers）。 */
export interface RpcTimingSnapshot {
  /** 注册表创建时刻（epoch ms）。读数窗口起点。 */
  since: number;
  /** 快照时刻（epoch ms）。读数窗口终点。 */
  upto: number;
  /** 每方法保留的样本上限（只有最近的 cap 个样本参与分位）。 */
  sample_cap: number;
  /** 最多保留的方法数。 */
  method_cap: number;
  /** 最近窗口因方法数超限被丢弃的方法数（0 = 没丢）。 */
  omitted_methods: number;
  methods: RpcTimingMethodSnapshot[];
}

/** 计时注册表（gateway 单例；分发器 `onTiming` 喂样本）。 */
export interface RpcTimingRegistry {
  record(sample: RpcTimingSample): void;
  snapshot(): RpcTimingSnapshot;
}

export const RPC_TIMING_DEFAULT_METHOD_CAP = 256;
export const RPC_TIMING_DEFAULT_SAMPLE_CAP = 256;

interface MethodBucket {
  samples: number[];
  errors: number;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * 最近秩分位（nearest-rank）：`rank = ceil(q * n)`，取 `sorted[rank-1]`。
 * 样本只有 1 个时 p50/p95 都等于它本身；空样本返回 undefined（不编造 0）。
 */
export function quantileNearestRank(sorted: readonly number[], q: number): number | undefined {
  const n = sorted.length;
  if (n === 0) return undefined;
  const clamped = Math.min(Math.max(q, 0), 1);
  const rank = Math.max(1, Math.ceil(clamped * n));
  return sorted[Math.min(rank, n) - 1];
}

/**
 * 创建计时注册表。
 * - `sampleCap`：每方法保留的最近样本数（超出丢最旧）；
 * - `methodCap`：方法数上限（超出按插入序丢最旧的方法，并计 `omitted_methods`）；
 * - `now`：注入时钟（测试用），缺省 `Date.now`。
 */
export function createRpcTimingRegistry(
  options: { methodCap?: number; sampleCap?: number; now?: () => number } = {},
): RpcTimingRegistry {
  const methodCap = Math.max(1, options.methodCap ?? RPC_TIMING_DEFAULT_METHOD_CAP);
  const sampleCap = Math.max(1, options.sampleCap ?? RPC_TIMING_DEFAULT_SAMPLE_CAP);
  const now = options.now ?? (() => Date.now());
  const since = now();
  const buckets = new Map<string, MethodBucket>();
  let omitted = 0;

  function record(sample: RpcTimingSample): void {
    const method = sample.method;
    if (typeof method !== 'string' || method === '') return;
    const duration = Number.isFinite(sample.duration_ms) ? Math.max(0, sample.duration_ms) : 0;
    let bucket = buckets.get(method);
    if (bucket === undefined) {
      if (buckets.size >= methodCap) {
        const oldest = buckets.keys().next();
        if (oldest.done !== true) {
          buckets.delete(oldest.value);
          omitted += 1;
        }
      }
      bucket = { samples: [], errors: 0 };
      buckets.set(method, bucket);
    }
    bucket.samples.push(duration);
    if (bucket.samples.length > sampleCap) bucket.samples.shift();
    if (sample.ok === false) bucket.errors += 1;
  }

  function snapshot(): RpcTimingSnapshot {
    const methods: RpcTimingMethodSnapshot[] = [];
    for (const [method, bucket] of buckets) {
      if (bucket.samples.length === 0) continue;
      const sorted = [...bucket.samples].sort((a, b) => a - b);
      const p50 = quantileNearestRank(sorted, 0.5);
      const p95 = quantileNearestRank(sorted, 0.95);
      methods.push({
        method,
        count: sorted.length,
        errors: bucket.errors,
        min_ms: round2(sorted[0] ?? 0),
        p50_ms: round2(p50 ?? 0),
        p95_ms: round2(p95 ?? 0),
        max_ms: round2(sorted[sorted.length - 1] ?? 0),
      });
    }
    methods.sort((a, b) =>
      b.p95_ms !== a.p95_ms ? b.p95_ms - a.p95_ms : a.method < b.method ? -1 : 1,
    );
    return {
      since,
      upto: now(),
      sample_cap: sampleCap,
      method_cap: methodCap,
      omitted_methods: omitted,
      methods,
    };
  }

  return { record, snapshot };
}
