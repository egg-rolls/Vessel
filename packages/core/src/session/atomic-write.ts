/**
 * 原子写（0.5 F1 / DECISION-010 §2.1、E3）
 *
 * - 同一 resolved filePath 的进程内写入串行化；
 * - 同目录 temp + rename；Windows rename 失败重试 3 次（10/20/40ms 退避）；
 * - rename 全部失败 → 删除 temp 并抛 `AtomicWriteError`，**绝不直写最终路径**
 *   （直写会让并发读者看到半截内容）。
 * - 0.8.1：`durable`（默认 true）时 temp 文件先 fsync、rename 后尽力 fsync 目录；
 *   文件 fsync 失败抛 `AtomicWriteError`，目录 fsync 失败忽略。
 *
 * @module @vessel-agent/core/session
 */

import { randomUUID } from 'node:crypto';
import {
  chmod,
  type FileHandle,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { noopLogger } from '../logging.js';
import type { Logger } from '../types/logging.js';

/** rename 尝试次数（含第一次） */
export const ATOMIC_WRITE_RENAME_ATTEMPTS = 3;

/** atomicWrite 选项 */
export interface AtomicWriteOptions {
  /** rename 尝试次数；缺省 3（含第一次） */
  retries?: number;
  /** 写入前创建父目录；缺省 false（调用方通常已 ensureDir） */
  ensureDir?: boolean;
  /** 字符串内容的编码；缺省 utf8 */
  encoding?: BufferEncoding;
  /**
   * 写入后 fsync 与目录 fsync；缺省 `true`。
   *
   * `false` 保留 0.5 的旧行为（仅 writeFile + rename），用于对持久性要求
   * 不高的临时文件或测试。文件 fsync 失败会抛 `AtomicWriteError`；
   * 目录 fsync 是尽力而为（Windows 上常不可用）。
   */
  durable?: boolean;
  /** 替换前设置的 POSIX 文件权限（如 0o600）；Windows 上忽略 */
  mode?: number;
}

/** 原子写失败（稳定错误码，供上层映射 internal） */
export class AtomicWriteError extends Error {
  readonly code = 'atomic_write_failed' as const;
  readonly path: string;

  constructor(path: string, cause?: unknown) {
    const detail = cause instanceof Error ? `: ${cause.message}` : '';
    super(`atomic_write_failed: ${path}${detail}`);
    this.name = 'AtomicWriteError';
    this.path = path;
  }
}

/** 进程内按 resolved filePath 串行化；值为永不 reject 的 tail */
const pendingWrites = new Map<string, Promise<void>>();

function resolveRetries(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return ATOMIC_WRITE_RENAME_ATTEMPTS;
  }
  return Math.max(0, Math.floor(value));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * 原子写文件。
 *
 * 失败语义（冻结）：
 * - 同一路径并发调用按调用顺序排队；成功返回时 rename 已完成；
 * - rename 重试耗尽 → 删除 temp 并抛 `AtomicWriteError`；
 * - 不会留下同目录 `.tmp` 垃圾（删除失败除外）。
 */
export async function atomicWrite(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  if (typeof filePath !== 'string' || filePath === '') {
    throw new Error('invalid_path: filePath must be a non-empty string');
  }

  const target = resolve(filePath);
  const previous = pendingWrites.get(target) ?? Promise.resolve();
  const task = () => writeAtomically(target, data, options);
  const current = previous.then(task, task);
  const tail = current.then(
    () => {},
    () => {},
  );
  pendingWrites.set(target, tail);

  try {
    await current;
  } finally {
    if (pendingWrites.get(target) === tail) pendingWrites.delete(target);
  }
}

/**
 * 写临时文件；`durable` 时在关闭前 fsync。
 *
 * 文件 fsync 失败 → 清理 temp 并抛 `AtomicWriteError`（绝不 rename）。
 */
async function writeTemp(
  tmpPath: string,
  data: string | Uint8Array,
  encoding: BufferEncoding,
  durable: boolean,
  targetPath: string,
): Promise<void> {
  if (!durable) {
    try {
      await writeFile(tmpPath, data, typeof data === 'string' ? encoding : undefined);
    } catch (error) {
      // benign: 清理临时文件，失败不掩盖原始写入错误（原错重抛）。
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
    return;
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(tmpPath, 'w');
    if (typeof data === 'string') {
      await handle.writeFile(data, encoding);
    } else {
      await handle.writeFile(data);
    }
    await handle.sync();
  } catch (error) {
    // benign: 错误路径关闭句柄/清理临时文件，失败不掩盖原始错误（AtomicWriteError 重抛）。
    await handle?.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw new AtomicWriteError(targetPath, error);
  }

  try {
    await handle.close();
  } catch (error) {
    // benign: 关闭失败后清理临时文件，失败不掩盖原始错误（AtomicWriteError 重抛）。
    await unlink(tmpPath).catch(() => {});
    throw new AtomicWriteError(targetPath, error);
  }
}

/**
 * rename 后尽力 fsync 父目录，使目录项变更持久化。
 *
 * Windows 上目录通常不能以 `r` 打开或 fsync，常见 `EPERM` / `EISDIR` / `EBADF`；
 * 目录 fsync 始终是尽力而为，任何失败都不影响写入结果。
 */
async function fsyncDirectory(dirPath: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(dirPath, 'r');
    await handle.sync();
  } catch {
    // 目录 fsync 不可用：降级为 rename 已提供的可见性保证
  } finally {
    // benign: 尽力关闭目录句柄，失败不影响写入结果（目录 fsync 本就 best-effort）。
    await handle?.close().catch(() => {});
  }
}

async function writeAtomically(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions,
): Promise<void> {
  if (options.ensureDir) {
    await mkdir(dirname(filePath), { recursive: true });
  }

  const tmpPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`);
  const encoding = options.encoding ?? 'utf8';
  const durable = options.durable ?? true;

  await writeTemp(tmpPath, data, encoding, durable, filePath);
  if (options.mode !== undefined) {
    try {
      await chmod(tmpPath, options.mode);
    } catch (error) {
      // benign: chmod 失败清理临时文件，失败不掩盖原始错误（AtomicWriteError 重抛）。
      await unlink(tmpPath).catch(() => {});
      throw new AtomicWriteError(filePath, error);
    }
  }

  const retries = resolveRetries(options.retries);
  let lastError: unknown;

  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      await rename(tmpPath, filePath);
      if (durable) await fsyncDirectory(dirname(filePath));
      return;
    } catch (error) {
      lastError = error;
      if (attempt < retries - 1) {
        await delay(10 * 2 ** attempt);
      }
    }
  }

  // benign: 重试耗尽清理临时文件，失败不掩盖原始错误（AtomicWriteError 重抛）。
  await unlink(tmpPath).catch(() => {});
  throw new AtomicWriteError(filePath, lastError);
}

/**
 * 孤儿 tmp 启动清扫（宪法 15 防复发；q-bug-resolution-completeness-probe §4.2）。
 *
 * atomicWrite 在 writeTemp→rename 之间进程被强杀会留孤儿（失败路径自清，
 * 强杀不给清理机会）。本机制在装配/启动时清扫**可证孤儿** tmp：
 * - 精确命名匹配（与 writeAtomically 的 tmpPath 单源：`.{basename}.{randomUUID()}.tmp`）；
 *   `.reclaim-*`（7 天 retention 取证窗，pid.ts collectGatewayState 自清）/活文件/其它 artifacts 绝不匹配；
 * - 年龄阈值（缺省 >1h）：tmp 生命周期毫秒级（write+rename），超阈值即可证孤儿，防竞态活写者；
 * - 有界：删除数量 + 时间预算双上限，残留下次启动再收；
 * - 只删指定目录内的 regular file（不递归）；stat/unlink 失败跳过（benign），绝不阻断启动。
 */

/** 孤儿 tmp 命名模式（与 writeAtomically 的 tmpPath 构造单源；randomUUID 规范形状）。 */
export const ATOMIC_WRITE_TMP_NAME_RE =
  /^\..+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/** 孤儿判定年龄阈值：>1h 可证孤儿（tmp 生命周期毫秒级；防竞态活写者）。 */
export const ORPHAN_TMP_MAX_AGE_MS = 3_600_000;
/** 单次清扫删除数量上限（有界）。 */
export const ORPHAN_TMP_MAX_DELETIONS = 200;
/** 单次清扫时间预算 ms（有界）。 */
export const ORPHAN_TMP_TIME_BUDGET_MS = 2_000;

/** 孤儿 tmp 清扫选项（探针可注入；生产走缺省）。 */
export interface OrphanTmpSweepOptions {
  /** 当前时刻（探针注入）；缺省 Date.now() */
  now?: number;
  /** 孤儿判定年龄阈值；缺省 ORPHAN_TMP_MAX_AGE_MS（1h） */
  maxAgeMs?: number;
  /** 删除数量上限；缺省 ORPHAN_TMP_MAX_DELETIONS */
  maxDeletions?: number;
  /** 时间预算 ms；缺省 ORPHAN_TMP_TIME_BUDGET_MS */
  timeBudgetMs?: number;
  /** 诊断日志端口；缺省 noopLogger（调用方注入 createStderrLogger 等） */
  logger?: Logger;
}

/** 孤儿 tmp 清扫结果（调用方观测；逐条删除明细走 logger）。 */
export interface OrphanTmpSweepResult {
  deleted: number;
  /** 新于阈值（可能活写者）跳过数 */
  skippedYoung: number;
  /** stat/unlink 失败跳过数 */
  errors: number;
  /** 触数量/时间上限（残留下次启动再收） */
  truncated: boolean;
}

/**
 * 清扫指定目录内的孤儿 atomic-write tmp（启动缝调用；有界、只删可证孤儿）。
 *
 * 绝不抛错：目录缺失/不可读 ⇒ 空结果；单条 stat/unlink 失败跳过。
 * 绝不触碰：非匹配名（活文件 / `.reclaim-*` / 其它 artifacts）、目录、新于阈值的 tmp。
 */
export async function sweepOrphanAtomicWriteTmps(
  dir: string,
  options: OrphanTmpSweepOptions = {},
): Promise<OrphanTmpSweepResult> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? ORPHAN_TMP_MAX_AGE_MS;
  const maxDeletions = options.maxDeletions ?? ORPHAN_TMP_MAX_DELETIONS;
  const timeBudgetMs = options.timeBudgetMs ?? ORPHAN_TMP_TIME_BUDGET_MS;
  const logger = options.logger ?? noopLogger;
  const result: OrphanTmpSweepResult = {
    deleted: 0,
    skippedYoung: 0,
    errors: 0,
    truncated: false,
  };
  // benign: 目录缺失/不可读 ⇒ 不清扫；清扫绝不阻断启动。
  const names = await readdir(dir).catch(() => [] as string[]);
  const startedAt = Date.now();
  for (const name of names) {
    if (!ATOMIC_WRITE_TMP_NAME_RE.test(name)) continue;
    if (result.deleted >= maxDeletions || Date.now() - startedAt > timeBudgetMs) {
      result.truncated = true;
      break;
    }
    const target = join(dir, name);
    // benign: stat 失败跳过；残留下次启动再收。
    const entry = await stat(target).catch(() => undefined);
    if (entry === undefined || !entry.isFile()) continue;
    const ageMs = now - entry.mtimeMs;
    if (ageMs <= maxAgeMs) {
      result.skippedYoung += 1;
      continue;
    }
    // benign: unlink 失败跳过；残留下次启动再收。
    const removed = await unlink(target).then(
      () => true,
      () => false,
    );
    if (!removed) {
      result.errors += 1;
      continue;
    }
    result.deleted += 1;
    logger.info('atomic_write.orphan_tmp_swept', { path: target, age_ms: Math.round(ageMs) });
  }
  if (result.deleted > 0 || result.errors > 0 || result.truncated) {
    logger.info('atomic_write.orphan_tmp_sweep', {
      dir,
      deleted: result.deleted,
      skipped_young: result.skippedYoung,
      errors: result.errors,
      truncated: result.truncated,
    });
  }
  return result;
}
