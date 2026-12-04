/**
 * M4b 读侧过滤：down 残留条目「可拉起 vs 历史废弃」分类单源（惠15.5）。
 *
 * 设计源 backend-arch-additive-precondition-design §1 层1（读侧过滤优先，非破坏）：
 * 配置面 registry 有对应 data_dir ⇒ 近期停止**可拉起**（保留显示 + 拉起可达）；
 * 无对应 ⇒ **历史废弃**（读侧标记可清理，默认折叠投影归 M7 渲染；索引条目不删，
 * 显式清理归 M4c prune 扩面——本 helper 即 M4c 复用的同一份分类，勿造第二套）。
 *
 * 定位（K6 / 宪10）：
 * - **读时派生不落盘**：分类是读侧投影标记，不写索引、不写任何文件；
 * - **无新数据源**：配置面 = 既有 loadConfig（config 解析单源）+ resolveDataDir
 *   （dataDir 单源）+ loadNodeRegistry（nodes.json 读侧原语，resolveLocalNodes
 *   同款 registry 选择语义：ready ⇒ registry 条目；missing ⇒ 隐式单节点，
 *   data_dir = gatewayDataDir，synthesizeImplicitNode 先例）；
 * - **data_dir 等价判定复用 sameDataDir**（L3-04 单源：resolve + win32 fold，
 *   防同树异表示误判——防复发 P3 先例；勿另立裸 !== / path.relative 副本）。
 *
 * fail-honest：配置面不可读（loadConfig 抛错 / 校验错误 / registry 损坏）⇒
 * 返回 undefined，读侧**不打标记**（分类未知 ≠ 历史废弃；M4c 对未知不删，
 * fail-closed 防误删可拉起）。
 *
 * @module vessel/gateway/fleet-down-class
 */

import { loadConfig } from '../../packages/config/src/index';
import { resolveDataDir } from '../data/data-paths';
import { type FleetIndexEntry, sameDataDir } from './fleet-index';
import { loadNodeRegistry } from './node-registry';

/** down 残留分类：可拉起（配置面有对应）/ 历史废弃（配置面无对应，可清理）。 */
export type FleetDownClass = 'launchable' | 'abandoned';

/**
 * 配置面拉起目标（读侧快照，不落盘）：
 * - platformDataDir：本配置面 platform dataDir（platform 族条目拉起判定）；
 * - nodeDataDirs：node 族拉起目标 = nodes.json registry 条目 data_dir；
 *   registry 缺失 ⇒ 隐式单节点 [platformDataDir]（resolveLocalNodes 同语义）。
 */
export interface LaunchablePlane {
  platformDataDir: string;
  nodeDataDirs: string[];
}

/**
 * 分类单源（M4b 读侧投影 + M4c prune 判据共用）：
 * down 条目 data_dir 与配置面拉起目标 sameDataDir 等价 ⇒ launchable，否则 abandoned。
 * 只对 down 残留（pid/lock 全缺）有意义；活态/stale 条目不走本分类。
 */
export function classifyDownEntry(
  entry: Pick<FleetIndexEntry, 'data_dir' | 'kind'>,
  plane: LaunchablePlane,
): FleetDownClass {
  const targets = entry.kind === 'platform' ? [plane.platformDataDir] : plane.nodeDataDirs;
  return targets.some((dir) => sameDataDir(entry.data_dir, dir)) ? 'launchable' : 'abandoned';
}

/**
 * 读配置面拉起目标（只读；失败 fail-soft 返回 undefined，不抛错不写盘）。
 * env 缺省 process.env；configPath/userConfigPath 透传 loadConfig（隔离 seam
 * VESSEL_USER_CONFIG / --user-config 主径经 env/argv 生效）。
 */
export async function loadLaunchablePlane(
  options: {
    env?: Record<string, string | undefined>;
    configPath?: string;
    userConfigPath?: string;
  } = {},
): Promise<LaunchablePlane | undefined> {
  const env = options.env ?? process.env;
  let loaded: Awaited<ReturnType<typeof loadConfig>>;
  try {
    loaded = await loadConfig({
      env,
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      ...(options.userConfigPath !== undefined ? { userConfigPath: options.userConfigPath } : {}),
    });
  } catch {
    // benign: 配置面不可读 ⇒ 分类未知（fail-honest，读侧不猜；M4c 对未知不删）。
    return undefined;
  }
  // 校验错误时 dataDir 可能指错 ⇒ 不猜（与 pruneCommand C1 规则 1/4 同精神）。
  if (loaded.validation.errors.length > 0) return undefined;
  const platformDataDir = resolveDataDir(loaded.config, env);
  let registry: Awaited<ReturnType<typeof loadNodeRegistry>>;
  try {
    registry = await loadNodeRegistry(platformDataDir);
  } catch {
    // benign: registry 损坏 ⇒ 分类未知（loadNodeRegistry 不删除不修复原文件）。
    return undefined;
  }
  return {
    platformDataDir,
    nodeDataDirs:
      registry.kind === 'ready'
        ? registry.registry.nodes.map((node) => node.data_dir)
        : [platformDataDir],
  };
}
