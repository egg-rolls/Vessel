/**
 * platform.fleet.* 方法（q-fleet-registry P2：机器级舰队聚合热读面）。
 *
 * 命名 K3（用户裁定）：`platform.fleet.list` / `platform.fleet.status`。
 * **这两个是 node canonical 表方法**（vessel op=rpc 可达，permission read），
 * 与 Platform Gateway `POST /platform/rpc` 的 6 方法冻结 allowlist 无关——
 * 后者不因此扩面（新增平台入口方法仍须改 ADR）。
 *
 * 复用第一（设计 §2.5/§2.6）：handler 不新造判活逻辑，只调装配层注入的
 * `fleetInventory` 聚合函数（P1，src/cli/commands/fleet/fleet-inventory.ts）——
 * 读机器根索引 `~/.vessel/fleets.json` 定位 + 逐舰队既有 `collectGatewayState`
 * 权威核态（pid 存活 + started_at + bootTime，L-024 防线原样）。
 *
 * 两个投影、同一份聚合（一次 RPC 查全舰队，免逐舰队 curl/翻 pid 文件）：
 * - `platform.fleet.list`：索引聚合视图原样（含定位字段；注册未声明的舰队
 *   同样只读列出——K7 unmanaged 只读不碰，编排边界不变）；
 * - `platform.fleet.status`：派生运行态投影（state/reason/uptime/index_drift；
 *   活 pid 记录优先，索引漂移不误导）。
 *
 * **status 读时派生、不落盘**（K6 防第二真相源）；索引缺失/损坏 fail-soft
 * 返回空 fleets（index_present:false），不抛错。冷启动悖论诚实声明：全舰队
 * 停 → 无 RPC 可打，冷读面走 CLI `compose ps`（同一聚合函数）。
 *
 * 未注入 inventory 时方法仍进 manifest，handler 返回 `not_supported`
 * （kanban/teams 先例，fail-closed）。只读：不写索引、不 spawn/停止任何进程。
 *
 * @module @vessel-agent/serve
 */

import { RpcError, type RpcMethodDefinition } from '../../rpc.js';

/**
 * 派生状态（与 P1 `FleetInventoryState` 逐字同形）：既有状态机七态 + `down`
 * （索引在案但 pid/lock 全缺）。`dead` 不是独立态——是 stale 的 reason。
 */
export type FleetRpcState =
  | 'absent'
  | 'starting'
  | 'running'
  | 'degraded'
  | 'stale'
  | 'unknown'
  | 'foreign-host'
  | 'down';

/** 单舰队投影（与 P1 `FleetInventoryEntry` 结构兼容；wire 契约归 serve）。 */
export interface FleetRpcEntry {
  data_dir: string;
  kind: 'platform' | 'node';
  instance: string;
  node_id?: string;
  /**
   * 节点展示名（additive 可选）：`<data_dir>/node.json` 的 `name`（bootstrap 写入，
   * 只读派生）。三名一致源——registry entry.name ≡ roster address.node ≡ 本字段
   * （同收敛 `resolveNodeIdentity`）。缺失 ⇒ 省略（消费侧回落 instance）。
   */
  node_name?: string;
  host: string;
  port: number;
  pid: number;
  started_at: string;
  version: string;
  daemon?: boolean;
  state: FleetRpcState;
  reason?: string;
  uptime_seconds?: number;
  /** 索引条目与活 pid 记录漂移：展示以活记录为权威。 */
  index_drift?: boolean;
  /** 心跳提示（watchdog 顺带 touch，节流 ≥10s）；判活权威永远是 pid 探测。 */
  last_heartbeat?: number;
  /**
   * down 残留分类（M4b 读侧投影，与 P1 `FleetInventoryEntry.down_class` 同形）：
   * launchable = 配置面有对应（可拉起）；abandoned = 历史废弃（可清理标记，
   * 索引条目不删）。仅 state === 'down' 且配置面可读时出现；折叠渲染归 M7。
   */
  down_class?: 'launchable' | 'abandoned';
}

/** 聚合快照（与 P1 `FleetInventory` 结构兼容）。 */
export interface FleetRpcSnapshot {
  as_of: string;
  index_path: string;
  index_present: boolean;
  fleets: FleetRpcEntry[];
}

export interface FleetMethodsDeps {
  /**
   * 装配层注入的跨舰队聚合读函数（P1 fleetInventory，隔离 seam
   * VESSEL_FLEETS_INDEX 经进程 env 生效）。未注入 = `platform.fleet.*`
   * 返回 `not_supported`。
   */
  inventory?: () => Promise<FleetRpcSnapshot>;
}

const FLEET_STATE_ENUM: readonly FleetRpcState[] = [
  'absent',
  'starting',
  'running',
  'degraded',
  'stale',
  'unknown',
  'foreign-host',
  'down',
];

/** list 行 schema：索引聚合视图全字段（定位 + 派生态）。 */
const fleetEntrySchema = {
  type: 'object',
  required: [
    'data_dir',
    'kind',
    'instance',
    'host',
    'port',
    'pid',
    'started_at',
    'version',
    'state',
  ],
  properties: {
    data_dir: { type: 'string' },
    kind: { type: 'string', enum: ['platform', 'node'] },
    instance: { type: 'string' },
    node_id: { type: 'string' },
    /** additive 可选（非 required）：缺失时消费侧回落 instance。 */
    node_name: { type: 'string' },
    host: { type: 'string' },
    port: { type: 'integer', minimum: 0, maximum: 65535 },
    pid: { type: 'integer', minimum: 1 },
    started_at: { type: 'string' },
    version: { type: 'string' },
    daemon: { type: 'boolean' },
    state: { type: 'string', enum: [...FLEET_STATE_ENUM] },
    reason: { type: 'string' },
    uptime_seconds: { type: 'integer', minimum: 0 },
    index_drift: { type: 'boolean' },
    last_heartbeat: { type: 'number' },
    down_class: { type: 'string', enum: ['launchable', 'abandoned'] },
  },
};

/** status 行 schema：运行态投影（身份 + 派生态，不带定位噪声）。 */
const fleetStatusRowSchema = {
  type: 'object',
  required: ['data_dir', 'kind', 'instance', 'port', 'pid', 'version', 'state'],
  properties: {
    data_dir: { type: 'string' },
    kind: { type: 'string', enum: ['platform', 'node'] },
    instance: { type: 'string' },
    node_id: { type: 'string' },
    port: { type: 'integer', minimum: 0, maximum: 65535 },
    pid: { type: 'integer', minimum: 1 },
    version: { type: 'string' },
    state: { type: 'string', enum: [...FLEET_STATE_ENUM] },
    reason: { type: 'string' },
    uptime_seconds: { type: 'integer', minimum: 0 },
    index_drift: { type: 'boolean' },
    last_heartbeat: { type: 'number' },
    down_class: { type: 'string', enum: ['launchable', 'abandoned'] },
  },
};

function requireInventory(deps: FleetMethodsDeps): () => Promise<FleetRpcSnapshot> {
  if (deps.inventory === undefined) {
    throw new RpcError('not_supported', 'Fleet inventory is not assembled');
  }
  return deps.inventory;
}

/** status 投影：只留身份 + 派生运行态（同一份聚合，不二次探测）。 */
function statusRow(entry: FleetRpcEntry): Record<string, unknown> {
  return {
    data_dir: entry.data_dir,
    kind: entry.kind,
    instance: entry.instance,
    ...(entry.node_id !== undefined ? { node_id: entry.node_id } : {}),
    port: entry.port,
    pid: entry.pid,
    version: entry.version,
    state: entry.state,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    ...(entry.uptime_seconds !== undefined ? { uptime_seconds: entry.uptime_seconds } : {}),
    ...(entry.index_drift === true ? { index_drift: true } : {}),
    ...(entry.last_heartbeat !== undefined ? { last_heartbeat: entry.last_heartbeat } : {}),
    ...(entry.down_class !== undefined ? { down_class: entry.down_class } : {}),
  };
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createFleetMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const FLEET_RPC_NAMESPACES = ['platform'] as const;

export function createFleetMethods(deps: FleetMethodsDeps): RpcMethodDefinition[] {
  return [
    {
      name: 'platform.fleet.list',
      permission: 'read',
      params_schema: { type: 'object', properties: {} },
      result_schema: {
        type: 'object',
        required: ['as_of', 'index_path', 'index_present', 'fleets'],
        properties: {
          as_of: { type: 'string' },
          index_path: { type: 'string' },
          index_present: { type: 'boolean' },
          fleets: { type: 'array', items: fleetEntrySchema },
        },
      },
      handler: async () => {
        const inventory = requireInventory(deps);
        return await inventory();
      },
    },
    {
      name: 'platform.fleet.status',
      permission: 'read',
      params_schema: { type: 'object', properties: {} },
      result_schema: {
        type: 'object',
        required: ['as_of', 'index_present', 'fleets'],
        properties: {
          as_of: { type: 'string' },
          index_present: { type: 'boolean' },
          fleets: { type: 'array', items: fleetStatusRowSchema },
        },
      },
      handler: async () => {
        const inventory = requireInventory(deps);
        const snapshot = await inventory();
        return {
          as_of: snapshot.as_of,
          index_present: snapshot.index_present,
          fleets: snapshot.fleets.map(statusRow),
        };
      },
    },
  ];
}
