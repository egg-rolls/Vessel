/**
 * usage-log 装配（q-gateway-run-level-usage-log·slice 2b）
 *
 * 把「写入器（slice 1）」＋「三钩子纯逻辑（slice 2a）」接到真实事件流上：
 * - `events.subscribe` 只做**转发**（`onEvent`），不在这里解释事件语义；
 * - 订阅侧异常由钩子内部兜住（`usage.log.hook_failed`），本层不吞不抛；
 * - `config.usageLog.enabled === false` ⇒ 返回 `undefined`（零副作用：不建目录、
 *   不订阅、不分配内存表）。
 *
 * 落点固定 `<dataDir>/usage/`（`TenantPaths.root`）；与 trace（`events/`）、
 * runs（`runs/`）分离，**不写三路径**。
 *
 * @module vessel/observability/usage-log-wiring
 */

import type { VesselConfig } from '../../packages/config/src/index';
import type { EventStream, Unsubscribe } from '../../packages/core/src/index';
import { logEvent } from '../../packages/serve/src/log-event';
import { usageLogConfigOf } from '../config/usage-log-settings';
import { createUsageLogWriter, type UsageLogWriter } from './usage-log';
import { createUsageLogHooks, type UsageLogHooks } from './usage-log-hooks';
import { createUsageLogPricing } from './usage-pricing';

/** 装配结果（bundle / 探针 / shutdown 消费）。 */
export interface UsageLogControl {
  hooks: UsageLogHooks;
  writer: UsageLogWriter;
  /**
   * 挂事件流（幂等：重复调用先退订旧的）。
   *
   * 工厂里 hooks 早于事件流构造，所以订阅必须晚一步；`close()` 会退订，
   * 调用方**不必**自己保存退订函数。
   */
  attach(events: EventStream): void;
  /** 等已排队的 append 完成；不抛（写入器内部 best-effort）。 */
  flush(): Promise<void>;
  /** 退订 + flush；幂等，失败不抛。 */
  close(): Promise<void>;
}

export interface CreateUsageLogOptions {
  config: VesselConfig;
  /** tenant 根目录（`TenantPaths.root`）→ 写入 `<root>/usage/`。 */
  dataDir: string;
  /** 事件出口；缺省时由 `attachUsageLogEvents` 随后挂（工厂里 events 晚于 hooks 构造）。 */
  events?: EventStream;
  /** 时钟注入（探针 / 测试）。 */
  now?: () => number;
  /** 环境注入（compaction 热旁路读取用；缺省 `process.env`）。 */
  env?: Record<string, string | undefined>;
}

function usageLogEmitter(): (
  level: 'warn' | 'info',
  event: string,
  fields: Record<string, unknown>,
) => void {
  return (level, event, fields) => logEvent(level, event, fields);
}

/**
 * 构造写入器 + 钩子（不订阅）。
 *
 * 工厂里 `summarizer`（compaction 用量）早于事件流创建，所以构造与订阅拆成两步；
 * 其它场景可直接传 `events`。
 */
export function createUsageLogRecorder(
  options: CreateUsageLogOptions,
): UsageLogControl | undefined {
  const config = usageLogConfigOf(options.config);
  if (config.enabled === false) return undefined;

  const emit = usageLogEmitter();
  const writer: UsageLogWriter = createUsageLogWriter({
    dataDir: options.dataDir,
    config,
    emit,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  // slice3b：计价端口与 core／usage 插件**同源**（同一份 `resolveModelPrices` 合并视图）；
  // 未配置任何价目 ⇒ undefined ⇒ 行里 pricing='unknown'、cost_estimate=null（禁 0）。
  const pricing = createUsageLogPricing({
    ...(options.config.pricing !== undefined ? { pricing: options.config.pricing } : {}),
    ...(options.config.models?.entries !== undefined
      ? { models: { entries: options.config.models.entries } }
      : {}),
  });
  const hooks = createUsageLogHooks({
    writer,
    emit,
    ...(pricing !== undefined ? { pricing } : {}),
  });

  let unsubscribe: Unsubscribe | undefined;
  let closed = false;

  const detach = (): void => {
    if (unsubscribe === undefined) return;
    try {
      unsubscribe();
    } catch {
      // best-effort
    }
    unsubscribe = undefined;
  };

  const control: UsageLogControl = {
    hooks,
    writer,
    attach: (events) => {
      detach();
      unsubscribe = events.subscribe((event) => {
        control.hooks.onEvent({
          type: event.type,
          data: event.data as Record<string, unknown>,
          // title 归因要按「最近 completed run」定值：事件 ts 是唯一时间来源。
          ...(typeof event.ts === 'number' ? { ts: event.ts } : {}),
        });
      });
    },
    flush: async () => {
      try {
        await writer.flush();
      } catch {
        // best-effort：写入器已自行降级；shutdown 不得因度量失败而中断。
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      detach();
      await control.flush();
    },
  };

  if (options.events !== undefined) control.attach(options.events);
  return control;
}

/**
 * 把钩子挂到事件流上（`control.attach` 的等价写法；退订由 `control.close()` 负责）。
 *
 * 只转发 `type` + `data`（钩子只读这两个字段）；事件形状零改动。
 */
export function attachUsageLogEvents(
  events: EventStream,
  control: Pick<UsageLogControl, 'attach'>,
): void {
  control.attach(events);
}
