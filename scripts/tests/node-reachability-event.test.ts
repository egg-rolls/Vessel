/**
 * R-26 / q-node-fault-domain — serve 半段回归（node 可达性迁移 live 事件）。
 *
 * 判据（与卡/ADR 验收对应）：
 * ① 断 node（探活失败迁移）⇒ 发 `node.reachability_changed` reachable:false（reason unreachable/timeout）
 * ② 重连（探活成功迁移）⇒ 必发 reachable:true reason:'recovered'
 * ③ starting/absent/unknown/foreign-host 四态 ⇒ **不发故障事件**（映射负控）
 * ④ edge-triggered（同态重复探活不重发·负控）
 * ⑤ live-only：不入 hub / 不占 seq（结构：旁路帧 seq 恒 0、按类型精准投递，不串会话订阅）
 *
 * 改坏即红：把边沿触发改成每请求发 ⇒ ④ 红；把恢复不发 ⇒ ② 红；把映射四态当 false ⇒ ③ 红。
 */
import { describe, expect, it } from 'bun:test';
import { PlatformProxy } from '../../packages/serve/src/platform/proxy';
import type { ProxyWsClient, ProxyWsUpstream } from '../../packages/serve/src/platform/proxy-ws';
import {
  FLEET_STATES,
  fleetStateToReachability,
  type NodeReachabilityEvent,
  NodeReachabilityTracker,
} from '../../packages/serve/src/platform/reachability';

const NODE = { nodeId: 'n1', name: 'Node One', apiUrl: 'http://127.0.0.1:18699' };

/** 可切换行为的假 fetch：mode 控制成功 / unreachable / timeout。 */
function makeFetch(getMode: () => 'ok' | 'unreachable' | 'timeout') {
  return (async () => {
    const mode = getMode();
    if (mode === 'ok') return new Response('ok', { status: 200 });
    if (mode === 'timeout') {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
}

function makeProxy(onReachability?: (e: NodeReachabilityEvent) => void, fetchImpl?: typeof fetch) {
  return new PlatformProxy({
    resolveNode: (id) => (id === NODE.nodeId ? NODE : undefined),
    resolveToken: () => undefined,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    ...(onReachability !== undefined ? { onReachability } : {}),
  });
}

function healthReq(): { req: Request; route: { nodeId: string; rest: string }; url: URL } {
  return {
    req: new Request('http://platform.local/nodes/n1/health', { method: 'GET' }),
    route: { nodeId: 'n1', rest: '/health' },
    url: new URL('http://platform.local/nodes/n1/health'),
  };
}

describe('fleet.state → reachable 映射（D3 定稿·③ 负控）', () => {
  it('down/stale ⇒ false；running/degraded ⇒ true', () => {
    expect(fleetStateToReachability('down')).toBe(false);
    expect(fleetStateToReachability('stale')).toBe(false);
    expect(fleetStateToReachability('running')).toBe(true);
    expect(fleetStateToReachability('degraded')).toBe(true);
  });

  it('starting/absent/unknown/foreign-host ⇒ undefined（不发故障事件）', () => {
    for (const state of ['starting', 'absent', 'unknown', 'foreign-host'] as const) {
      expect(fleetStateToReachability(state)).toBeUndefined();
    }
  });

  it('8 值枚举全覆盖无遗漏（口径与 fleet.ts FLEET_STATE_ENUM 同步）', () => {
    expect([...FLEET_STATES].sort().join(',')).toBe(
      ['absent', 'starting', 'running', 'degraded', 'stale', 'unknown', 'foreign-host', 'down']
        .sort()
        .join(','),
    );
    // 每个 state 都能被映射函数处理（无 throw / 无遗漏分支）。
    for (const state of FLEET_STATES) expect(() => fleetStateToReachability(state)).not.toThrow();
  });
});

describe('NodeReachabilityTracker · edge-triggered（①②④）', () => {
  it('首次观测建立基线·不发事件', () => {
    const t = new NodeReachabilityTracker(() => 1000);
    expect(t.observe({ node_id: 'n1', probe: 'ok' })).toBeUndefined();
    expect(t.observe({ node_id: 'n2', probe: 'unreachable' })).toBeUndefined();
  });

  it('ok → 失败迁移发 reachable:false（reason 区分 timeout/unreachable）+ since=迁移时刻', () => {
    let now = 1000;
    const t = new NodeReachabilityTracker(() => now);
    t.observe({ node_id: 'n1', probe: 'ok' }); // baseline
    now = 2000;
    const e1 = t.observe({ node_id: 'n1', probe: 'timeout', last_error: 'AbortError' });
    expect(e1).toMatchObject({
      node_id: 'n1',
      reachable: false,
      reason: 'timeout',
      since: 2000,
      last_error: 'AbortError',
    });
    // 恢复
    now = 3000;
    const e2 = t.observe({ node_id: 'n1', probe: 'ok' });
    expect(e2).toMatchObject({ reachable: true, reason: 'recovered', since: 3000 });
    // unreachable 变体
    now = 4000;
    const e3 = t.observe({ node_id: 'n1', probe: 'unreachable' });
    expect(e3).toMatchObject({ reachable: false, reason: 'unreachable', since: 4000 });
  });

  it('同态重复探活不重发（④ 负控）', () => {
    const t = new NodeReachabilityTracker(() => 1);
    t.observe({ node_id: 'n1', probe: 'ok' }); // baseline
    expect(t.observe({ node_id: 'n1', probe: 'ok' })).toBeUndefined();
    t.observe({ node_id: 'n1', probe: 'unreachable' }); // 发一条
    expect(t.observe({ node_id: 'n1', probe: 'unreachable' })).toBeUndefined();
    expect(t.observe({ node_id: 'n1', probe: 'timeout' })).toBeUndefined(); // 仍是不可达，不重发
  });

  it('reconcile：快照权威覆盖内部态·不发事件', () => {
    const t = new NodeReachabilityTracker(() => 1);
    t.observe({ node_id: 'n1', probe: 'ok' });
    expect(t.reconcile('n1', false, 55)).toBe(true);
    expect(t.snapshot('n1')).toEqual({ reachable: false, since: 55 });
    expect(t.reconcile('n1', false, 60)).toBe(false); // 同态不再封
  });
});

describe('PlatformProxy · 探活径发射（①②④ + 非探活径负控）', () => {
  it('探活成功基线→失败迁移发 false→再成功发 recovered：整链事件快照', async () => {
    const events: NodeReachabilityEvent[] = [];
    let mode: 'ok' | 'unreachable' | 'timeout' = 'ok';
    const proxy = makeProxy(
      (e) => events.push(e),
      makeFetch(() => mode),
    );

    const { req, route, url } = healthReq();
    await proxy.handleHttp(req, route, url); // 基线 ok（无事件）
    expect(events).toHaveLength(0);

    mode = 'unreachable';
    await proxy.handleHttp(healthReq().req, route, url); // ok→fail
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      node_id: 'n1',
      node_name: 'Node One',
      reachable: false,
      reason: 'unreachable',
    });

    await proxy.handleHttp(healthReq().req, route, url); // 同态·不重发（④ 负控）
    expect(events).toHaveLength(1);

    mode = 'ok';
    await proxy.handleHttp(healthReq().req, route, url); // fail→ok·必发 recovered（②）
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ node_id: 'n1', reachable: true, reason: 'recovered' });
  });

  it('timeout 变体 reason=timeout', async () => {
    const events: NodeReachabilityEvent[] = [];
    let mode: 'ok' | 'timeout' = 'ok';
    const proxy = makeProxy(
      (e) => events.push(e),
      makeFetch(() => mode),
    );
    const { req, route, url } = healthReq();
    await proxy.handleHttp(req, route, url);
    mode = 'timeout';
    await proxy.handleHttp(healthReq().req, route, url);
    expect(events.at(-1)).toMatchObject({ reachable: false, reason: 'timeout' });
  });

  it('非探活径（RPC）失败不改可达性（负控）', async () => {
    const events: NodeReachabilityEvent[] = [];
    const proxy = makeProxy(
      (e) => events.push(e),
      makeFetch(() => 'unreachable'),
    );
    // /v1/sessions 不是探活路径：失败只记日志，不产生可达性事件。
    const req = new Request('http://platform.local/nodes/n1/v1/sessions', { method: 'GET' });
    const res = await proxy.handleHttp(
      req,
      { nodeId: 'n1', rest: '/v1/sessions' },
      new URL('http://platform.local/nodes/n1/v1/sessions'),
    );
    expect(res.status).toBe(502);
    expect(events).toHaveLength(0);
  });
});

describe('PlatformProxy · WS 桥按类型精准投递（live-only·不串会话订阅）', () => {
  it('订阅了 node.reachability_changed 的桥收到注入帧；未订阅的收不到', async () => {
    let mode: 'ok' | 'unreachable' = 'ok';
    const proxy = makeProxy(
      undefined,
      makeFetch(() => mode),
    );

    // 两条桥：A 订阅 node.reachability_changed；B 订阅会话（无该类型）。
    const sentA: string[] = [];
    const sentB: string[] = [];
    const makeClient = (sink: string[]): ProxyWsClient => ({
      send: (d) => {
        sink.push(String(d));
        return String(d).length;
      },
      close: () => {},
      getBufferedAmount: () => 0,
      ping: () => {},
    });
    const makeUpstream = (): ProxyWsUpstream => {
      const openListeners: Array<() => void> = [];
      return {
        readyState: 1,
        bufferedAmount: 0,
        send: () => {},
        close: () => {},
        addEventListener: ((type: string, listener: (...args: unknown[]) => void) => {
          if (type === 'open') openListeners.push(listener as () => void);
        }) as ProxyWsUpstream['addEventListener'],
      };
    };

    const wsUrl = new URL('http://platform.local/nodes/n1/v1/events?since=0');
    const up = (connect: () => ProxyWsUpstream) =>
      new PlatformProxy({
        resolveNode: (id) => (id === 'n1' ? NODE : undefined),
        resolveToken: () => undefined,
        fetchImpl: makeFetch(() => mode),
        connectWs: () => connect(),
      });
    void proxy;

    const p = up(makeUpstream);
    const route = { nodeId: 'n1', rest: '/v1/events' };
    const a = p.upgrade(route, wsUrl, { preAuthenticated: true, verifyPlatformToken: () => true });
    const b = p.upgrade(route, wsUrl, { preAuthenticated: true, verifyPlatformToken: () => true });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    a.bridge.begin(makeClient(sentA));
    b.bridge.begin(makeClient(sentB));
    // A 订阅目标类型，B 只订阅会话（无目标类型）。
    a.bridge.message(
      JSON.stringify({
        v: 1,
        kind: 'req',
        id: '1',
        method: 'events.subscribe',
        params: { types: ['node.reachability_changed'] },
      }),
    );
    b.bridge.message(
      JSON.stringify({
        v: 1,
        kind: 'req',
        id: '2',
        method: 'events.subscribe',
        params: { session_id: 's1' },
      }),
    );

    // 基线 ok → 失败迁移 → 应只注入 A。
    const { req, route: hroute, url } = healthReq();
    await p.handleHttp(req, hroute, url); // baseline
    mode = 'unreachable';
    await p.handleHttp(healthReq().req, hroute, url);

    const aFrames = sentA.map((s) => JSON.parse(s)).filter((f) => f.kind === 'event');
    expect(aFrames).toHaveLength(1);
    expect(aFrames[0].event.type).toBe('node.reachability_changed');
    expect(aFrames[0].event.data).toMatchObject({ node_id: 'n1', reachable: false });
    // live-only：注入帧 seq 恒 0（不占 node ring 的 seq 域）。
    expect(aFrames[0].seq).toBe(0);
    expect(sentB.filter((s) => JSON.parse(s).kind === 'event')).toHaveLength(0);
  });
});
