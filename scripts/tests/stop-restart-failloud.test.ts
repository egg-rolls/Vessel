/**
 * P0-stop-restart-failloud 回归：drain blocked 停不掉 node 时**绝不静默继续**。
 *
 * 缺陷（main 日志实证）：`node.drain.skipped reason=blocked` → `terminateChild
 * force=false`（进程没死）→ 新 node `port_in_use` bind retry 1/3→3/3 → failed ⇒
 * 平台新 / node 旧 的版本永久错配。旧代码既不强杀（符合用户裁「绝不自动强杀」）
 * 也不报告失败，调用方照旧继续启动新 node。
 *
 * 本测试断言的就是修向的四条（负控优先）：
 * ① blocked ⇒ 停止接缝**报失败**（failedChildren 带 drain_blocked ＋人工处置指引），
 *    且**一次终止调用都不发**（绝不自动强杀）；
 * ② 停段收尾按 pid 存活复核 —— 残留集非空 ⇒ restart/stop 上层硬闸可见；
 * ③ spawn 前端口预检 —— 端口被占（旧 node 未停）⇒ **不 spawn 新 node**（负控）；
 * ④ 端口空闲时行为逐字不变（正控：spawn 照常发生）。
 *
 * 隔离：纯 scratch（mkdtemp）＋ 127.0.0.1 本地 mock RPC，不触生产端口/数据根，
 * 不 kill 任何真实进程（目标 pid 用本测试进程自身，终止 seam 全 mock）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stuckStoppedComponents } from '../../src/cli/commands/fleet/restart-criteria';
import {
  type DrainSkippedInfo,
  drainBlockedStopReason,
  NodeSupervisor,
  type SpawnedChildRecord,
  stopSpawnedChildren,
} from '../../src/gateway/node-supervisor';
import {
  drainSkippedHint,
  stuckProcessGuidance,
  verifyProcessesExited,
} from '../../src/gateway/stop-drain';

const scratchDirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bs-sr-failloud-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of scratchDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** mock node 的 gateway.shutdown 受理点：`stopping:false` + settle:'blocked'（drain 卡点）。 */
function startBlockedRpcServer(): { port: number; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const body = (await request.json().catch(() => ({}))) as { id?: unknown };
      // 冻结 RPC 信封（types.ts RpcSuccessResponse）：ok:true + result。
      return Response.json({
        v: 1,
        ...(typeof body.id === 'string' ? { id: body.id } : {}),
        ok: true,
        result: { stopping: false, settle: 'blocked', mode: 'safepoint' },
      });
    },
  });
  return { port: server.port ?? 0, stop: () => server.stop(true) };
}

function writeNodePidRecord(
  dataDir: string,
  record: { pid: number; host: string; port: number; startedAt: string },
): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'gateway.pid'),
    `${JSON.stringify(
      {
        pid: record.pid,
        started_at: record.startedAt,
        host: record.host,
        port: record.port,
        version: '0.0.0-test',
        node_id: 'n1',
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}

function writeManifest(gatewayDataDir: string, children: SpawnedChildRecord[]): void {
  writeFileSync(
    join(gatewayDataDir, 'platform-children.json'),
    `${JSON.stringify({ v: 1, children })}\n`,
  );
}

describe('① drain blocked ⇒ 停止接缝 fail-loud 且绝不自动强杀（负控优先）', () => {
  it('blocked 时不发终止、报 failed + drain_blocked 原因 + 人工处置指引', async () => {
    const root = scratch();
    const gatewayDataDir = join(root, 'platform');
    const nodeDataDir = join(root, 'node-a');
    const pid = process.pid; // 目标进程「仍活」——本测试进程自身，永不被杀
    mkdirSync(gatewayDataDir, { recursive: true });
    const rpc = startBlockedRpcServer();
    try {
      // started_at 必须与 manifest 条目**逐字**一致：stop 段三重归属复核
      // （pid + started_at + node_id）不匹配就等于「不是我们的进程」，会跳过不停。
      const startedAt = new Date(Date.now() - 60_000).toISOString();
      writeNodePidRecord(nodeDataDir, { pid, host: '127.0.0.1', port: rpc.port, startedAt });
      writeManifest(gatewayDataDir, [
        { node_id: 'n1', name: 'a', pid, data_dir: nodeDataDir, started_at: startedAt },
      ]);

      let terminateCalls = 0;
      const skipped: DrainSkippedInfo[] = [];
      const result = await stopSpawnedChildren({
        gatewayDataDir,
        platform: 'linux', // 绕过 win32 taskkill 分支，确保断言不触真实进程
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        sleep: async () => undefined,
        timeoutMs: 1_000,
        terminate: async () => {
          terminateCalls += 1;
          return false;
        },
        onDrainSkipped: (info) => skipped.push(info),
      });

      // 负控：blocked＋非 force ⇒ 一次终止调用都不许发（绝不自动强杀）。
      expect(terminateCalls).toBe(0);
      // 显式失败上报（不静默继续）。
      expect(result.stopped).toBe(0);
      expect(result.failed).toBe(1);
      const failed = result.failedChildren ?? [];
      expect(failed).toHaveLength(1);
      expect(failed[0]?.kind).toBe('node');
      expect(failed[0]?.pid).toBe(pid);
      expect(failed[0]?.reason).toContain('drain_blocked');
      expect(failed[0]?.reason).toContain('NOT force-killed');
      // blocked 的 drain 证据带可操作指引（旧实现 default ⇒ 无 hint）。
      expect(skipped).toHaveLength(1);
      expect(skipped[0]?.reason).toBe('blocked');
      expect(skipped[0]?.hint_key).toBe('error.hint.node_drain_blocked');
      expect(skipped[0]?.hint).toContain('vessel node stop --force');
    } finally {
      rpc.stop();
    }
  });

  it('drainSkippedHint(blocked) 有指引，且 drainBlockedStopReason 给出人工路径', () => {
    const hint = drainSkippedHint('blocked');
    expect(hint?.hint_key).toBe('error.hint.node_drain_blocked');
    expect(hint?.hint).toContain('NOT force-kill');
    const reason = drainBlockedStopReason(4242);
    expect(reason).toContain('drain_blocked');
    expect(reason).toContain('4242');
    expect(reason).toContain('vessel node stop --force');
  });
});

describe('② 停段收尾校验：pid 存活即失败（restart/stop 硬闸的判据）', () => {
  it('verifyProcessesExited：活 pid ⇒ stuck；死 pid ⇒ allExited', async () => {
    const alive = await verifyProcessesExited([{ kind: 'node', name: 'a', pid: process.pid }]);
    expect(alive.allExited).toBe(false);
    expect(alive.stuck).toHaveLength(1);
    expect(alive.stuck[0]?.pid).toBe(process.pid);

    // 999_999_999 不可能存在（isProcessAlive → false）。
    const dead = await verifyProcessesExited([{ kind: 'node', name: 'a', pid: 999_999_999 }]);
    expect(dead.allExited).toBe(true);
    expect(dead.stuck).toHaveLength(0);
  });

  it('stuckStoppedComponents：基线组件 pid 仍活 ⇒ 残留集非空（start 前硬闸看得见）', () => {
    const stuck = stuckStoppedComponents([
      { kind: 'node', name: 'a', pid: process.pid, owned: true },
      { kind: 'node', name: 'b', pid: 999_999_999, owned: true },
      { kind: 'hub', name: 'hub', owned: true },
    ]);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]?.name).toBe('a');
    expect(stuck[0]?.pid).toBe(process.pid);
  });

  it('guidance 只给路径、写明不自动强杀', () => {
    const text = stuckProcessGuidance([{ kind: 'node', name: 'a', pid: 4242 }]);
    expect(text).toContain('still running after stop');
    expect(text).toContain('NOT force-killed');
    expect(text).toContain('taskkill');
  });
});

describe('③ spawn 前端口预检：旧 node 未停 ⇒ 不 spawn 新 node（负控）', () => {
  const spec = {
    nodeId: 'n1',
    name: 'a',
    dataDir: '',
    apiUrl: 'http://127.0.0.1:8644',
    host: '127.0.0.1',
    port: 8644,
    autoStart: true,
  };

  it('端口被占 ⇒ 一次 spawn 都不发，节点 failed 且原因是 node_port_held', async () => {
    const root = scratch();
    const gatewayDataDir = join(root, 'platform');
    const nodeDataDir = join(root, 'node-a');
    mkdirSync(gatewayDataDir, { recursive: true });
    mkdirSync(nodeDataDir, { recursive: true });
    let spawnCalls = 0;
    const supervisor = new NodeSupervisor({
      gatewayDataDir,
      env: {},
      execPath: process.execPath,
      entryPath: '/nonexistent/vessel-entry.js',
      spawn: (() => {
        spawnCalls += 1;
        throw new Error('spawn must not be called when the port is already held');
      }) as unknown as typeof Bun.spawn,
      sleep: async () => undefined,
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      terminate: async () => true,
      portBound: async () => true,
    });

    await supervisor.begin([{ ...spec, dataDir: nodeDataDir }]);
    expect(spawnCalls).toBe(0);
    const info = supervisor.list()[0];
    expect(info?.state).toBe('failed');
    expect(info?.reason ?? '').toContain('node_port_held');
    expect(info?.reason ?? '').toContain('vessel node stop --force');
    expect(info?.reason ?? '').toContain('platform new / node old');
  });

  it('端口空闲 ⇒ spawn 照常发生（正控：正常启动零变化）', async () => {
    const root = scratch();
    const gatewayDataDir = join(root, 'platform');
    const nodeDataDir = join(root, 'node-a');
    mkdirSync(gatewayDataDir, { recursive: true });
    mkdirSync(nodeDataDir, { recursive: true });
    let spawnCalls = 0;
    const child = {
      pid: process.pid + 1,
      exited: Promise.resolve(0),
      unref: () => undefined,
    };
    const supervisor = new NodeSupervisor({
      gatewayDataDir,
      env: {},
      execPath: process.execPath,
      entryPath: '/nonexistent/vessel-entry.js',
      spawn: (() => {
        spawnCalls += 1;
        return child;
      }) as unknown as typeof Bun.spawn,
      sleep: async () => undefined,
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      terminate: async () => true,
      portBound: async () => false,
    });

    await supervisor.begin([{ ...spec, dataDir: nodeDataDir }]);
    expect(spawnCalls).toBe(1);
    expect(supervisor.list()[0]?.state).toBe('starting');
  });
});

/**
 * ④ 调用方接线（结构回归）：stop/restart 命令层必须**消费**停止结果，
 * 且在 start 之前硬闸 —— 改坏即红（防止后续重构把 fail-loud 退化成静默）。
 */
describe('④ 调用方接线：restart 在 start 前硬闸、平台关停结果不再丢弃', () => {
  const read = (rel: string): string => readFileSync(join(import.meta.dir, '../..', rel), 'utf8');

  it('restart 三个入口都在 start 前调用 blockStartOnStuckStop', () => {
    const src = read('src/cli/commands/fleet/restart-command.ts');
    expect(src).toContain('function blockStartOnStuckStop');
    const gateIdx = src.indexOf('blockStartOnStuckStop({');
    const startIdx = src.indexOf('await startFleetCommand({');
    expect(gateIdx).toBeGreaterThan(-1);
    expect(startIdx).toBeGreaterThan(-1);
    // 硬闸必须先于 start 段（同一文件内首次出现顺序即语义顺序）。
    expect(gateIdx).toBeLessThan(startIdx);
    // 三个入口（顶层 / --keep-platform / --self）都接上。
    expect(src.split('blockStartOnStuckStop({').length - 1).toBeGreaterThanOrEqual(3);
    // 失败文案明确「NOT starting」——不静默继续。
    expect(src).toContain('NOT starting (old process still running');
  });

  it('fleet stop 收尾校验：pid 仍活 ⇒ 退出码非 0', () => {
    const src = read('src/cli/commands/fleet/stop-command.ts');
    expect(src).toContain('stuckStoppedComponents(before)');
    expect(src).toContain('return stuckStop.length > 0 ? 1 : code;');
  });

  it('平台关停消费 supervisor.stop 结果并发 platform.stop.stuck（不再丢弃）', () => {
    const src = read('src/cli/commands/gateway/gateway-command.ts');
    expect(src).toContain('const stopResult = await runShutdownStep(');
    expect(src).toContain('platform.stop.stuck');
    expect(src).toContain('shutdownResult?.stuckChildren');
    expect(src).toContain('process.exit(stuck.length > 0 ? 1 : 0);');
  });
});
