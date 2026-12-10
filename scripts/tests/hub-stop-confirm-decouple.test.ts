/**
 * q-hub-stop-confirm-timeout-partial 回归（P2·T-stop）。
 *
 * 实证（ops 11:07Z 失败腿·docs/dev/ops/restart-failure-leg-2026-12-09.md）：
 * 同日两条重启腿（相隔 3.5h）都栽在同一处 ——
 * `failed to stop hub hub (pid …): not confirmed stopped within 5000ms`
 * ⇒ `status=partial` ⇒ `stop failed; NOT starting (no double-run)`。
 * platform 每条腿都 `verified/stopped`，卡住的只有 hub：hub 的停止确认超时被等价成
 * 「整个 stop 失败」，否决了 platform/node 的 start（真实重启因此常落 partial）。
 *
 * 修向（行为变更 owner 已认可·additive 仅 restart-criteria.ts＋restart-command.ts）：
 * ① 停止接缝对 hub-only 未确认**照旧 fail-loud**（failedChildren kind:'hub'，不静默也不强杀）；
 * ② restart 硬闸只在残留集**含 platform/node** 时否决 start；hub-only ⇒ warn＋继续 start
 *    （hub 交给 beginHub 的活 hub adopt，不 spawn 第二个 ⇒ no-double-run 不变）；
 * ③ 被延后 adopt 的 hub 在 lifecycle 判据里是 `skipped(deferred)`，不是 `unknown`
 *    （不是「重启未验证」的假失败；也防调用方拿 exit 1 触发第二轮重启）；
 * ④ 负控：node/platform 残留仍必须否决 start（P0-stop-restart-failloud 红线不退让）。
 *
 * 隔离：纯 scratch（mkdtemp）＋内存 mock（terminate 恒 false 制造「确认超时」），
 * 不起真实网络、不碰生产端口/数据根、不 kill 任何真实进程（目标 pid 用本测试进程自身）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockStartOnStuckStop } from '../../src/cli/commands/fleet/restart-command';
import {
  deferredHubOnlyStuck,
  deferredHubVerdicts,
  type LifecycleComponentState,
  type LifecycleComponentVerdict,
  overallLifecycleStatus,
  skippedLifecycleVerdict,
  stuckStoppedComponents,
} from '../../src/cli/commands/fleet/restart-criteria';
import { NodeSupervisor, stopSpawnedChildren } from '../../src/gateway/node-supervisor';

const scratchDirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bs-hub-confirm-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of scratchDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** 一个「活着」的 hub 基线（pid 用本测试进程自身：判活为真，永不被杀）。 */
function liveHub(startedAt = String(Date.now() - 60_000)): LifecycleComponentState {
  return { kind: 'hub', name: 'hub', pid: process.pid, started_at: startedAt, owned: true };
}

function deadPid(): number {
  return 999_999_999; // 不可能存在（isProcessAlive → false）。
}

/** hub.lock 形状（HubLockFile：pid＋started_at epoch 毫秒）。 */
function writeHubLock(hubDir: string, pid: number, startedAt: number): void {
  mkdirSync(hubDir, { recursive: true });
  writeFileSync(join(hubDir, 'hub.lock'), `${JSON.stringify({ pid, started_at: startedAt })}\n`, {
    mode: 0o600,
  });
}

describe('① 停止接缝：hub 确认超时 ⇒ fail-loud（不静默·不强杀）', () => {
  it('hub-only 确认超时 ⇒ failedChildren kind:hub + 原因带预算；终止只发一次且 force=false', async () => {
    const root = scratch();
    const gatewayDataDir = join(root, 'platform');
    const hubDataDir = join(root, 'hub');
    const pid = process.pid; // 目标「仍活」＝本测试进程自身，永不被杀
    const startedAt = Date.now() - 60_000;
    mkdirSync(gatewayDataDir, { recursive: true });
    writeHubLock(hubDataDir, pid, startedAt);
    // manifest hub 条目（归属复核＝hub.lock 的 pid＋started_at 逐字匹配）。
    writeFileSync(
      join(gatewayDataDir, 'platform-children.json'),
      `${JSON.stringify({
        v: 1,
        children: [
          {
            node_id: 'hub',
            name: 'hub',
            pid,
            data_dir: hubDataDir,
            started_at: String(startedAt),
            kind: 'hub',
          },
        ],
      })}\n`,
    );

    let terminateCalls = 0;
    const result = await stopSpawnedChildren({
      gatewayDataDir,
      platform: 'linux', // 绕开 win32 taskkill 分支：断言不触真实进程
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      sleep: async () => undefined,
      timeoutMs: 80, // 预算收窄制造「确认超时」，不真等 5s
      terminate: async () => {
        terminateCalls += 1;
        return false;
      },
    });

    // 停止接缝本身**行为不变**：确认不了就如实报失败（这才是 fail-loud 的正面证据）。
    expect(result.stopped).toBe(0);
    expect(result.failed).toBe(1);
    const failed = result.failedChildren ?? [];
    expect(failed).toHaveLength(1);
    expect(failed[0]?.kind).toBe('hub');
    expect(failed[0]?.pid).toBe(pid);
    expect(failed[0]?.reason).toContain('80ms');
    // 非 force ⇒ 只有一次终止尝试（不强杀、不补发）。
    expect(terminateCalls).toBe(1);

    // 同一基线在 restart 判据里的残留集：只有 hub ⇒ 新判据命中（解耦的前提）。
    const before = [liveHub(String(startedAt))];
    const stuck = stuckStoppedComponents(before);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]?.kind).toBe('hub');
    expect(deferredHubOnlyStuck(stuck)).toBe(true);
  });
});

describe('② 判据单源 deferredHubOnlyStuck：只有 hub 残留才解耦', () => {
  it('空集／hub-only／含 platform 或 node ⇒ 判定如谱', () => {
    expect(deferredHubOnlyStuck([])).toBe(false);
    expect(deferredHubOnlyStuck([{ kind: 'hub', name: 'hub', pid: 1 }])).toBe(true);
    expect(
      deferredHubOnlyStuck([
        { kind: 'hub', name: 'hub', pid: 1 },
        { kind: 'hub', name: 'hub-2', pid: 2 },
      ]),
    ).toBe(true);
    expect(deferredHubOnlyStuck([{ kind: 'node', name: 'a', pid: 1 }])).toBe(false);
    expect(deferredHubOnlyStuck([{ kind: 'platform', name: 'default', pid: 1 }])).toBe(false);
    // 负控（no-double-run 红线）：hub 之外还有活 node/platform ⇒ 不解耦。
    expect(
      deferredHubOnlyStuck([
        { kind: 'hub', name: 'hub', pid: 1 },
        { kind: 'node', name: 'a', pid: 2 },
      ]),
    ).toBe(false);
    expect(
      deferredHubOnlyStuck([
        { kind: 'platform', name: 'default', pid: 1 },
        { kind: 'hub', name: 'hub', pid: 2 },
      ]),
    ).toBe(false);
  });

  it('stuckStoppedComponents 真实存活判据：活 hub 进残留集，死 pid 不进（空集 ⇒ 不解耦）', () => {
    expect(stuckStoppedComponents([liveHub()])).toHaveLength(1);
    expect(
      stuckStoppedComponents([
        { kind: 'hub', name: 'hub', pid: 999_999_999, started_at: '1', owned: true },
      ]),
    ).toHaveLength(0);
    expect(deferredHubOnlyStuck(stuckStoppedComponents([liveHub()]))).toBe(true);
    expect(
      deferredHubOnlyStuck(stuckStoppedComponents([{ kind: 'hub', name: 'hub', owned: true }])),
    ).toBe(false); // 无 pid（未运行）⇒ 不是残留
  });
});

describe('③ restart 硬闸 blockStartOnStuckStop：hub-only 解耦，node/platform 仍否决', () => {
  function runGate(before: readonly LifecycleComponentState[]): {
    code: number | undefined;
    lines: string;
  } {
    const lines: string[] = [];
    const code = blockStartOnStuckStop({
      command: 'restart',
      before,
      print: (line) => lines.push(line),
      printErr: (line) => lines.push(line),
    });
    return { code, lines: lines.join('\n') };
  }

  it('正控：hub-only 残留 ⇒ 放行（undefined）＋warn 延后 adopt，不喊 NOT starting', () => {
    const { code, lines } = runGate([liveHub()]);
    expect(code).toBeUndefined();
    expect(lines).toContain('hub unconfirmed; deferring hub to adopt, starting main resources');
    expect(lines).toContain('no-double-run');
    expect(lines).not.toContain('NOT starting');
  });

  it('负控：node 残留仍硬拦（exit 1＋NOT starting＋人工指引）', () => {
    const { code, lines } = runGate([
      { kind: 'node', name: 'a', pid: process.pid, started_at: '1', owned: true },
    ]);
    expect(code).toBe(1);
    expect(lines).toContain('NOT starting (old process still running');
    expect(lines).toContain('still running after stop');
    expect(lines).toContain('NOT force-killed');
  });

  it('负控：platform 残留仍硬拦', () => {
    const { code, lines } = runGate([
      { kind: 'platform', name: 'default', pid: process.pid, started_at: '1', owned: true },
    ]);
    expect(code).toBe(1);
    expect(lines).toContain('NOT starting (old process still running');
  });

  it('负控：hub＋node 混合残留 ⇒ 不解耦（hub 不能给 node 兜底）', () => {
    const { code, lines } = runGate([
      liveHub(),
      { kind: 'node', name: 'a', pid: process.pid, started_at: '1', owned: true },
    ]);
    expect(code).toBe(1);
    expect(lines).toContain('NOT starting (old process still running');
  });

  it('空集（全停成/未运行）⇒ 放行且零输出（旧行为零变化）', () => {
    const { code, lines } = runGate([]);
    expect(code).toBeUndefined();
    expect(lines).toBe('');
  });
});

describe('④ 判据回报：延后 adopt 的 hub = skipped(deferred)，不是 unknown 假失败', () => {
  const hubUnknown: LifecycleComponentVerdict = {
    kind: 'hub',
    name: 'hub',
    verdict: 'unknown',
    reason: 'pid+started_at unchanged',
    pid_before: process.pid,
    pid_after: process.pid,
  };
  const platformVerified: LifecycleComponentVerdict = {
    kind: 'platform',
    name: 'default',
    verdict: 'verified',
  };
  const nodeVerified: LifecycleComponentVerdict = { kind: 'node', name: 'a', verdict: 'verified' };

  it('hub 仍活＋判据 unknown ⇒ 降级 skipped(deferred)，整体可 complete（无假失败）', () => {
    const mapped = deferredHubVerdicts([platformVerified, nodeVerified, hubUnknown], liveHub());
    expect(mapped[2]?.verdict).toBe('skipped');
    expect(mapped[2]?.reason ?? '').toContain('deferred');
    expect(mapped[2]?.reason ?? '').toContain('hub stop unconfirmed');
    expect(overallLifecycleStatus(mapped)).toBe('complete');
  });

  it('hub 进程已死（没人接管）⇒ 保持 unknown，整体仍红（不假成功）', () => {
    const mapped = deferredHubVerdicts([platformVerified, nodeVerified, hubUnknown], {
      kind: 'hub',
      name: 'hub',
      pid: deadPid(),
      started_at: '1',
      owned: true,
    });
    expect(mapped[2]?.verdict).toBe('unknown');
    expect(overallLifecycleStatus(mapped)).toBe('unknown');
  });

  it('hub 真重启（pid 变更 ⇒ verified）⇒ 原样保留 verified', () => {
    const mapped = deferredHubVerdicts(
      [platformVerified, { ...hubUnknown, verdict: 'verified', pid_after: process.pid + 1 }],
      liveHub(),
    );
    expect(mapped[1]?.verdict).toBe('verified');
  });

  it('基线无 hub / hub 未带 pid ⇒ 不加工（其它组件判定零变化）', () => {
    expect(deferredHubVerdicts([platformVerified], undefined)).toEqual([platformVerified]);
    expect(
      deferredHubVerdicts([platformVerified, hubUnknown], {
        kind: 'hub',
        name: 'hub',
        owned: true,
      }),
    ).toEqual([platformVerified, hubUnknown]);
  });

  it('skipped(deferred) 与既有 skipped 词汇同形（脚本可判）', () => {
    const deferred = skippedLifecycleVerdict('hub', 'hub', 'deferred (x)');
    expect(deferred).toEqual({
      kind: 'hub',
      name: 'hub',
      verdict: 'skipped',
      reason: 'deferred (x)',
    });
  });
});

/**
 * ⑥ no-double-run 的根：hub 仍活 ⇒ 平台 start 的 `beginHub` 走 adopt（一次 spawn 都不发）。
 * 这是「hub-only 放行 start」安全的前提（不是假设）：活 `hub.lock`（pid 存活）即命中 adopt 分支。
 */
describe('⑥ no-double-run 根：活 hub ⇒ beginHub adopt、不 spawn 第二个 hub', () => {
  it('hub.lock 活记录 ⇒ adopted:true 且 spawn 零调用', async () => {
    const root = scratch();
    const gatewayDataDir = join(root, 'platform');
    const hubDataDir = join(root, 'hub');
    mkdirSync(gatewayDataDir, { recursive: true });
    writeHubLock(hubDataDir, process.pid, Date.now() - 60_000);

    let spawnCalls = 0;
    const supervisor = new NodeSupervisor({
      gatewayDataDir,
      env: {},
      execPath: process.execPath,
      entryPath: '/nonexistent/vessel-entry.js',
      spawn: (() => {
        spawnCalls += 1;
        throw new Error('spawn must not be called when a live hub is adopted');
      }) as unknown as typeof Bun.spawn,
      sleep: async () => undefined,
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      terminate: async () => true,
    });

    const result = await supervisor.beginHub({ dataDir: hubDataDir });
    expect(result.ok).toBe(true);
    expect(result.ok ? result.adopted : false).toBe(true);
    expect(spawnCalls).toBe(0);
  });
});

/**
 * ⑤ 调用方接线（结构回归）：三处 `stopCode !== 0` 分支都先算 hub-only 判据；
 * --keep-platform 的 start 段补上「hub 仍活 ⇒ 不 spawn」漏点；fail-loud 字面量保留。
 */
describe('⑤ restart-command 接线（结构回归·改坏即红）', () => {
  const src = readFileSync(
    join(import.meta.dir, '../..', 'src/cli/commands/fleet/restart-command.ts'),
    'utf8',
  );

  it('三处 stopCode!==0 分支都走 hub-only 判据（--keep-platform／顶层／--self）', () => {
    expect(src.split('deferredHubOnlyStuck(stuckStoppedComponents(before))').length - 1).toBe(3);
  });

  it('三处最终判据都做 deferred hub 降级（不把 adopt 成假失败）', () => {
    expect(src.split('deferredHubVerdicts(').length - 1).toBeGreaterThanOrEqual(3);
  });

  it('--keep-platform 启段补漏点：hub 仍活 ⇒ 跳过 startHubStep（否则 stop 失败点被挪到 start）', () => {
    const hubBeforeIdx = src.indexOf(
      "const hubBefore = findLifecycleComponent(before, 'hub', 'hub')",
    );
    const aliveIdx = src.indexOf('isProcessAlive(hubBefore.pid)');
    const hubStepIdx = src.indexOf('await startHubStep(');
    expect(hubBeforeIdx).toBeGreaterThan(-1);
    expect(aliveIdx).toBeGreaterThan(hubBeforeIdx);
    expect(hubStepIdx).toBeGreaterThan(aliveIdx);
  });

  it('fail-loud 字面量与硬闸调用仍保留（P0-stop-restart-failloud 不退让）', () => {
    expect(src).toContain('NOT starting (old process still running');
    expect(src.split('blockStartOnStuckStop({').length - 1).toBeGreaterThanOrEqual(3);
    expect(src).toContain('hub unconfirmed; deferring hub to adopt, starting main resources');
  });
});
