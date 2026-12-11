/**
 * R-26 ① serve 面：`platform.fleet.list` 行携 `node_name`（additive）。
 *
 * 修 G1 整屏 inline 恒 0 第三根因：UI `applyFleetSnapshot` 旧径拿 `row.instance`
 * 当 name（恒 'default'），而 attribution 用 roster `address.node`（=node.name，如
 * 'nodeB'）⇒ 失配 ⇒ faultFor null。本测试锁住 **三名一致** 与 **additive 零回归**。
 *
 * 锁住（改坏即红）：
 * 1. **正控·named node（三名额）**：node.json `name` = 'nodeB' ⇒
 *    row.node_name === 'nodeB' === 模拟 roster address.node（同一权威源，非 instance）。
 * 2. **正控·运行态**：活 pid record 命中时 node_name 仍在、其余身份字段照旧（不污染既有面）。
 * 3. **负控·缺名**：无 node.json / node.json 无 name ⇒ **该行无 node_name 键**（不填/不猜），
 *    既有字段（data_dir/kind/instance/node_id/state/reason…）逐字不变（旧消费面零回归）。
 * 4. **wire 契约**：`platform.fleet.list` result_schema 的 fleets.items.properties 含
 *    `node_name:{type:'string'}`，且 **不进 required**（additive 可选）。
 *
 * 隔离：注入 collectState（不碰真实进程）＋ env 指向仓外 tmp（不读生产 config）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createFleetMethods } from '../../packages/serve/src/gateway/methods/fleet';
import { fleetInventory } from '../../src/cli/commands/fleet/fleet-inventory';

/** roster address.node 的替身：三名的同一权威源（node.json name ≡ registry ≡ roster）。 */
const ROSTER_ADDRESS_NODE = 'nodeB';
const NODE_ID = 'node-b-id';

const roots: string[] = [];
function tmpRoot(tag: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `vessel-r26-node-name-${tag}-`));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // benign
    }
  }
});

/** 隔离 env（仓外 tmp；生产 config 不可读 ⇒ loadLaunchablePlane fail-soft undefined）。 */
function isolateEnv(root: string): Record<string, string | undefined> {
  return {
    VESSEL_USER_CONFIG: path.join(root, 'user.yaml'),
    VESSEL_DATA_DIR: path.join(root, 'data'),
  };
}

function writeNodeJson(dataDir: string, body: Record<string, unknown>): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, 'node.json'), JSON.stringify(body));
}

function writeIndex(root: string, dataDir: string): string {
  const indexPath = path.join(root, 'fleets.json');
  writeFileSync(
    indexPath,
    JSON.stringify({
      v: 1,
      fleets: [
        {
          data_dir: dataDir,
          kind: 'node',
          instance: 'default',
          pid: 4242,
          started_at: '2026-01-01T00:00:00.000Z',
          host: '127.0.0.1',
          port: 0,
          version: '0.0.0-test',
          node_id: NODE_ID,
        },
      ],
    }),
  );
  return indexPath;
}

type Snapshot = Awaited<ReturnType<typeof import('../../src/gateway/pid').collectGatewayState>>;

/** 无进程（absent）⇒ down 分支（仍读 node.json 填 node_name）。 */
const absentState = async (): Promise<Snapshot> => ({ entries: [], owners: [] });

/** 活 pid record 命中（running），测运行态身份字段不漂移。 */
const runningState = async (): Promise<Snapshot> => ({
  owners: [],
  entries: [
    {
      instance: 'default',
      state: 'running',
      record: {
        pid: 4242,
        started_at: '2026-01-01T00:00:00.000Z',
        host: '127.0.0.1',
        port: 0,
        version: '0.0.0-test',
        node_id: NODE_ID,
      },
    },
  ],
});

describe('platform.fleet.list · node_name 三名一致（正控）', () => {
  it('down（无进程）named node：row.node_name === node.json name === roster address.node', async () => {
    const root = tmpRoot('named-down');
    const dataDir = path.join(root, 'nodeB');
    writeNodeJson(dataDir, { node_id: NODE_ID, name: ROSTER_ADDRESS_NODE, created_at: 1 });
    const indexPath = writeIndex(root, dataDir);

    const inv = await fleetInventory({
      env: isolateEnv(root),
      indexPath,
      now: () => Date.parse('2026-01-01T00:00:10.000Z'),
      collectState: absentState,
    });

    expect(inv.fleets).toHaveLength(1);
    const row = inv.fleets[0]!;
    expect(row.node_name).toBe(ROSTER_ADDRESS_NODE);
    // 三名一致：row.node_name 必须等于 roster address.node（非 instance）。
    expect(row.node_name).toBe(ROSTER_ADDRESS_NODE);
    expect(row.instance).toBe('default');
    expect(row.node_name).not.toBe(row.instance);
    expect(row.node_id).toBe(NODE_ID);
    expect(row.state).toBe('down');
    expect(row.reason).toBe('no-pid-record');
  });

  it('running（活记录命中）named node：node_name 仍在，身份字段以纪录为权威', async () => {
    const root = tmpRoot('named-running');
    const dataDir = path.join(root, 'nodeB');
    writeNodeJson(dataDir, { node_id: NODE_ID, name: ROSTER_ADDRESS_NODE, created_at: 1 });
    const indexPath = writeIndex(root, dataDir);

    const inv = await fleetInventory({
      env: isolateEnv(root),
      indexPath,
      now: () => Date.parse('2026-01-01T00:00:10.000Z'),
      collectState: runningState,
    });

    const row = inv.fleets[0]!;
    expect(row.node_name).toBe(ROSTER_ADDRESS_NODE);
    expect(row.state).toBe('running');
    expect(row.node_id).toBe(NODE_ID);
    expect(row.instance).toBe('default');
    expect(row.pid).toBe(4242);
    expect(row.host).toBe('127.0.0.1');
    expect(row.version).toBe('0.0.0-test');
  });
});

describe('platform.fleet.list · node_name additive 零回归（负控）', () => {
  it('无 node.json ⇒ 该行无 node_name 键（不猜），既有字段逐字不变', async () => {
    const root = tmpRoot('missing-json');
    const dataDir = path.join(root, 'nod-noname');
    mkdirSync(dataDir, { recursive: true });
    const indexPath = writeIndex(root, dataDir);

    const inv = await fleetInventory({
      env: isolateEnv(root),
      indexPath,
      now: () => Date.parse('2026-01-01T00:00:10.000Z'),
      collectState: absentState,
    });

    const row = inv.fleets[0]! as unknown as Record<string, unknown>;
    expect('node_name' in row).toBe(false);
    // 旧消费面逐字不变：既有身份/定位/派生态字段原样。
    expect(row.data_dir).toBe(dataDir);
    expect(row.kind).toBe('node');
    expect(row.instance).toBe('default');
    expect(row.node_id).toBe(NODE_ID);
    expect(row.pid).toBe(4242);
    expect(row.host).toBe('127.0.0.1');
    expect(row.port).toBe(0);
    expect(row.version).toBe('0.0.0-test');
    expect(row.state).toBe('down');
    expect(row.reason).toBe('no-pid-record');
  });

  it('node.json 无 name 字段 ⇒ 该行无 node_name 键（旧文件缺名不猜、不回写）', async () => {
    const root = tmpRoot('json-noname');
    const dataDir = path.join(root, 'nod-noname');
    writeNodeJson(dataDir, { node_id: NODE_ID, created_at: 1 });
    const indexPath = writeIndex(root, dataDir);

    const inv = await fleetInventory({
      env: isolateEnv(root),
      indexPath,
      now: () => Date.parse('2026-01-01T00:00:10.000Z'),
      collectState: absentState,
    });

    const row = inv.fleets[0]! as unknown as Record<string, unknown>;
    expect('node_name' in row).toBe(false);
    expect(row.node_id).toBe(NODE_ID);
  });
});

describe('platform.fleet.list · wire 契约（node_name additive 可选）', () => {
  it('result_schema fleets.items.properties 含 node_name:string，且不进 required', () => {
    const list = createFleetMethods({}).find((m) => m.name === 'platform.fleet.list');
    expect(list).toBeDefined();
    const schema = list!.result_schema as {
      properties: {
        fleets: {
          items: { properties: Record<string, unknown>; required: string[] };
        };
      };
    };
    const items = schema.properties.fleets.items;
    expect(items.properties.node_name).toEqual({ type: 'string' });
    expect(items.required).not.toContain('node_name');
  });
});
