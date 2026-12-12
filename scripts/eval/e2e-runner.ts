#!/usr/bin/env bun
/**
 * E3-e2e runner（q-eval-harness-v1 step 3a）
 *
 * 目的：让判定器的输入**由真流水线产生**，而不是拼字面量。
 * 做法：在**同一个进程**里先 `mock.module` 把产品某一处**改坏**（现场注入，不 `git revert`），
 * 再动态 import 真 `replayFixture` 跑一次真装配，最后打印判定器结果。
 *
 * 用法：
 *   bun scripts/eval/e2e-runner.ts --patch none|f1|f2 --fixture <fixture.json> [--admit fail]
 *
 * 退出码：0＝判定器**全部绿**；3＝至少一条红（红样例期望拿到这个）；1＝运行错误。
 *
 * ⚠ 只在**子进程**里跑：`mock.module` 会污染模块注册表，不能和普通测试共用进程。
 */
import { mock } from 'bun:test';

const argv = process.argv.slice(2);
const arg = (n: string, d?: string): string | undefined => {
  const i = argv.indexOf(`--${n}`);
  return i < 0 ? d : argv[i + 1];
};
const patch = arg('patch', 'none') as 'none' | 'f1' | 'f2';
const fixturePath = arg('fixture');
const admitMode = (arg('admit', 'ok') as 'ok' | 'fail') ?? 'ok';
if (fixturePath === undefined) {
  console.error('usage: --patch none|f1|f2 --fixture <fixture.json> [--admit ok|fail]');
  process.exit(1);
}

const rtHref = new URL(
  '../../plugins/context/doc-subscription/src/wake-runtime.ts',
  import.meta.url,
).href;

if (patch !== 'none') {
  // 先拿到真实模块的内容（后面 spread 进去），再整体替换注册表项
  const real = await import(rtHref);
  mock.module(rtHref, () => {
    if (patch === 'f1') {
      // F1 红样例：把「缓存 probe」改坏 —— 只读缓存、永不刷新、`refreshed_at` 停在很久以前。
      // 等价于把 tick 里的 refresh 拿掉（产品修复前就是这个形态）。
      return {
        ...real,
        createCachedWakeProbe: () => ({
          stateOf: () => 'idle',
          wakingByOther: () => false,
          refresh: async () => undefined,
          refreshedAt: () => Date.now() - 60_000,
        }),
      };
    }
    // F2 红样例：把事件面 inbox 改回 fire-and-forget —— 传输失败也记 `wake_delivered`。
    return {
      ...real,
      createEventRecordingInbox: (
        port: { send: (...a: unknown[]) => Promise<{ ok: boolean }> } | undefined,
        append: (row: Record<string, unknown>) => void,
      ) => ({
        deliver(target: string, body: string) {
          // 旧写法：不等结果、错误吞掉
          void port?.send(target, body, undefined).catch(() => undefined);
          // 旧后果：闸门 `woken` 被当成「已送达」直接写进事件面
          append({
            ts: Date.now(),
            event: 'wake_delivered',
            kind: 'wake',
            outcome: 'woken',
            id: 'card-1',
            target,
            channel: 'inbox',
          });
          void body;
        },
      }),
    };
  });
}

const { replayFixture, judgeAll } = await import('./replay');
const { readFixture } = await import('./fixture');
const fixture = readFixture(fixturePath);
const obs = await replayFixture(fixture, { busyMs: 200, waitMs: 4_000, admitMode });
const judgements = judgeAll(obs);
for (const j of judgements) console.log(JSON.stringify(j));
const red = judgements.filter((j) => !j.ok);
console.log(
  `SUMMARY patch=${patch} admit=${admitMode} red=${red.length} delivered=${obs.events.filter((e) => e.event === 'wake_delivered').length} ok_transport=${obs.transport.filter((t) => t.ok).length}`,
);
process.exit(red.length === 0 ? 0 : 3);
