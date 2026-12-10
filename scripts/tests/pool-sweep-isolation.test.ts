/**
 * q-pool-sweep-isolation-breach —— ①四处 pool 锚接线源码锁 ②池清扫 owned 判定的实例域守卫。
 *
 * 事故（2026-12-10 12:49Z，canary 证据 08-incident-pool-sweep.md）：隔离 scratch gateway start
 * 的 `sweepDisabledPool` 读**生产** `~/.vessel/engine-pool`，把共享 routing manifest 里的
 * 生产在活 engine 判「上一纪元 owned」⇒ terminate 2 个（0-2s 自重建）。
 *
 * 本文件锁两件事（改坏即红）：
 * A. **接线**：gateway poolDir / gateway sweepPoolDir / bootstrap(node · mode=pool) /
 *    stop poolDirFor 四处**一律**经 `getEnginePoolRoot()` 派生，禁止再用 `getUserConfigDir()`
 *    直接拼 `engine-pool[-instance]`（旧写法＝隔离缝击穿的唯一入口）。
 * B. **第二因守卫（实例域）**：`routing.json` 增 additive `pool_dir`（gateway 唯一写者）；
 *    清扫时归一化比较该字段与本次目标池目录——
 *    - 相等 ⇒ 照旧 owned 判定（正控：隔离池可清）；
 *    - 不等 ⇒ **跨实例域 manifest ⇒ 整池零写零杀**，全部计 external（负控②）；
 *    - 字段缺失（pre-fix legacy routing）⇒ 旧行为逐字（生产回归不变）。
 *
 * 纪律：本测试全部在仓外 os.tmpdir() 构造；「engine」是**本测试自己 spawn 的子进程**
 * （绝不 taskkill 他人/生产进程）；零生产目录读写。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isProcessAlive } from '../../src/gateway/pid';
import { sweepDisabledPool } from '../../src/gateway/pool-supervisor';

const REPO = path.resolve(import.meta.dir, '../..');

function source(relative: string): string {
  return readFileSync(path.join(REPO, relative), 'utf8');
}

describe('A · 四处 pool 锚接线源码锁（禁 getUserConfigDir() 直拼池目录）', () => {
  const joinViaHelper = /path\.join\(\s*getEnginePoolRoot\(\),/;
  const legacyPoolExpr = /getUserConfigDir\(\),\s*\n\s*(?:poolInstance|sweepInstance)/;

  it('gateway-command.ts：poolDir 与 sweepPoolDir 两处均经 getEnginePoolRoot()', () => {
    const text = source('src/cli/commands/gateway/gateway-command.ts');
    expect((text.match(/getEnginePoolRoot\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(joinViaHelper.test(text)).toBe(true);
    // 旧写法（事故根因）：getUserConfigDir() 后紧跟 instance 分支拼 engine-pool[-instance]。
    expect(legacyPoolExpr.test(text)).toBe(false);
  });

  it('bootstrap.ts：node 侧 mode=pool 的 poolDir 经 getEnginePoolRoot()', () => {
    const text = source('src/runtime/bootstrap.ts');
    expect(joinViaHelper.test(text)).toBe(true);
    expect(legacyPoolExpr.test(text)).toBe(false);
  });

  it('stop-command.ts：poolDirFor 经 getEnginePoolRoot()', () => {
    const text = source('src/cli/commands/fleet/stop-command.ts');
    expect(joinViaHelper.test(text)).toBe(true);
    expect(/path\.join\(\s*getUserConfigDir\(\),/.test(text)).toBe(false);
  });
});

// ── B · 清扫实例域守卫 ────────────────────────────────────────

const TMP_ROOT = path.join(os.tmpdir(), `vessel-psiso-${process.pid}-${Date.now()}`);
const ENGINE_PORT = 29999; // 无人监听：dialControl 立即 refused，走宽限/强杀兜底
const spawned: Array<{ pid: number; stop: () => void }> = [];

function spawnDummyEngine(): number {
  const child = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const pid = child.pid;
  spawned.push({
    pid,
    stop: () => {
      try {
        child.kill();
      } catch {
        // 已被清扫杀掉 ⇒ benign
      }
    },
  });
  return pid;
}

function makePool(name: string): { poolDir: string; enginesDir: string } {
  const poolDir = path.join(TMP_ROOT, name, 'engine-pool');
  const enginesDir = path.join(poolDir, 'engines');
  mkdirSync(enginesDir, { recursive: true });
  return { poolDir, enginesDir };
}

function writeEngineState(enginesDir: string, id: string, pid: number): void {
  writeFileSync(
    path.join(enginesDir, `${id}.json`),
    JSON.stringify({
      v: 1,
      id,
      pid,
      port: ENGINE_PORT,
      control_token: 'control-token-test',
      data_token: 'data-token-test',
      version: '3.1.0-test',
      started_at: Date.now(),
    }),
  );
}

function writeRouting(enginesDir: string, ids: readonly string[], poolDirField?: string): string {
  const routingPath = path.join(path.dirname(enginesDir), 'routing.json');
  writeFileSync(
    routingPath,
    JSON.stringify({
      v: 1,
      epoch: 'epoch-test',
      revision: 1,
      updated_at: Date.now(),
      engines: ids.map((id) => ({
        id,
        port: ENGINE_PORT,
        data_token: 'data-token-test',
        status: 'ready',
      })),
      ...(poolDirField !== undefined ? { pool_dir: poolDirField } : {}),
    }),
  );
  return routingPath;
}

async function waitDead(pid: number, budgetMs = 12_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isProcessAlive(pid);
}

afterAll(() => {
  for (const entry of spawned) entry.stop();
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('B · 池清扫 owned 判定 · 实例域守卫', () => {
  it('正控（同域·含 pool_dir）：隔离池 owned engine 被清（隔离池可清）', async () => {
    const { poolDir, enginesDir } = makePool('same-domain');
    const pid = spawnDummyEngine();
    writeEngineState(enginesDir, 'e-same-domain', pid);
    writeRouting(enginesDir, ['e-same-domain'], poolDir);

    const result = await sweepDisabledPool({ poolDir });

    expect(result.terminated).toBe(1);
    expect(result.external).toBe(0);
    expect(await waitDead(pid)).toBe(true);
  }, 40_000);

  it('回归（legacy 无 pool_dir）：旧行为逐字——manifest 内 engine 仍判 owned 并清（生产不变）', async () => {
    const { poolDir, enginesDir } = makePool('legacy');
    const pid = spawnDummyEngine();
    writeEngineState(enginesDir, 'e-legacy', pid);
    writeRouting(enginesDir, ['e-legacy']);

    const result = await sweepDisabledPool({ poolDir });

    expect(result.terminated).toBe(1);
    expect(await waitDead(pid)).toBe(true);
  }, 40_000);

  it('负控②：routing 记录的 pool_dir 属他实例域 ⇒ 永不杀（活进程留置，external）', async () => {
    const { poolDir, enginesDir } = makePool('cross-domain');
    const pid = spawnDummyEngine();
    writeEngineState(enginesDir, 'e-cross-domain', pid);
    const foreignPoolDir = path.join(TMP_ROOT, 'other-instance', 'engine-pool');
    const routingPath = writeRouting(enginesDir, ['e-cross-domain'], foreignPoolDir);

    const result = await sweepDisabledPool({ poolDir });

    expect(result.terminated).toBe(0);
    expect(result.external).toBeGreaterThanOrEqual(1);
    // 零写零杀：活进程仍在、状态文件与他域 routing 都还在（不删、不占为他域写者）。
    expect(isProcessAlive(pid)).toBe(true);
    expect(readFileSync(path.join(enginesDir, 'e-cross-domain.json'), 'utf8')).toContain(
      'e-cross-domain',
    );
    expect(readFileSync(routingPath, 'utf8')).toContain('pool_dir');
  }, 40_000);

  it('负控②-删：跨域池无 engine 状态时也不删他域 routing.json（零写）', async () => {
    const { poolDir, enginesDir } = makePool('cross-domain-empty');
    const foreignPoolDir = path.join(TMP_ROOT, 'other-instance2', 'engine-pool');
    const routingPath = writeRouting(enginesDir, [], foreignPoolDir);

    const result = await sweepDisabledPool({ poolDir });

    expect(result.terminated).toBe(0);
    expect(readFileSync(routingPath, 'utf8')).toContain('other-instance2');
  }, 40_000);
});
