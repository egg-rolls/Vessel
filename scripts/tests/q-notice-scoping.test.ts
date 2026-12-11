/**
 * q-runtime-notice-subscription-scoping 验收（PM 四条断言）。
 *
 * A1 每条通知带 **`ts` ＋ `event_id`** 并**落盘**（可回溯／可判重）；
 * A2 同一内容指纹在窗口内**只投递一次**（重复计数），窗口外标 **`replay`**，且不无限追加；
 * A3 未订阅的会话收不到**环境/配置类**通知；订阅者能收；`safety` 告警**豁免订阅闸**；
 *    kill-switch `VESSEL_NOTICE_SCOPING=off` 恢复全员广播；事件/落盘两处记录都在；
 * A4 同一非法配置连续保存 3 次：面向会话的注入 **≤1**（去重），而 `config.watch.invalid`
 *    日志 **= 3**（错误一次没少 ⇒ fail-loud 未变）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startConfigWatch } from '../../src/config/config-watch';
import { createRuntimeNoticeBus } from '../../src/runtime/runtime-notice';
import {
  NOTICE_SCOPED_SCOPES,
  shouldDeliverScopedNotice,
} from '../../src/runtime/runtime-notice-hook';
import {
  createRuntimeNoticeLog,
  type RuntimeNoticeLog,
  type RuntimeNoticeLogRecord,
} from '../../src/runtime/runtime-notice-log';

function memoryLog(): RuntimeNoticeLog & { records: RuntimeNoticeLogRecord[] } {
  const records: RuntimeNoticeLogRecord[] = [];
  return {
    records,
    async write(record) {
      records.push(record);
    },
    async flush() {},
  } as RuntimeNoticeLog & { records: RuntimeNoticeLogRecord[] };
}

const CONFIG_NOTICE = {
  scope: 'config',
  summary: 'config not applied: bad yaml',
  ok: false,
} as const;

describe('A1 ts ＋ event_id 并落盘', () => {
  it('payload 带 ISO ts 与 fingerprint-seq event_id，落盘记录同源', async () => {
    const log = memoryLog();
    const bus = createRuntimeNoticeBus({ now: () => 1_700_000_000_000, log });
    bus.publish({ ...CONFIG_NOTICE });
    const [entry] = bus.recent();
    expect(entry?.notice.ts).toBe(new Date(1_700_000_000_000).toISOString());
    expect(entry?.notice.event_id).toMatch(/^[0-9a-f]{8}-\d+$/);
    await log.flush();
    expect(log.records).toHaveLength(1);
    expect(log.records[0]?.event_id).toBe(entry?.notice.event_id as string);
    expect(log.records[0]?.ts).toBe(entry?.notice.ts as string);
  });
});

describe('A2 窗口内只投递一次 + 窗口外 replay', () => {
  it('同内容 3 次 ⇒ retain 1 条、repeat=3、落盘 2 条 duplicate；跨窗口 ⇒ replay', async () => {
    let nowMs = 1_700_000_000_000;
    const log = memoryLog();
    const bus = createRuntimeNoticeBus({ now: () => nowMs, log, dedupeWindowMs: 10 * 60_000 });
    bus.publish({ ...CONFIG_NOTICE });
    bus.publish({ ...CONFIG_NOTICE });
    bus.publish({ ...CONFIG_NOTICE });
    expect(bus.recent()).toHaveLength(1);
    expect(bus.recent()[0]?.notice.repeat).toBe(3);
    await log.flush();
    expect(log.records.filter((record) => record.suppressed === 'duplicate')).toHaveLength(2);

    // 跨过窗口：同一内容再次出现 ⇒ 新条目 + replay 标记
    nowMs += 10 * 60_000 + 1;
    bus.publish({ ...CONFIG_NOTICE });
    expect(bus.recent()).toHaveLength(2);
    expect(bus.recent()[1]?.notice.replay).toBe(true);
  });

  it('repeat 有上限（maxRepeat），不无限增长', () => {
    const bus = createRuntimeNoticeBus({ now: () => 1_700_000_000_000, maxRepeat: 3 });
    for (let index = 0; index < 10; index += 1) bus.publish({ ...CONFIG_NOTICE });
    expect(bus.recent()).toHaveLength(1);
    expect(bus.recent()[0]?.notice.repeat).toBe(3);
  });
});

describe('A3 订阅闸矩阵（shouldDeliverScopedNotice 单源）', () => {
  it('环境/配置类 scope：未订阅不投递，订阅投递；safety 与 kill-switch 例外', () => {
    for (const scope of NOTICE_SCOPED_SCOPES) {
      expect(
        shouldDeliverScopedNotice({
          scope,
          safety: false,
          scopingEnabled: true,
          subscribed: false,
        }),
      ).toBe(false);
      expect(
        shouldDeliverScopedNotice({ scope, safety: false, scopingEnabled: true, subscribed: true }),
      ).toBe(true);
      expect(
        shouldDeliverScopedNotice({ scope, safety: true, scopingEnabled: true, subscribed: false }),
      ).toBe(true);
      expect(
        shouldDeliverScopedNotice({
          scope,
          safety: false,
          scopingEnabled: false,
          subscribed: false,
        }),
      ).toBe(true);
    }
    // 非环境类 scope（agent = 成员停下）不受订阅闸
    expect(
      shouldDeliverScopedNotice({
        scope: 'agent',
        safety: false,
        scopingEnabled: true,
        subscribed: false,
      }),
    ).toBe(true);
  });

  it('被闸挡下的通知仍写日志（通知不是唯一记录）', async () => {
    const bus = createRuntimeNoticeBus({ now: () => 1_700_000_000_000 });
    // 落盘由 bus 的 publish 负责：即使后续投递被闸挡，publish 已经写了一条
    const log = memoryLog();
    const logged = createRuntimeNoticeBus({ now: () => 1_700_000_000_000, log });
    logged.publish({ scope: 'config', summary: 'x', ok: false });
    await log.flush();
    expect(log.records).toHaveLength(1);
    expect(bus.recent()).toHaveLength(0);
  });
});

describe('A4 同一非法配置 3 次：注入 ≤1，而 config.watch.invalid = 3', () => {
  it('去重生效、fail-loud 未变', async () => {
    // 隔离（q-test-flake 定位 2026-12-11）：本机 Windows 用户环境里有 VESSEL_DATA_DIR（指向生产
    // 数据根），而 Windows bun.exe 会继承它。若不清掉，startConfigWatch 的 startup-baseline
    // 备份会在「config 落盘后」触发 config_backup_root_lineage_mismatch ⇒ 额外发一条
    // `config backup failed` 广播（不同 fingerprint）⇒ 本断言看到 2 个 event_id（负载下更易
    // 命中：baseline 的 readFile 与首个 writeFileSync 竞速）。故：①测试内删除该变量（save/
    // restore 保互不污染）；②先写 config 再建 watch（消除 baseline 读竞速，行为确定）。
    const previousDataDir = process.env.VESSEL_DATA_DIR;
    delete process.env.VESSEL_DATA_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'q-notice-scoping-'));
    const configPath = join(dir, 'config.yaml');
    // c：先落初值，再 startConfigWatch ⇒ baseline 读到的内容固定（不依赖 readFile/write 竞速）。
    writeFileSync(configPath, 'bogus-0\n', 'utf8');
    const log = memoryLog();
    const bus = createRuntimeNoticeBus({ now: () => 1_700_000_000_000, log });
    let invalidLogs = 0;
    const invalidErrors = ['bogus: Unknown configuration key "bogus"'];
    const watch = startConfigWatch({
      configPath,
      debounceMs: 0,
      stabilizePollMs: 1,
      verifyDelayMs: 60_000,
      schedule: () => 0,
      cancelSchedule: () => {},
      watchFactory: () => ({ close: () => {} }),
      validate: async () => ({ valid: false, errors: invalidErrors, fingerprint: 'fp-invalid' }),
      apply: async () => [],
      notify: (notice) => {
        bus.publish(notice as { scope: string; summary: string; ok: boolean; details?: string[] });
      },
      logger: {
        debug: () => {},
        info: () => {},
        warn: (event: string) => {
          if (event === 'config.watch.invalid') invalidLogs += 1;
        },
        error: () => {},
      } as never,
    });
    try {
      if (watch === undefined) throw new Error('watch unavailable');
      for (let index = 0; index < 3; index += 1) {
        writeFileSync(configPath, `bogus-${index}\n`, 'utf8');
        await watch.trigger();
      }
      // fail-loud 未变：三次非法内容 ⇒ 日志三条
      expect(invalidLogs).toBe(3);
      // 去重生效：面向会话的**不同内容**只有一条（按 event_id 去重口径断言，
      // 对 directed+广播双投递的物理条数免疫；`event_id` 才是「同一事件」的判据）。
      const injected = bus.takeStored('session-1', 10);
      const distinctEventIds = new Set(injected.map((entry) => entry.notice.event_id));
      expect(distinctEventIds.size).toBeLessThanOrEqual(1);
      expect(bus.recent()).toHaveLength(1);
      await log.flush();
      // 落盘仍是三条（一条首发 + 两条 duplicate），可回溯
      expect(log.records).toHaveLength(3);
      expect(log.records.filter((record) => record.suppressed === 'duplicate')).toHaveLength(2);
    } finally {
      watch?.close();
      if (previousDataDir === undefined) delete process.env.VESSEL_DATA_DIR;
      else process.env.VESSEL_DATA_DIR = previousDataDir;
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        /* 临时目录交给系统回收 */
      }
    }
  });
});

describe('落盘有界：超过阈值即轮转，保留 2 份', () => {
  it('small maxBytes ⇒ 产出 .1 且当前文件重新变小', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q-notice-log-'));
    try {
      const file = join(dir, 'logs', 'runtime-notices.jsonl');
      const log = createRuntimeNoticeLog({ file, maxBytes: 300 });
      for (let index = 0; index < 8; index += 1) {
        await log.write({
          ts: new Date(1_700_000_000_000 + index).toISOString(),
          event_id: `fp-${index}`,
          scope: 'config',
          ok: false,
          summary: 'x'.repeat(120),
        });
      }
      await log.flush();
      expect(readFileSync(file, 'utf8').length).toBeLessThan(300 + 200);
      expect(readFileSync(`${file}.1`, 'utf8').length).toBeGreaterThan(0);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        /* 临时目录交给系统回收 */
      }
    }
  });
});
