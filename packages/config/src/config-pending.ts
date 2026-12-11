/**
 * 安全键暂存库（config-trust C1）。
 *
 * 语义：改了需要暂存的键（`permission.*` / `auth.*` / `plugins.<name>.config` /
 * `plugins.<name>` 增删）不随文件热应用，先落一条暂存项；人批后才生效（或按一次性放行权）。
 * 暂存项有 TTL（缺省 30min），过期即丢弃。
 *
 * **零凭证硬约束**（product-manager 2026-12-11 裁定）：值只在「路径不含敏感键名」时落盘；
 * 敏感路径（`isSensitiveKey` 命中任一段）只落 `digest`（`canonicalJson` 的 sha256 前 16 位）。
 * `writePendingStore` 内置 fail-closed 守卫：一旦发现敏感路径带明文值，**拒写**。
 *
 * 文件位置：与 `config.yaml` 同目录的 `config-pending.json`（0600 原子写）。
 *
 * @module @vessel-agent/config
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { type ConfigChangeKind, canonicalJson } from './config-diff.js';
import { isSensitiveKey } from './secrets.js';

/** 暂存库文件名（与 config.yaml 同级，CLI 只需 configPath 即可定位）。 */
export const CONFIG_PENDING_FILENAME = 'config-pending.json';

/** 暂存项缺省存活时长：30 分钟。 */
export const CONFIG_PENDING_TTL_MS = 30 * 60_000;

/** 一次性放行权缺省存活时长（敏感键「批准后重新落值」窗口）：30 分钟。 */
export const CONFIG_PENDING_ALLOW_TTL_MS = 30 * 60_000;

/** 暂存项状态。 */
export type ConfigPendingStatus = 'pending' | 'approved' | 'rejected' | 'expired';

/** 写归属（与 config-backup 的 attribution 同族措辞，含 heuristic 分级）。 */
export interface ConfigPendingActor {
  kind:
    | 'external-manual'
    | 'agent-tool'
    | 'rpc'
    | 'cli'
    | 'init'
    | 'migration'
    | 'plugin'
    | 'staging'
    /**
     * R-34（q-r34-missing-faces·additive）：进程启动装配趟的写主体——
     * 启动也发一次 config.loaded 三元组（actor/changed/applied），不回落
     * main/human 默认主体。既有 kind 语义逐字不变（既有 actor 断言不放宽）。
     */
    | 'process-start';
  confidence: 'authoritative' | 'heuristic' | 'unknown';
  agent?: string;
  session?: string;
  run_id?: string;
  tool?: string;
  evidence?: string[];
}

/** 值引用：非敏感键保留值；敏感键只留摘要（零凭证）。 */
export interface ConfigPendingValueRef {
  present: boolean;
  /** 单步批准用；敏感路径不落此字段。 */
  value?: unknown;
  /** `canonicalJson(value)` 的 sha256 前 16 位；`value`/`base` 都可复算核对。 */
  digest: string;
}

/** 一条暂存项（一个叶子键路径一条）。 */
export interface ConfigPendingItem {
  id: string;
  /** 展示路径（`segments.join('.')`）。 */
  path: string;
  segments: string[];
  change: ConfigChangeKind;
  /** 生效中的旧值（`present=false` ＝ 原本不存在）。 */
  base: ConfigPendingValueRef;
  /** 待批的新值。 */
  proposed: ConfigPendingValueRef;
  requested_at: number;
  detected_at: number;
  expires_at: number;
  actor: ConfigPendingActor;
  status: ConfigPendingStatus;
}

/** 一次性放行权：批准后绑定「路径 + 值摘要」，热加载消费一次即失效。 */
export interface ConfigPendingAllow {
  id: string;
  path: string;
  segments: string[];
  digest: string;
  granted_at: number;
  expires_at: number;
}

/** 暂存库整体。 */
export interface ConfigPendingStore {
  version: 1;
  config_path: string;
  updated_at: number;
  items: ConfigPendingItem[];
  allows: ConfigPendingAllow[];
}

/** 暂存库路径（与 config.yaml 同目录）。 */
export function pendingStorePath(configPath: string): string {
  return path.join(path.dirname(path.resolve(configPath)), CONFIG_PENDING_FILENAME);
}

/** 空库。 */
export function emptyPendingStore(configPath: string, now: number): ConfigPendingStore {
  return {
    version: 1,
    config_path: path.resolve(configPath),
    updated_at: now,
    items: [],
    allows: [],
  };
}

/** 值摘要（规范化 JSON 的 sha256 前 16 位）。 */
export function digestOfValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex').slice(0, 16);
}

/** 路径是否含敏感键名（fail-closed：任一段命中 `isSensitiveKey` 即算）。 */
export function isSensitiveConfigPath(segments: readonly string[]): boolean {
  return segments.some((segment) => isSensitiveKey(segment));
}

/** 构造值引用：敏感路径只留摘要。 */
export function makePendingValueRef(
  segments: readonly string[],
  present: boolean,
  value: unknown,
): ConfigPendingValueRef {
  const digest = digestOfValue(present ? value : null);
  if (!present) return { present: false, digest };
  if (isSensitiveConfigPath(segments)) return { present: true, digest };
  return { present: true, value, digest };
}

function stableId(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex').slice(0, 8);
}

/** 新建一条暂存项。 */
export function createPendingItem(input: {
  segments: readonly string[];
  change: ConfigChangeKind;
  base: { present: boolean; value: unknown };
  proposed: { present: boolean; value: unknown };
  actor: ConfigPendingActor;
  now: number;
  ttlMs?: number;
}): ConfigPendingItem {
  const segments = [...input.segments];
  const proposed = makePendingValueRef(segments, input.proposed.present, input.proposed.value);
  const ttl = input.ttlMs ?? CONFIG_PENDING_TTL_MS;
  return {
    id: stableId([segments.join('.'), proposed.digest, String(input.now)]),
    path: segments.join('.'),
    segments,
    change: input.change,
    base: makePendingValueRef(segments, input.base.present, input.base.value),
    proposed,
    requested_at: input.now,
    detected_at: input.now,
    expires_at: input.now + ttl,
    actor: input.actor,
    status: 'pending',
  };
}

function sameSegments(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}

/**
 * 落库（就地合并同名路径项）：
 * - 同路径 + 同值摘要 ⇒ 只刷新 `requested_at/expires_at`（不堆叠、不重复告警）；
 * - 同路径 + 不同值 ⇒ 覆盖 `proposed/change/requested_at/expires_at`（仍是一条）。
 * 返回是否新建（供 notice 去重判断）。
 */
export function upsertPendingItem(
  store: ConfigPendingStore,
  item: ConfigPendingItem,
): { store: ConfigPendingStore; added: boolean } {
  const index = store.items.findIndex((existing) => sameSegments(existing.segments, item.segments));
  const items = [...store.items];
  if (index < 0) {
    items.push(item);
    return { store: { ...store, items }, added: true };
  }
  const existing = items[index];
  if (existing === undefined) return { store, added: false };
  const sameValue = existing.proposed.digest === item.proposed.digest;
  items[index] = {
    ...existing,
    change: item.change,
    base: sameValue ? existing.base : item.base,
    proposed: item.proposed,
    requested_at: sameValue ? existing.requested_at : item.requested_at,
    detected_at: existing.detected_at,
    expires_at: item.expires_at,
    actor: item.actor,
    status: 'pending',
  };
  return { store: { ...store, items }, added: !sameValue };
}

/** 过期裁剪：移除过期 pending 项与过期放行权；返回被丢弃的项（供审计）。 */
export function prunePendingStore(
  store: ConfigPendingStore,
  now: number,
): { store: ConfigPendingStore; expired: ConfigPendingItem[]; staleAllows: ConfigPendingAllow[] } {
  const expired: ConfigPendingItem[] = [];
  const items: ConfigPendingItem[] = [];
  for (const item of store.items) {
    if (item.status === 'pending' && item.expires_at <= now) {
      expired.push({ ...item, status: 'expired' });
      continue;
    }
    items.push(item);
  }
  const staleAllows: ConfigPendingAllow[] = [];
  const allows: ConfigPendingAllow[] = [];
  for (const allow of store.allows) {
    if (allow.expires_at <= now) {
      staleAllows.push(allow);
      continue;
    }
    allows.push(allow);
  }
  return { store: { ...store, items, allows }, expired, staleAllows };
}

/** 批准后授予一次性放行权（绑定路径 + 值摘要）。 */
export function addPendingAllow(
  store: ConfigPendingStore,
  input: { segments: readonly string[]; digest: string; now: number; ttlMs?: number },
): ConfigPendingStore {
  const segments = [...input.segments];
  const allow: ConfigPendingAllow = {
    id: stableId([segments.join('.'), input.digest, String(input.now)]),
    path: segments.join('.'),
    segments,
    digest: input.digest,
    granted_at: input.now,
    expires_at: input.now + (input.ttlMs ?? CONFIG_PENDING_ALLOW_TTL_MS),
  };
  const allows = store.allows.filter(
    (existing) => !(sameSegments(existing.segments, segments) && existing.digest === input.digest),
  );
  allows.push(allow);
  return { ...store, allows };
}

/** 消费匹配的放行权（路径 + 值摘要都必须匹配且未过期）。 */
export function consumePendingAllow(
  store: ConfigPendingStore,
  input: { segments: readonly string[]; digest: string; now: number },
): { store: ConfigPendingStore; consumed: boolean } {
  const index = store.allows.findIndex(
    (allow) =>
      allow.expires_at > input.now &&
      allow.digest === input.digest &&
      sameSegments(allow.segments, input.segments),
  );
  if (index < 0) return { store, consumed: false };
  const allows = [...store.allows];
  allows.splice(index, 1);
  return { store: { ...store, allows }, consumed: true };
}

/** 移除一条暂存项（批准/驳回后用）。 */
export function removePendingItem(
  store: ConfigPendingStore,
  id: string,
): { store: ConfigPendingStore; removed?: ConfigPendingItem } {
  const index = store.items.findIndex((item) => item.id === id);
  if (index < 0) return { store };
  const items = [...store.items];
  const [removed] = items.splice(index, 1);
  return { store: { ...store, items }, ...(removed ? { removed } : {}) };
}

/** 按 id 查项。 */
export function findPendingItem(
  store: ConfigPendingStore,
  id: string,
): ConfigPendingItem | undefined {
  return store.items.find((item) => item.id === id);
}

/**
 * 零凭证守卫：库里存在「敏感路径 + 明文值」即视为泄漏。
 * `writePendingStore` 用它 fail-closed 拒写。
 */
export function findCredentialLeak(store: ConfigPendingStore): string | undefined {
  for (const item of store.items) {
    for (const ref of [item.base, item.proposed]) {
      if (ref.value !== undefined && isSensitiveConfigPath(item.segments)) {
        return item.path;
      }
    }
  }
  return undefined;
}

/** 读暂存库（ENOENT ⇒ 空库；解析失败抛错，由调用方决定降级）。 */
export async function readPendingStore(
  file: string,
  options: { configPath: string; now: number },
): Promise<ConfigPendingStore> {
  let content: string;
  try {
    content = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return emptyPendingStore(options.configPath, options.now);
    }
    throw new Error(`config_pending_read_failed: ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`config_pending_parse_failed: ${file}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`config_pending_invalid: ${file}`);
  }
  const store = parsed as Partial<ConfigPendingStore>;
  const items = Array.isArray(store.items) ? store.items : [];
  const allows = Array.isArray(store.allows) ? store.allows : [];
  return {
    version: 1,
    config_path:
      typeof store.config_path === 'string' ? store.config_path : path.resolve(options.configPath),
    updated_at: typeof store.updated_at === 'number' ? store.updated_at : options.now,
    items: items.filter(isPendingItemLike),
    allows: allows.filter(isPendingAllowLike),
  };
}

/** 读库但不抛错（热路径用：库坏了也不该改变热加载行为，只是暂存能力降级）。 */
export async function readPendingStoreSafe(
  file: string,
  options: { configPath: string; now: number },
): Promise<{ store: ConfigPendingStore; degraded: boolean }> {
  try {
    return { store: await readPendingStore(file, options), degraded: false };
  } catch {
    return { store: emptyPendingStore(options.configPath, options.now), degraded: true };
  }
}

function isPendingItemLike(value: unknown): value is ConfigPendingItem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Partial<ConfigPendingItem>;
  return (
    typeof item.id === 'string' &&
    typeof item.path === 'string' &&
    Array.isArray(item.segments) &&
    item.segments.every((segment) => typeof segment === 'string') &&
    (item.change === 'add' || item.change === 'remove' || item.change === 'modify') &&
    typeof item.expires_at === 'number' &&
    typeof item.requested_at === 'number'
  );
}

function isPendingAllowLike(value: unknown): value is ConfigPendingAllow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const allow = value as Partial<ConfigPendingAllow>;
  return (
    typeof allow.id === 'string' &&
    typeof allow.path === 'string' &&
    Array.isArray(allow.segments) &&
    allow.segments.every((segment) => typeof segment === 'string') &&
    typeof allow.digest === 'string' &&
    typeof allow.expires_at === 'number'
  );
}

/** 原子写暂存库（0600；零凭证守卫 fail-closed）。 */
export async function writePendingStore(file: string, store: ConfigPendingStore): Promise<void> {
  const leak = findCredentialLeak(store);
  if (leak !== undefined) {
    throw new Error(`config_pending_credential_leak: ${leak}`);
  }
  const target = path.resolve(file);
  await mkdir(path.dirname(target), { recursive: true });
  const body = `${JSON.stringify({ ...store, updated_at: Date.now() }, null, 2)}\n`;
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, body, { encoding: 'utf-8', mode: 0o600 });
  try {
    await rename(tmp, target);
  } catch {
    try {
      await unlink(tmp);
    } catch {
      // 清理失败忽略
    }
    await writeFile(target, body, { encoding: 'utf-8', mode: 0o600 });
  }
}
