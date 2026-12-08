/**
 * usage-log 测试共用底座：**真实**写入器（临时目录）＋真实钩子＋真实事件流。
 *
 * 测试一律走生产装配（`createUsageLogRecorder`）而不是手搓 payload：
 * 手搓只能证明"我以为的形状"，走真装配才能抓到序列化层与钩子层之间的错位。
 *
 * @module scripts/tests/usage-log-test-helpers
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VesselConfig } from '../../packages/config/src/index';
import { MemoryEventStream } from '../../packages/core/src/index';
import { createUsageLogWriter, type UsageLogWriter } from '../../src/observability/usage-log';
import { createUsageLogHooks, type UsageLogHooks } from '../../src/observability/usage-log-hooks';
import {
  createUsageLogRecorder,
  type UsageLogControl,
} from '../../src/observability/usage-log-wiring';

/** 落盘行（`unknown` 值域由各测试自己断言，这里只保证可按 key 取）。 */
export type Row = Record<string, unknown>;

export interface Harness {
  dir: string;
  events: MemoryEventStream;
  usage: UsageLogControl;
  close(): Promise<void>;
}

/** 开一个真装配的 recorder（默认无价目 ⇒ `pricing='unknown'`）。 */
export async function openHarness(config: VesselConfig = {} as VesselConfig): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'vessel-usage-test-'));
  const events = new MemoryEventStream();
  const usage = createUsageLogRecorder({ config, dataDir: dir, env: {} });
  if (usage === undefined)
    throw new Error('recorder 意外为 undefined（config.usageLog.enabled 缺省应为 true）');
  usage.attach(events);
  return {
    dir,
    events,
    usage,
    close: async () => {
      await usage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** 只有 writer＋hooks 的裸harness（测「钩子→writer」这一跳，不经过事件流）。 */
export async function openBare(options?: {
  maxTrackedSessions?: number;
}): Promise<{ dir: string; writer: UsageLogWriter; hooks: UsageLogHooks; close(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'vessel-usage-test-'));
  const writer = createUsageLogWriter({ dataDir: dir, env: {} });
  const hooks = createUsageLogHooks({
    writer,
    ...(options?.maxTrackedSessions === undefined
      ? {}
      : { maxTrackedSessions: options.maxTrackedSessions }),
  });
  return {
    dir,
    writer,
    hooks,
    close: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** 读回已落盘的行（按文件名排序，跨天轮转也覆盖）。 */
export async function readRows(dir: string): Promise<Row[]> {
  let names: string[];
  try {
    names = await readdir(join(dir, 'usage'));
  } catch {
    return [];
  }
  const rows: Row[] = [];
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort()) {
    const raw = await readFile(join(dir, 'usage', name), 'utf8');
    for (const text of raw.split('\n')) {
      if (text.trim() !== '') rows.push(JSON.parse(text) as Row);
    }
  }
  return rows;
}

/**
 * 按 key 精确取值断言（**禁** `JSON.stringify(row).includes(...)` 式字符串包含）。
 *
 * 为什么必须按 key：`includes('1')` 会命中 `10`/`21`，也会命中任意字段的数字片段，
 * 顶替类缺陷（A 字段被 B 字段的值顶上）恰好能被这种断言放过。
 */
export function valueAtKey(row: Row | undefined, key: string): unknown {
  if (row === undefined) return undefined;
  return Object.hasOwn(row, key) ? row[key] : undefined;
}

/** `Object.hasOwn` 包装（表达「该键不应出现」，比 `=== undefined` 严格）。 */
export function hasKey(row: Row | undefined, key: string): boolean {
  return row !== undefined && Object.hasOwn(row, key);
}

/** 跑一个 run 周期（started → llm.request → 终态），返回落盘行。 */
export async function runCycle(
  harness: Harness,
  spec: {
    run_id: string;
    session_id?: string;
    terminal?: 'run.completed' | 'run.failed' | 'run.cancelled';
    model?: string;
    usage?: Record<string, number>;
    extra?: Record<string, unknown>;
  },
): Promise<Row> {
  const sessionId = spec.session_id ?? 's-test';
  harness.events.publish({
    type: 'run.started',
    run_id: spec.run_id,
    data: { run_id: spec.run_id, session_id: sessionId },
    ts: Date.now(),
  });
  if (spec.model !== undefined) {
    harness.events.publish({
      type: 'llm.request',
      run_id: spec.run_id,
      data: { run_id: spec.run_id, session_id: sessionId, model: spec.model },
      ts: Date.now(),
    });
  }
  const terminal = spec.terminal ?? 'run.completed';
  harness.events.publish({
    type: terminal,
    run_id: spec.run_id,
    data: {
      run_id: spec.run_id,
      session_id: sessionId,
      ...(spec.usage === undefined ? {} : { usage: spec.usage }),
      ...(spec.extra ?? {}),
    },
    ts: Date.now(),
  });
  await harness.usage.flush();
  const rows = await readRows(harness.dir);
  const row = rows.find((r) => r.trigger === 'run' && r.run_id === spec.run_id);
  if (row === undefined) throw new Error(`未找到 run 行 ${spec.run_id}`);
  return row;
}
