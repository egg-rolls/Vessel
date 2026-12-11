/**
 * 用户配置写前快照（q-config-backup-protection 三 seam 共享单源；
 * q-config-backup-3f-hardening ③-f 加密信封 + git 版本历史改造）。
 *
 * 落 `<configDir>/config-backups/config-<ISO时间戳>-<sha8>.enc.json`——
 * **密文信封单文件含 meta**（①-b）：config 原始字节经 AES-256-GCM 加密
 * （每快照随机 data key + root 派生 key 包裹，①-c；见 config-backup-envelope.ts），
 * meta 明文嵌入（pid/ts/source/sha256/configPath/note/attribution，非机密，
 * forensic 可读）。**明文 yaml 不再落盘**（T1 根治：备份目录内无明文）。
 * 三个消费 seam（消费点零改动，helper 单源红利）：
 *
 * - **S1 writer 主层**：`writeUserConfigRoot`（user-config.ts）锁内写前快照，
 *   覆盖全部 RPC 写调用点；
 * - **S2 watch 兜底层**：`startConfigWatch`（src/config/config-watch.ts）启动基线 +
 *   每趟 apply 成功后推进 lastRaw 前落内存前版（护外部直写）；
 * - **S3 init 直写 seam**：`config init --force`（src/cli/commands/config-command.ts）
 *   覆盖既有文件前快照。
 *
 * 语义裁定（probe §4 ①-a..h，architect endorse + steward 守门 + main 设计裁 PASS）：
 *
 * - **两层失败语义（①-d，勿混）**：**密文落盘 = 保护核心**，任何失败抛
 *   `config_backup_failed`，调用方拒写（fail-loud，③-a 既有口径不变；
 *   S2 侧外部写已发生无从拒写，等价口径 = logger.error + 失败 notice）。
 *   **git commit = 增强层**，失败 E 形降级（密文快照无 git）+ 降级广播，
 *   **不拒写**（git 缺席/损坏同降级，可用性不耦合外部工具 T6；见 config-backup-git.ts）。
 * - **全历史保留（①-e）**：N=20 修剪退役——git 全历史可回溯，密文磁盘
 *   ≈9MB/年外推【待测：长期实跑回填】，修剪张力消解。遗留明文 .yaml 快照
 *   （本改造前落的）**原样保留不删不改**（L-064① 基线保护件），restore 仍消费，
 *   但绝不进 git（明文进历史 = T2 永久泄漏面）。
 * - **同 sha 去重**（③-b / O6 指纹同精神）：内容指纹 = 原始字节 sha256 前 8 位；
 *   目录内已有同 sha8 快照（含遗留明文形状）⇒ 不重复落盘（字节已可恢复）。
 * - **目录随 config 路径隔离**（③-d）：`<configDir>/config-backups/`，隔离舰队
 *   随各自 configDir，不触生产。git 仓**新建**于本目录内（①-e，非复用既有）。
 *
 * **基线保护件纪律（L-064①）**：`config-backups/` 属基线保护件，卫生清理不得删
 * （与 reports/ 基线副本同纪律）。
 *
 * 诚实边界：本机制只护部署后的写；机制部署前已丢失的字节不可恢复。
 * 加密不防同用户活体攻击者（T4，root-secret 同 ACL；防副本/离线/异子树泄漏）。
 *
 * @module @vessel-agent/config
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  type BackupRootOrigin,
  collectBackupRoots,
  decryptConfigBackup,
  diagnoseBackupRootMiss,
  encryptConfigBackup,
  ensureBackupRoot,
  parseConfigBackupEnvelope,
} from './config-backup-envelope.js';
import { enqueueConfigBackupCommit } from './config-backup-git.js';
import { rootSecretFingerprint } from './root-secret.js';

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
 * **③-f 收编（L-019 互核兑现）**：本形状已原样收编进信封 meta（.enc.json 单文件）——
 * 字段名/分级词冻结，零第二套归属形状。
 */
export interface ConfigBackupAttribution {
  kind:
    | 'rpc'
    | 'member-tool'
    | 'unknown-external'
    | 'init'
    | 'cli'
    | 'migration'
    | 'plugin'
    /** 配置暂存面自己写回文件（安全键回退/批准），非人类直写。 */
    | 'staging';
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
 * 包裹根谱系（root-lineage-protection 修①，additive 审计字段；P1 裁三件最小集）。
 * 落 meta 明文段（非信封演进：GcmBox 加密格式零触，L3-03 边界不动）；旧快照无
 * 字段零回归，旧读者忽略。**零密钥值**：只 fp（rootSecretFingerprint 单源，
 * ≡信封 rootFp）/rootFile 绝对路径（审计可追，meta.configPath 全路径先例同类）/
 * origin（resolveBackupRootInfo 五分支枚举）。
 */
export interface ConfigBackupRootLineage {
  /** 包裹根指纹（sha256 前 8 位，≡信封 rootFp；单向不可逆）。 */
  fp: string;
  /** 包裹根文件绝对路径（审计可追）。 */
  rootFile: string;
  /** 包裹根选取来源（resolveBackupRootInfo 五分支枚举词冻结）。 */
  origin: BackupRootOrigin;
}

/**
 * 快照 meta（首批冻结形状，③-f 原样收编进信封 meta 明文段，L-019）。
 * **pid 语义 = 落备份的进程，非直写者**（派生记录；真实写者见 attribution）。
 */
export interface ConfigBackupMeta {
  pid: number;
  ts: string;
  source: ConfigBackupSource;
  sha256: string;
  configPath: string;
  note?: string;
  attribution?: ConfigBackupAttribution;
  /** 包裹根谱系（修① additive 可选；本批前旧快照无字段）。 */
  rootLineage?: ConfigBackupRootLineage;
}

/** 备份目录名（③-d：随 configDir 隔离；L-064① 基线保护件，卫生清理不得删）。 */
export const CONFIG_BACKUP_DIRNAME = 'config-backups';

/** 密文快照文件名形状（①-b）：config-<ISO时间戳>-<sha8>.enc.json。 */
const BACKUP_ENC_PATTERN = /^config-(.+)-([0-9a-f]{8})\.enc\.json$/;

/** 遗留明文快照形状（③-f 改造前；只读消费 + 去重，不再新落，绝不进 git）。 */
const BACKUP_LEGACY_PATTERN = /^config-(.+)-([0-9a-f]{8})\.yaml$/;

export interface ConfigBackupOptions {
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
  /** 快照文件绝对路径（deduped 时为既有同 sha8 快照，可能是遗留明文形状）。 */
  path: string;
  /** 内容指纹：原始字节 sha256 前 8 位。 */
  sha8: string;
  /** true = 目录内已有同 sha8 快照，未重复落盘。 */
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
 * ISO 时间戳的文件系统安全化：`:` / `.` 换 `-`（Windows 文件名禁 `:`）。
 * 字典序 = 时间序（定长 ISO），保留排序直接按文件名。
 */
function backupTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** 内容指纹（O6 同内容去重同精神，指纹域 = 原始字节）：sha256 前 8 位。 */
export function configBackupSha8(bytes: string): string {
  return createHash('sha256').update(bytes, 'utf-8').digest('hex').slice(0, 8);
}

/** 文件名 → sha8（两种形状；非本机制形状返回 undefined）。 */
function sha8OfFileName(name: string): string | undefined {
  return (name.match(BACKUP_ENC_PATTERN) ?? name.match(BACKUP_LEGACY_PATTERN))?.[2];
}

/** 列出目录内全部快照（密文 + 遗留明文；文件名升序 = 时间升序）；目录不存在返回空。 */
async function listSnapshotFiles(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((name) => BACKUP_ENC_PATTERN.test(name) || BACKUP_LEGACY_PATTERN.test(name))
    .sort();
}

/**
 * 把既有配置字节落一份时间戳密文快照（写前调用）。
 *
 * 信封加密（保护核心）+ 原子写（同目录 tmp + rename）+ 0600；同 sha8 去重
 * （含遗留明文形状）；**全历史保留，无修剪**（①-e）。密文落盘任何失败抛
 * `config_backup_failed`（fail-loud，①-d 保护核心）——调用方据此拒写，绝不静默跳过。
 * 修①：meta.rootLineage 记录包裹根谱系（fp/rootFile/origin，additive 审计）；
 * 修②：env override 与 config 谱系脱钩时写前 fail-loud 拒写
 * （config_backup_root_lineage_mismatch，宁缺毋滥不落不可解快照；dedup 之后）。
 * git commit 入队异步（①-g 串行队列，S1 锁持有时间不拉长），失败 E 形降级
 * 广播不拒写（①-d 增强层）。
 */
export async function backupConfigBytes(
  configPath: string,
  bytes: string,
  source: ConfigBackupSource,
  options: ConfigBackupOptions = {},
): Promise<ConfigBackupResult> {
  const target = path.resolve(configPath);
  const dir = path.join(path.dirname(target), CONFIG_BACKUP_DIRNAME);
  const sha8 = configBackupSha8(bytes);
  try {
    const existing = await listSnapshotFiles(dir);
    // 同 sha 去重：目录内已有同字节快照（含遗留明文）⇒ 字节已可恢复，不重复落盘。
    const duplicate = existing.find((name) => sha8OfFileName(name) === sha8);
    if (duplicate !== undefined) {
      return { path: path.join(dir, duplicate), sha8, deduped: true };
    }

    await mkdir(dir, { recursive: true });
    // 保护核心（①-d）：根密钥取/生成 + 信封加密 + 密文落盘，任何失败上抛拒写。
    // 修②写前单 choke point（P2 裁）：脱钩校验在 ensureBackupRoot 内、dedup 之后
    // （同 sha8 已有快照 dedup 先返不触校验——dedup 语义零触）；覆盖全部写者
    // （S1 writer / S2 watch 基线+变更 / S3 init / CLI restore 写前快照）。
    const { root, file: rootFile, origin } = ensureBackupRoot(target, bytes);
    const now = new Date();
    const base = `config-${backupTimestamp(now)}-${sha8}`;
    const fileName = `${base}.enc.json`;
    const snapshotPath = path.join(dir, fileName);
    const meta: ConfigBackupMeta = {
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
      // 修① additive：包裹根谱系审计（fp ≡ 信封 rootFp，rootSecretFingerprint
      // 单源；零密钥值，只 fp/path/origin）。落盘属保护核心，随 backupFailed fail-loud。
      rootLineage: { fp: rootSecretFingerprint(root), rootFile, origin },
    };
    const envelope = encryptConfigBackup(bytes, root, meta);
    const tmp = `${snapshotPath}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, `${JSON.stringify(envelope, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    await rename(tmp, snapshotPath);

    // 增强层（①-d/①-g）：git 提交入队异步串行；失败降级广播，绝不反压拒写。
    // commit message 非机密（source+sha8+ts+note）；只提交本密文文件。
    enqueueConfigBackupCommit(
      target,
      dir,
      fileName,
      `config backup ${source} ${sha8} ${meta.ts}${options.note !== undefined ? ` ${options.note}` : ''}`,
    );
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

/** restore --list 的一条快照 listing（meta 明文段；遗留明文形状 meta 可能缺失）。 */
export interface ConfigBackupListing {
  /** 文件名（config-<ts>-<sha8>.enc.json / .yaml）。 */
  file: string;
  /** 绝对路径。 */
  path: string;
  /** enc = 密文信封（③-f）；legacy-yaml = 遗留明文（改造前）。 */
  shape: 'enc' | 'legacy-yaml';
  /** 内容指纹（文件名段）。 */
  sha8: string;
  /** 快照 meta（明文段；遗留形状伴生 meta 缺失/损坏时 undefined，best-effort）。 */
  meta?: ConfigBackupMeta;
}

/**
 * 列出 config 的全部备份快照（restore --list 消费；全历史，①-e）。
 * 密文信封只解析明文 meta 段（不解密内容）；遗留明文读伴生 meta.json
 * （缺失/损坏 ⇒ meta undefined，listing 仍在——快照本体可恢复性不受影响）。
 * 信封形状损坏 ⇒ 上抛（fail-loud：list 都不完整就是保护面缺口，不静默吞）。
 */
export async function listConfigBackups(configPath: string): Promise<ConfigBackupListing[]> {
  const target = path.resolve(configPath);
  const dir = path.join(path.dirname(target), CONFIG_BACKUP_DIRNAME);
  const files = await listSnapshotFiles(dir);
  const listings: ConfigBackupListing[] = [];
  for (const file of files) {
    const sha8 = sha8OfFileName(file);
    if (sha8 === undefined) continue;
    const filePath = path.join(dir, file);
    if (BACKUP_ENC_PATTERN.test(file)) {
      const envelope = parseConfigBackupEnvelope(await readFile(filePath, 'utf-8'));
      listings.push({ file, path: filePath, shape: 'enc', sha8, meta: envelope.meta });
    } else {
      let meta: ConfigBackupMeta | undefined;
      try {
        const raw = await readFile(`${filePath.slice(0, -'.yaml'.length)}.meta.json`, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null) meta = parsed as ConfigBackupMeta;
      } catch {
        // benign: 遗留伴生 meta 缺失/损坏只损失 listing 展示字段，快照本体仍在。
      }
      listings.push({
        file,
        path: filePath,
        shape: 'legacy-yaml',
        sha8,
        ...(meta ? { meta } : {}),
      });
    }
  }
  return listings;
}

/**
 * 读一份快照的原始配置字节（restore --at 消费）。
 *
 * 密文信封 ⇒ 收集候选根（当前 + 历史归档，①-c 轮换历史续）解密，GCM 篡改/
 * 错 root fail-loud；遗留明文 ⇒ 直接读（改造前的快照，只读消费）。
 * 只认本机制文件名形状，其它路径拒绝（不越权读任意文件）。
 *
 * archive coverage gap c1：候选集并入**源谱系**（信封 meta.configPath 的
 * configDir 两布局候选 + 源 config 现 bytes data_dir + 各自 .history）——restore
 * 目标 dataDir 不携带源 .history 的迁移面修复（复用 collectBackupRoots，密钥材料
 * 同用户 0600 边界 T4 不变）。无匹配根时附加分类诊断（perms/从未归档/env/真无条目
 * + 引导，fail-loud 语义不变；envRootName 由调用方从当前 config best-effort 注入）。
 */
export async function readConfigBackupBytes(
  configPath: string,
  file: string,
  dataDir?: string,
  envRootName?: string,
): Promise<string> {
  const target = path.resolve(configPath);
  const dir = path.join(path.dirname(target), CONFIG_BACKUP_DIRNAME);
  // 入参可以是文件名（listing.file）或绝对路径；相对路径一律按备份目录解析，
  // 越界（../ 逃逸 / 异目录绝对路径）拒绝。
  const filePath = path.isAbsolute(file) ? path.resolve(file) : path.join(dir, file);
  if (path.dirname(filePath) !== dir || sha8OfFileName(path.basename(filePath)) === undefined) {
    throw new Error(`config_backup_restore_failed: not a snapshot of ${target}: ${file}`);
  }
  const raw = await readFile(filePath, 'utf-8');
  if (BACKUP_ENC_PATTERN.test(path.basename(filePath))) {
    const envelope = parseConfigBackupEnvelope(raw);
    const sourceConfigPath =
      typeof envelope.meta.configPath === 'string' ? envelope.meta.configPath : undefined;
    try {
      return decryptConfigBackup(envelope, collectBackupRoots(target, dataDir, sourceConfigPath));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('no root secret matches fingerprint')) {
        throw new Error(
          `${message}\n${diagnoseBackupRootMiss(target, envelope.rootFp, dataDir, sourceConfigPath, envRootName, envelope.meta.rootLineage)}`,
        );
      }
      throw error;
    }
  }
  return raw;
}
