/**
 * q-fleet-registry P1：`fleetInventory` 跨舰队聚合读函数（设计 §2.5）。
 *
 * 一个聚合函数、两个投影（P1 CLI 冷读面；P2 起 RPC 热读面 platform.fleet.list|status
 * 经装配层注入本函数，packages/serve/src/gateway/methods/fleet.ts）：
 * 1. 读机器根索引 `~/.vessel/fleets.json`（缺失/损坏 → 空，fail-soft）；
 * 2. 逐条目走既有 `collectGatewayState`（权威核态，状态机原样复用，
 *    pid 存活 + started_at + bootTime，L-024 防线不新造判活逻辑）；
 *    node 条目带派生 probe token（resolveNodeStopToken 单源，create:false 只读；
 *    q-node-control-no-token-probe：无 token 时 node 监听被误判 no-token degraded）；
 * 3. 派生 {data_dir, kind, instance, node_id, port, pid, state, uptime_seconds, version}。
 *
 * M4b 读侧过滤（additive③层1）：down 残留条目附 `down_class` 分类投影
 * （launchable 可拉起 / abandoned 历史废弃可清理）——配置面 registry 对应判定
 * 落分类单源 fleet-down-class（M4c prune 复用）；**索引条目不删**，默认折叠
 * 渲染归 M7。配置面不可读 ⇒ 不打标记（fail-honest）。
 *
 * **status 读时派生、不落盘**（K6 防第二真相源）：索引只定位；pid 文件在案时
 * 以 pid 记录为权威（索引条目漂移 → 用活记录字段覆盖展示，state 取状态机判定）；
 * pid/lock 全缺 → 先按索引定位字段走同一 classifyGatewayRecord 判活（q-registry-identity）：
 * **进程还活着就不是 down**（running/degraded），只有确认不在（stale/dead/pre-boot）才 `down`。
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
  classifyDownEntry,
  type FleetDownClass,
  type LaunchablePlane,
  loadLaunchablePlane,
} from '../../../gateway/fleet-down-class';
import {
  type FleetIndexEntry,
  fleetIndexPath,
  parseFleetIndex,
  readFleetIndex,
  sameDataDir,
} from '../../../gateway/fleet-index';
import { resolveNodeStopToken } from '../../../gateway/node-supervisor';
import {
  classifyGatewayRecord,
  collectGatewayState,
  type GatewayStateEntry,
  type GatewayStateKind,
  type GatewayStateSnapshot,
  normalizeGatewayInstance,
} from '../../../gateway/pid';
import { nodeJsonPath } from '../../../node/node-identity';

/** 派生状态：既有状态机七态 + `down`（索引在案但 pid/lock 全缺）。 */
export type FleetInventoryState = GatewayStateEntry['state'] | 'down';

export interface FleetInventoryEntry {
  data_dir: string;
  kind: GatewayStateKind;
  instance: string;
  node_id?: string;
  /**
   * 节点展示名（additive 可选）：取自 `<data_dir>/node.json` 的 `name`（只读，与
   * `fleet status` / `ps` 的 `readIdentity` 同口径）。三名一致源——bootstrap 写入
   * 的 node.json `name` ≡ registry entry.name ≡ roster address.node（同收敛
   * `resolveNodeIdentity`）。缺失/损坏/无名 ⇒ 省略本字段（前端回落 instance）。
   */
  node_name?: string;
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
  /**
   * down 残留分类（M4b 读侧投影，K6 读时派生不落盘；分类单源 fleet-down-class）：
   * `launchable` = 配置面 registry 有对应 data_dir（近期停止，保留显示 + 拉起可达）；
   * `abandoned` = 配置面无对应（历史废弃，可清理标记；索引条目不删，显式清理归 M4c prune）。
   * 仅 state === 'down' 且配置面可读时出现；配置面不可读 ⇒ 缺省（分类未知，不猜）。
   * 默认折叠/过滤渲染归 M7（apps/web），本投影只供标记。
   */
  down_class?: FleetDownClass;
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
 * node probe token（q-node-control-no-token-probe，活例#3）：复用停止凭据接缝
 * resolveNodeStopToken（effectiveNodeToken 单源：显式 > 注入 > 派生 vessel:node:<id>）。
 *
 * - `create: false`：只读盘点不生成根密钥（查询不写盘）；
 * - `registryDataDir = item.data_dir`：隐式拓扑 node dataDir == 平台 dataDir，
 *   registry（若在案）同址可查 config_path；读不出回落空 config 纯派生
 *   （零配置舰队 node，与 resolveNodeStopCredential 兜底 4 同口径）；
 * - 派生失败返回 `''` → 不带 token（fail-honest：状态机照旧 no-token degraded，
 *   不装 running）。platform kind 不需要 token（isPlatform 探针无鉴权）。
 */
async function nodeProbeToken(
  item: FleetIndexEntry,
  env: Record<string, string | undefined>,
): Promise<string> {
  if (item.kind !== 'node' || item.node_id === undefined) return '';
  return await resolveNodeStopToken({
    nodeId: item.node_id,
    dataDir: item.data_dir,
    registryDataDir: item.data_dir,
    env,
    create: false,
  });
}

/**
 * 只读 `<data_dir>/node.json` 的展示名（与 fleet status/ps `readIdentity` 同口径：
 * 缺失/损坏/非对象/无名 ⇒ undefined；**不创建、不改写**）。
 *
 * node_name 三名一致源：bootstrap 写入的 node.json `name` ≡ registry entry.name ≡
 * roster address.node（三者同收敛于 `resolveNodeIdentity`）。零配置/旧文件缺 `name`
 * 时省略字段（前端回落 instance 保旧行为，不猜 hostname）。
 */
async function readNodeName(dataDir: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(nodeJsonPath(dataDir), 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const name = (parsed as Record<string, unknown>).name;
      if (typeof name === 'string' && name !== '') return name;
    }
  } catch {
    // 缺失 / 损坏：只读视图不修复、不重建（创建归 resolveNodeIdentity 的启动路径）。
  }
  return undefined;
}

/**
 * 跨舰队只读盘点：索引定位 + 逐舰队权威核态。
 * 同一 (data_dir, kind, node_id) 只 collect 一次（多实例共享快照）；
 * node 条目逐条目派生 probe token（node_id 进缓存键，防跨 node 串 token）。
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

  // M4b 读侧过滤：配置面拉起目标一次读（分类单源 fleet-down-class，M4c prune 复用）；
  // 只读 fail-soft——配置面不可读 ⇒ undefined ⇒ down 条目不打标记（分类未知不猜）。
  const plane = entries.length > 0 ? await loadLaunchablePlane({ env }) : undefined;

  const snapshots = new Map<string, GatewayStateSnapshot>();
  const nodeNames = new Map<string, string | undefined>();
  const fleets: FleetInventoryEntry[] = [];
  for (const item of entries) {
    const key = `${item.kind}:${item.data_dir}:${item.node_id ?? ''}`;
    // node 身份核的派生 probe token（只读；缺失 = '' ⇒ 走干净回退，不装 running）。
    const token = await nodeProbeToken(item, env);
    let snapshot = snapshots.get(key);
    if (snapshot === undefined) {
      snapshot = await collectState(item.data_dir, {
        kind: item.kind,
        ...(token !== '' ? { token } : {}),
      });
      snapshots.set(key, snapshot);
    }
    // 展示名：按 data_dir 记忆化读一次 node.json（多实例共享目录不重复读）。
    if (!nodeNames.has(item.data_dir)) {
      nodeNames.set(item.data_dir, await readNodeName(item.data_dir));
    }
    fleets.push(
      await deriveEntry(
        item,
        findEntry(snapshot, item.instance),
        now(),
        plane,
        token,
        nodeNames.get(item.data_dir),
      ),
    );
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
async function deriveEntry(
  item: FleetIndexEntry,
  entry: GatewayStateEntry | undefined,
  nowMs: number,
  plane: LaunchablePlane | undefined,
  token: string,
  nodeName?: string,
): Promise<FleetInventoryEntry> {
  const instance = normalizeGatewayInstance(item.instance);
  if (entry === undefined || entry.state === 'absent') {
    // pid/lock 全缺。两种情况必须分开（q-registry-identity R-25 ③）：
    //  (a) 进程确已退出（崩溃/优雅退出清了记录）⇒ 索引残留 ⇒ down（原行为）；
    //  (b) **进程仍活着**、只是记录缺失（重启竞态/记录被清/盘上记录不可读）⇒ 旧实现
    //      直接判 `down/no-pid-record`，把活进程说成死的（ops 2026-12-09 实证：
    //      gateway.restart 自检据此报 no running node）。
    // 判活不新造：用索引定位字段重建候选记录，交给**同一个** classifyGatewayRecord
    // 状态机（pid 存活 + started_at/bootTime + 身份探针单源）。running/degraded = 进程
    // 确实在（degraded 只是身份未确认），就不是 down；stale（死/pre-boot PID 复用）才 down。
    // 只读派生、不修记录（K6 不落盘；自愈另议）。
    const candidate = {
      pid: item.pid,
      started_at: item.started_at,
      host: item.host,
      port: item.port,
      version: item.version,
      ...(item.node_id !== undefined ? { node_id: item.node_id } : {}),
    };
    const probe = await classifyGatewayRecord(candidate, {
      ...(token !== '' ? { token } : {}),
    });
    if (probe.state === 'running' || probe.state === 'degraded') {
      const startedMs = Date.parse(item.started_at);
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
        ...(nodeName !== undefined ? { node_name: nodeName } : {}),
        ...(item.daemon !== undefined ? { daemon: item.daemon } : {}),
        ...(item.last_heartbeat !== undefined ? { last_heartbeat: item.last_heartbeat } : {}),
        state: probe.state,
        ...(probe.reason !== undefined ? { reason: probe.reason } : {}),
        ...(probe.state === 'running' && !Number.isNaN(startedMs)
          ? { uptime_seconds: Math.max(0, Math.floor((nowMs - startedMs) / 1000)) }
          : {}),
      };
    }
    // 已确认不在（stale/dead/pre-boot）：索引残留，诚实报 down，不猜 running。
    // M4b：down 残留读侧分类（可拉起/历史废弃）——配置面可读才打标记，索引条目不删。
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
      ...(nodeName !== undefined ? { node_name: nodeName } : {}),
      ...(item.daemon !== undefined ? { daemon: item.daemon } : {}),
      ...(item.last_heartbeat !== undefined ? { last_heartbeat: item.last_heartbeat } : {}),
      state: 'down',
      reason: 'no-pid-record',
      ...(plane !== undefined ? { down_class: classifyDownEntry(item, plane) } : {}),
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
    ...(nodeName !== undefined ? { node_name: nodeName } : {}),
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
