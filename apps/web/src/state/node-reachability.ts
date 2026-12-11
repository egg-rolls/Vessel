/**
 * node 可达性**独立小仓**（R-26 q-node-fault-domain·ADR D2/D3）。
 *
 * 两来源、一个权威（V-18：订阅层对≠集成对，不变量先钉死）：
 * - **事件源**＝`node.reachability_changed`（平台代理探活迁移·WS 桥注入·live-only seq 恒 0）。
 *   只加速迁移，**不参与任何 seq 记账**（与 InboxSignalStore 同范式，不进 EventStore）。
 * - **快照源**＝`platform.fleet.list` 走 **node canonical 面**（GatewayClient /v1/rpc·
 *   v5 修：平台 POST /platform/rpc allowlist 无 fleet.*·平台/node RPC 面分离 V-17）·
 *   读时派生·pid 存活权威·无周期滞后＝**对账权威**：
 *   每次快照覆盖事件态；重连漏事件 / 首探静默基线（serve tracker 首次观测不发事件）
 *   ⇒ 初始故障态一律由快照建立。
 *
 * 消费侧门控（ADR D3 分层诚实界）：发射器只观测连通性、不持 fleet.state——
 * starting（端口未 bind）可冒 reachable:false。故**四非故障态（starting/absent/unknown/
 * foreign-host）一律不出故障提示**，无论事件说什么；映射单源＝serve 导出
 * `fleetStateToReachability`（深引纯模块，不手写副本）。
 *
 * 派生语义：base = mapping(fleetState)；base undefined ⇒ 无提示；
 * effective = 事件覆盖 ?? base；effective === false ⇒ 故障提示。
 * 快照到达时事件覆盖重置为 base（快照权威），其后事件再覆盖。
 */
import { fleetStateToReachability } from '@vessel-agent/serve/platform/reachability';
import type { FleetEntry, FleetState, RunEvent } from '../gateway/types';

export const NODE_REACHABILITY_EVENT = 'node.reachability_changed';

export interface NodeFaultHint {
  nodeId?: string;
  name?: string;
  /** 事件 reason（unreachable/timeout）优先，回落 fleet reason（如 dead）。 */
  reason?: string;
  since?: number;
  lastError?: string;
}

export interface NodeReachabilityEntry {
  key: string;
  nodeId?: string;
  name?: string;
  fleetState?: FleetState;
  fleetReason?: string;
  eventReachable?: boolean;
  eventReason?: string;
  eventSince?: number;
  eventLastError?: string;
}

export interface NodeReachabilitySnapshot {
  entries: readonly NodeReachabilityEntry[];
  /** 快照是否到过（未到 ⇒ 一切提示静默，等 fleet.list 建立初始态）。 */
  fleetLoaded: boolean;
}

const EMPTY: NodeReachabilitySnapshot = { entries: [], fleetLoaded: false };

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

/** fleet 行缺 node_id（no-pid-record 噪声）⇒ 按 instance 名回落键。 */
function entryKey(nodeId: string | undefined, name: string | undefined): string | undefined {
  if (nodeId !== undefined) return nodeId;
  if (name !== undefined) return `name:${name}`;
  return undefined;
}

export class NodeReachabilityStore {
  private readonly entries = new Map<string, NodeReachabilityEntry>();
  private readonly listeners = new Set<() => void>();
  private snap: NodeReachabilitySnapshot = EMPTY;
  private fleetLoaded = false;

  /** 收一帧 reachability 迁移（调用方不过滤 node——本仓收所有 node，按 node_id 键控）。 */
  applyEvent(event: RunEvent): void {
    if (event.type !== NODE_REACHABILITY_EVENT) return;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const nodeId = str(data.node_id);
    if (nodeId === undefined || typeof data.reachable !== 'boolean') return;
    const key = nodeId;
    const prev = this.entries.get(key);
    const next: NodeReachabilityEntry = {
      ...(prev ?? { key }),
      key,
      nodeId,
      ...(str(data.node_name) !== undefined ? { name: str(data.node_name) } : {}),
      eventReachable: data.reachable,
      ...(str(data.reason) !== undefined ? { eventReason: str(data.reason) } : {}),
      ...(typeof data.since === 'number' ? { eventSince: data.since } : {}),
      ...(str(data.last_error) !== undefined ? { eventLastError: str(data.last_error) } : {}),
    };
    this.entries.set(key, next);
    this.publish();
  }

  /**
   * fleet.list 快照＝对账权威：整份覆盖 fleet 派生字段，并把事件覆盖重置为
   * mapping(state)（快照之后到的事件再覆盖）。快照里消失的 node ⇒ 条目撤下。
   */
  applyFleetSnapshot(fleets: readonly FleetEntry[]): void {
    const seen = new Set<string>();
    for (const row of fleets) {
      const key = entryKey(str(row.node_id), str(row.instance));
      if (key === undefined) continue;
      seen.add(key);
      const prev = this.entries.get(key);
      const base = fleetStateToReachability(row.state);
      this.entries.set(key, {
        ...(prev ?? { key }),
        key,
        ...(str(row.node_id) !== undefined ? { nodeId: str(row.node_id) } : {}),
        // v5f ②（PM 裁 b3b96f12·第三处根因修）：name 取 node_name（registry 显示名·与事件/roster
        // 三名一致）·缺省回退 instance（①未落地保旧行为）。旧径 name=instance('default')⇒attribution
        // 按 roster name('nodeB') 查失配⇒inline 0（canary 第五轮根因）。
        ...(str(row.node_name) !== undefined
          ? { name: str(row.node_name) }
          : str(row.instance) !== undefined
            ? { name: str(row.instance) }
            : {}),
        fleetState: row.state,
        ...(str(row.reason) !== undefined ? { fleetReason: str(row.reason) } : {}),
        // 快照权威：事件覆盖重置为快照派生值（undefined = 四非故障态 ⇒ 无覆盖）。
        eventReachable: base,
        eventReason: undefined,
        eventSince: undefined,
        eventLastError: undefined,
      });
    }
    for (const key of [...this.entries.keys()]) {
      if (!seen.has(key)) this.entries.delete(key);
    }
    this.fleetLoaded = true;
    this.publish();
  }

  /**
   * 故障提示（消费侧门控后）：按 node_id 优先、instance 名回落匹配。
   * 无快照 / 四非故障态 / effective !== false ⇒ null（不出提示）。
   */
  faultFor(ref: { nodeId?: string; name?: string }): NodeFaultHint | null {
    const entry = this.find(ref);
    if (entry === undefined || entry.fleetState === undefined) return null;
    const base = fleetStateToReachability(entry.fleetState);
    if (base === undefined) return null; // 四非故障态：事件说什么都不出提示
    const effective = entry.eventReachable ?? base;
    if (effective !== false) return null;
    const reason = entry.eventReason ?? entry.fleetReason;
    return {
      ...(entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {}),
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(entry.eventSince !== undefined ? { since: entry.eventSince } : {}),
      ...(entry.eventLastError !== undefined ? { lastError: entry.eventLastError } : {}),
    };
  }

  /** layer2 node 区投影：取该 node 的 fleet state/reason（无快照 ⇒ undefined）。 */
  entryFor(ref: { nodeId?: string; name?: string }): NodeReachabilityEntry | undefined {
    return this.find(ref);
  }

  private find(ref: { nodeId?: string; name?: string }): NodeReachabilityEntry | undefined {
    if (ref.nodeId !== undefined) {
      const byId = this.entries.get(ref.nodeId);
      if (byId !== undefined) return byId;
    }
    if (ref.name !== undefined) {
      const byName = this.entries.get(`name:${ref.name}`);
      if (byName !== undefined) return byName;
      for (const entry of this.entries.values()) {
        if (entry.name === ref.name) return entry;
      }
    }
    return undefined;
  }

  private publish(): void {
    this.snap = { entries: [...this.entries.values()], fleetLoaded: this.fleetLoaded };
    for (const l of this.listeners) l();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): NodeReachabilitySnapshot => this.snap;
}
