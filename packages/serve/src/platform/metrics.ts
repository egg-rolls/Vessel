/**
 * 平台网关资源指标（日志/指标分离的「指标」侧）。
 *
 * 原先这些值每 60s 以 `logEvent('warn','gateway.resources',…)` 塞进事件日志 ——
 * 资源统计是**统计指标**不是**时间事件**，那样只刷噪音。现在改为登记进 Prometheus
 * registry，由 `/metrics` 端点按 pull 模型暴露（scrape 时求值），事件日志不再出现
 * 周期资源行。监控可视化留外部 Prometheus/Grafana，这里不自建 UI。
 *
 * 指标都是**平台网关进程自身**的开销（进程内存 + 代理并发），不是某个被代理 node
 * 的指标，故用 `role="platform"` 标识来源（node 维度由外部 scrape 的 instance/job
 * 标签或各 node 自己的指标承担）。命名走 Prometheus 惯例：基础单位（bytes/seconds）、
 * 累计量 `_total` 后缀（counter）、瞬时量 gauge。
 *
 * @module @vessel-agent/serve/platform/metrics
 */

import { PrometheusRegistry } from '../prometheus.js';
import type { PlatformProxyStats } from './proxy.js';

/** 指标来源：代理统计快照 + 版本（组合根注入，平台不自己造数据）。 */
export interface PlatformMetricsSource {
  stats: () => PlatformProxyStats;
  version: string;
  /**
   * O3：engine 池事实源（组合根注入；`vessel gateway` 前台持有 `PoolSupervisor`）。
   * 缺省 / 返回 undefined ⇒ 不登记池指标族（不报假零）。
   */
  enginePool?: () => EnginePoolMetricsFacts | undefined;
}

/**
 * O3：池成员事实（结构镜像；serve 不 import asm 的 `PoolSupervisor`）。
 * **不导 id / port**：respawn 每次换 id，会造成标签抖动与内部标识外泄。
 */
export interface EnginePoolMetricsMember {
  status: string;
  restarts: number;
  owned: boolean;
}

export interface EnginePoolMetricsFacts {
  /** 配置的池大小 = per-slot 标签行数的上限。 */
  size: number;
  members: readonly EnginePoolMetricsMember[];
}

/** per-slot 标签行硬顶（size 不可信时兜底）。 */
const POOL_SLOT_CAP = 64;

const POOL_STATUSES: readonly string[] = [
  'starting',
  'ready',
  'draining',
  'suspended',
  'disabled',
  'adopted',
  'external',
];

/**
 * 登记平台资源指标族。`collect` 闭包在 scrape 时读 `process` / `stats()`，
 * 都是廉价的瞬时读取，无需周期定时器。
 */
export function createPlatformMetrics(source: PlatformMetricsSource): PrometheusRegistry {
  const registry = new PrometheusRegistry();
  const labels = { role: 'platform' } as const;
  const stats = source.stats;

  // 构建/版本信息（info 式 gauge：值恒 1，身份在标签里）。
  registry.register({
    name: 'vessel_gateway_info',
    type: 'gauge',
    help: 'Platform gateway build information (value is always 1).',
    collect: () => [{ value: 1, labels: { ...labels, version: source.version } }],
  });

  // 进程资源（gauge，瞬时值）。
  registry.register({
    name: 'vessel_process_uptime_seconds',
    type: 'gauge',
    help: 'Platform gateway process uptime in seconds.',
    collect: () => [{ value: process.uptime(), labels }],
  });
  registry.register({
    name: 'vessel_process_resident_memory_bytes',
    type: 'gauge',
    help: 'Platform gateway process resident set size in bytes.',
    collect: () => [{ value: process.memoryUsage().rss, labels }],
  });
  registry.register({
    name: 'vessel_process_heap_used_bytes',
    type: 'gauge',
    help: 'Platform gateway process used heap size in bytes.',
    collect: () => [{ value: process.memoryUsage().heapUsed, labels }],
  });

  // 代理 HTTP（累计 = counter，瞬时 = gauge）。
  registry.register({
    name: 'vessel_proxy_http_requests_total',
    type: 'counter',
    help: 'Total HTTP requests proxied by the platform gateway.',
    collect: () => [{ value: stats().http_requests, labels }],
  });
  registry.register({
    name: 'vessel_proxy_http_failures_total',
    type: 'counter',
    help: 'Total failed HTTP requests proxied by the platform gateway.',
    collect: () => [{ value: stats().http_failures, labels }],
  });
  registry.register({
    name: 'vessel_proxy_http_inflight',
    type: 'gauge',
    help: 'HTTP requests currently in flight through the platform proxy.',
    collect: () => [{ value: stats().http_inflight, labels }],
  });
  registry.register({
    name: 'vessel_proxy_http_passthrough_streams_total',
    type: 'counter',
    help: 'Total streaming responses forwarded via native passthrough.',
    collect: () => [{ value: stats().http_passthrough_streams, labels }],
  });
  // 流式转发实现（pump / passthrough）：info 式 gauge，当前模式在标签里、值恒 1。
  registry.register({
    name: 'vessel_proxy_http_stream_mode',
    type: 'gauge',
    help: 'Active HTTP streaming implementation (value 1 for the current mode label).',
    collect: () => [{ value: 1, labels: { ...labels, mode: stats().http_stream_mode } }],
  });

  // 代理 WS（累计 = counter，瞬时 = gauge）。
  registry.register({
    name: 'vessel_proxy_ws_opened_total',
    type: 'counter',
    help: 'Total WebSocket connections opened through the platform proxy.',
    collect: () => [{ value: stats().ws_opened, labels }],
  });
  registry.register({
    name: 'vessel_proxy_ws_active',
    type: 'gauge',
    help: 'WebSocket connections currently active through the platform proxy.',
    collect: () => [{ value: stats().ws_active, labels }],
  });
  registry.register({
    name: 'vessel_proxy_ws_rejected_total',
    type: 'counter',
    help: 'Total WebSocket upgrades rejected by the platform proxy.',
    collect: () => [{ value: stats().ws_rejected, labels }],
  });
  registry.register({
    name: 'vessel_proxy_ws_pending_bytes',
    type: 'gauge',
    help: 'Bytes currently pending send across platform proxy WebSocket bridges.',
    collect: () => [{ value: stats().ws_pending_bytes, labels }],
  });

  // ── O3：engine 池健康（纯 metrics 导出；标签基数有界）───────────────
  // 采集点 = 组合根注入的 `PoolSupervisor.members()`（scrape 时求值，零新聚合器）。
  // 标签基数：status ≤ 6；slot ≤ 池大小（external 超出部分只进 members_total）。
  const enginePool = source.enginePool;
  if (enginePool !== undefined) {
    registry.register({
      name: 'vessel_engine_pool_size',
      type: 'gauge',
      help: 'Configured engine pool size (upper bound of per-slot series).',
      collect: () => {
        const facts = enginePool();
        return facts === undefined ? [] : [{ value: facts.size, labels }];
      },
    });
    registry.register({
      name: 'vessel_engine_pool_members_total',
      type: 'gauge',
      help: 'Engine pool members currently tracked (including adopted/external).',
      collect: () => {
        const facts = enginePool();
        return facts === undefined ? [] : [{ value: facts.members.length, labels }];
      },
    });
    registry.register({
      name: 'vessel_engine_pool_members',
      type: 'gauge',
      help: 'Engine pool members by status (bounded label set).',
      collect: () => {
        const facts = enginePool();
        if (facts === undefined) return [];
        const counts = new Map<string, number>();
        for (const member of facts.members) {
          if (!POOL_STATUSES.includes(member.status)) continue;
          counts.set(member.status, (counts.get(member.status) ?? 0) + 1);
        }
        return POOL_STATUSES.filter((status) => counts.has(status)).map((status) => ({
          value: counts.get(status) ?? 0,
          labels: { ...labels, status },
        }));
      },
    });
    registry.register({
      name: 'vessel_engine_pool_disabled',
      type: 'gauge',
      help: '1 when any engine pool member exhausted its restart budget (circuit-breaker lead signal).',
      collect: () => {
        const facts = enginePool();
        if (facts === undefined) return [];
        // R-33：suspended 替旧 disabled（自愈中，仍是熔断领先信号）；disabled 兼容旧读数。
        const disabled = facts.members.some(
          (member) => member.status === 'suspended' || member.status === 'disabled',
        );
        return [{ value: disabled ? 1 : 0, labels }];
      },
    });
    registry.register({
      name: 'vessel_engine_pool_member_restarts',
      type: 'gauge',
      help: 'Restarts per engine pool slot (slot label bounded by pool size).',
      collect: () => {
        const facts = enginePool();
        if (facts === undefined) return [];
        const cap = Math.min(Math.max(Math.floor(facts.size), 0), POOL_SLOT_CAP);
        return facts.members.slice(0, cap).map((member, slot) => ({
          value: member.restarts,
          labels: { ...labels, slot: String(slot) },
        }));
      },
    });
  }

  return registry;
}
