/**
 * 可观测性域配置：log / trace / timeline。
 * W1-4 纯移动自 types.ts（L534-568 + L599-643，两段），零行为变更。
 */

/**
 * 日志中枢配置（observability.log；对应 core 的 LoggingConfig）。
 * 环境变量覆盖优先：VESSEL_DEBUG > VESSEL_LOG_LEVEL > VESSEL_LOG_JSON > 本配置。
 */
export interface ObservabilityLogConfig {
  /** 全局最低输出级别；默认 info */
  level?: 'debug' | 'info' | 'warn' | 'error';
  /**
   * 事件名前缀 → 级别（最长前缀匹配，按点分段，如 `gateway.ws` 命中
   * `gateway.ws.closed`）。**键是事件名**，loader 不做 snake→camel 改写。
   */
  modules?: Record<string, 'debug' | 'info' | 'warn' | 'error'>;
  /** 着色；默认 auto（TTY 才着色；NO_COLOR / FORCE_COLOR 仍可覆盖） */
  color?: 'auto' | 'always' | 'never';
  /** 输出格式；默认 pretty（vite 式单行），json = 单行 JSON（机器接口） */
  format?: 'pretty' | 'json';
  /** 时间显示；默认 auto（TTY 用 clock，落盘用 iso） */
  time?: 'auto' | 'none' | 'clock' | 'iso';
}

/** 可观测性配置（0.4；块存在时才启用 metrics） */
export interface ObservabilityConfig {
  /** 事件历史容量：默认 1000；显式 0 = 不限制；>0 = 环形缓冲 */
  eventHistory?: number;
  /** 创建 MetricsCollector 并注入 gateway / TUI（默认 true） */
  metrics?: boolean;
  /**
   * 是否把 `process.error` / `shutdown.failed` 等进程级错误暴露给诊断面
   * （0.14；默认 false，仅 logger + trace）。
   */
  showProcessErrors?: boolean;
  /** 日志中枢（级别 / 模块级别 / 颜色 / 格式 / 时间；热应用） */
  log?: ObservabilityLogConfig;
}

/** 可观测性 trace 配置（0.5；缺省不写入 config，消费 DEFAULT_TRACE_OPTIONS） */
export interface TraceConfig {
  enabled?: boolean;
  level?: 'full' | 'metadata' | 'off';
  retentionDays?: number;
  maxRuns?: number;
  /** 0 = 不限 */
  maxBytes?: number;
  /**
   * 是否把 `llm.stream.chunk` 落盘（0.10 R2-14）。
   * 默认 false：实时事件仍发布，只是不写 trace（避免 trace 体积随流式输出暴涨）。
   */
  includeStreamChunks?: boolean;
}

/**
 * 会话 timeline 配置（ADR-105 §11 / plan-054 A4）。
 *
 * **不写入 `DEFAULT_CONFIG`**：未配置 `timeline` 时消费 {@link DEFAULT_TIMELINE_OPTIONS}。
 * YAML 键走 snake_case，loader 统一转 camelCase 后就是下面的字段名。
 *
 * `dualWrite` 键已删除（R1 E-N2，宪法 10.5 pre-1.0 无兼容层）：timeline 是会话事件的
 * **唯一持久化出口**，「写不写」由装配层 `writesEventLog` 单判据决定（有 trace 写意图
 * 且非 memory 后端），不再是一个配置开关。显式写 `dual_write` 的安装启动时 fail-loud
 * 拒收（`validateTimeline`，与 `readFrom` 已删键同先例同口径）。
 */
export interface TimelineConfig {
  /** chunk 空闲封块间隔（ms，1..1000）；缺省 150（`timeline.CHUNK_FLUSH_MS`）。 */
  chunkFlushMs?: number;
  /**
   * 归档周期保底间隔（ms）；缺省 5000（`timeline.archive_interval_ms`）。
   *
   * 长 run 期间没有 `journal.close()`，只靠 run 终态触发的话 `timeline_head` 会一直停在 0。
   * 这个值是**同一会话两次自动归档之间的最小间隔**（不是「多久必须归档一次」）。
   * `0` ⇒ 关掉周期保底（只剩 run 终态触发）；归档失败只影响空间回收，不影响任何读写路径。
   */
  archiveIntervalMs?: number;
}
