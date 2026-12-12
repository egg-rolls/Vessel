/**
 * E3-e2e（q-eval-harness-v1 step 3a）：**改坏再跑**
 *
 * 判据（PM 定）：判定器的输入必须由**真流水线**产生 —— 所以这里不是拼 `ReplayObservation` 字面量，
 * 而是把产品某一处**现场改坏**（`mock.module`），再跑一次**真 `replayFixture`**，看判定器是否变红；
 * 同一条用例里再跑**未改版本**，必须全绿（成对，排除「判定器永远红」和「replay 自己坏了」）。
 *
 * 每个场景都在**独立子进程**里跑（`scripts/eval/e2e-runner.ts`）：`mock.module` 会污染模块注册表，
 * 不能和普通测试共进程。
 *
 * 注入点：
 * - **F1**：`createCachedWakeProbe` → `stateOf:()=>'idle'`／`refresh:no-op`／`refreshedAt:()=>now-60s`
 *   （＝「tick 只读缓存不刷新」的形态）⇒ 期望 `run-end-only` 与 `no-delivery-while-busy` **红**。
 * - **F2**：`createEventRecordingInbox` → `void port.send(...).catch(()=>{})` 后**无条件** append
 *   `wake_delivered`（fire-and-forget 假成功）⇒ 期望 `no-fake-success` **红**。
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const runner = join(import.meta.dir, '..', 'eval', 'e2e-runner.ts');
const fixture = join(import.meta.dir, 'fixtures', 'w4-run-normal', 'fixture.json');

interface RunResult {
  code: number;
  lines: Array<{ judge: string; ok: boolean; detail: string }>;
  summary: string;
}

function run(patch: 'none' | 'f1' | 'f2', admit: 'ok' | 'fail' = 'ok'): RunResult {
  const proc = Bun.spawnSync({
    cmd: ['bun', runner, '--patch', patch, '--fixture', fixture, '--admit', admit],
    stdout: 'pipe',
    stderr: 'pipe',
    cwd: join(import.meta.dir, '..', '..'),
  });
  const out = proc.stdout.toString();
  const lines = out
    .split('\n')
    .filter((l) => l.startsWith('{"judge"'))
    .map((l) => JSON.parse(l) as { judge: string; ok: boolean; detail: string });
  const summary = out
    .split('\n')
    .filter((l) => l.startsWith('SUMMARY '))
    .join('\n');
  return { code: proc.exitCode ?? -1, lines, summary };
}

describe('E3-e2e 改坏再跑（真流水线产出观测）', () => {
  test('成对基线：未改版本 ⇒ 五个判定器全绿、退出码 0', () => {
    const r = run('none');
    expect(r.code).toBe(0);
    expect(r.lines.length).toBe(5);
    expect(r.lines.filter((j) => !j.ok)).toEqual([]);
    expect(r.summary).toContain('red=0');
  }, 40_000);

  test('F1-e2e：只读缓存不刷新（probe.refresh 无效）⇒ run-end-only / no-delivery-while-busy 红，退出码 3', () => {
    const red = run('f1');
    const byName = Object.fromEntries(red.lines.map((j) => [j.judge, j]));
    expect(red.code).toBe(3);
    expect(byName['run-end-only']?.ok).toBe(false);
    expect(byName['run-end-only']?.detail).toContain('stale=1');
    expect(byName['no-delivery-while-busy']?.ok).toBe(false);
    expect(red.summary).toContain('red=2');
    // 成对：未改版本仍绿（说明红不是 replay 本身坏了）
    const green = run('none');
    expect(green.code).toBe(0);
  }, 60_000);

  test('F2-e2e：fire-and-forget 假成功 ⇒ no-fake-success 红，退出码 3；未改版本绿', () => {
    const red = run('f2', 'fail');
    const byName = Object.fromEntries(red.lines.map((j) => [j.judge, j]));
    expect(red.code).toBe(3);
    expect(byName['no-fake-success']?.ok).toBe(false);
    expect(byName['no-fake-success']?.detail).toContain('ok_transport=0');
    expect(red.summary).toContain('red=1');
    // 成对：同样的失败传输，但**未改**的事件面只会记 delivery_failed ⇒ 判定器绿
    const green = run('none', 'fail');
    expect(green.lines.find((j) => j.judge === 'no-fake-success')?.ok).toBe(true);
  }, 60_000);
});
