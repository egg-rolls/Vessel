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
 * 写归属分级（q-config-backup-3f-hardening ③-e，L-064② 完整兑现，additive）。
 *
 * **启发式永不冒充确证**（probe A3）：confidence 三档——
 * - `authoritative`：写者身份是装配层已知事实（RPC caller / 本进程 CLI/init/migration）；
 * - `heuristic`：舰队工具事件时间窗关联的**疑似**归属（多候选全列，不挑一个冒充确证）；
 * - `unknown`：舰队外直写，无 OS 审计时物理不可追（诚实态，绝不猜）。
 *
 * kind 语义：`rpc` = S1 writer 单源路径（caller 字段缺省 = 身份未注入，人类 RPC 或
 * 未记录路径）；`member-tool` = 疑似舰队成员工具直写；`unknown-external` = 写者未知；
 * `init`/`cli`/`migration`/`plugin` = 本进程直写 / CLI 命令 / 模型迁移 / 插件工具写路径。
 *
 * 隐私边界（probe §2.4）：只记 agent/session/runId + 工具名，**绝不记 bash 命令全文/
 * 参数值**（可能含 secret，isSensitiveKey 同精神）。
 *
 * **③-f 收编预告（L-019 互核注记）**：后续批信封改造（.enc.json 单文件）将把本形状
 * 原样收编进信封 meta——字段名/分级词在此冻结，③-f 不得另立第二套归属形状。
 */
export interface ConfigBackupAttribution {
  kind: 'rpc' | 'member-tool' | 'unknown-external' | 'init' | 'cli' | 'migration' | 'plugin';
  confidence: 'authoritative' | 'heuristic' | 'unknown';
  /** RPC caller / 疑似写者的 agent 持久身份 id。 */
  agent?: string;
  /** RPC caller / 疑似写者的 body/session id。 */
  session?: string;
  /** 疑似写者的 run id（heuristic 关联证据）。 */
  runId?: string;
  /** 疑似写者使用的工具名（write/edit/bash；heuristic 关联证据）。 */
  tool?: string;
  /** 关联时间窗（毫秒）；heuristic 专用，供事后复核窗口口径。 */
  windowMs?: number;
  /**
   * 多候选全列（probe A3：并发写窗口不挑一个冒充确证）。存在时本条 attribution 是
   * 「疑似候选集」摘要，逐候选明细在此；消费方措辞必须带「疑似」分级词。
   */
  candidates?: Array<{ agent?: string; session?: string; runId?: string; tool?: string }>;
  /**
   * 事件回看窗被轮转覆盖不全（L-041 长驻缓冲非历史）：true = 窗口起点早于缓冲最旧
   * 事件，零候选的 unknown 是「证据不全的未知」而非「确证无舰队内写者」。诚实降级注记。
   */
  windowDegraded?: boolean;
}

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
  /**
   * 写归属（③-e additive）：装配层注入；缺省 = meta 不落 attribution 字段
   * （旧调用点零回归）。**meta.pid 语义注记**：pid 恒 = 落备份的进程，非直写者
   * （S2 watch 侧 pid = gateway 进程，真实写者见 attribution；派生记录，impl :48）。
   */
  attribution?: ConfigBackupAttribution;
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
      // pid = 落备份的进程（非直写者；写归属见 attribution，③-e 语义注记）。
      pid: process.pid,
      ts: now.toISOString(),
      source,
      sha256: createHash('sha256').update(bytes, 'utf-8').digest('hex'),
      configPath: target,
      ...(options.note !== undefined ? { note: options.note } : {}),
      // ③-e additive：写归属分级（缺省不落字段，旧快照形状零回归）。
      // 失败语义分层（main 硬约束 b，architect ①-d 裁同精神）：meta 落盘属快照保护
      // 核心——写失败随 backupFailed fail-loud 拒写；attribution **解析**失败是增强层
      // 缺口，装配层降级为「无 attribution + 响亮日志」，绝不因归属解析失败拒写。
      ...(options.attribution !== undefined ? { attribution: options.attribution } : {}),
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
