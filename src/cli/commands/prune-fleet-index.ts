/**
 * M4c prune 扩面 fleet-index-down：舰队索引 down 残留（历史废弃）条目的扫描与条件删。
 *
 * 定位（brief §M4c / additive③设计 §1 层2，用户显式清理）：
 * - **只供显式 CLI `vessel prune` 消费**（pruneCommand 在 data-lock exclusive 下合并
 *   进 PruneReport）；`pruneTenantData` / auto-prune 永不引用本模块——
 *   **no background auto-prune**（宪10/15，勿造自动魔法）。
 * - 判据双条件，全部消费既有单源，零第二套：
 *   1. **down 残留**（pid/lock 全缺）＝ `fleetInventory` 状态机投影 `state === 'down'`
 *      （collectGatewayState 权威核态，L-024 防线原样；活态/stale/unknown 不入本类别）；
 *   2. **历史废弃**＝ M4b 分类单源 `down_class === 'abandoned'`（fleet-down-class：
 *      classifyDownEntry/loadLaunchablePlane，含 junction realpath 规范化层）。
 *      `launchable`（配置面有对应，可拉起）绝不删；`down_class` 缺省（配置面不可读，
 *      分类未知）fail-closed 不删。
 * - `--older-than` 可选叠加（复用既有「状态为主、时间只是可选条件」口径）：索引条目
 *   无停止时刻事实（K6 零新事实），判老锚点 = 最后已知存活时刻
 *   max(started_at, last_heartbeat)（先例：agent closed_at 取 last_seen 同型代理）；
 *   锚点查不到 ⇒ 宁可留。不传则完全不看时间。
 * - 删除走 `unregisterFleetEntrySync` 同款防误删（主键 + pid+started_at 匹配才删）：
 *   down 条目 pid 已死 ⇒ 匹配残留自己；扫描与删除之间条目被新注册覆盖
 *   （pid/started_at 变）⇒ 匹配失败拒删（refused_fleet_entries），绝不误删他人。
 * - 体积记账先例（agent 记录嵌共享快照）：条目嵌 fleets.json 无独立文件体积，
 *   按原始条目序列化字节数记账。
 * - dry-run 只读零删；真删由调用方保证已持 data-lock exclusive（拿不到锁拒绝，
 *   不降级不 partial——锁在 pruneCommand 层，与本模块扫描/删除同窗）。
 *
 * @module vessel/commands/prune-fleet-index
 */

import type { ObjectTally } from '../../data/prune-wiring';
import {
  readFleetIndex,
  sameFleetIndexKey,
  unregisterFleetEntrySync,
} from '../../gateway/fleet-index';
import { fleetInventory } from './fleet/fleet-inventory';

/** M4c 保留/拒删计数（合并进 PruneReport.skipped，机器可读） */
export interface FleetIndexPruneSkipped {
  /** down 但配置面有对应（可拉起，绝不删） */
  kept_launchable_fleets: number;
  /** down 但分类未知（配置面不可读，fail-closed 不删） */
  kept_unknown_class_fleets: number;
  /** down+历史废弃但 --older-than 下不够老（宁可留） */
  kept_too_new_fleets: number;
  /** unregister 防误删匹配失败（条目已被新注册覆盖等） */
  refused_fleet_entries: number;
}

export interface FleetIndexPruneResult {
  tally: ObjectTally;
  skipped: FleetIndexPruneSkipped;
}

export interface FleetIndexPruneOptions {
  env?: Record<string, string | undefined>;
  /** 显式索引路径（隔离 seam；缺省 fleetIndexPath(env)） */
  indexPath?: string;
  /** 可选叠加阈值（ms）；缺省 = 不看时间 */
  olderThanMs?: number;
  /** 固定时钟：dry-run 与真删同一口径 */
  now: number;
  dryRun: boolean;
}

/**
 * 扫一遍（fleetInventory 只读投影）、条件删一遍（unregisterFleetEntrySync）。
 * 两个模式读同一份投影、同一判据，dry-run 的条数就是 --yes 会删的条数。
 */
export async function pruneFleetIndexDown(
  options: FleetIndexPruneOptions,
): Promise<FleetIndexPruneResult> {
  const env = options.env ?? process.env;
  const inventory = await fleetInventory({
    env,
    ...(options.indexPath !== undefined ? { indexPath: options.indexPath } : {}),
    now: () => options.now,
  });
  // 原始条目（存储权威形）：体积记账 + 防误删身份核对；inventory 是派生投影。
  const rawEntries = await readFleetIndex({ indexPath: inventory.index_path });
  const tally: ObjectTally = { deleted: 0, bytes: 0 };
  const skipped: FleetIndexPruneSkipped = {
    kept_launchable_fleets: 0,
    kept_unknown_class_fleets: 0,
    kept_too_new_fleets: 0,
    refused_fleet_entries: 0,
  };

  for (const entry of inventory.fleets) {
    // 条件①：down 残留（pid/lock 全缺）。活态/stale/unknown/foreign-host 不入本类别。
    if (entry.state !== 'down') continue;
    // 条件②：M4b 分类单源投影。未知（配置面不可读）fail-closed 不删。
    if (entry.down_class === undefined) {
      skipped.kept_unknown_class_fleets += 1;
      continue;
    }
    if (entry.down_class === 'launchable') {
      skipped.kept_launchable_fleets += 1;
      continue;
    }
    // abandoned（历史废弃）：可选 --older-than 叠加（锚点 = 最后已知存活时刻）。
    if (options.olderThanMs !== undefined) {
      const startedMs = Date.parse(entry.started_at);
      const anchor = Math.max(startedMs, entry.last_heartbeat ?? startedMs);
      if (!Number.isFinite(anchor) || options.now - anchor <= options.olderThanMs) {
        skipped.kept_too_new_fleets += 1;
        continue;
      }
    }
    const raw = rawEntries.find((item) => sameFleetIndexKey(item, entry));
    const bytes = Buffer.byteLength(JSON.stringify(raw ?? entry), 'utf8');
    if (options.dryRun) {
      tally.deleted += 1;
      tally.bytes += bytes;
      continue;
    }
    // 防误删：主键 + pid+started_at 匹配才删（down 条目 pid 死 ⇒ 匹配残留自己；
    // 扫描后被新注册覆盖 ⇒ 匹配失败拒删，绝不误删他人）。
    const removed = unregisterFleetEntrySync(
      {
        data_dir: entry.data_dir,
        kind: entry.kind,
        instance: entry.instance,
        pid: entry.pid,
        started_at: entry.started_at,
      },
      { indexPath: inventory.index_path, now: options.now },
    );
    if (removed) {
      tally.deleted += 1;
      tally.bytes += bytes;
    } else {
      skipped.refused_fleet_entries += 1;
    }
  }
  return { tally, skipped };
}
