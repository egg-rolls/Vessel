/**
 * q-fleet-registry P1：机器级舰队定位索引 `~/.vessel/fleets.json`。
 *
 * 定位（设计稿 §2.1）：**可丢弃的定位索引，不是第三真相源**——
 * - 期望态权威 = compose manifest；逐舰队实际态权威 = pid/lock + nodes.json；
 *   联邦活目录 = hub registry.json。本文件只把这些源的「位置」登记到机器根。
 * - 字段全部来自既有 `GatewayPidRecord`（零新事实）+ dataDir/kind 定位键。
 * - **status 不落盘**（K6）：running/stale/down 由读侧 `collectGatewayState`
 *   既有状态机派生（pid 存活 + started_at + bootTime，L-024 防线原样复用）。
 * - 可重建：删掉本文件，各舰队下次启动自动重写；缺失/损坏 fail-soft 返回空，
 *   不阻断任何启动/停止路径（与 spawn manifest 同口径）。
 * - 残留不清理（M4a 裁④a）：正常退出也**保留索引条目为 down 残留**（索引 = 舰队
 *   定位目录/历史；exit 钩子只删 pid 记录，pid/lock 全缺 ⇒ 读侧派生 down）；
 *   崩溃残留读侧判 stale；下次启动 upsert 主键覆盖不膨胀。历史废弃条目显式清理归 prune。
 *
 * 写侧 = `writeForegroundGatewayPid` 接缝后加法一步（platform/node 族各写各的条目）；
 * 注销 = `unregisterFleetEntrySync` 条件删（pid+started_at 匹配才删，防误删他人），
 * M4a 后 exit 钩子不再调用，本体保留供显式清理（M4c prune 扩面）复用。
 * 并发写：进程内复用 core atomicWrite 的 per-file 串行写链；跨进程读-改-写竞态
 * 最坏丢一条他舰队条目 → 该舰队下次启动补写（fail-soft 诚实声明，设计 §2.3）。
 *
 * @module vessel/gateway/fleet-index
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWrite, sameDataDir } from '@vessel-agent/core';
import { resolveIsolatedConfigRoot } from '../data/data-paths';
import { type GatewayStateKind, isValidGatewayInstance, normalizeGatewayInstance } from './pid';

/** 索引文件形状版本（损坏/未知版本 fail-soft 视为空）。 */
export const FLEET_INDEX_VERSION = 1;

/**
 * 隔离 seam（VESSEL_USER_CONFIG 先例）：整体替换索引文件路径，供隔离运行 /
 * worktree 验证不动生产 `~/.vessel`。缺省经派生单源 resolveIsolatedConfigRoot
 * （data-paths，config init 写侧同消费）：VESSEL_USER_CONFIG 显式 → 其 dirname；
 * 否则 VESSEL_DATA_DIR 树外 → dataDir；否则机器根 `~/.vessel/fleets.json`
 * （config 根，**不是** production dataDir `~/.vessel/data`，K1）。
 * q-config-isolation-chain compose index 微步：隔离态 compose ps 不再读生产
 * 索引（呈生产舰队列表）；读写同路（注册/心跳/注销同走本解析）。
 */
export const FLEET_INDEX_PATH_ENV = 'VESSEL_FLEETS_INDEX';

/** 解析索引文件路径（env 显式覆盖优先；缺省随隔离派生单源）。 */
export function fleetIndexPath(env: Record<string, string | undefined> = process.env): string {
  const override = (env[FLEET_INDEX_PATH_ENV] ?? '').trim();
  if (override !== '') return path.resolve(override);
  return path.join(resolveIsolatedConfigRoot(env), 'fleets.json');
}

/**
 * 一条舰队定位条目 = GatewayPidRecord 全字段 + 定位键（data_dir/kind/instance）。
 * 主键 = (data_dir, kind, instance)：platform 与 node 族各写各的条目（设计 §2.3）。
 */
export interface FleetIndexEntry {
  /** 舰队边界 = dataDir（topology §3），绝对路径。 */
  data_dir: string;
  /** 状态文件族：platform（platform.pid）/ node（gateway.pid）。 */
  kind: GatewayStateKind;
  /** 实例名（恒规范化存储；缺省 'default'）。 */
  instance: string;
  pid: number;
  started_at: string;
  host: string;
  port: number;
  version: string;
  node_id?: string;
  daemon?: boolean;
  /** 可选提示字段（P2/K2：watchdog 探活成功顺带 touch，节流 ≥10s）。读侧判活权威永远是 pid 探测。 */
  last_heartbeat?: number;
}

export interface FleetIndexFile {
  v: number;
  fleets: FleetIndexEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 解析单条条目；任一字段非法 → null（读侧跳过，不阻断）。 */
export function parseFleetIndexEntry(raw: unknown): FleetIndexEntry | null {
  if (!isRecord(raw)) return null;
  const { data_dir, kind, instance, pid, started_at, host, port, version, node_id, daemon } = raw;
  if (typeof data_dir !== 'string' || data_dir.trim() === '') return null;
  if (kind !== 'platform' && kind !== 'node') return null;
  if (typeof instance !== 'string' || !isValidGatewayInstance(instance)) return null;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof started_at !== 'string' || Number.isNaN(Date.parse(started_at))) return null;
  if (typeof host !== 'string' || host.trim() === '') return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) return null;
  if (typeof version !== 'string' || version === '') return null;
  if (node_id !== undefined && (typeof node_id !== 'string' || node_id === '')) return null;
  if (daemon !== undefined && typeof daemon !== 'boolean') return null;
  const heartbeat = raw.last_heartbeat;
  if (heartbeat !== undefined && (typeof heartbeat !== 'number' || !Number.isFinite(heartbeat))) {
    return null;
  }
  return {
    data_dir: path.resolve(data_dir),
    kind,
    instance,
    pid,
    started_at,
    host,
    port,
    version,
    ...(node_id !== undefined ? { node_id } : {}),
    ...(daemon !== undefined ? { daemon } : {}),
    ...(heartbeat !== undefined ? { last_heartbeat: heartbeat } : {}),
  };
}

/** 解析整份索引；损坏/未知版本 → null（fail-soft，读者按空处理）。 */
export function parseFleetIndex(raw: unknown): FleetIndexFile | null {
  if (!isRecord(raw) || raw.v !== FLEET_INDEX_VERSION || !Array.isArray(raw.fleets)) return null;
  const fleets: FleetIndexEntry[] = [];
  for (const item of raw.fleets) {
    const entry = parseFleetIndexEntry(item);
    if (entry !== null) fleets.push(entry);
  }
  return { v: FLEET_INDEX_VERSION, fleets };
}

/** dataDir 相等判定：派生 core 契约叶（L3-04 单源；resolve + win32 fold 权威形）；导出名保留零 breaking。 */
export { sameDataDir };

/** 条目主键相等（data_dir + kind + instance）。 */
export function sameFleetIndexKey(
  a: Pick<FleetIndexEntry, 'data_dir' | 'kind' | 'instance'>,
  b: Pick<FleetIndexEntry, 'data_dir' | 'kind' | 'instance'>,
): boolean {
  return a.kind === b.kind && a.instance === b.instance && sameDataDir(a.data_dir, b.data_dir);
}

export interface FleetIndexOptions {
  /** 显式索引路径（缺省 fleetIndexPath(env)）。 */
  indexPath?: string;
  env?: Record<string, string | undefined>;
}

function resolveIndexPath(options: FleetIndexOptions = {}): string {
  return options.indexPath ?? fleetIndexPath(options.env);
}

/** 读索引；缺失/损坏 → 空数组（fail-soft，不阻断）。 */
export async function readFleetIndex(options: FleetIndexOptions = {}): Promise<FleetIndexEntry[]> {
  try {
    const raw = await fs.promises.readFile(resolveIndexPath(options), 'utf8');
    return parseFleetIndex(JSON.parse(raw))?.fleets ?? [];
  } catch {
    return [];
  }
}

/** 规范化待写条目（instance 缺省 default；data_dir resolve）。 */
export function normalizeFleetIndexEntry(entry: FleetIndexEntry): FleetIndexEntry {
  return {
    ...entry,
    data_dir: path.resolve(entry.data_dir),
    instance: normalizeGatewayInstance(entry.instance),
  };
}

/**
 * 启动注册：读-改-写 upsert（主键 data_dir+kind+instance）。
 * 0600 atomicWrite（进程内 per-file 串行写链）；失败由调用方 warn 不阻断启动。
 */
export async function registerFleetEntry(
  entry: FleetIndexEntry,
  options: FleetIndexOptions = {},
): Promise<void> {
  const filePath = resolveIndexPath(options);
  const normalized = normalizeFleetIndexEntry(entry);
  const existing = await readFleetIndex({ indexPath: filePath });
  const fleets = existing.filter((item) => !sameFleetIndexKey(item, normalized));
  fleets.push(normalized);
  const body: FleetIndexFile = { v: FLEET_INDEX_VERSION, fleets };
  await atomicWrite(filePath, `${JSON.stringify(body, null, 2)}\n`, {
    ensureDir: true,
    mode: 0o600,
  });
}

/**
 * 心跳 touch（q-fleet-registry P2/K2）：只更新既有自己条目的 last_heartbeat，
 * **绝不创建条目**（注册只归 writeForegroundGatewayPid 接缝）。
 *
 * 命中判据 = data_dir + kind + pid（instance 不猜：条目里存的是什么就匹配什么）。
 * pid 复用注记（L-024）：调用方是 watchdog 探活**成功**后的顺带 touch（刚经
 * /health 证实该 pid 活着），且 last_heartbeat 只是缓存提示——读侧判活权威
 * 永远是 pid+started_at+bootTime，心跳新不构成 running 判据。
 *
 * 读-改-写 + 0600 atomicWrite（进程内 per-file 串行写链）；跨进程竞态最坏
 * 丢一次心跳或一条他舰队条目（fail-soft，**下次启动补写**——touch 绝不创建
 * 条目，注册只归启动接缝；读侧回退 compose manifest/显式 --data-dir，设计 §2.3 同口径）。
 * 失败静默返回 false（索引非权威，绝不阻断 watchdog 判定）。
 */
export async function touchFleetHeartbeat(
  identity: Pick<FleetIndexEntry, 'data_dir' | 'kind' | 'pid'>,
  atMs: number,
  options: FleetIndexOptions = {},
): Promise<boolean> {
  const filePath = resolveIndexPath(options);
  try {
    const existing = await readFleetIndex({ indexPath: filePath });
    let touched = false;
    const fleets = existing.map((item) => {
      if (item.kind !== identity.kind || item.pid !== identity.pid) return item;
      if (!sameDataDir(item.data_dir, identity.data_dir)) return item;
      touched = true;
      return { ...item, last_heartbeat: atMs };
    });
    if (!touched) return false;
    const body: FleetIndexFile = { v: FLEET_INDEX_VERSION, fleets };
    await atomicWrite(filePath, `${JSON.stringify(body, null, 2)}\n`, {
      ensureDir: true,
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 条件注销（同步）：pid+started_at 匹配才删自己的条目，防误删他人
 * （deleteRecordIfOwnedSync 先例）。失败静默（残留读侧判 stale/down）。
 * M4a（裁④a）后 exit 钩子不再调用（正常退出保留 down 残留）；
 * 本体保留供显式清理（M4c prune 扩面）复用。
 */
export function unregisterFleetEntrySync(
  identity: Pick<FleetIndexEntry, 'data_dir' | 'kind' | 'instance' | 'pid' | 'started_at'>,
  options: FleetIndexOptions & { now?: number } = {},
): boolean {
  const filePath = resolveIndexPath(options);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const file = parseFleetIndex(JSON.parse(raw));
    if (file === null) return false;
    const wanted = Date.parse(identity.started_at);
    const kept = file.fleets.filter((item) => {
      if (!sameFleetIndexKey(item, identity)) return true;
      // 主键命中：pid+started_at 都匹配才删（他人条目不动）。
      return item.pid !== identity.pid || Date.parse(item.started_at) !== wanted;
    });
    if (kept.length === file.fleets.length) return false;
    const body: FleetIndexFile = { v: FLEET_INDEX_VERSION, fleets: kept };
    const tmp = `${filePath}.${process.pid}.${options.now ?? Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.renameSync(tmp, filePath);
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* benign: 临时文件清理尽力而为。 */
      }
      throw error;
    }
    return true;
  } catch {
    return false;
  }
}
