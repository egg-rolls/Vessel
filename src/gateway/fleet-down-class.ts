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
 * - **data_dir 等价判定 = realpath 规范化层 + sameDataDir 委托**（组合非副本，宪15.5）：
 *   比较前经 comparableDataDir（局部复用防复发 P3 lineageComparablePath 先例模式：
 *   Windows/WSL 双表示归一 + realpathSync.native best-effort 解析 junction/symlink
 *   物理等价，不存在路径上溯最近存在祖先）；规范化后 delegate sameDataDir（L3-04
 *   单源：resolve + win32 fold）词法比较——sameDataDir 仍唯一词法本体，零依赖纯
 *   path 叶契约零触（junction 物理等价语义勿混入零依赖叶）；勿另立裸 !== /
 *   path.relative 副本。
 *
 * fail-honest：配置面不可读（loadConfig 抛错 / 校验错误 / registry 损坏）⇒
 * 返回 undefined，读侧**不打标记**（分类未知 ≠ 历史废弃；M4c 对未知不删，
 * fail-closed 防误删可拉起）。
 *
 * @module vessel/gateway/fleet-down-class
 */

import { realpathSync } from 'node:fs';
import * as path from 'node:path';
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
 * 比较前路径规范化（局部复用防复发 P3 lineageComparablePath 先例模式，
 * packages/config/src/config-backup-envelope.ts；共享单源提升候后续批，
 * 本批不出口不扩面——先例现内嵌 config envelope，此处局部复用其模式）：
 * 1. Windows/WSL 双表示归一——win32 进程里 `/mnt/d/...`（WSL 形）归一为 `D:\...`；
 *    非 win32 进程里 `D:/...`/`D:\...`（Windows 形）归一为 `/mnt/d/...`。
 *    ★必须吃原始表示再 path.resolve（win32 resolve 会先把 /mnt/d/... 变
 *    D:\mnt\d\...，WSL 形即丢失——先例 G2b2 实证同口径）。
 * 2. junction/symlink realpath 层——realpathSync.native 解析既有树的链接；
 *    路径不存在（瞬态 dataDir 可能尚未建）时逐级上溯最近存在祖先 realpath
 *    再拼回余段（best-effort，不掩盖：只服务比较，非读取）。
 * 入参约定：消费点均为已 resolve 的绝对路径（索引 normalizeFleetIndexEntry /
 * resolveDataDir / registry requireAbsolutePath 已承担 expandHome+resolve），
 * 故不重复 home 展开。只服务比较，不改任何返回/落盘的实际路径。
 */
function comparableDataDir(input: string): string {
  let p = input.trim();
  if (process.platform === 'win32') {
    const wsl = p.match(/^[/\\]mnt[/\\]([a-zA-Z])([/\\].*)?$/);
    if (wsl !== null) {
      const [, drive = '', rest = '\\'] = wsl;
      p = `${drive.toUpperCase()}:${rest}`;
    }
  } else {
    const win = p.match(/^([a-zA-Z]):[/\\](.*)$/);
    if (win !== null) {
      const [, drive = '', rest = ''] = win;
      p = `/mnt/${drive.toLowerCase()}/${rest.replace(/\\/g, '/')}`;
    }
  }
  return realpathBestEffort(path.resolve(p));
}

/** realpath best-effort：不存在的路径上溯最近存在祖先解析链接后拼回余段（先例同款）。 */
function realpathBestEffort(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    // benign: ENOENT/EACCES 等 ⇒ 上溯祖先；比较只损失链接解析精度，不静默吞读取错误（分类只读无读取语义）。
  }
  const parent = path.dirname(p);
  if (parent === p) return p;
  return path.join(realpathBestEffort(parent), path.basename(p));
}

/**
 * 分类单源（M4b 读侧投影 + M4c prune 判据共用）：
 * down 条目 data_dir 与配置面拉起目标经 comparableDataDir 规范化（junction/
 * symlink 物理等价 + 双表示归一）后 sameDataDir 词法等价 ⇒ launchable，否则
 * abandoned。规范化幂等（plane 经 loadLaunchablePlane 已规范化，此处再规范化
 * 保护直传原始 plane 的调用方）。只对 down 残留（pid/lock 全缺）有意义；
 * 活态/stale 条目不走本分类。
 */
export function classifyDownEntry(
  entry: Pick<FleetIndexEntry, 'data_dir' | 'kind'>,
  plane: LaunchablePlane,
): FleetDownClass {
  const targets = entry.kind === 'platform' ? [plane.platformDataDir] : plane.nodeDataDirs;
  const entryDir = comparableDataDir(entry.data_dir);
  return targets.some((dir) => sameDataDir(entryDir, comparableDataDir(dir)))
    ? 'launchable'
    : 'abandoned';
}

/**
 * 读配置面拉起目标（只读；失败 fail-soft 返回 undefined，不抛错不写盘）。
 * env 缺省 process.env；configPath/userConfigPath 透传 loadConfig（隔离 seam
 * VESSEL_USER_CONFIG / --user-config 主径经 env/argv 生效）。
 * 输出经 comparableDataDir 规范化（物理权威形：junction/symlink 已解析）。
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
  // 规范化层消费点②：plane 快照即物理权威形（junction/symlink 经 realpath 解析；
  // registry 经规范化路径读取与原路径同一物理树，等价）。
  const platformDataDir = comparableDataDir(resolveDataDir(loaded.config, env));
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
        ? registry.registry.nodes.map((node) => comparableDataDir(node.data_dir))
        : [platformDataDir],
  };
}
