/**
 * 配置变更审计面（config-trust C1）。
 *
 * 落盘：`<dataDir>/audit/config-changes.jsonl`（JSONL，0600，与既有
 * `capability-approval.jsonl` 同构同权限）。
 *
 * **零值落盘**：只记「谁 / 何时 / 哪个键 / 是否生效 / 内容摘要」，绝不记配置值
 * （与 config-backup attribution 的隐私边界同精神）。敏感键连摘要以外的信息都不加。
 *
 * @module @vessel-agent/config
 */

import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { RunEvent } from '@vessel-agent/core';
import { deepEqualValues, redactApprovalValue } from './capability-approval.js';
import type { ConfigChangeKind } from './config-diff.js';
import type { ConfigPendingActor } from './config-pending.js';
import { isSensitiveKey } from './secrets.js';
import type { VesselConfig } from './types.js';

/** 审计事件词（冻结；新增须 additive）。 */
export type ConfigAuditEvent =
  | 'changed'
  | 'staged'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'allow_consumed'
  | 'apply_failed'
  | 'revert_failed';

/** 一条键（只有路径与变更类别，无值）。 */
export interface ConfigAuditKey {
  path: string;
  change: ConfigChangeKind;
}

/** 审计记录（字段全部为原始值/字符串数组，构造上不可能携带配置值）。 */
export interface ConfigChangeAuditRecord {
  ts: number;
  iso: string;
  config_path: string;
  event: ConfigAuditEvent;
  actor: ConfigPendingActor;
  /** 检测时刻（watch 判定读到新内容的时间）。 */
  detected_at?: number;
  /** 文件 mtime（毫秒）。 */
  mtime_ms?: number;
  keys: ConfigAuditKey[];
  /** 本次是否真的应用进了运行面。 */
  applied: boolean;
  /** 生效后配置的内容指纹（`stableValue` 前 12 位；可复核，不可逆）。 */
  fingerprint?: string;
  /** 写前快照 sha8（可 `config restore` 复核）。 */
  backup_sha8?: string;
  /** 人话补充（不得含配置值）。 */
  note?: string;
}

/** 审计文件路径（dataDir 下）。 */
export function configChangeAuditPath(dataDir: string): string {
  return path.join(dataDir, 'audit', 'config-changes.jsonl');
}

/** 审计写入器。 */
export interface ConfigChangeAudit {
  record(
    entry: Omit<ConfigChangeAuditRecord, 'ts' | 'iso'> & { ts?: number; iso?: string },
  ): Promise<void>;
  flush(): Promise<void>;
}

/**
 * 创建写入器（append-only；目录惰性创建；写失败不抛给热加载主链，
 * 由调用方决定是否告警——审计缺失不得打断配置生效）。
 */
export function createConfigChangeAudit(input: {
  file: string;
  now?: () => number;
  onError?: (error: unknown) => void;
}): ConfigChangeAudit {
  const now = input.now ?? (() => Date.now());
  const pending: string[] = [];
  let chain: Promise<void> = Promise.resolve();

  const flush = async (): Promise<void> => {
    while (pending.length > 0) {
      const lines = pending.splice(0, pending.length).join('');
      await appendFile(input.file, lines, { encoding: 'utf-8', mode: 0o600 });
    }
  };

  return {
    async record(entry) {
      const ts = entry.ts ?? now();
      const line = JSON.stringify({
        ...entry,
        ts,
        iso: entry.iso ?? new Date(ts).toISOString(),
      });
      pending.push(`${line}\n`);
      chain = chain
        .then(async () => {
          await mkdir(path.dirname(path.resolve(input.file)), { recursive: true });
          await flush();
        })
        .catch((error: unknown) => {
          pending.splice(0, pending.length);
          input.onError?.(error);
        });
      await chain;
    },
    async flush() {
      await chain;
      await flush();
    },
  };
}

/** 读审计尾部（CLI 用；跳过坏行）。 */
export async function readConfigChangeAudit(
  file: string,
  options: { limit?: number } = {},
): Promise<ConfigChangeAuditRecord[]> {
  const limit = options.limit ?? 20;
  let content: string;
  try {
    content = await readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`config_audit_read_failed: ${file}`);
  }
  const lines = content.split('\n').filter((line) => line.trim() !== '');
  const tail = limit > 0 ? lines.slice(-limit) : lines;
  const out: ConfigChangeAuditRecord[] = [];
  for (const line of tail) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        out.push(parsed as ConfigChangeAuditRecord);
      }
    } catch {
      // 坏行跳过：审计是旁路，不因一行坏数据阻塞读取
    }
  }
  return out;
}

// ── R-34 决策链（q-r34-missing-faces·挂 config-audit 单源） ──────────────
//
// 三元组（actor/keys/applied）单源 = 本模块 ConfigChangeAuditRecord＋
// ConfigPendingActor（config-pending）。本段只做三件事（零第二套三元组）：
//  1. before/after → changed[]（脱敏＋体积上限；R7-high 标记复用分类器结论）；
//  2. high 危险变更＋actor → 应用/拒绝判定（fail-closed 面的唯一判决点）；
//  3. config.loaded 事件载荷（复用 ConfigPendingActor＋outcome 映射 event/applied）。
// 分类（config-danger）/归属（config-backup ConfigBackupAttribution）/diff・指纹
// （gateway-reload-wiring changedConfigKeys/stableValue）全部复用既有单源。
// 生效位回读（verifyConfigApplied）与内容指纹（configContentFingerprint）需 app 层
// 单源（stableValue/changedConfigKeys/插件名单）⇒ 在 src/config/config-change-verify.ts
// （类型仍引本模块，非第二套三元组）。旧独立变更记录模块不建（PM 红线：单源）。

/** 受控 reason 词表（禁自由文本；回执侧与 R-35 同词）。 */
export type ConfigChangeReason =
  | 'actor_unknown_r7high'
  | 'two_step_not_confirmed'
  | 'registry_face_only'
  | 'apply_verify_failed';

/** 词表单一导出（测试/文档可机检，禁散落字符串副本）。 */
export const CONFIG_CHANGE_REASONS: readonly ConfigChangeReason[] = [
  'actor_unknown_r7high',
  'two_step_not_confirmed',
  'registry_face_only',
  'apply_verify_failed',
];

/** 结果三态（`config.loaded.payload.outcome`）：装载尝试的完整记录。 */
export type ConfigChangeOutcome = 'applied' | 'rejected' | 'not_applied';

/** changed[] 条目（事件载荷；键路径＋脱敏前后值＋R7 面标记）。 */
export interface ConfigChangeEntry {
  /** 点分键路径；插件数组用 `plugins[<name>]`（与分类器 keyPath 同形）。 */
  keyPath: string;
  /** 变更前值（已按 isSensitiveKey 脱敏；键不存在时缺省）。 */
  before?: unknown;
  /** 变更后值（同上）。 */
  after?: unknown;
  /** R7 面标记：命中本批 high 危险变更 = high；其余 normal。 */
  r7?: 'high' | 'normal';
}

/** changed[] 条目上限（ADR 诚实界⑤；超出置 truncated:true）。 */
export const CONFIG_CHANGED_MAX = 20;
/** 单条 before/after 序列化上限（字符）：超出只留 sha256＋长度，不回显巨型块。 */
export const CONFIG_CHANGE_VALUE_MAX_CHARS = 512;

/** 分类器结论的最小结构形状（DangerousChange 可赋值；本模块不引 app 层类型）。 */
export interface ConfigDangerLike {
  severity: string;
  keyPath: string;
  rule?: string;
  detail?: string;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 键路径归一（snake_case ↔ camelCase 拼写差异；插件名等原样）。 */
export function normalizeConfigKeyPathForCompare(path: string): string {
  return path.replace(/[A-Za-z0-9_-]+/g, (segment) =>
    segment.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase()),
  );
}

/** 路径中任一段是敏感键（isSensitiveKey 单源）⇒ 值必须脱敏。 */
function pathIsSensitive(keyPath: string): boolean {
  return keyPath
    .split(/[.[\]]+/)
    .filter((segment) => segment !== '')
    .some((segment) => isSensitiveKey(segment));
}

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

/** 深脱敏：敏感路径下的字符串 → [REDACTED]+长度+sha256（isSensitiveKey 口径）。 */
function redactDeep(value: unknown, keyPath: string): unknown {
  if (pathIsSensitive(keyPath)) return redactApprovalValue(keyPath, value);
  if (Array.isArray(value)) {
    return value.map((item, index) => redactDeep(item, `${keyPath}[${index}]`));
  }
  if (isRecordValue(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const childPath = keyPath === '' ? key : `${keyPath}.${key}`;
      out[key] = redactDeep(child, childPath);
    }
    return out;
  }
  return value;
}

/** 脱敏＋体积上限（巨型块只留指纹，绝不整块回显进事件流）。 */
function entryValue(value: unknown, keyPath: string): unknown {
  if (value === undefined) return undefined;
  const redacted = redactDeep(value, keyPath);
  let serialized: string;
  try {
    serialized = JSON.stringify(redacted) ?? 'undefined';
  } catch {
    // 循环引用等不可序列化值（typed config 理论上不会有）：只留类型标记。
    return { value_unserializable: true };
  }
  if (serialized.length <= CONFIG_CHANGE_VALUE_MAX_CHARS) return redacted;
  return {
    value_truncated: true,
    sha256: sha256Of(serialized),
    chars: serialized.length,
  };
}

/** 数组是否「按 name 索引的条目表」（plugins[]）：是则按 name 逐条下钻。 */
function isNamedEntryArray(value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => isRecordValue(item) && typeof item.name === 'string')
  );
}

function namedEntryOf(
  entries: readonly Record<string, unknown>[] | undefined,
  name: string,
): Record<string, unknown> | undefined {
  return entries?.find((entry) => entry.name === name);
}

interface WalkSink {
  entries: ConfigChangeEntry[];
  truncated: boolean;
  limit: number;
}

function walkConfigDiff(
  before: unknown,
  after: unknown,
  keyPath: string,
  sink: WalkSink,
  depth: number,
): void {
  if (sink.truncated) return;
  if (deepEqualValues(before, after)) return;
  if (depth >= 8) {
    pushEntry(sink, { keyPath, before, after });
    return;
  }
  // plugins[] 这类按 name 索引的条目表：逐条下钻，键路径与分类器同形
  // （`plugins[<name>].enabled`），事件读者能直接对到 R7 结论。
  if (isNamedEntryArray(before) || isNamedEntryArray(after)) {
    const beforeEntries = isNamedEntryArray(before) ? before : undefined;
    const afterEntries = isNamedEntryArray(after) ? after : undefined;
    const names = new Set<string>();
    for (const entry of beforeEntries ?? []) names.add(entry.name as string);
    for (const entry of afterEntries ?? []) names.add(entry.name as string);
    for (const name of names) {
      walkConfigDiff(
        namedEntryOf(beforeEntries, name),
        namedEntryOf(afterEntries, name),
        `${keyPath}[${name}]`,
        sink,
        depth + 1,
      );
    }
    return;
  }
  if (isRecordValue(before) && isRecordValue(after)) {
    const keys = new Set<string>([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      walkConfigDiff(
        before[key],
        after[key],
        keyPath === '' ? key : `${keyPath}.${key}`,
        sink,
        depth + 1,
      );
    }
    return;
  }
  // 数组/原始值整体当一个叶子（configValueDiff 同口径）：新增块（before 缺省）也在此。
  pushEntry(sink, { keyPath, before, after });
}

function pushEntry(
  sink: WalkSink,
  raw: { keyPath: string; before: unknown; after: unknown },
): void {
  if (sink.entries.length >= sink.limit) {
    sink.truncated = true;
    return;
  }
  const before = entryValue(raw.before, raw.keyPath);
  const after = entryValue(raw.after, raw.keyPath);
  sink.entries.push({
    keyPath: raw.keyPath,
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
  });
}

/** 条目与一条危险变更是否指向同一面（拼写归一＋前缀双向包含）。 */
function entryRelatesToDanger(keyPath: string, dangerPath: string): boolean {
  const entry = normalizeConfigKeyPathForCompare(keyPath);
  const danger = normalizeConfigKeyPathForCompare(dangerPath);
  if (entry === danger) return true;
  return (
    danger.startsWith(`${entry}.`) ||
    danger.startsWith(`${entry}[`) ||
    entry.startsWith(`${danger}.`) ||
    entry.startsWith(`${danger}[`)
  );
}

/**
 * before/after → `changed[]`（脱敏＋上限＋R7 标记）。
 *
 * 空 diff（无键变化）⇒ `[]`（启动装配趟同口径）；超过 `CONFIG_CHANGED_MAX` ⇒
 * 截断并置 `truncated:true`（ADR 体积上限裁点）。
 */
export function buildConfigChangeEntries(
  before: VesselConfig,
  after: VesselConfig,
  dangers: readonly ConfigDangerLike[] = [],
  limit: number = CONFIG_CHANGED_MAX,
): { changed: ConfigChangeEntry[]; truncated: boolean } {
  const sink: WalkSink = { entries: [], truncated: false, limit };
  walkConfigDiff(before, after, '', sink, 0);
  const high = dangers.filter((danger) => danger.severity === 'high');
  const changed = sink.entries.map((entry) => ({
    ...entry,
    r7:
      high.length > 0 && high.some((danger) => entryRelatesToDanger(entry.keyPath, danger.keyPath))
        ? ('high' as const)
        : ('normal' as const),
  }));
  return { changed, truncated: sink.truncated };
}

// ── 应用／拒绝判定（R7-high fail-closed 面） ────────────

export interface ConfigChangeDecision {
  outcome: 'applied' | 'rejected';
  reason?: ConfigChangeReason;
}

/**
 * R7-high 应用门（ADR D1/D2 的唯一判决点；actor 单源 ConfigPendingActor）。
 *
 * - 本批 high 危险变更 = 0 ⇒ applied（普通变更不受影响）；
 * - 有 high 且 actor **非确证**（external-manual / agent-tool heuristic /
 *   confidence 非 authoritative）⇒ rejected＋`actor_unknown_r7high`：**不热应用、
 *   生效面保旧值**（写盘已发生，拒的是热应用——restart 从磁盘装载不经本闸，自救径保）；
 * - 有 high 且 actor 确证（writer 单缝记到的 rpc/cli/init/migration/plugin/staging；
 *   启动趟 process-start）⇒ applied。
 *
 * 身份字段缺失不单独拒绝：writer kind 级确证是现役口径（plugin-config.ts 注释
 * 「RPC 面缺省 = writer kind 级确证」），缺身份以 confidence 分级表达。
 *
 * 二步确认（preview→confirm）未在此上线：architect 裁「行为变更须用户侧确认」，
 * 用户未确认 ⇒ 退化径（fail-closed＋safety notice，丢二步保拒绝核心）。
 */
export function decideConfigChange(input: {
  actor: ConfigPendingActor;
  dangers: readonly ConfigDangerLike[];
}): ConfigChangeDecision {
  const high = input.dangers.filter((danger) => danger.severity === 'high');
  if (high.length === 0) return { outcome: 'applied' };
  const { actor } = input;
  const confirmed =
    actor.confidence === 'authoritative' &&
    actor.kind !== 'external-manual' &&
    actor.kind !== 'agent-tool';
  return confirmed
    ? { outcome: 'applied' }
    : { outcome: 'rejected', reason: 'actor_unknown_r7high' };
}

/** 本批 high 危险变更（notice 措辞＋回执证据共用，零词表副本）。 */
export function highDangerChanges<T extends ConfigDangerLike>(dangers: readonly T[]): T[] {
  return dangers.filter((danger) => danger.severity === 'high');
}

// ── 事件发布（唯一出口；形状 additive） ────────────────

/** `config.loaded` 的 R-34 载荷（sources/keys 保留既有字段；actor 单源 ConfigPendingActor）。 */
export interface ConfigLoadedPayload {
  sources: string[];
  keys: string[];
  actor: ConfigPendingActor;
  changed: ConfigChangeEntry[];
  applied: boolean;
  outcome: ConfigChangeOutcome;
  reason?: ConfigChangeReason;
  truncated?: boolean;
  /**
   * 内容指纹（sha256(stableValue(config))，O6 同口径的哈希形式）：preview 通告与
   * 后续确认趟共用同一值 ⇒ 事后可机检「preview → confirm」配对（不新造 token 存储，
   * 指纹即绑定物；TTL = 内容生命周期，同内容重复写文不换指纹）。
   */
  fingerprint?: string;
}

/**
 * preview（安全通告）details 单源：high 危险变更逐条＋指纹＋确认口径。
 *
 * 二步确认 = preview → 用户显式确认：preview 展示 changed[] 脱敏 diff＋指纹；
 * 确认 = 经已归因的写径（CLI / 已批准的 RPC 写，带 S1 写时事实）重放同一内容
 * （或重启；restart 走磁盘装载不过本闸）。confirm 未通过/超时/被否 ⇒ 仍
 * rejected＋applied:false＋本安全通告（二步是多给一条显式批准径，不是放松拒绝核心）。
 */
export function previewDetails(
  dangers: readonly ConfigDangerLike[],
  fingerprint: string | undefined,
): string[] {
  const high = highDangerChanges(dangers);
  return [
    ...high
      .slice(0, 8)
      .map(
        (danger) =>
          `[${danger.rule ?? 'R?'} ${danger.severity}] ${danger.keyPath}${danger.detail !== undefined ? `: ${danger.detail}` : ''}`,
      ),
    ...(fingerprint !== undefined ? [`fingerprint: ${fingerprint}`] : []),
    'not applied: high-risk change from an unattributed writer',
    'confirm: run `vessel node reload` (explicit operator reload) or restart; ' +
      'an approved in-node write (vessel tool config.set) also applies on the next watch pass',
  ];
}

/** 事件出口最小形状（EventStream.publish 的子集，便于纯测试注入 fake）。 */
export interface ConfigEventSink {
  publish(event: RunEvent): void;
}

/**
 * 发一条 `config.loaded`（热应用趟 / 启动装配趟共用）。投递失败不阻断管线
 * （与装配层既有口径一致：事件投递失败不阻断启动/热应用）。
 */
export function publishConfigLoaded(
  sink: ConfigEventSink | undefined,
  payload: ConfigLoadedPayload,
  now: number = Date.now(),
): boolean {
  if (sink === undefined) return false;
  try {
    sink.publish({
      type: 'config.loaded',
      run_id: 'config',
      data: { ...payload },
      ts: now,
    });
    return true;
  } catch {
    return false;
  }
}
