/**
 * `platform.fleet.list` / `platform.fleet.status` wire 副本（R-26 q-node-fault-domain）。
 *
 * 镜像生产方 `packages/serve/src/gateway/methods/fleet.ts`（tip 248e8f47 亲核）：
 * - list 行＝索引聚合视图全字段（定位 + 派生态）；status 行＝运行态投影（身份 + 派生态）。
 * - state 8 值枚举与 `FLEET_STATE_ENUM` 逐字一致；**映射单源在 serve**
 *   `@vessel-agent/serve/platform/reachability#fleetStateToReachability`，本文件只镜像形状，
 *   **不手写映射副本**（ADR D3）。
 * - `node_id` 可选（no-pid-record 噪声·registry-identity-fix-r2 在飞）⇒ 消费侧容忍缺省，
 *   按 instance 名回落匹配。
 */

/** fleet 读时派生 state（K6/M4b）；dead 非独立态，是 stale 的 reason。 */
export type FleetState =
  | 'absent'
  | 'starting'
  | 'running'
  | 'degraded'
  | 'stale'
  | 'unknown'
  | 'foreign-host'
  | 'down';

export interface FleetEntry {
  data_dir: string;
  kind: 'platform' | 'node';
  instance: string;
  node_id?: string;
  host?: string;
  port: number;
  pid: number;
  started_at?: string;
  version: string;
  daemon?: boolean;
  state: FleetState;
  reason?: string;
  uptime_seconds?: number;
  index_drift?: boolean;
  last_heartbeat?: number;
  down_class?: 'launchable' | 'abandoned';
}

export interface FleetListResult {
  as_of: string;
  index_path: string;
  index_present: boolean;
  fleets: FleetEntry[];
}
