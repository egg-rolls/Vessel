/**
 * q-registry-identity（R-25 注册表身份正确性）回归：一个主体一份记录 + 读侧与真实进程一致。
 *
 * 四条验收（红→绿；负控保红）：
 * ① 进程活着时 `status` 不出现「身份未确认：no-token」——node 记录无 token 时用回环
 *    `/v1/health` 自报身份（pid+started_at）确认 running；负控：身份不符 / 无监听仍非 running。
 * ② `fleet.list` 对活进程 state 非 down——记录缺失但索引 pid 仍活 ⇒ 同一状态机判 running；
 *    负控：pid 已死 ⇒ 仍 down/no-pid-record。
 * ③ `gateway.pid` 结构不含 node_id（node 身份移出 pid 记录，登记在舰队索引条目）；
 *    读侧向后兼容：历史记录带 node_id 仍能解析。
 * ④ `start` 输出端口带主体前缀（gateway:8642 / node:8644），不再把平台口当 node 口。
 *
 * 隔离：纯 scratch（mkdtemp）+ 127.0.0.1:0 mock 监听；不触生产 dataDir/端口/索引，
 * 不 kill 任何真实进程（记录 pid 用本测试进程自身或确定已死的 pid）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleetInventory } from '../../src/cli/commands/fleet/fleet-inventory';
import { writeForegroundGatewayPid } from '../../src/cli/commands/gateway/gateway-command';
import { nodeListenFromConfig } from '../../src/gateway/node-listen';
import { classifyGatewayRecord, isProcessAlive, parseGatewayPid } from '../../src/gateway/pid';
import { t } from '../../src/i18n';

const scratchDirs: string[] = [];
const servers: Array<{ stop: (force?: boolean) => void }> = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bs-regid-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    try {
      server.stop(true);
    } catch {
      /* benign: 已停 */
    }
  }
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** node mock：/health 无 role（node 监听形态）、/v1/health 自报 node 身份。 */
function startNodeMock(identity: { pid: number; startedAt: number; nodeId?: string }): {
  port: number;
} {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/health') return Response.json({ status: 'ok' });
      if (url.pathname === '/v1/health') {
        return Response.json({
          status: 'ok',
          node: {
            pid: identity.pid,
            started_at: identity.startedAt,
            ...(identity.nodeId !== undefined ? { node_id: identity.nodeId } : {}),
          },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });
  servers.push(server as unknown as { stop: (force?: boolean) => void });
  if (server.port === undefined) throw new Error('mock: server has no port');
  return { port: server.port };
}

const RECENT = Date.now() - 5_000;

function record(port: number, pid = process.pid): Parameters<typeof classifyGatewayRecord>[0] {
  return {
    pid,
    started_at: new Date(RECENT).toISOString(),
    host: '127.0.0.1',
    port,
    version: '3.1.0',
  };
}

describe('① status 身份核：活 node 无 token 不得报 no-token', () => {
  it('node /v1/health 自报 pid+started_at 匹配 ⇒ running（不是 degraded/no-token）', async () => {
    const mock = startNodeMock({ pid: process.pid, startedAt: RECENT, nodeId: 'n-1' });
    const c = await classifyGatewayRecord(record(mock.port), { timeoutMs: 1500 });
    expect(c.state).toBe('running');
    expect(c.reason).toBeUndefined();
  });

  it('负控：node 身份不符（pid 不同）⇒ degraded/mismatch，绝不算 running', async () => {
    const mock = startNodeMock({ pid: process.pid + 1_000_000, startedAt: RECENT });
    const c = await classifyGatewayRecord(record(mock.port), { timeoutMs: 1500 });
    expect(c.state).toBe('degraded');
    expect(c.reason).toBe('mismatch');
  });

  it('负控：端口无监听 ⇒ degraded（不是 running）', async () => {
    // 取一个刚释放的端口：起监听再停，随即命该端口。
    const mock = startNodeMock({ pid: process.pid, startedAt: RECENT });
    const port = mock.port;
    for (const server of servers.splice(0)) server.stop(true);
    const c = await classifyGatewayRecord(record(port), { timeoutMs: 800 });
    expect(c.state).not.toBe('running');
    expect(c.state).toBe('degraded');
  });
});

describe('② fleet.list：活进程不得因记录缺失被判 down', () => {
  function writeIndex(indexPath: string, entry: Record<string, unknown>): void {
    writeFileSync(indexPath, JSON.stringify({ v: 1, fleets: [entry] }), 'utf8');
  }

  const isoEnv = (dir: string): Record<string, string> => ({
    VESSEL_USER_CONFIG: join(dir, 'user.yaml'),
    VESSEL_DATA_DIR: dir,
  });

  it('无 pid 记录但索引 pid 仍活且身份可达 ⇒ 非 down（running）', async () => {
    const dir = scratch();
    const mock = startNodeMock({ pid: process.pid, startedAt: RECENT, nodeId: 'n-1' });
    const indexPath = join(dir, 'fleets.json');
    writeIndex(indexPath, {
      data_dir: dir,
      kind: 'node',
      instance: 'default',
      pid: process.pid,
      started_at: new Date(RECENT).toISOString(),
      host: '127.0.0.1',
      port: mock.port,
      version: '3.1.0',
    });
    const inv = await fleetInventory({ indexPath, env: isoEnv(dir) });
    const entry = inv.fleets[0];
    expect(entry).toBeDefined();
    expect(entry?.state).not.toBe('down');
    expect(entry?.state).toBe('running');
    expect(entry?.port).toBe(mock.port);
  });

  it('负控：索引 pid 已死 ⇒ 仍 down/no-pid-record（不因新判活逻辑被洗白）', async () => {
    const dir = scratch();
    const deadPid = 4_999_999;
    expect(isProcessAlive(deadPid)).toBe(false);
    const indexPath = join(dir, 'fleets.json');
    writeIndex(indexPath, {
      data_dir: dir,
      kind: 'node',
      instance: 'default',
      pid: deadPid,
      started_at: new Date(RECENT).toISOString(),
      host: '127.0.0.1',
      port: 1,
      version: '3.1.0',
    });
    const inv = await fleetInventory({ indexPath, env: isoEnv(dir) });
    const entry = inv.fleets[0];
    expect(entry?.state).toBe('down');
    expect(entry?.reason).toBe('no-pid-record');
  });
});

describe('③ gateway.pid 结构不含 node_id（node 身份另登记）', () => {
  it('写 gateway.pid 不再混写 node_id；索引条目仍登记 node_id', async () => {
    const dir = scratch();
    const prevIndex = process.env.VESSEL_FLEETS_INDEX;
    process.env.VESSEL_FLEETS_INDEX = join(dir, 'fleets.json');
    try {
      await writeForegroundGatewayPid({
        dataDir: dir,
        host: '127.0.0.1',
        port: 17_001,
        version: '3.1.0',
        nodeId: 'n-abc',
        daemon: false,
      });
    } finally {
      if (prevIndex === undefined) delete process.env.VESSEL_FLEETS_INDEX;
      else process.env.VESSEL_FLEETS_INDEX = prevIndex;
    }
    const recordRaw = JSON.parse(readFileSync(join(dir, 'gateway.pid'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect('node_id' in recordRaw).toBe(false);
    expect(recordRaw.pid).toBe(process.pid);
    expect(recordRaw.port).toBe(17_001);

    const indexRaw = JSON.parse(readFileSync(join(dir, 'fleets.json'), 'utf8')) as {
      fleets: Array<Record<string, unknown>>;
    };
    expect(indexRaw.fleets[0]?.node_id).toBe('n-abc');
  });

  it('读侧向后兼容：历史记录带 node_id 仍可解析（读面不破）', () => {
    const parsed = parseGatewayPid({
      pid: 1234,
      started_at: new Date(RECENT).toISOString(),
      host: '127.0.0.1',
      port: 8644,
      version: '2.9.0',
      node_id: 'legacy-node',
    });
    expect(parsed?.node_id).toBe('legacy-node');
    expect(parsed?.pid).toBe(1234);
  });
});

describe('④ start 输出端口带主体前缀', () => {
  it('gateway 行标 gateway:{port}，node 行标 node:{port}', () => {
    const gatewayLine = t('gateway.started', {
      pid: 123,
      port: 8642,
      url: 'http://127.0.0.1:8642',
    });
    expect(gatewayLine).toContain('gateway:8642');
    const nodeLine = t('gateway.startedNode', { name: 'n1', port: 8644 });
    expect(nodeLine).toContain('node:8644');
  });

  it('node 默认监听口 = 8644（平台口 8642 不得冒充 node 口）', () => {
    expect(nodeListenFromConfig({} as never).port).toBe(8644);
  });
});
