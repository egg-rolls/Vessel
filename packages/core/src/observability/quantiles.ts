/**
 * 有界分位桶（O3 延迟分位：p50 / p95 / p99）。
 *
 * ## 为什么是桶，不是样本数组
 *
 * 分位要**累计**（进程生命周期内的全部样本），样本数组会随 run / 探测次数无界增长。
 * 固定上界桶是 O(1) 内存、O(1) 观测，且天然满足「高基数一律导率 / 分位，不导 per-key」。
 *
 * ## 口径（诚实界）
 *
 * - 分位值 = 命中秩所在桶的**上界**（`le`），误差有界（= 桶宽），不是精确插值；
 * - 落进溢出桶（> 最大上界）的样本，分位值取**实测 max**（比 `+Inf` 更有信息量）；
 * - `count === 0` ⇒ 分位字段全部 `undefined`（「没有数据」≠「分位是 0」）。
 *
 * 实时 collector 与 `rebuildMetrics` 共用本实现（同一累加器），两侧形状逐字节一致。
 *
 * @module @vessel-agent/core/observability
 */

/** 分位摘要（`count === 0` 时三个分位字段缺省）。 */
export interface QuantileSummary {
  count: number;
  p50?: number;
  p95?: number;
  p99?: number;
  max: number;
}

/**
 * 桶上界（ms）：1-2-5 序列到 60s，其上归入溢出桶。
 *
 * 60s 之上不细分：run / 探测超过 1 分钟已经是「卡住」而非「慢」，再细分对熔断无信息量。
 */
export const DURATION_BUCKET_BOUNDS_MS: readonly number[] = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 60_000,
];

/** 分位点（nearest-rank）。 */
const QUANTILES: ReadonlyArray<{ key: 'p50' | 'p95' | 'p99'; q: number }> = [
  { key: 'p50', q: 0.5 },
  { key: 'p95', q: 0.95 },
  { key: 'p99', q: 0.99 },
];

export class QuantileBuckets {
  private readonly bounds: readonly number[];
  /** counts[i] = 落在 (bounds[i-1], bounds[i]] 的样本数；末位 = 溢出桶。 */
  private counts: number[];
  private total = 0;
  private max = 0;

  constructor(bounds: readonly number[] = DURATION_BUCKET_BOUNDS_MS) {
    this.bounds = [...bounds].sort((a, b) => a - b);
    this.counts = new Array<number>(this.bounds.length + 1).fill(0);
  }

  /** 观测一个样本；非有限 / 负值忽略（与 metrics 的 `nonNegative` 同口径）。 */
  observe(value: unknown): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
    this.total += 1;
    if (value > this.max) this.max = value;
    const index = this.bucketOf(value);
    this.counts[index] = (this.counts[index] ?? 0) + 1;
  }

  /** 当前摘要（每次返回新对象）。 */
  summary(): QuantileSummary {
    if (this.total === 0) return { count: 0, max: 0 };
    const out: QuantileSummary = { count: this.total, max: this.max };
    for (const { key, q } of QUANTILES) {
      const rank = Math.max(1, Math.ceil(q * this.total));
      out[key] = this.valueAtRank(rank);
    }
    return out;
  }

  /** 清零（`metrics.reset` 口径：计数与时长样本一起清）。 */
  reset(): void {
    this.counts = new Array<number>(this.bounds.length + 1).fill(0);
    this.total = 0;
    this.max = 0;
  }

  private bucketOf(value: number): number {
    for (let i = 0; i < this.bounds.length; i += 1) {
      if (value <= (this.bounds[i] as number)) return i;
    }
    return this.bounds.length; // 溢出桶
  }

  /** nearest-rank：返回累计样本数首次 ≥ rank 的那个桶的上界；溢出桶取实测 max。 */
  private valueAtRank(rank: number): number {
    let cumulative = 0;
    for (let i = 0; i < this.counts.length; i += 1) {
      cumulative += this.counts[i] as number;
      if (cumulative >= rank) {
        return i < this.bounds.length ? (this.bounds[i] as number) : this.max;
      }
    }
    return this.max;
  }
}
