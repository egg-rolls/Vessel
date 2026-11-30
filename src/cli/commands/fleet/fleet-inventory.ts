/**
 * q-fleet-registry P1：`fleetInventory` 跨舰队聚合读函数（设计 §2.5）。
 *
 * 一个聚合函数、两个投影（P1 CLI 冷读面；P2 起 RPC 热读面 platform.fleet.list|status
 * 经装配层注入本函数，packages/serve/src/gateway/methods/fleet.ts）：
 * 1. 读机器根索引 `~/.vessel/fleets.json`（缺失/损坏 → 空，fail-soft）；
 * 2. 逐条目走既有 `collectGatewayState`（权威核态，状态机原样复用，
 *    pid 存活 + started_at + bootTime，L-024 防线不新造判活逻辑）；
 * 3. 派生 {data_dir, kind, instance, node_id, port, pid, state, uptime_seconds, version}。
 *
 * **status 读时派生、不落盘**（K6 防第二真相源）：索引只定位；pid 文件在案时
 * 以 pid 记录为权威（索引条目漂移 → 用活记录字段覆盖展示，state 取状态机判定）；
 * pid/lock 全缺 → `down`（索引残留，进程已正常退出清理）。
 *
 * 冷启动悖论诚实声明（compose 设计 §2.3 同口径）：全舰队停 → 无 RPC 可打，
 * 本函数是纯本地文件读 + 本机 pid 探测，全停时照常工作（stale/down 可见）。
 *
 * 只读：不 bootstrap、不写锁、不 spawn/停止任何进程、不写索引。
 *
 * @module vessel/commands/fleet/fleet-inventory
 */

import { readFile } from 'node:fs/promises';
import {
  type FleetIndexEntry,
  fleetIndexPath,
  parseFleetIndex,
  readFleetIndex,
  sameDataDir,
} from '../../../gateway/fleet-index';
import {
  collectGatewayState,
  type GatewayStateEntry,
  type GatewayStateKind,
  type GatewayStateSnapshot,
  normalizeGatewayInstance,
} from '../../../gateway/pid';

/** 派生状态：既有状态机七态 + `down`（索引在案但 pid/lock 全缺）。 */
export type FleetInventoryState = GatewayStateEntry['state'] | 'down';

export interface FleetInventoryEntry {
  data_dir: string;
  kind: GatewayStateKind;
  instance: string;
  node_id?: string;
  host: string;
  port: number;
  pid: number;
  started_at: string;
  version: string;
  daemon?: boolean;
  state: FleetInventoryState;
  reason?: string;
  uptime_seconds?: number;
  /** 索引条目与活 pid 记录漂移（pid/started_at 不一致）：展示以活记录为权威。 */
  index_drift?: boolean;
  /** 心跳提示（P2/K2：watchdog 顺带 touch，节流 ≥10s）；判活权威永远是 pid 探测。 */
  last_heartbeat?: number;
}

export interface FleetInventory {
  as_of: string;
  index_path: string;
  /** 索引文件是否在案且可解析（缺失/损坏 = false，fleets 为空）。 */
  index_present: boolean;
  fleets: FleetInventoryEntry[];
}

export interface FleetInventoryOptions {
  env?: Record<string, string | undefined>;
  /** 显式索引路径（隔离 seam；缺省 fleetIndexPath(env)）。 */
  indexPath?: string;
  now?: () => number;
  /** 内部探针注入；缺省 collectGatewayState。 */
  collectState?: typeof collectGatewayState;
}

function findEntry(
  snapshot: GatewayStateSnapshot,
  instance: string,
): GatewayStateEntry | undefined {
  return snapshot.entries.find((entry) => entry.instance === instance);
}

/**
 * 跨舰队只读盘点：索引定位 + 逐舰队权威核态。
 * 同一 (data_dir, kind) 只 collect 一次（多实例共享快照）。
 */
export async function fleetInventory(options: FleetInventoryOptions = {}): Promise<FleetInventory> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const collectState = options.collectState ?? collectGatewayState;
  const indexPath = options.indexPath ?? fleetIndexPath(env);
  const entries = await readFleetIndex({ indexPath });
  // 索引在案判定：readFleetIndex fail-soft 返回空；空索引与缺失同投影（诚实：
  // index_present 仅表示「读到了可解析文件」，经 collect 前单独探一次）。
  const indexPresent = await readFleetIndexPresent(indexPath);

  const snapshots = new Map<string, GatewayStateSnapshot>();
  const fleets: FleetInventoryEntry[] = [];
  for (const item of entries) {
    const key = `${item.kind}:${item.data_dir}`;
    let snapshot = snapshots.get(key);
    if (snapshot === undefined) {
      snapshot = await collectState(item.data_dir, { kind: item.kind });
      snapshots.set(key, snapshot);
    }
    fleets.push(deriveEntry(item, findEntry(snapshot, item.instance), now()));
  }
  return {
    as_of: new Date(now()).toISOString(),
    index_path: indexPath,
    index_present: indexPresent,
    fleets,
  };
}

async function readFleetIndexPresent(indexPath: string): Promise<boolean> {
  try {
    const raw = await readFile(indexPath, 'utf8');
    return parseFleetIndex(JSON.parse(raw)) !== null;
  } catch {
    return false;
  }
}

/** 单条目派生：活 pid 记录优先（权威），索引只供定位与 down 判定。 */
function deriveEntry(
  item: FleetIndexEntry,
  entry: GatewayStateEntry | undefined,
  nowMs: number,
): FleetInventoryEntry {
  const instance = normalizeGatewayInstance(item.instance);
  if (entry === undefined || entry.state === 'absent') {
    // pid/lock 全缺：进程已正常退出（exit 钩子清了 pid 文件）但索引残留，
    // 或 dataDir 已不可达。诚实报 down，不猜 running。
    return {
      data_dir: item.data_dir,
      kind: item.kind,
      instance,
      host: item.host,
      port: item.port,
      pid: item.pid,
      started_at: item.started_at,
      version: item.version,
      ...(item.node_id !== undefined ? { node_id: item.node_id } : {}),
      ...(item.daemon !== undefined ? { daemon: item.daemon } : {}),
      ...(item.last_heartbeat !== undefined ? { last_heartbeat: item.last_heartbeat } : {}),
      state: 'down',
      reason: 'no-pid-record',
    };
  }
  const record = entry.record;
  const drift =
    record !== undefined &&
    (record.pid !== item.pid || Date.parse(record.started_at) !== Date.parse(item.started_at));
  // 活记录在案 → 字段以记录为权威（索引漂移不误导）；否则用索引定位字段。
  const source = record ?? item;
  const startedMs = Date.parse(source.started_at);
  const live = entry.state === 'running' || entry.state === 'degraded';
  return {
    data_dir: item.data_dir,
    kind: item.kind,
    instance,
    host: source.host,
    port: source.port,
    pid: source.pid,
    started_at: source.started_at,
    version: source.version,
    ...(source.node_id !== undefined ? { node_id: source.node_id } : {}),
    ...(source.daemon !== undefined ? { daemon: source.daemon } : {}),
    state: entry.state,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    ...(live && !Number.isNaN(startedMs)
      ? { uptime_seconds: Math.max(0, Math.floor((nowMs - startedMs) / 1000)) }
      : {}),
    ...(drift ? { index_drift: true } : {}),
    ...(item.last_heartbeat !== undefined ? { last_heartbeat: item.last_heartbeat } : {}),
  };
}

/** 按 dataDir 找索引条目（compose ps 声明舰队 ∧ 索引并集视图用）。 */
export function matchInventoryByDataDir(
  inventory: FleetInventory,
  dataDir: string,
): FleetInventoryEntry[] {
  return inventory.fleets.filter((entry) => sameDataDir(entry.data_dir, dataDir));
}
