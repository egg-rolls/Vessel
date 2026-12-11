/**
 * 配置多路径一次原子写（config-trust C1）。
 *
 * 与 `capability-approval.ts` 的 `setConfigValueByPath` 同族，但解决两个它覆盖不了的场景：
 * 1. **多路径一次写**：暂存键批准/回退可能同时涉及 N 个键，逐条写会 N 次备份、N 次加锁、
 *    且中途崩溃留下半态；这里一次加锁、一次校验、一次 rename。
 * 2. **plugins entry 级增删**：`setConfigValueByPath` 只支持 `plugins.<name>.config.<k…>`
 *    的叶子写，暂存面需要「整条 entry 插回/删除」。
 *
 * 复用 S1 writer 单缝：`withConfigLock` → `readUserConfigRoot` → 只改目标路径 →
 * `writeUserConfigRoot`（锁内写前密文快照，失败抛错拒写、绝不静默跳过保护）。
 * 写前后做 validator 增量闸（镜像 capability-approval 口径：只计**新增**错误）。
 *
 * @module @vessel-agent/config
 */

import type { ConfigBackupAttribution, ConfigBackupResult } from './config-backup.js';
import { withConfigLock } from './config-lock.js';
import type { VesselConfig } from './types.js';
import { readUserConfigRoot, writeUserConfigRoot } from './user-config.js';
import { validateConfig } from './validator.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 一条路径变更指令。 */
export type ConfigPathMutation =
  | { segments: readonly string[]; action: 'set'; value: unknown; insertAt?: number }
  | { segments: readonly string[]; action: 'remove' };

/** 批量写结果。 */
export interface ConfigPathBatchResult {
  /** 写前快照（`undefined` = 新建文件无旧可备）。 */
  backup?: ConfigBackupResult;
}

/** camelCase → snake_case（YAML 盘上拼写）。 */
function snakeSpelling(segment: string): string {
  return segment.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
}

/** 键段拼写解析：优先命中盘上既有拼写，避免同键双拼写并存致 loader 映射碰撞。 */
function resolveKeySpelling(container: Record<string, unknown>, segment: string): string {
  if (Object.hasOwn(container, segment)) return segment;
  const snake = snakeSpelling(segment);
  if (snake !== segment && Object.hasOwn(container, snake)) return snake;
  return segment;
}

function entryOf(entries: unknown[], name: string): Record<string, unknown> | undefined {
  const found = entries.find((item) => isRecord(item) && item.name === name);
  return isRecord(found) ? found : undefined;
}

/** 导航到父容器（对象或按 name 定位的数组）；缺失的中间对象按需创建。 */
function navigateParent(
  root: Record<string, unknown>,
  segments: readonly string[],
): { container: Record<string, unknown> } | { container: unknown[]; name: string } {
  const last = segments[segments.length - 1];
  if (last === undefined) throw new Error('config_path_write_invalid: empty path');
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (segment === undefined) throw new Error('config_path_write_invalid: empty segment');
    if (Array.isArray(cursor)) {
      const entry = entryOf(cursor, segment);
      if (entry === undefined) throw new Error(`config_path_write_missing: ${segment}`);
      cursor = entry;
      continue;
    }
    if (!isRecord(cursor)) throw new Error('config_path_write_invalid: not an object');
    const actual = resolveKeySpelling(cursor, segment);
    const next = cursor[actual];
    if (next === undefined || next === null) {
      // `plugins` 是「带 name 的对象数组」：缺失时必须建数组，建对象会让整块配置变成非法形状。
      const created: Record<string, unknown> | unknown[] = segment === 'plugins' ? [] : {};
      cursor[actual] = created;
      cursor = created;
      continue;
    }
    if (isRecord(next) || Array.isArray(next)) {
      cursor = next;
      continue;
    }
    throw new Error(
      `config_path_write_invalid: ${segments.slice(0, i + 1).join('.')} must be an object`,
    );
  }
  if (Array.isArray(cursor)) return { container: cursor, name: last };
  if (isRecord(cursor)) return { container: cursor };
  throw new Error('config_path_write_invalid: parent is not an object');
}

function applyMutation(root: Record<string, unknown>, mutation: ConfigPathMutation): void {
  const target = navigateParent(root, mutation.segments);
  const last = mutation.segments[mutation.segments.length - 1];
  if (last === undefined) return;
  if (Array.isArray(target.container)) {
    const index = target.container.findIndex((item) => isRecord(item) && item.name === last);
    if (mutation.action === 'remove') {
      if (index >= 0) target.container.splice(index, 1);
      return;
    }
    if (index >= 0) {
      target.container[index] = mutation.value;
      return;
    }
    // 插回原本被删掉的 entry 时按原下标插入（插件加载顺序有语义），不静默挪到末尾。
    const at = mutation.insertAt;
    if (at !== undefined && at >= 0 && at <= target.container.length) {
      target.container.splice(at, 0, mutation.value);
      return;
    }
    target.container.push(mutation.value);
    return;
  }
  const key = resolveKeySpelling(target.container, last);
  if (mutation.action === 'remove') {
    delete target.container[key];
    return;
  }
  target.container[key] = mutation.value;
}

function errorKeys(config: unknown): Set<string> {
  return new Set(
    validateConfig(config as VesselConfig).errors.map(
      (error) => `${error.path}\u0000${error.message}`,
    ),
  );
}

/**
 * 一次原子写多条路径。
 *
 * @throws `config_path_write_*`：路径非法/父节点非对象/校验引入新错/快照失败（fail-loud）。
 */
export async function writeConfigPathBatch(
  configPath: string,
  mutations: readonly ConfigPathMutation[],
  options: { attribution?: ConfigBackupAttribution; note?: string } = {},
): Promise<ConfigPathBatchResult> {
  if (mutations.length === 0) return {};
  let backup: ConfigBackupResult | undefined;
  await withConfigLock(configPath, async () => {
    const root = await readUserConfigRoot(configPath);
    // 写前快照：只计**新增** validator 错误（原始 snake_case 根自带映射噪声，
    // 与 capability-approval 同口径）。
    const baseline = errorKeys(structuredClone(root));
    for (const mutation of mutations) applyMutation(root, mutation);
    const fresh = [...errorKeys(root)].filter((key) => !baseline.has(key));
    if (fresh.length > 0) {
      throw new Error(
        `config_path_write_validation_failed: ${fresh
          .map((key) => key.replace('\u0000', ': '))
          .join('; ')}`,
      );
    }
    await writeUserConfigRoot(configPath, root, {
      ...(options.attribution !== undefined ? { attribution: options.attribution } : {}),
      ...(options.note !== undefined ? { note: options.note } : {}),
      onBackup: (result) => {
        backup = result;
      },
    });
  });
  return backup === undefined ? {} : { backup };
}
