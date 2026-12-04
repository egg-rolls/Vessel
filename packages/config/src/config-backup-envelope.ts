/**
 * config 备份密文信封（q-config-backup-3f-hardening ③-f ①-b/①-c）。
 *
 * 逐快照 AES-256-GCM（node:crypto 内置，零新密码依赖；age/libsodium 排除，
 * reuse-first）。信封形状先例 = model-registry `credentials.json`
 * （{iv,tag,data} base64，key = HKDF purpose 派生 32B）；本模块在其上加
 * **每快照随机 data key + root 派生 key 包裹**（①-c）：
 *
 * - data key（32B 随机）加密 config 原始字节 ⇒ 密文 `data`；
 * - root 派生 key（HKDF purpose `config-backup`，①-a 扩员）包裹 data key ⇒ `wrappedKey`；
 * - `rootFp` = 包裹时 root 的单向指纹 ⇒ 轮换后按指纹选旧 root（`.history` 归档，
 *   ①-c 旧 root 保留），历史快照持续可解；
 * - `meta` 明文嵌入（①-b 单文件 .enc.json）：pid/ts/source/sha256/configPath/note/
 *   attribution/rootLineage（包裹根谱系审计，root-lineage-protection 修① additive）
 *   ——**首批冻结形状原样收编**（L-019，字段名/分级词零另立）；
 *   meta 非机密（forensic 可读），config 字节只以密文存在。
 *
 * 两层失败语义（①-d，architect 裁）：**密文落盘 = 保护核心**，本模块任何
 * 加解密/根密钥失败向上抛（调用方 backupFailed fail-loud 拒写）；git 版本层
 * 是增强层，降级不拒写（见 config-backup-git.ts）。
 *
 * 诚实边界（probe T4）：root-secret 与备份目录同用户 ACL ⇒ 加密防的是副本/
 * 离线/异子树泄漏（T1/T2），不防同用户活体攻击者。
 *
 * @module @vessel-agent/config
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { isWithinDir } from '@vessel-agent/core';
import { parse as parseYaml } from 'yaml';
import type { ConfigBackupMeta, ConfigBackupRootLineage } from './config-backup.js';
import { expandHomePath } from './env-file.js';
import { getUserConfigDir } from './loader.js';
import {
  DERIVED_TOKEN_PREFIX,
  derivePurposeToken,
  ensureRootSecret,
  isInsecureRootSecretMode,
  ROOT_SECRET_BYTES,
  ROOT_SECRET_HISTORY_SUFFIX,
  readRootSecret,
  readRootSecretHistory,
  rootSecretFingerprint,
  rootSecretPath,
} from './root-secret.js';

/** GCM 加密盒（iv/tag/data base64；credentials.json 信封同形状先例）。 */
export interface GcmBox {
  iv: string;
  tag: string;
  data: string;
}

/** 密文快照信封（.enc.json 单文件形状，①-b）。 */
export interface ConfigBackupEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  /** config 原始字节的密文（随机 data key 加密）。 */
  iv: string;
  tag: string;
  data: string;
  /** 随机 data key 的包裹密文（root 派生 key 加密，①-c）。 */
  wrappedKey: GcmBox;
  /** 包裹时 root 的单向指纹（sha256 前 8 位；轮换后选旧 root 用，非机密）。 */
  rootFp: string;
  /** 原始字节指纹（sha256 前 8 位；去重/restore 选版用，非机密）。 */
  sha8: string;
  /** 明文 meta（首批冻结形状原样收编，L-019）。 */
  meta: ConfigBackupMeta;
}

/** AES-256-GCM 推荐 IV 长度（12 字节）。 */
const GCM_IV_BYTES = 12;

/** 信封 key 派生：HKDF purpose config-backup（①-a），去 vsk_ 前缀 base64url 解码 32B。 */
function deriveBackupKey(root: Buffer): Buffer {
  const token = derivePurposeToken(root, { kind: 'config-backup' });
  const key = Buffer.from(token.slice(DERIVED_TOKEN_PREFIX.length), 'base64url');
  if (key.length !== ROOT_SECRET_BYTES) {
    throw new Error('config_backup_envelope_failed: derived backup key has wrong length');
  }
  return key;
}

function encryptBox(key: Buffer, plaintext: Buffer): GcmBox {
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptBox(key: Buffer, box: GcmBox): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]);
}

/**
 * 加密一份快照（保护核心，失败上抛 ⇒ 调用方 fail-loud 拒写）。
 * 每快照随机 data key + 随机 IV；root 只包裹 data key，不直接加密内容。
 */
export function encryptConfigBackup(
  bytes: string,
  root: Buffer,
  meta: ConfigBackupMeta,
): ConfigBackupEnvelope {
  const dataKey = randomBytes(ROOT_SECRET_BYTES);
  const content = encryptBox(dataKey, Buffer.from(bytes, 'utf-8'));
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: content.iv,
    tag: content.tag,
    data: content.data,
    wrappedKey: encryptBox(deriveBackupKey(root), dataKey),
    rootFp: rootSecretFingerprint(root),
    sha8: createHash('sha256').update(bytes, 'utf-8').digest('hex').slice(0, 8),
    meta,
  };
}

/**
 * 解密一份快照：按 rootFp 在候选根（当前 + 历史归档）里选包裹 root → 解包裹
 * data key → 解密内容。GCM auth tag 校验 ⇒ 篡改/错 root 一律抛错（fail-loud）。
 * 无匹配 root（轮换且旧 root 未保留/已丢）⇒ 响亮报错，不静默返回空；
 * 不做无指纹盲试（错 root 的 GCM 失败与篡改不可区分，盲试只会误报篡改）。
 */
export function decryptConfigBackup(
  envelope: ConfigBackupEnvelope,
  roots: Iterable<Buffer>,
): string {
  const root = [...roots].find((candidate) => rootSecretFingerprint(candidate) === envelope.rootFp);
  if (root === undefined) {
    throw new Error(
      `config_backup_decrypt_failed: no root secret matches fingerprint ${envelope.rootFp} ` +
        '(the root secret may have been rotated without archiving the old one)',
    );
  }
  let bytes: string;
  try {
    const dataKey = decryptBox(deriveBackupKey(root), envelope.wrappedKey);
    bytes = decryptBox(dataKey, envelope).toString('utf-8');
  } catch (error) {
    // 不回显密文/密钥/内容；GCM 失败 = 篡改或损坏（auth tag 不通过）。
    throw new Error(
      `config_backup_decrypt_failed: envelope authentication failed (tampered or corrupted): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const sha256 = createHash('sha256').update(bytes, 'utf-8').digest('hex');
  if (sha256 !== envelope.meta.sha256) {
    throw new Error('config_backup_decrypt_failed: plaintext fingerprint mismatch');
  }
  return bytes;
}

/** 解析 .enc.json 文本为信封（形状校验，坏形状 fail-loud）。 */
export function parseConfigBackupEnvelope(raw: string): ConfigBackupEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `config_backup_envelope_invalid: not JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('config_backup_envelope_invalid: not an object');
  }
  const record = parsed as Record<string, unknown>;
  const box = record.wrappedKey as GcmBox | null | undefined;
  if (
    record.v !== 1 ||
    record.alg !== 'aes-256-gcm' ||
    typeof record.iv !== 'string' ||
    typeof record.tag !== 'string' ||
    typeof record.data !== 'string' ||
    typeof record.rootFp !== 'string' ||
    typeof record.sha8 !== 'string' ||
    typeof box !== 'object' ||
    box === null ||
    typeof box.iv !== 'string' ||
    typeof box.tag !== 'string' ||
    typeof box.data !== 'string' ||
    typeof record.meta !== 'object' ||
    record.meta === null
  ) {
    throw new Error('config_backup_envelope_invalid: unrecognized envelope shape');
  }
  return parsed as ConfigBackupEnvelope;
}

/**
 * 从快照字节 best-effort 解析 `data_dir`（自定义数据根时 root-secret 随它走）。
 * 解析失败/非对象/非字符串 ⇒ undefined（watch 侧可能备份非法 YAML 的外部直写
 * 字节，解析失败不是错误，落布局候选兜底）。
 */
function dataDirFromBytes(bytes: string): string | undefined {
  try {
    const parsed: unknown = parseYaml(bytes);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const value = (parsed as Record<string, unknown>).data_dir;
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 包裹根选取来源（resolveBackupRootInfo 五分支枚举，root-lineage-protection 修①）：
 * 落 meta.rootLineage.origin 审计可追；枚举词冻结，勿另立第二套分级。
 */
export type BackupRootOrigin =
  | 'env-override'
  | 'bytes-data-dir'
  | 'isolated-layout'
  | 'production-layout'
  | 'config-dir-fallback';

/** 包裹根路径判定结果（file = 实际 root-secret 文件路径；origin = 选取分支）。 */
export interface BackupRootInfo {
  file: string;
  origin: BackupRootOrigin;
}

/**
 * 谱系比较前的路径规范化（P3 精化，steward 守门条件）：
 * 1. Windows/WSL 双表示归一——win32 进程里 `/mnt/d/...`（WSL 形）归一为 `D:\...`；
 *    非 win32 进程里 `D:/...`/`D:\...`（Windows 形）归一为 `/mnt/d/...`；反斜杠由
 *    path.resolve 承担。防同树异表示误拒（G2b）。
 * 2. junction/symlink realpath 层——realpathSync.native 解析既有树的链接；路径不存在
 *    （瞬态 override dataDir 可能尚未建）时逐级上溯到最近存在祖先 realpath 再拼回
 *    余段（best-effort，不掩盖：比较语义只用于谱系包含判定，非读取）。
 * 只服务比较，不改选取返回的实际文件路径。
 */
function lineageComparablePath(input: string): string {
  let p = expandHomePath(input).trim();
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

/** realpath best-effort：不存在的路径上溯最近存在祖先解析链接后拼回余段。 */
function realpathBestEffort(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    // benign: ENOENT/EACCES 等 ⇒ 上溯祖先；谱系比较只损失链接解析精度，不静默吞读取错误。
  }
  const parent = path.dirname(p);
  if (parent === p) return p;
  return path.join(realpathBestEffort(parent), path.basename(p));
}

/**
 * 解析备份信封应使用的 root-secret 文件路径 + 选取来源（helper 只有 configPath +
 * 字节，三 seam 消费点不传 dataDir——单源红利，派生规则在此收口；
 * root-lineage-protection 修①单源扩展：origin 与 file 同一判定产出，宪 15.5 零第二套）：
 *
 * 1. env `VESSEL_DATA_DIR`（本进程数据根，隔离舰队/gateway 权威信号；
 *    注意 model-migration.ts migrationDataDir 实为 config-first〔root.data_dir ?? env〕，
 *    与本函数 env-first 优先级反转——N4 注释勘误，非「同口径」；解密候选 collectBackupRoots
 *    已对称扩 env root 候选〔q-config-backup-root-symmetry〕保隔离语义）；
 *    **修②谱系校验（P2/P3/P4 裁）**：override dataDir 与 configDir 规范化后互不包含
 *    ⇒ 脱钩，fail-loud 拒写（throw config_backup_root_lineage_mismatch）——隔离进程的
 *    根只保护隔离树内的 config；跨谱系包裹会落「瞬态根快照」（D9 b P0 实证：瞬态树
 *    消失即真不可解，假保护比无保护更坏）。宁缺毋滥，不落不可解快照。
 * 2. 快照字节里的 `data_dir`（自定义数据根，best-effort）；
 * 3. `<configDir>/root-secret` 存在（隔离布局：config 就在 dataDir 内）；
 * 4. `<configDir>/data/root-secret` 存在（生产缺省布局）；
 * 5. 都不存在 ⇒ 生成位：生产用户配置目录 → `<configDir>/data/root-secret`，
 *    否则 `<configDir>/root-secret`（隔离 init 先于 gateway 启动的形状）。
 *
 * 生成/读取由 ensureRootSecret 承担（自动生成 + 权限 fail-closed，既有语义）；
 * 失败上抛 ⇒ 调用方 fail-loud 拒写（密文落盘是保护核心，①-d）。
 */
export function resolveBackupRootInfo(configPath: string, bytes: string): BackupRootInfo {
  const configDir = path.dirname(path.resolve(configPath));
  const envDataDir = (process.env.VESSEL_DATA_DIR ?? '').trim();
  if (envDataDir !== '') {
    const overrideDir = path.resolve(expandHomePath(envDataDir));
    // 谱系脱钩判据（P3）：双向互不包含（isWithinDir 单源，含相等；sameDataDir
    // 等价语义被包含判定覆盖）。比较前双表示 + realpath 规范化防同树异表示误拒。
    // ★规范化必须吃**原始表示**（env 原值/configPath 原 dirname）：win32 的
    // path.resolve 会先把 /mnt/d/... 变成 D:\mnt\d\...，WSL 形即丢失（G2b2 实证）。
    const overrideCmp = lineageComparablePath(envDataDir);
    const configDirCmp = lineageComparablePath(path.dirname(configPath));
    if (!isWithinDir(overrideCmp, configDirCmp) && !isWithinDir(configDirCmp, overrideCmp)) {
      throw new Error(
        `config_backup_root_lineage_mismatch: VESSEL_DATA_DIR override (${envDataDir}) and the config lineage (${configDir}) are disjoint trees — ` +
          `refusing to back up ${path.resolve(configPath)} with a root from the override dataDir ` +
          '(the snapshot would be undecryptable once the override tree is gone). ' +
          'Unset VESSEL_DATA_DIR, or back up with a process whose dataDir shares the config lineage.',
      );
    }
    return { file: rootSecretPath(overrideDir), origin: 'env-override' };
  }
  const bytesDataDir = dataDirFromBytes(bytes);
  if (bytesDataDir !== undefined) {
    return {
      file: rootSecretPath(path.resolve(expandHomePath(bytesDataDir))),
      origin: 'bytes-data-dir',
    };
  }
  const isolated = path.join(configDir, 'root-secret');
  if (existsSync(isolated)) return { file: isolated, origin: 'isolated-layout' };
  const production = path.join(configDir, 'data', 'root-secret');
  if (existsSync(production)) return { file: production, origin: 'production-layout' };
  return {
    file: configDir === getUserConfigDir() ? production : isolated,
    origin: 'config-dir-fallback',
  };
}

/** 兼容出口：只要路径的既有消费点（单源委托 resolveBackupRootInfo，零第二套判定）。 */
export function resolveBackupRootFile(configPath: string, bytes: string): string {
  return resolveBackupRootInfo(configPath, bytes).file;
}

/**
 * 取备份包裹 root + 谱系（ensure 语义：不存在自动生成；失败上抛，保护核心 fail-loud）。
 * 修①：返回 file/origin 供 meta.rootLineage 落盘（fp 由调用方 rootSecretFingerprint
 * 单源计算，零密钥值）；修②脱钩校验在 resolveBackupRootInfo env 分支（dedup 之后，
 * backupConfigBytes 写前单 choke point，覆盖全部写者）。
 */
export function ensureBackupRoot(
  configPath: string,
  bytes: string,
): { root: Buffer; file: string; origin: BackupRootOrigin } {
  const info = resolveBackupRootInfo(configPath, bytes);
  const read = ensureRootSecret(info.file);
  if (!read.ok) {
    throw new Error(`config_backup_root_failed: ${read.error.code}: ${read.error.message}`);
  }
  return { root: read.value.secret, file: info.file, origin: info.origin };
}

/**
 * 解密候选根文件集（单源，collectBackupRoots 与 miss 诊断共用，宪 15.5）：
 * env VESSEL_DATA_DIR + 显式 dataDir + configDir 两布局候选；**sourceConfigPath
 * （备份时 meta.configPath）非空时并入源 configDir 两布局候选**（archive coverage
 * gap c1：restore 目标谱系不携带源 .history 的迁移面——源目录的当前 root +
 * .history 归档一并入候选，按指纹去重）。
 *
 * env 候选对称加密侧 resolveBackupRootFile 的 env-first（隔离意图）：env≠config
 * dataDir 分歧时加密用 env root 包裹，候选集不含 env root 则 rootFp 永不匹配
 * ⇒ 快照不可解密（保护核心失效）。候选扩 env 不改加密侧选取语义。
 *
 * 诚实边界：源 dataDir 取源 config **现 bytes** 的 data_dir（best-effort；快照后
 * 改过 data_dir 则现值≠快照时值）；备份进程的 VESSEL_DATA_DIR override 是进程态
 * 不落 meta——root-lineage-protection 批起新快照 meta.rootLineage 记录包裹根谱系
 * （fp/rootFile/origin）且脱钩写前拒写（resolveBackupRootInfo env 分支校验）；
 * **本批之前的旧快照**无谱系字段，若包裹根来自已消失的瞬态 override dataDir
 * 则根材料不可追（P0 实证 D9 b 即此形态，非收集面可修；dedup 对已有不可解快照
 * 仍跳过的面候后续批，本批不动 dedup 语义）。
 */
export function backupRootCandidateFiles(
  configPath: string,
  dataDir?: string,
  sourceConfigPath?: string,
): string[] {
  const files = new Set<string>();
  const addLayout = (configFile: string) => {
    const configDir = path.dirname(path.resolve(configFile));
    files.add(path.join(configDir, 'root-secret'));
    files.add(path.join(configDir, 'data', 'root-secret'));
  };
  addLayout(configPath);
  if (
    sourceConfigPath !== undefined &&
    sourceConfigPath.trim() !== '' &&
    path.resolve(sourceConfigPath) !== path.resolve(configPath)
  ) {
    addLayout(sourceConfigPath);
    // 源 dataDir best-effort：读源 config 现 bytes 的 data_dir（快照时值若未变即
    // 包裹根所在）；源 config 已删/不可读 ⇒ 仅布局候选（解密侧无匹配响亮暴露）。
    try {
      const sourceDataDir = dataDirFromBytes(readFileSync(sourceConfigPath, 'utf-8'));
      if (sourceDataDir !== undefined) {
        files.add(rootSecretPath(path.resolve(expandHomePath(sourceDataDir))));
      }
    } catch {
      // benign: 源 config 缺席只损失源 dataDir 候选，不静默掩盖——no-match 响亮失败 + 诊断。
    }
  }
  if (dataDir !== undefined && dataDir.trim() !== '') {
    files.add(rootSecretPath(path.resolve(expandHomePath(dataDir))));
  }
  const envDataDir = (process.env.VESSEL_DATA_DIR ?? '').trim();
  if (envDataDir !== '') {
    files.add(rootSecretPath(path.resolve(expandHomePath(envDataDir))));
  }
  return [...files];
}

/**
 * 收集解密候选根（restore 用）：候选文件集各自的当前 root + `.history` 归档，
 * 按指纹去重。读不到的候选跳过（best-effort：解密侧按 rootFp 精确选根，无匹配
 * 会响亮报错，不在此掩盖）。sourceConfigPath 语义见 backupRootCandidateFiles。
 */
export function collectBackupRoots(
  configPath: string,
  dataDir?: string,
  sourceConfigPath?: string,
): Buffer[] {
  const byFp = new Map<string, Buffer>();
  for (const file of backupRootCandidateFiles(configPath, dataDir, sourceConfigPath)) {
    const current = readRootSecret(file);
    if (current.ok) byFp.set(rootSecretFingerprint(current.value.secret), current.value.secret);
    for (const entry of readRootSecretHistory(file)) {
      if (!byFp.has(entry.fp)) byFp.set(entry.fp, entry.secret);
    }
  }
  return [...byFp.values()];
}

/**
 * 解密无匹配根的分类诊断（archive coverage gap P2：fail-loud 语义不变，只增
 * 告知——「no match」细分 perms / 从未归档 / env 根 / 真无条目 + 引导）。
 * 与 collectBackupRoots 同一候选文件集单源；**不消费任何密钥值**（只读 stat/
 * 权限/条目数，perms fail-closed 判定不变：宽于 0600 的 .history 仍不消费）。
 * root-lineage-protection 修①：rootLineage（信封 meta.rootLineage，调用方注入）
 * 存在时首行直指包裹根来源（origin/rootFile/fp），泛分类升级为谱系直告。
 */
export function diagnoseBackupRootMiss(
  configPath: string,
  rootFp: string,
  dataDir?: string,
  sourceConfigPath?: string,
  envRootName?: string,
  rootLineage?: ConfigBackupRootLineage,
): string {
  const files = backupRootCandidateFiles(configPath, dataDir, sourceConfigPath);
  const permsBlocked: string[] = [];
  let historyEntries = 0;
  let currentRoots = 0;
  for (const file of files) {
    if (readRootSecret(file).ok) currentRoots += 1;
    const historyFile = `${file}${ROOT_SECRET_HISTORY_SUFFIX}`;
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(historyFile);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (isInsecureRootSecretMode(stat.mode)) {
      permsBlocked.push(historyFile);
      continue;
    }
    historyEntries += readRootSecretHistory(file).length;
  }
  const lines: string[] = [];
  // 修①消费面（G4）：有谱系记录时直指包裹根来源（origin/rootFile/fp，零密钥值），
  // 不再只给泛分类——env-override 瞬态树丢失是 D9 b 实证的真不可解形态。
  if (rootLineage !== undefined) {
    lines.push(
      `backup-time root lineage recorded: origin=${rootLineage.origin} rootFile=${rootLineage.rootFile} fp=${rootLineage.fp}. ` +
        (rootLineage.origin === 'env-override'
          ? 'The wrapping root came from a VESSEL_DATA_DIR override (a transient/isolated process tree); ' +
            'if that dataDir no longer exists, the root material is lost and this snapshot is undecryptable.'
          : `The wrapping root came from the ${rootLineage.origin} selection; ` +
            'if that root file/tree no longer exists, the root material is lost.'),
    );
  }
  if (permsBlocked.length > 0) {
    lines.push(
      `root history archive(s) exist but are NOT consumed (permissions wider than 0600, fail-closed): ${permsBlocked.join(', ')}. ` +
        `Run "chmod 600 <file>" on each and retry.`,
    );
  }
  if (envRootName !== undefined && envRootName !== '') {
    lines.push(
      `security.root_secret_env (${envRootName}) is set: env-injected roots are never archived (isolation by design). ` +
        'If the env root was changed externally, backups wrapped with the old env root are unrecoverable.',
    );
  }
  if (historyEntries === 0 && permsBlocked.length === 0) {
    lines.push(
      'no archived old roots exist in any candidate dataDir (.history absent or empty). ' +
        'Rotation archiving only covers rotations performed after it was introduced; a backup wrapped with a ' +
        'pre-archive root, or with a root from a transient/isolated dataDir that no longer exists, is undecryptable ' +
        '(the root material is lost — expanding the candidate set cannot recover it).',
    );
  }
  if (historyEntries > 0) {
    lines.push(
      `${historyEntries} archived root(s) + ${currentRoots} current root(s) were examined; none matches fingerprint ${rootFp}. ` +
        'The wrapping root belongs to a dataDir outside the collected lineage (target + backup-time source configDir + env). ' +
        'If that dataDir was deleted, the root material is lost.',
    );
  }
  lines.push(
    'The backup file is kept (baseline protection — never auto-deleted). ' +
      'Use "vessel config restore --list" to pick another snapshot (e.g. a legacy plaintext one or a newer encrypted snapshot).',
  );
  return lines.join('\n');
}
