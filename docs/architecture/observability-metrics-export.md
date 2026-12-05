---
title: 可观测性指标导出（O3：engine / node / run）
kind: current
triggers: [observability, metrics, metrics.get, v1/metrics, prometheus, engine health, disabled gauge, 熔断先导, pool, engine_pool, restarts, transport.active, unavailable_rejections, runs_live, queued, running, 错误循环率, error_loop, p50, p95, p99, 分位, 分位桶, node up 率, 探测延迟, timeline 降级率, degradation, 高基数, 预算, O3]
paths: [packages/core/src/observability/metrics.ts, packages/core/src/observability/quantiles.ts, packages/core/src/observability/live-metrics.ts, packages/core/src/observability/rebuild-metrics.ts, packages/core/src/observability/index.ts, packages/core/src/index.ts, packages/serve/src/metrics.ts, packages/serve/src/gateway/methods/schemas.ts, packages/serve/src/platform/metrics.ts, packages/serve/src/platform/types.ts, packages/serve/src/platform/server.ts, src/observability/observability-wiring.ts, src/gateway/gateway-wiring.ts, src/runtime/local-rpc-surface.ts, src/runtime/repl-context.ts, src/runtime/bootstrap.ts, src/runtime/bootstrap-types.ts, src/runtime/node-health-watch.ts, src/tools-engine/supervisor.ts, src/cli/commands/gateway/gateway-command.ts, src/cli.ts, src/runtime/tenant-runtime-factory.ts]
---

# 可观测性指标导出（O3：engine / node / run）

> 本文是 **metrics 导出面**的事实叶：engine 健康 / run live / 延迟分位 / 降级率 / node 探测
> 聚合「谁拥有事实、谁派生、导成什么形状」。**纯 metrics 导出，不新增 RPC 方法**
> （`metrics.get` / `metrics.reset` 方法集不变；结构化 RPC 暴露归 O4）。
> 事件落盘与 trace 口径见 [event-trace.md](event-trace.md)；运维侧留存见 [TRACE.md](../operations/TRACE.md)。

## 1. 三个出口（都是既有面）

| 出口 | 进程 | 形状 | O3 增量 |
|---|---|---|---|
| `metrics.get { source: 'live' }` | node | `MetricsSnapshot` JSON | additive 字段（见 §2） |
| `GET /v1/metrics` | node | 同上（同一 provider） | 同上 |
| `GET /metrics` | 平台 gateway | Prometheus text | engine 池指标族（见 §4） |

live provider 的装配 = `src/observability/observability-wiring.ts:createLiveMetricsProvider`
（累加器快照 + 读取时投影）；三处消费点同源：网络面 `buildGatewayControlPlane`
（`src/gateway/gateway-wiring.ts`）、本地面 `src/runtime/local-rpc-surface.ts`、TUI
`src/runtime/repl-context.ts`。事实源由 bootstrap 装配成 `BootstrapResult.liveMetrics`。

## 2. 快照字段：累加器域 vs live 域

**累加器域**（`MetricsAccumulator`，事件驱动；实时与 `rebuildMetrics` 逐字节同形）：

- `duration_ms.p50 / p95 / p99`：**有界分位桶**的桶上界（`quantiles.ts`，1-2-5 序列到 60s，
  溢出桶取实测 max），不是精确插值；只有事件**真的带了**有限非负 `duration_ms` 才进桶
  （缺省值按既有口径折 0 计入 total/max/avg，但**不**进桶——否则分位会撒谎）。无样本即省略。
- `error_loop { failures, consecutive, rate }`：按 `run_id` 计**连续失败**（上一次终态也是失败），
  **只导率与分子分母，不导 per-run_id**；per-run 记忆有界（1024，超出淘汰最旧并 warn 一次）。
  只在终态事件上更新（`run.started` 不清记忆，否则重试同一 run_id 永远计不到连续）。

**live 域**（`live-metrics.ts:composeLiveMetrics`，读取时投影；trace 重建**不含**——瞬时事实
不可从事件重放）：

| 字段 | 事实 owner | 派生口径 |
|---|---|---|
| `engine { restarts, disabled, transport_active, unavailable_rejections? }` | `EngineSupervisor`（child 模式） | 直读；`disabled` = ★熔断先导 gauge |
| `engine_pool { size, members_total, restarts_total, disabled, status_counts, members[], truncated }` | `PoolSupervisor.members()` | 状态计数（6 值）+ 槽位行 |
| `runs_live { queued, running }` | `Scheduler.stats()` | 两个瞬时标量 |
| `node_health { probes_total, probes_up, up_rate, latency_ms{count,p50,p95,p99,max} }` | `NodeHealthWatch.stats()` | up 率 + 延迟分布（**非 per-target**） |
| `degradation.timeline_range_read { hits, degraded, rate }` | core `timelineRangeReadCounters()`（已导出） | **只派生率**，不新建计数 |

缺省即省略：事实源未装配 / 读失败 / 零探测 ⇒ 整块不出现（不是 0）。`engine` 只在 child 模式
出现——池模式下 node 进程没有 supervisor，池事实走平台 `/metrics`（§4）。

## 3. 高基数铁律与预算

- **不导 per-key**：无 per-run_id、无 per-target、无 per-member-id / port（respawn 每次换 id）。
- 池成员行的标签是**槽位序号** `slot`，行数**限池大小**（硬顶 64）；超出只体现在
  `members_total` / `truncated`。状态标签是 6 值枚举。
- wire 侧再归一一次（`packages/serve/src/metrics.ts:normalizeMetricsSnapshot`）：形状非法 /
  缺失即省略、成员行硬顶、状态白名单，**零探测的 `node_health` 同样省略**（不报「up 率 0%」），
  绝不抛给调用方。
- **预算超界 warn 不阻断**（A1 范式）：`metrics.pool_export_budget_exceeded` /
  `metrics.error_loop_budget_exceeded` 各只打一次（logger 经 `MetricsCollector` /
  `createMetricsCollector` / `liveMetrics` 注入）。

## 4. 平台 `/metrics`：engine 池指标族

平台进程持有 `PoolSupervisor`，node 进程没有 ⇒ 池的 engine-health 由平台 registry 导出
（`packages/serve/src/platform/metrics.ts`，scrape 时求值，零新聚合器）：

- `vessel_engine_pool_size` / `vessel_engine_pool_members_total`（gauge）
- `vessel_engine_pool_members{status}`（gauge，标签 ≤ 6）
- `vessel_engine_pool_disabled`（gauge，★熔断先导：任一成员预算尽）
- `vessel_engine_pool_member_restarts{slot}`（gauge，`slot` ≤ 池大小）

事实源 = `PlatformGatewayOptions.enginePool`（组合根 `gateway-command.ts` 注入
`poolSupervisor.members()`）；未启用池 ⇒ 不登记该指标族。

## 5. 消费方须知

- **F1 熔断先导**：`engine.disabled`（node live 面）/ `vessel_engine_pool_disabled`（平台）是
  q-stop-restart F1 的前置可观测信号；两者都是**真值 gauge**，不是速率。
- `node_health.latency_ms` 口径 = 每 target 每 tick **最终一次探测尝试**的耗时（与 G1 `dur_ms`
  同一时点族，但不含 D1 retry 的 2s 人为等待）；up 率记**原始**探测结果（D2 suspect 改写之前）。
- 分位是桶上界（误差 = 桶宽），不要当精确值做阈值断言；需要精确值时看 `max` / 原始事件。
