/**
 * 元数据侧车机制（core 零依赖叶单源，q-inbox-metadata-seam）。
 *
 * 主文件（事实源）旁边摊一份**派生元数据摘要**小文件，让「只要元数据」的读面
 * （列表 / 启动扫描 / 计数）不必整份读主文件。机制三段 —— 路径派生 / 读 / 写 ——
 * 由 session 壳侧车（file-backend）与 inbox 侧车（agent 域）共用；**侧车内容
 * schema 各域自有**（session 元数据 = core session 域，inbox 元数据 = agent 域，
 * 跨面独立非双源），经泛型 `validate` 注入，本叶不携带任何域 schema。
 *
 * 信任模型（与 session 侧车先例逐层同构）：
 * - 主文件是唯一事实源；侧车 = 派生摘要缓存，**唯一失效键 = 主文件的 (size, mtimeMs)**
 *   （原子写 temp+rename ⇒ mtime/size 必变，侧车当场作废）；
 * - 读**绝不抛**：侧车坏了 / 没权限 / 被截断都只意味着「这一条慢一点」（回退整份读）；
 * - 写 best-effort（`durable: false`）：派生数据不值得一次 fsync，写失败静默「下次再算」，
 *   绝不影响主文件写入结果。
 *
 * 命名：**开头必须有点**（`.<主文件名>.info.json`）—— 目录枚举侧的既有约定是跳过
 * dotfile（session `scanIds()` 的 `Bun.Glob('*.json')` 不匹配点开头文件，滚动升级期间
 * 老进程不会把侧车当成一条记录）；后缀登记是第二道保险。命名按**主文件路径**而不是
 * 按记录 id：它描述的是**这一个文件**，不必再造一份 id 编码 / 解码口径。
 *
 * @module @vessel-agent/core/storage
 */

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { atomicWrite } from '../session/atomic-write.js';

/** 侧车文件名后缀（目录枚举侧须登记跳过；与点前缀一起构成「不被当成记录」的双保险）。 */
export const METADATA_SIDECAR_SUFFIX = '.info.json';

/** 主文件的 stat 戳（侧车唯一失效键；mtimeMs 含小数，与 `stat().mtimeMs` 同口径）。 */
export interface SidecarStamp {
  size: number;
  mtimeMs: number;
}

/** 侧车路径：与主文件同目录，`.<主文件名>.info.json`（删主文件时同删，见各域删除口）。 */
export function sidecarPathOf(mainPath: string): string {
  return join(dirname(mainPath), `.${basename(mainPath)}${METADATA_SIDECAR_SUFFIX}`);
}

/**
 * 读侧车：文件不在 / 读失败 / 非法 JSON / 形状不认 ⇒ `undefined`（= 没命中，回退整份读）。
 *
 * **绝不抛**：侧车是派生物，一次列表读取不许因它失败。域内容校验（版本 / 失效键 /
 * 载荷形状）由注入的 `validate` 完成：返回 `undefined` = 不认（回退），`null` 是域自定义
 * 的「命中但结论为空」（如 session 的「空会话不进列表」结论也要缓存）。`validate` 抛错
 * 同样按不认处理。里面的 `JSON.parse` 走全局实现 —— 各域的 parse 注入点（如 session
 * `parseJson`）是「parse 了几份**主文件**」的量尺，侧车不是主文件。
 */
export async function readSidecar<T>(
  mainPath: string,
  stamp: SidecarStamp,
  validate: (raw: Record<string, unknown>, stamp: SidecarStamp) => T | null | undefined,
): Promise<T | null | undefined> {
  let text: string;
  try {
    text = await readFile(sidecarPathOf(mainPath), 'utf8');
  } catch {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  try {
    return validate(raw as Record<string, unknown>, stamp);
  } catch {
    // benign: 域校验抛错按「形状不认」回退整份读 —— 派生物绝不许让读失败（绝不抛口径）。
    return undefined;
  }
}

/**
 * 读侧车（同步变体）：口径与 `readSidecar` 逐条一致（文件不在 / 读失败 / 非法 JSON /
 * 形状不认 ⇒ `undefined`，**绝不抛**），IO 走 `readFileSync`。供**同步契约**的元数据
 * 读面用（inbox `list()` 是 `AgentInboxPort` 的同步口，不能 await）；侧车是 KB 级小文件，
 * 同步读亚毫秒级。机制（路径派生 / 信封处理 / validate 注入 / 绝不抛）与异步变体单源同叶。
 */
export function readSidecarSync<T>(
  mainPath: string,
  stamp: SidecarStamp,
  validate: (raw: Record<string, unknown>, stamp: SidecarStamp) => T | null | undefined,
): T | null | undefined {
  let text: string;
  try {
    text = readFileSync(sidecarPathOf(mainPath), 'utf8');
  } catch {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  try {
    return validate(raw as Record<string, unknown>, stamp);
  } catch {
    // benign: 域校验抛错按「形状不认」回退整份读 —— 派生物绝不许让读失败（绝不抛口径）。
    return undefined;
  }
}

/**
 * 落侧车（best-effort）：写失败只当「下次还得整份读一遍」，**绝不影响本次结果**。
 *
 * `payload` 是**完整磁盘信封**（版本 + 失效键 + 域载荷），由域侧构造 —— 信封的键名
 * 属于域内容（session 用 `shell_size` / `shell_mtime_ms`，inbox 用 `inbox_size` /
 * `inbox_mtime_ms`），机制叶不解释。`durable: false`：丢了就是退化回整份读，没有正确性。
 */
export async function writeSidecar(mainPath: string, payload: unknown): Promise<void> {
  try {
    await atomicWrite(sidecarPathOf(mainPath), JSON.stringify(payload), { durable: false });
  } catch {
    // 侧车是派生数据：写不进去就让它下次再算一遍。
  }
}
