/**
 * 用户配置写前快照（q-config-backup-protection，三 seam 共享单源）。
 *
 * 落 `<configDir>/config-backups/config-<ISO时间戳>-<sha8>.yaml` + 伴生
 * `<同名>.meta.json`（写者 pid + ts + 来源，L-064② 写归属可追）。三个消费 seam：
 *
 * - **S1 writer 主层**：`writeUserConfigRoot`（user-config.ts）锁内写前快照，
 *   覆盖全部 RPC 写调用点；
 * - **S2 watch 兜底层**：`startConfigWatch`（src/config/config-watch.ts）启动基线 +
 *   每趟 apply 成功后推进 lastRaw 前落内存前版（护外部直写）；
 * - **S3 init 直写 seam**：`config init --force`（src/cli/commands/config-command.ts）
 *   覆盖既有文件前快照。
 *
 * 语义裁定（probe §4 ③-a..③-e，main endorse + architect 会签 PASS）：
 *
 * - **fail-loud 拒写**（③-a）：备份失败抛 `config_backup_failed`，调用方拒写——
 *   备份是保护机制，静默跳过 = 重蹈污染事故（DECISION-020 不静默回落同精神）。
 *   S2 侧外部写已发生无从拒写，等价口径 = logger.error + 失败 notice（响亮可观测）。
 * - **保留 N=20**（③-b measure-first，2026-12-02 实测定终值：写频 ≈7 次/天、
 *   config 3187B ⇒ ≈3 天窗 / ≈70KB 上限，见 CONFIG_BACKUP_RETENTION）：超出删最旧
 *   （含伴生 meta）。
 * - **同 sha 去重**（③-b / O6 指纹同精神）：内容指纹 = 原始字节 sha256 前 8 位；
 *   保留窗内已有同 sha8 快照 ⇒ 不重复落盘（字节已可恢复）。
 * - **目录随 config 路径隔离**（③-d）：`<configDir>/config-backups/`，隔离舰队
 *   随各自 configDir，不触生产。
 *
 * **基线保护件纪律（L-064①）**：`config-backups/` 属基线保护件，卫生清理不得删
 * （与 reports/ 基线副本同纪律）。
 *
 * 诚实边界：本机制只护部署后的写；机制部署前已丢失的字节不可恢复。
 *
 * @module @vessel-agent/config
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

/** 备份来源（meta.source）：writer = RPC 写单源；watch = 热重载消费/基线；init = CLI 直写。 */
export type ConfigBackupSource = 'writer' | 'watch' | 'init';

/**
 * 保留份数（③-b measure-first，2026-12-02 实测定终值 N=20）：生产 config 3187B，
 * node-Soulkiller.log 2026-11-09→12-02 共 164 趟 config.watch.applied ≈ 7 次/天
 * ⇒ 20 份 ≈ 3 天保留窗，磁盘上限 ≈ 20×(3.2KB+meta) ≈ 70KB（占用极小，维持初值）。
 * 调保留窗只改本常量（单点）。
 */
export const CONFIG_BACKUP_RETENTION = 20;

/** 备份目录名（③-d：随 configDir 隔离；L-064① 基线保护件，卫生清理不得删）。 */
export const CONFIG_BACKUP_DIRNAME = 'config-backups';

/** 快照文件名形状：config-<ISO时间戳>-<sha8>.yaml（时间戳文件系统安全化，见 backupTimestamp）。 */
const BACKUP_FILE_PATTERN = /^config-(.+)-([0-9a-f]{8})\.yaml$/;

export interface ConfigBackupOptions {
  /** 保留份数覆盖（缺省 CONFIG_BACKUP_RETENTION）。 */
  retention?: number;
  /** meta 附加说明（如 watch 侧 'startup-baseline' / 'pre-apply'）。 */
  note?: string;
}

export interface ConfigBackupResult {
  /** 快照文件绝对路径（deduped 时为既有同 sha8 快照）。 */
  path: string;
  /** 内容指纹：原始字节 sha256 前 8 位。 */
  sha8: string;
  /** true = 保留窗内已有同 sha8 快照，未重复落盘。 */
  deduped: boolean;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function backupFailed(target: string, error: unknown): Error {
  // 不回显配置内容（可能含密钥）。
  return new Error(`config_backup_failed: ${target}: ${messageOf(error)}`);
}

/**
 * ISO 时间戳的文件系统安全形：`:` / `.` 换 `-`（Windows 文件名禁 `:`）。
 * 字典序 = 时间序（定长 ISO），保留排序直接按文件名。
 */
function backupTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** 内容指纹（O6 同内容去重同精神，指纹域 = 原始字节）：sha256 前 8 位。 */
export function configBackupSha8(bytes: string): string {
  return createHash('sha256').update(bytes, 'utf-8').digest('hex').slice(0, 8);
}

/** 列出保留窗内快照（文件名升序 = 时间升序）；目录不存在返回空。 */
async function listSnapshots(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter((name) => BACKUP_FILE_PATTERN.test(name)).sort();
}

/**
 * 把既有配置字节落一份时间戳快照（写前调用）。
 *
 * 原子写（同目录 tmp + rename，S4 迁移 .bak 先例口径）+ 0600（config 可能含密钥）；
 * 同 sha8 去重；超出保留份数删最旧（含伴生 meta）。任何失败抛 `config_backup_failed`
 * （fail-loud，③-a）——调用方据此拒写，绝不静默跳过。
 */
export async function backupConfigBytes(
  configPath: string,
  bytes: string,
  source: ConfigBackupSource,
  options: ConfigBackupOptions = {},
): Promise<ConfigBackupResult> {
  const target = path.resolve(configPath);
  const dir = path.join(path.dirname(target), CONFIG_BACKUP_DIRNAME);
  const retention = options.retention ?? CONFIG_BACKUP_RETENTION;
  const sha8 = configBackupSha8(bytes);
  try {
    const existing = await listSnapshots(dir);
    // 同 sha 去重：保留窗内已有同字节的快照 ⇒ 字节已可恢复，不重复落盘。
    const duplicate = existing.find((name) => name.match(BACKUP_FILE_PATTERN)?.[2] === sha8);
    if (duplicate !== undefined) {
      return { path: path.join(dir, duplicate), sha8, deduped: true };
    }

    await mkdir(dir, { recursive: true });
    const now = new Date();
    const base = `config-${backupTimestamp(now)}-${sha8}`;
    const snapshotPath = path.join(dir, `${base}.yaml`);
    const metaPath = path.join(dir, `${base}.meta.json`);
    const meta = {
      pid: process.pid,
      ts: now.toISOString(),
      source,
      sha256: createHash('sha256').update(bytes, 'utf-8').digest('hex'),
      configPath: target,
      ...(options.note !== undefined ? { note: options.note } : {}),
    };
    const tmpSuffix = `.tmp-${process.pid}-${Date.now()}`;
    const snapshotTmp = `${snapshotPath}${tmpSuffix}`;
    const metaTmp = `${metaPath}${tmpSuffix}`;
    await writeFile(snapshotTmp, bytes, { encoding: 'utf-8', mode: 0o600 });
    await writeFile(metaTmp, `${JSON.stringify(meta, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    await rename(snapshotTmp, snapshotPath);
    await rename(metaTmp, metaPath);

    // 保留策略：超出 N 删最旧（文件名升序 = 时间升序），伴生 meta 同删。
    // 只认本机制的文件名形状，绝不触碰目录内其它文件。
    const snapshots = await listSnapshots(dir);
    const excess = snapshots.length - retention;
    for (const name of snapshots.slice(0, Math.max(0, excess))) {
      await unlink(path.join(dir, name));
      await unlink(path.join(dir, `${name.slice(0, -'.yaml'.length)}.meta.json`)).catch(
        (error: unknown) => {
          // 伴生 meta 缺失（历史半写）不阻塞修剪；其它失败 fail-loud。
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        },
      );
    }
    return { path: snapshotPath, sha8, deduped: false };
  } catch (error) {
    throw backupFailed(target, error);
  }
}

/**
 * 读既有配置文件并落快照（S1/S3 写前 seam 用）。
 *
 * 文件不存在（ENOENT）⇒ 新建无旧可备，返回 undefined；其它读失败抛
 * `config_backup_failed`（fail-loud：读不出旧字节 = 无法保护，拒写）。
 */
export async function backupConfigFile(
  configPath: string,
  source: ConfigBackupSource,
  options: ConfigBackupOptions = {},
): Promise<ConfigBackupResult | undefined> {
  const target = path.resolve(configPath);
  let bytes: string;
  try {
    bytes = await readFile(target, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw backupFailed(target, error);
  }
  return backupConfigBytes(target, bytes, source, options);
}
