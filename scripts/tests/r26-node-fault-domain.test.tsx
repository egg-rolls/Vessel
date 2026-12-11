/**
 * 回归测试：R-26 node 故障域隔离（q-node-fault-domain）。
 *
 * ADR＝docs/dev/plans/ADR-draft-r26-node-fault-domain.md（architect 过闸 008de8de）；
 * serve 半段 tip 248e8f47（映射单源 fleetStateToReachability·WS 桥注入 live-only seq0）。
 *
 * 仓内判真面（与硬门同跑·门 6）：
 * - D2/D3/D5  store 语义**行为级**：快照权威／首探静默⇒初始态由快照建立／四非故障态
 *   消费侧门控／事件加速迁移／恢复两径（事件＋对账）／漏事件快照收敛（G3/G4 的仓内臂）。
 * - D4  isNodeFaultError 正负控（node_unreachable/node_timeout⇒true；proxy_busy/
 *   node_not_found/network/401/plain Error⇒false，抑制不过宽）＋**真实生产抑制径**
 *   （useInteractionResponses catch 路径·mock client 抛错·toast 间谍）⇒ G1 仓内臂。
 * - 负控（ADR §3·入仓常设）：node-fault 喂旧径（legacyToastPath 直 toast.error）
 *   ⇒ G1 必须 FAIL（toast 收到 ⇒ 全局污染）；同套断言证分辨力。
 * - 源码锁（防漂移）：枚举 RPC catch 径文件含 isNodeFaultError 守卫；会话卡提示
 *   testid/prop 在位；node 区 fleet state 投影在位；i18n 双语文案在位。
 *
 * 诚实界：G1「该 node 会话卡恰 1 条/其它 0 条」与 G2「gateway 区不受 node 状态影响」
 * 的**整屏行为级终判在 canary 真实浏览器窗**（SessionList 需 ConnectionProvider 全量
 * 上下文，仓内不渲染整屏）；仓内锁的是判据分辨力＋store/predicate/抑制径真值。
 * happy-dom 全局注册/注销限定本文件（同进程不漏给其它测试）。
 *
 * @module scripts/tests/r26-node-fault-domain.test
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

type Harness = typeof import('../../apps/web/src/testing/node-fault-harness');
type StoreMod = typeof import('../../apps/web/src/state/node-reachability');
type ReconnectMod = typeof import('../../apps/web/src/gateway/reconnect');
type NodeMod = typeof import('../../apps/web/src/gateway/node');
type WiringMod = typeof import('../../apps/web/src/state/use-node-reachability');
let harness: Harness;
let storeMod: StoreMod;
let reconnect: ReconnectMod;
let nodeMod: NodeMod;
let wiringMod: WiringMod;

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  harness = await import('../../apps/web/src/testing/node-fault-harness');
  storeMod = await import('../../apps/web/src/state/node-reachability');
  reconnect = await import('../../apps/web/src/gateway/reconnect');
  nodeMod = await import('../../apps/web/src/gateway/node');
  wiringMod = await import('../../apps/web/src/state/use-node-reachability');
}, 30_000); // 冷启动（首次 transpile 缓存）可超默认 5s；显式放宽防门 6 偶发假红

afterAll(() => {
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  GlobalRegistrator.unregister();
});

// ---- 素材 ----
function fleetRow(
  state: string,
  opts?: { node_id?: string; instance?: string; reason?: string; node_name?: string },
) {
  return {
    data_dir: '/tmp/x',
    kind: 'node' as const,
    instance: opts?.instance ?? 'nodeB',
    ...(opts?.node_id !== undefined ? { node_id: opts.node_id } : {}),
    ...(opts?.node_name !== undefined ? { node_name: opts.node_name } : {}),
    port: 8080,
    pid: 1,
    version: '0.0.0',
    state: state as import('../../apps/web/src/gateway/types').FleetState,
    ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
  };
}

function reachEvent(nodeId: string, reachable: boolean, reason: string) {
  return {
    type: storeMod.NODE_REACHABILITY_EVENT,
    run_id: 'node-reachability',
    ts: 1000,
    seq: 0,
    data: { node_id: nodeId, node_name: 'nodeB', reachable, reason, since: 1000 },
  } as unknown as import('../../apps/web/src/gateway/types').RunEvent;
}

const NODE_ID = 'node-b-id';

describe('R-26 D2/D3/D5 · NodeReachabilityStore 语义（行为级）', () => {
  test('无快照 ⇒ 一切提示静默（首探静默基线：初始态由 fleet.list 建立）', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyEvent(reachEvent(NODE_ID, false, 'unreachable'));
    expect(store.faultFor({ nodeId: NODE_ID })).toBeNull();
    expect(store.getSnapshot().fleetLoaded).toBe(false);
  });

  test('快照 down/stale ⇒ 提示；running/degraded ⇒ 无提示', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([fleetRow('down', { node_id: NODE_ID, reason: 'dead' })]);
    const hint = store.faultFor({ nodeId: NODE_ID });
    expect(hint).not.toBeNull();
    expect(hint?.reason).toBe('dead');
    store.applyFleetSnapshot([fleetRow('stale', { node_id: NODE_ID })]);
    expect(store.faultFor({ nodeId: NODE_ID })).not.toBeNull();
    store.applyFleetSnapshot([fleetRow('running', { node_id: NODE_ID })]);
    expect(store.faultFor({ nodeId: NODE_ID })).toBeNull();
    store.applyFleetSnapshot([fleetRow('degraded', { node_id: NODE_ID })]);
    expect(store.faultFor({ nodeId: NODE_ID })).toBeNull();
  });

  test('D3 消费侧门控：四非故障态即使事件说 false 也不出提示', () => {
    for (const state of ['starting', 'absent', 'unknown', 'foreign-host']) {
      const store = new storeMod.NodeReachabilityStore();
      store.applyFleetSnapshot([fleetRow(state, { node_id: NODE_ID })]);
      store.applyEvent(reachEvent(NODE_ID, false, 'unreachable'));
      expect(store.faultFor({ nodeId: NODE_ID })).toBeNull();
    }
  });

  test('事件加速迁移：running 快照＋false 事件 ⇒ 提示；true 事件 ⇒ 撤下（G3 事件径）', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([fleetRow('running', { node_id: NODE_ID })]);
    expect(store.faultFor({ nodeId: NODE_ID })).toBeNull();
    store.applyEvent(reachEvent(NODE_ID, false, 'timeout'));
    const hint = store.faultFor({ nodeId: NODE_ID });
    expect(hint?.reason).toBe('timeout');
    store.applyEvent(reachEvent(NODE_ID, true, 'recovered'));
    expect(store.faultFor({ nodeId: NODE_ID })).toBeNull();
  });

  test('快照权威（G4）：false 事件后 running 快照覆盖 ⇒ 撤下；漏事件 down 快照 ⇒ 收敛出提示', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([fleetRow('running', { node_id: NODE_ID })]);
    store.applyEvent(reachEvent(NODE_ID, false, 'unreachable'));
    expect(store.faultFor({ nodeId: NODE_ID })).not.toBeNull();
    // 重连/刷新：快照说 running ⇒ 覆盖事件态（对账权威）。
    store.applyFleetSnapshot([fleetRow('running', { node_id: NODE_ID })]);
    expect(store.faultFor({ nodeId: NODE_ID })).toBeNull();
    // 漏事件（重连窗口没收到迁移帧）：快照 down ⇒ 提示照样收敛出现。
    store.applyFleetSnapshot([fleetRow('down', { node_id: NODE_ID })]);
    expect(store.faultFor({ nodeId: NODE_ID })).not.toBeNull();
  });

  test('D5 恢复两径：down 快照 ⇒ true 事件撤下；down 快照 ⇒ running 快照撤下', () => {
    const a = new storeMod.NodeReachabilityStore();
    a.applyFleetSnapshot([fleetRow('down', { node_id: NODE_ID })]);
    a.applyEvent(reachEvent(NODE_ID, true, 'recovered'));
    expect(a.faultFor({ nodeId: NODE_ID })).toBeNull();
    const b = new storeMod.NodeReachabilityStore();
    b.applyFleetSnapshot([fleetRow('down', { node_id: NODE_ID })]);
    b.applyFleetSnapshot([fleetRow('running', { node_id: NODE_ID })]);
    expect(b.faultFor({ nodeId: NODE_ID })).toBeNull();
  });

  test('node_id 缺省（no-pid-record 噪声）⇒ instance 名回落匹配；快照撤行 ⇒ 条目撤下', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([fleetRow('down', { instance: 'nodeB' })]);
    expect(store.faultFor({ name: 'nodeB' })).not.toBeNull();
    store.applyFleetSnapshot([]);
    expect(store.faultFor({ name: 'nodeB' })).toBeNull();
  });

  test('seq 恒 0 帧直通（live-only·不参与 seq 记账：store 快照无 seq 域）', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([fleetRow('running', { node_id: NODE_ID })]);
    store.applyEvent(reachEvent(NODE_ID, false, 'unreachable')); // seq:0
    expect(store.faultFor({ nodeId: NODE_ID })).not.toBeNull();
    expect('seq' in store.getSnapshot()).toBe(false);
  });
});

describe('R-26 D4 · isNodeFaultError 正负控（单源·抑制不过宽）', () => {
  test('node_unreachable(502)/node_timeout(504) ⇒ true', () => {
    const E = nodeMod.GatewayHttpError;
    expect(reconnect.isNodeFaultError(new E('node_unreachable', 'x', 502))).toBe(true);
    expect(reconnect.isNodeFaultError(new E('node_timeout', 'x', 504))).toBe(true);
  });

  test('proxy_busy/node_not_found/network/401/plain Error ⇒ false（不是 node 级故障）', () => {
    const E = nodeMod.GatewayHttpError;
    expect(reconnect.isNodeFaultError(new E('proxy_busy', 'x', 503))).toBe(false);
    expect(reconnect.isNodeFaultError(new E('node_not_found', 'x', 404))).toBe(false);
    expect(reconnect.isNodeFaultError(new E('network', 'x'))).toBe(false);
    expect(reconnect.isNodeFaultError(new E('unauthorized', 'x', 401))).toBe(false);
    expect(reconnect.isNodeFaultError(new Error('plain'))).toBe(false);
    expect(reconnect.isNodeFaultError(undefined)).toBe(false);
  });
});

describe('R-26 G1 · node 级错误不进全局 toast（真实生产抑制径）', () => {
  test('node-fault 喂真实应答 catch 径 ⇒ toast.error 零调用（G1 PASS）', async () => {
    const E = nodeMod.GatewayHttpError;
    for (const code of ['node_unreachable', 'node_timeout']) {
      const spy = harness.makeToastSpy();
      const probe = harness.renderInteractionProbe(new E(code, 'node down', 502), spy);
      try {
        await probe.respondPermission('req-1', 'allow');
        await probe.respondAsk('req-2', []);
        expect(spy.errors.length).toBe(0);
      } finally {
        probe.unmount();
      }
    }
  });

  test('非 node 错误照旧进 toast（正控：抑制不过宽·断言非恒真）', async () => {
    const spy = harness.makeToastSpy();
    const probe = harness.renderInteractionProbe(
      new nodeMod.GatewayHttpError('internal', 'boom', 500),
      spy,
    );
    try {
      await probe.respondPermission('req-3', 'deny');
      expect(spy.errors.length).toBe(1);
    } finally {
      probe.unmount();
    }
  });

  test('负控（ADR §3）：node-fault 喂旧径 ⇒ toast 收到 ⇒ G1 FAIL（证分辨力）', () => {
    const spy = harness.makeToastSpy();
    harness.legacyToastPath(new nodeMod.GatewayHttpError('node_unreachable', 'x', 502), spy);
    // 旧径全局污染 ⇒ 「toast 零调用」判据必须 FAIL。
    expect(spy.errors.length).toBeGreaterThanOrEqual(1);
  });
});

describe('R-26 v5 快照传输缝（canary W-1210-FE-B FAIL 根因·PM 裁③·行为级）', () => {
  // 缝＝wiring 走哪个 RPC 面＋失败是否 loud。旧 PlatformClient 径 not_found 被静默吞
  // ⇒ 快照永不到 ⇒ faultFor 恒 null（342 全绿因 store 直喂 mock·wiring 无测）。
  function rpcSpy(result: unknown, error?: unknown) {
    const calls: { method: string; params: unknown }[] = [];
    const rpc = async <T,>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (error !== undefined) throw error;
      return result as T;
    };
    return { calls, rpc };
  }

  test('快照成功 ⇒ 方法名 platform.fleet.list＋整份覆盖＋fleetLoaded（G1 初始态建立）', async () => {
    const store = new storeMod.NodeReachabilityStore();
    const { calls, rpc } = rpcSpy({
      fleets: [fleetRow('down', { node_id: NODE_ID, reason: 'dead' })],
    });
    const loud: string[] = [];
    await wiringMod.loadFleetSnapshot(rpc, store, (d) => loud.push(d));
    expect(calls.length).toBe(1);
    expect(calls[0].method).toBe('platform.fleet.list');
    expect(store.getSnapshot().fleetLoaded).toBe(true);
    expect(store.faultFor({ nodeId: NODE_ID })?.reason).toBe('dead');
    expect(loud.length).toBe(0);
  });

  test('not_found/传输错误 ⇒ fail-loud（PM 裁③：静默吞错比错误本身贵·R-35 同族）', async () => {
    const store = new storeMod.NodeReachabilityStore();
    const { rpc } = rpcSpy(
      null,
      new nodeMod.GatewayHttpError('not_found', 'method not found', 404),
    );
    const loud: string[] = [];
    await wiringMod.loadFleetSnapshot(rpc, store, (d) => loud.push(d));
    expect(loud.length).toBe(1); // 必须 loud——旧静默 catch 在此 FAIL
    expect(store.getSnapshot().fleetLoaded).toBe(false);
  });

  test('node-fault 错误 ⇒ D4 抑制（不进全局 toast·inline 提示面承载）', async () => {
    const store = new storeMod.NodeReachabilityStore();
    const { rpc } = rpcSpy(null, new nodeMod.GatewayHttpError('node_unreachable', 'x', 502));
    const loud: string[] = [];
    await wiringMod.loadFleetSnapshot(rpc, store, (d) => loud.push(d));
    expect(loud.length).toBe(0);
  });

  test('disposed（isActive=false）⇒ 不覆盖不 loud（卸载守卫）', async () => {
    const store = new storeMod.NodeReachabilityStore();
    const { rpc } = rpcSpy({ fleets: [fleetRow('down', { node_id: NODE_ID })] });
    const loud: string[] = [];
    await wiringMod.loadFleetSnapshot(
      rpc,
      store,
      (d) => loud.push(d),
      () => false,
    );
    expect(store.getSnapshot().fleetLoaded).toBe(false);
    expect(loud.length).toBe(0);
  });

  test('负控：旧静默 catch 径（吞 not_found）⇒ loud 判据必 FAIL（证分辨力）', async () => {
    const legacySilent = async (rpc: () => Promise<unknown>) => {
      try {
        await rpc();
      } catch {
        /* 旧径：静默吞——PM 裁③废 */
      }
    };
    const loud: string[] = [];
    const { rpc } = rpcSpy(null, new nodeMod.GatewayHttpError('not_found', 'x', 404));
    await legacySilent(rpc);
    expect(loud.length).toBe(0); // 旧径吞错 ⇒ 「loud≥1」判据 FAIL（与真实新径同套断言）
  });
});

describe('R-26 v5d 拓扑锚定（PM 裁 a·canary 第三轮 G1 根因·纯函数缝）', () => {
  test('pickAnchor：首个非选中 registry 节点（选中 node 自身死亡仍可学）', () => {
    expect(wiringMod.pickAnchor(['A', 'B'], 'B', null)).toBe('A');
    expect(wiringMod.pickAnchor(['A', 'B', 'C'], 'A', null)).toBe('B');
  });
  test('pickAnchor：单 node fleet 回退选中（诚实边界·平台亦死连接横幅承载）', () => {
    expect(wiringMod.pickAnchor(['A'], 'A', null)).toBe('A');
    expect(wiringMod.pickAnchor([], null, null)).toBeNull();
  });
  test('pickAnchor：last-known-good 保持（候选内不跳锚）·失效回默认', () => {
    expect(wiringMod.pickAnchor(['A', 'B'], 'B', 'B')).toBe('B');
    expect(wiringMod.pickAnchor(['A', 'B'], 'B', 'C')).toBe('A');
  });
  test('nextAnchor：候选序环回轮换', () => {
    expect(wiringMod.nextAnchor(['A', 'B'], 'A')).toBe('B');
    expect(wiringMod.nextAnchor(['A', 'B'], 'B')).toBe('A');
    expect(wiringMod.nextAnchor(['A'], 'A')).toBe('A');
    expect(wiringMod.nextAnchor([], null)).toBeNull();
  });
  test('loadFleetSnapshot：node-fault⇒onNodeFault 轮换钩子＋loud 0（D4 抑制）', async () => {
    const store = new storeMod.NodeReachabilityStore();
    const { rpc } = (() => {
      const r = async <T,>(): Promise<T> => {
        throw new nodeMod.GatewayHttpError('node_unreachable', 'x', 502);
      };
      return { rpc: r };
    })();
    const loud: string[] = [];
    let rotated = 0;
    await wiringMod.loadFleetSnapshot(
      rpc,
      store,
      (d) => loud.push(d),
      () => true,
      () => {
        rotated += 1;
      },
    );
    expect(rotated).toBe(1);
    expect(loud.length).toBe(0);
  });
});

describe('R-26 v5f ② 三名一致（PM 裁 b3b96f12·canary 第五轮第三处根因·name 映射）', () => {
  test('node_name 在⇒entry.name=node_name（非 instance）⇒attribution 按 roster name 命中（G1 修）', () => {
    const store = new storeMod.NodeReachabilityStore();
    // 第三处根因复现：instance='default' 但 roster address.node='nodeB'·node_name='nodeB' 三名一致
    store.applyFleetSnapshot([
      fleetRow('down', {
        node_id: NODE_ID,
        instance: 'default',
        node_name: 'nodeB',
        reason: 'dead',
      }),
    ]);
    const f = store.faultFor({ name: 'nodeB' });
    expect(f).not.toBeNull();
    expect(f?.reason).toBe('dead');
  });
  test('node_name 缺⇒回退 instance（①未落地保旧行为·前向兼容）', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([
      fleetRow('down', { node_id: NODE_ID, instance: 'nodeB', reason: 'dead' }),
    ]);
    expect(store.faultFor({ name: 'nodeB' })).not.toBeNull();
  });
  test('node_name 优先于 instance（两者俱在取 node_name）', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([
      fleetRow('down', { node_id: NODE_ID, instance: 'default', node_name: 'nodeB' }),
    ]);
    expect(store.faultFor({ name: 'nodeB' })).not.toBeNull();
    expect(store.faultFor({ name: 'default' })).toBeNull();
  });
  test('三名一致：事件 node_name＝快照 node_name＝attribution name（事件覆盖后快照重置仍一致）', () => {
    const store = new storeMod.NodeReachabilityStore();
    store.applyFleetSnapshot([
      fleetRow('running', { node_id: NODE_ID, instance: 'default', node_name: 'nodeB' }),
    ]);
    store.applyEvent(reachEvent(NODE_ID, false, 'unreachable'));
    expect(store.faultFor({ name: 'nodeB' })?.reason).toBe('unreachable');
    // 快照对账重置事件覆盖·name 仍 node_name（三名一致不因覆盖切断）
    store.applyFleetSnapshot([
      fleetRow('down', {
        node_id: NODE_ID,
        instance: 'default',
        node_name: 'nodeB',
        reason: 'dead',
      }),
    ]);
    expect(store.faultFor({ name: 'nodeB' })?.reason).toBe('dead');
  });
});

describe('R-26 源码锁（防漂移）', () => {
  const read = async (rel: string) => {
    const { readFile } = await import('node:fs/promises');
    return readFile(new URL(`../../apps/web/src/${rel}`, import.meta.url), 'utf8');
  };

  test('枚举 RPC catch 径文件均含 isNodeFaultError 守卫（D4 改动面不回潮）', async () => {
    const files = [
      'gateway/use-interaction-responses.ts',
      'domains/chat/ChatView.tsx',
      'domains/chat/PendingStrip.tsx',
      'domains/chat/useChatSessions.ts',
      'domains/chat/useChatSubmit.ts',
      'domains/integrations/McpPanel.tsx',
      'domains/kanban/KanbanView.tsx',
      'domains/runs/useRunsPage.ts',
      'domains/runs/useRunTrace.ts',
      'domains/settings/dialog/useSettingsWriter.ts',
      'domains/teams/useTeamsView.ts',
      'domains/team/SubscriptionPanel.tsx',
    ];
    for (const f of files) {
      const src = await read(f);
      expect(src).toContain('isNodeFaultError');
    }
  });

  test('会话卡提示（layer3）与 node 区投影（layer2）测点在位', async () => {
    const list = await read('domains/chat/SessionList.tsx');
    expect(list).toContain('nodeFaultBySession');
    expect(list).toContain('session-node-fault:');
    expect(list).toContain('chat.sessionList.nodeFault');
    const panel = await read('domains/nodes/NodePanelView.tsx');
    expect(panel).toContain('node-fleet-state:');
    expect(panel).toContain('nodeReachabilityStore');
  });

  test('i18n 双语文案在位；映射单源深引（不手写副本）', async () => {
    const { readFile } = await import('node:fs/promises');
    const en = await readFile(
      new URL('../../apps/web/src/i18n/messages/en.ts', import.meta.url),
      'utf8',
    );
    const zh = await readFile(
      new URL('../../apps/web/src/i18n/messages/zh-CN.ts', import.meta.url),
      'utf8',
    );
    expect(en).toContain('chat.sessionList.nodeFault');
    expect(zh).toContain('chat.sessionList.nodeFault');
    const store = await read('state/node-reachability.ts');
    expect(store).toContain("from '@vessel-agent/serve/platform/reachability'");
    expect(store).not.toContain("state === 'down' ?"); // 不手写映射副本
    // v5f ② name 映射正典（PM 裁 b3b96f12·第三处根因）：node_name 优先·instance 兜底
    expect(store).toContain('str(row.node_name)');
    expect(store).toContain('{ name: str(row.node_name) }');
  });

  test('v5 快照传输面源锁：wiring 走 node canonical 面（GatewayClient）·禁 PlatformClient·失败 fail-loud', async () => {
    const wiring = await read('state/use-node-reachability.ts');
    // node 面（/v1/rpc）——平台 POST /platform/rpc allowlist 无 fleet.*（V-17 面分离）
    expect(wiring).toContain("import { GatewayClient } from '../gateway/client'");
    expect(wiring).not.toContain("from '../gateway/platform'"); // 旧错误面 import 不回潮
    expect(wiring).not.toContain('platformClient.rpc');
    // v5c：源锁锁**正典形态**非现实现快照（canary 第二轮方法学注记②·旧锁钉死缺 proxy 缺陷形态）
    // 正典＝ConnectionProvider:208 proxyMode?{proxy:true}:{}；此 client 仅平台模式构造⇒proxy 恒真
    expect(wiring).toContain('new GatewayClient(anchorUrl, { proxy: true })');
    // v5d 拓扑正典（PM 裁 a·ADR D2 注记）：锚定 registry 活 node 非选中 node（G1 自指盲区修）
    expect(wiring).toContain('proxyNodeBaseUrls[anchor]');
    expect(wiring).toContain('pickAnchor(candidates, selectedNodeId, anchorId)');
    expect(wiring).not.toContain('new GatewayClient(nodeUrl'); // 单绑选中 node 不回潮
    // v5e 门控正典（PM 裁⑴·canary 第四轮 G1 根因：active 含选中 connected⇒选中死流停用）
    expect(wiring).toContain('active: platformMode && anchorUrl !== null');
    expect(wiring).not.toContain('platformMode && connected'); // 选中连接态门控不回潮
    // v5e ⑵ 即时快照兜底（coalesce 防风暴·connection-drop 集中触发）
    expect(wiring).toContain('export function requestFleetSnapshot()');
    expect(wiring).toContain("connectionState !== 'open'");
    // fail-loud（PM 裁③）：isNodeFaultError 守卫＋loud toast·禁静默 catch
    expect(wiring).toContain('isNodeFaultError');
    expect(wiring).toContain('nodes.fleet.snapshotFailed');
    expect(wiring).not.toMatch(/catch\s*\{\s*\/\//); // 无空静默 catch
    const en = await read('i18n/messages/en.ts');
    const zh = await read('i18n/messages/zh-CN.ts');
    expect(en).toContain('nodes.fleet.snapshotFailed');
    expect(zh).toContain('nodes.fleet.snapshotFailed');
  });
});
