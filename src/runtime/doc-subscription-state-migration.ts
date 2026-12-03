/**
 * doc-subscription 存量订阅一次性迁移（A1，q-sub-statedir-fleet-collision，user 裁②③）。
 *
 * 背景：旧缺省 stateDir = homedir 域（`~/.vessel/subscriptions`）fleet-blind，同用户
 * production + canary 双 watcher 共写快照碰撞。A1 改缺省为 dataDir 域
 * （`<dataDir>/subscriptions`，单源 resolveDefaultStateDir）。存量订阅 = **用户意图保不丢**
 * ⇒ node restart 时把旧缺省目录的 `sessions/`（per-session 订阅态）+ `members/`（rotate
 * 成员指针，订阅迁移元数据）迁往新缺省目录；快照 `health/` `agents/` = **派生缓存不迁移**
 * （watcher 重探重建，user 裁②）。
 *
 * 触发条件（fail-closed，宁可不迁不误迁）：
 * - 仅当 stateDir 走**缺省**（原始配置无显式 state_dir/stateDir）——显式配置优先不变
 *   （A0 canary override 保留；显式 override 舰队**若 install 早于 override 加入**仍曾用
 *   homedir 缺省，其 legacy orphan 可能被本缺省舰队 fleet-blind move，benign 污染——
 *   见下方显式闸注释区 / legacy-write probe 6b72f557）。
 * - legacy 源路随**隔离派生单源** `resolveIsolatedConfigRoot()`（data-paths.ts，与
 *   config init / compose index 同判据）：VESSEL_USER_CONFIG 显式 → 其 dirname；
 *   VESSEL_DATA_DIR 树外 → dataDir（**树外即隔离**）；否则 `~/.vessel`（生产零回归）。
 *   隔离跑 move + 快照清理同随隔离，零生产 home 触碰；树外自定义 dataDir 的生产用户
 *   不再自动迁 home legacy（文件保留 `~/.vessel/subscriptions` 不丢，fail-closed；
 *   `skipped_isolated` 观测日志留人工迁移线索，q-migration-legacy-isolation）。
 * - 旧缺省目录 != 新 stateDir，且旧目录存在。
 * - 幂等：目的地已有同名文件 ⇒ 跳过不覆盖；重复 restart 安全。
 *
 * 残留清理（user 裁③，谨慎判别不盲清）：sessions/members **全部迁移成功后**，旧目录
 * `health/` `agents/` 是派生快照（canary 旧写 + production 旧写，归属无标记但皆派生可重建）
 * ⇒ 可清。**只删这两个快照子目录**，绝不触 sessions/members（迁移失败的文件保留旧目录，
 * 宁残留不丢）；任一迁移失败 ⇒ 跳过清理留旧目录候人工核。清理 best-effort，失败只记日志
 * 不阻断启动。manifest 见 `doc_subscription.state_migration.*` 日志（moved/skipped/failed
 * 计数 + cleaned 快照数）。
 *
 * 生产纪律：本 routine 是 restart 时 node 自写 dataDir 的代码 routine（forge 勿手动写生产
 * data）；connect 只读模式不触发（localWrites 闸由调用方保证）。
 *
 * @module vessel/doc-subscription-state-migration
 */

import { mkdir, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { parseDocSubscriptionConfig } from '@vessel-agent/doc-subscription';
import { getUserConfigDir, type VesselConfig } from '../../packages/config/src/index';
import { atomicWrite, type Logger } from '../../packages/core/src/index';
import { resolveDataDir, resolveIsolatedConfigRoot } from '../data/data-paths';
import { resolveAgentCwd } from '../data/path-resolution';
import { buildPluginConfigMap, declarativePluginEntries } from '../plugin/plugin-config';

/** 用户意图子目录（迁移保不丢）：sessions = per-session 订阅态；members = rotate 成员指针。 */
const INTENT_SUBDIRS = ['sessions', 'members'] as const;
/** 派生快照子目录（不迁移；迁移成功后可清，watcher 重探重建）。 */
const SNAPSHOT_SUBDIRS = ['health', 'agents'] as const;

export interface DocSubscriptionStateMigrationOptions {
  /** 活配置（读 plugins[doc-subscription] 显式 state_dir 判定）。 */
  config: VesselConfig;
  /** 本 node 解析后的 dataDir（bootstrap 权威；与 install data_dir 注入同口径）。 */
  dataDir: string;
  logger?: Logger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 跨卷 rename 回落（EXDEV）：读 → 原子写目的地 → 删源；同卷直接 rename（原子）。 */
async function moveFile(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    const data = await readFile(src);
    await atomicWrite(dest, data, { mode: 0o600, ensureDir: true });
    await unlink(src);
  }
}

/** 迁一个子目录的 *.json（跳过 dotfile/tmp）；目的地已有 ⇒ 跳过不覆盖（幂等）。 */
async function moveIntentSubdir(
  legacyDir: string,
  targetDir: string,
  sub: string,
): Promise<{ moved: number; skipped: number; failed: number }> {
  const srcDir = path.join(legacyDir, sub);
  let names: string[];
  try {
    names = await readdir(srcDir);
  } catch {
    return { moved: 0, skipped: 0, failed: 0 }; // 源子目录不存在 ⇒ 无存量
  }
  const destDir = path.join(targetDir, sub);
  await mkdir(destDir, { recursive: true });
  let moved = 0;
  let skipped = 0;
  let failed = 0;
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const src = path.join(srcDir, name);
    const dest = path.join(destDir, name);
    try {
      // 幂等：目的地已有同名 ⇒ 跳过（不覆盖更新的用户意图）。
      const exists = await readFile(dest).then(
        () => true,
        () => false,
      );
      if (exists) {
        skipped += 1;
        continue;
      }
      await moveFile(src, dest);
      moved += 1;
    } catch {
      // fail-closed：单文件迁移失败保留源（宁残留不丢），计入 failed ⇒ 下游跳过清理。
      failed += 1;
    }
  }
  return { moved, skipped, failed };
}

/**
 * 一次性迁移旧 homedir 缺省 stateDir 的存量订阅到新 dataDir 域缺省。
 * 缺省 / 显式 override / 旧目录不存在 ⇒ no-op。幂等，重复 restart 安全。
 */
export async function migrateDocSubscriptionStateDir(
  options: DocSubscriptionStateMigrationOptions,
): Promise<void> {
  const { config, dataDir, logger } = options;
  // 生效视图（与 install / watcher 同链，data_dir 注入逐字同口径）。
  const raw = buildPluginConfigMap(
    config.plugins,
    declarativePluginEntries(config),
    resolveAgentCwd(config),
    resolveDataDir(config),
    config.envInjection,
  )['doc-subscription'];
  // 显式 state_dir 优先：有 ⇒ 不迁移（A0 canary override 保留；显式舰队当前配置非 homedir 缺省）。
  // 注意：store stateDir 是 install 快照（热应用不重建成员 store），pre-A0 启动的 node 可能仍写
  // legacy homedir 直到 restart 重 install（legacy-write probe 6b72f557）；其 legacy orphan session
  // 可能被本缺省舰队迁移 fleet-blind move（benign 污染，落己目录无碰撞，非 production 写路径 bug）。
  if (isRecord(raw) && (raw.stateDir !== undefined || raw.state_dir !== undefined)) {
    logger?.debug('doc_subscription.state_migration.skipped_explicit', { data_dir: dataDir });
    return;
  }
  const target = parseDocSubscriptionConfig(raw).stateDir;
  // legacy 源路随隔离派生单源（与 config init / compose fleet-index 同判据，fleetIndexPath
  // 同构先例；宪法 15.5 勿造第二套）。生产无隔离 env ⇒ 派生逐字 ≡ 旧常量（零回归）；
  // 隔离跑 legacy 落隔离根，move + 快照清理同随隔离，零生产 home 触碰。
  const root = resolveIsolatedConfigRoot();
  const legacy = path.join(root, 'subscriptions');
  // 隔离判据命中且 home legacy 存在 ⇒ 观测日志（只读存在性，零写）：树外即隔离 fail-closed，
  // home legacy 不再自动迁（文件保留不丢），留人工迁移线索（q-migration-legacy-isolation）。
  const homeRoot = getUserConfigDir();
  if (path.resolve(root) !== path.resolve(homeRoot)) {
    const homeLegacy = path.join(homeRoot, 'subscriptions');
    try {
      await readdir(homeLegacy);
      logger?.info('doc_subscription.state_migration.skipped_isolated', {
        root,
        homedir_legacy: homeLegacy,
      });
    } catch {
      // benign: home legacy 不存在 ⇒ 无存量可观测（隔离 fresh install 常态）。
    }
  }
  if (path.resolve(legacy) === path.resolve(target)) return; // 同目录无需迁移

  // 旧目录存在性（不存在 ⇒ fresh install 无存量）。
  try {
    await readdir(legacy);
  } catch {
    return;
  }

  // 迁移用户意图子目录（sessions + members）；快照不迁移。
  const tally = { moved: 0, skipped: 0, failed: 0 };
  for (const sub of INTENT_SUBDIRS) {
    const r = await moveIntentSubdir(legacy, target, sub);
    tally.moved += r.moved;
    tally.skipped += r.skipped;
    tally.failed += r.failed;
  }
  logger?.info('doc_subscription.state_migration.done', {
    legacy,
    target,
    moved: tally.moved,
    skipped: tally.skipped,
    failed: tally.failed,
  });

  // 残留清理（user 裁③）：仅全部迁移成功（failed===0）才清派生快照子目录；
  // 任一失败 ⇒ 留旧目录候人工核（谨慎不盲清）。绝不触 sessions/members。
  if (tally.failed > 0) {
    logger?.warn('doc_subscription.state_migration.cleanup_skipped', {
      legacy,
      failed: tally.failed,
    });
    return;
  }
  let cleaned = 0;
  for (const sub of SNAPSHOT_SUBDIRS) {
    const dir = path.join(legacy, sub);
    try {
      const names = await readdir(dir);
      await rm(dir, { recursive: true, force: true });
      cleaned += names.length;
    } catch {
      // benign: 快照子目录不存在 / 删除失败——派生缓存可重建，不阻断启动（watcher 重探）。
    }
  }
  if (cleaned > 0) {
    logger?.info('doc_subscription.state_migration.snapshots_cleaned', { legacy, cleaned });
  }
}
