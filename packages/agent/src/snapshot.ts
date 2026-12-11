/**
 * 成员快照：`<dataDir>/agents/<tenant>.json`（0600 原子写）。
 *
 * 快照只含成员状态，不含消息队列（重启后未处理消息丢失）。
 * 文件损坏时先隔离为 `<path>.corrupt-<timestamp>` 再按空列表加载：
 * 不阻塞启动，也不让下一次状态写覆盖唯一恢复副本。
 *
 * @module @vessel-agent/agent
 */

import { access, copyFile, mkdir, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWrite, type Logger, noopLogger } from '@vessel-agent/core';
import {
  type AgentRole,
  type BindingHistoryEntry,
  type BindingPointer,
  MAX_BINDING_HISTORY,
  type MemberMembership,
  type MemberState,
  type MemberVisibility,
  type PersistedAgentRecord,
  type PersistedBindingRecord,
} from './types.js';

/** 快照文件版本；当前写入 5，读取兼容 1 / 2 / 3 / 4 */
export const AGENT_SNAPSHOT_VERSION = 5;

/** 快照文件形状（v5；v1 / v2 的 members 读时按 owner 推断 role） */
export interface AgentSnapshotFile {
  version: number;
  updated_at: number;
  members: PersistedAgentRecord[];
}

/** 旧版本备份后缀（首次写新版前创建，供旧二进制回滚） */
const V1_BACKUP_SUFFIX = '.v1.bak';
const V2_BACKUP_SUFFIX = '.v2.bak';
const V3_BACKUP_SUFFIX = '.v3.bak';
const V4_BACKUP_SUFFIX = '.v4.bak';

/**
 * 快照里合法的 role 字面量。
 *
 * `single` 只用于**读取**存量数据：0.27 及更早写出的 `main` 是 `role:'single'`，
 * 0.28 起该角色不存在，读到即降级为 `member`（见 `parseMember`）。新写入永远是
 * `member` / `temporary` 之一，所以这里不把它加进 `AgentRole`。
 */
const READABLE_ROLES: readonly (AgentRole | 'single')[] = ['single', 'member', 'temporary'];

/** 存量 `single` → `member`：所有 agent 都归某个 Team，不再有独立 agent。 */
const LEGACY_SINGLE_ROLE = 'single';

const MEMBER_STATES: readonly MemberState[] = [
  'created',
  'idle',
  'running',
  'waiting_permission',
  'completed',
  'failed',
  'cancelled',
  'closed',
  'stale',
];

const VISIBILITIES: readonly MemberVisibility[] = ['private', 'team', 'tenant'];

/** 快照路径 */
export function snapshotPath(dataDir: string, tenantId: string): string {
  return join(dataDir, 'agents', `${tenantId}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function optionalString(value: unknown): string | undefined {
  return nonEmptyString(value) ? value : undefined;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** current_body：session_id 非空、epoch 为 >=0 整数、started_at 为有限数字才保留 */
function parseBindingPointer(value: unknown): BindingPointer | undefined {
  if (!isRecord(value)) return undefined;
  if (!nonEmptyString(value.session_id)) return undefined;
  if (typeof value.epoch !== 'number' || !Number.isInteger(value.epoch) || value.epoch < 0) {
    return undefined;
  }
  if (typeof value.started_at !== 'number' || !Number.isFinite(value.started_at)) return undefined;
  return { session_id: value.session_id, epoch: value.epoch, started_at: value.started_at };
}

/**
 * body_history：逐条校验（Binding 指针 + 有限 retired_at），非法条目单独跳过；
 * 最多保留最后 MAX_BINDING_HISTORY 条。无有效条目返回 undefined。
 */
function parseBindingHistory(value: unknown): BindingHistoryEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: BindingHistoryEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const body = parseBindingPointer(item);
    if (body === undefined) continue;
    if (typeof item.retired_at !== 'number' || !Number.isFinite(item.retired_at)) continue;
    entries.push({ ...body, retired_at: item.retired_at });
  }
  if (entries.length === 0) return undefined;
  return entries.slice(-MAX_BINDING_HISTORY);
}

function parsePersistedBinding(value: unknown): PersistedBindingRecord | undefined {
  if (!isRecord(value)) return undefined;
  const bindingId = optionalString(value.body_id) ?? optionalString(value.session_id);
  if (bindingId === undefined) return undefined;
  const epoch =
    typeof value.epoch === 'number' && Number.isInteger(value.epoch) && value.epoch >= 0
      ? value.epoch
      : 0;
  const createdAt =
    typeof value.created_at === 'number' && Number.isFinite(value.created_at)
      ? value.created_at
      : typeof value.last_active_at === 'number' && Number.isFinite(value.last_active_at)
        ? value.last_active_at
        : 0;
  const lastActiveAt =
    typeof value.last_active_at === 'number' && Number.isFinite(value.last_active_at)
      ? value.last_active_at
      : createdAt;
  const record: PersistedBindingRecord = {
    body_id: bindingId,
    epoch,
    created_at: createdAt,
    last_active_at: lastActiveAt,
  };
  if (typeof value.retired_at === 'number' && Number.isFinite(value.retired_at)) {
    record.retired_at = value.retired_at;
  }
  if (value.primary === true) record.primary = true;
  return record;
}

function parsePersistedBodies(value: unknown): PersistedBindingRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const bodies: PersistedBindingRecord[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const body = parsePersistedBinding(item);
    if (body === undefined || seen.has(body.body_id)) continue;
    seen.add(body.body_id);
    bodies.push(body);
  }
  return bodies.length > 0 ? bodies : undefined;
}

/**
 * v1–v3 → v4：`current_body` 变成唯一 live binding + primary；旧 `body_history`
 * 迁入 `bodies[]`（已退役）。v4 只读新字段。`bodies[]` 是唯一真相。
 */
function migrateBodies(
  version: number,
  currentBinding: BindingPointer | undefined,
  bindingHistory: BindingHistoryEntry[] | undefined,
  explicitBodies: PersistedBindingRecord[] | undefined,
  explicitPrimary: string | undefined,
  fallbackSessionId: string,
  lastSeen: number | undefined,
): { bodies: PersistedBindingRecord[]; primary?: string } {
  if (version >= 4 && explicitBodies !== undefined) {
    return {
      bodies: explicitBodies,
      ...(explicitPrimary !== undefined ? { primary: explicitPrimary } : {}),
    };
  }
  const bodies: PersistedBindingRecord[] = [];
  const seen = new Set<string>();
  for (const entry of bindingHistory ?? []) {
    if (seen.has(entry.session_id)) continue;
    seen.add(entry.session_id);
    bodies.push({
      body_id: entry.session_id,
      epoch: entry.epoch,
      created_at: entry.started_at,
      last_active_at: entry.retired_at,
      retired_at: entry.retired_at,
    });
  }
  const live = currentBinding ?? {
    session_id: fallbackSessionId,
    epoch: 0,
    started_at: lastSeen ?? 0,
  };
  if (!seen.has(live.session_id)) {
    bodies.push({
      body_id: live.session_id,
      epoch: live.epoch,
      created_at: live.started_at,
      last_active_at: lastSeen ?? live.started_at,
      primary: true,
    });
  }
  return { bodies, primary: live.session_id };
}

/**
 * 单条成员校验；字段非法返回 undefined（整条丢弃）。
 * v1 / v2 按 owner 推断 role；v3 使用显式 role。membership 缺省按
 * state === 'closed' 推断；presence / rotation 不读。
 */
function parseMember(value: unknown, version: number): PersistedAgentRecord | undefined {
  if (!isRecord(value)) return undefined;
  if (!nonEmptyString(value.id) || !nonEmptyString(value.session_id)) return undefined;
  // 显式 owner 必须是非空字符串；v1 / v2 可缺省（推断为 member）。
  const rawOwner = optionalString(value.owner);
  if (value.owner !== undefined && rawOwner === undefined) return undefined;
  if (!nonEmptyString(value.visibility)) return undefined;
  if (!nonEmptyString(value.state)) return undefined;
  if (!VISIBILITIES.includes(value.visibility as MemberVisibility)) return undefined;
  if (!MEMBER_STATES.includes(value.state as MemberState)) return undefined;

  // v3 才信任显式 role；旧快照一律按 owner 推断。
  const explicitRole =
    version >= 3 && READABLE_ROLES.includes(value.role as AgentRole | 'single')
      ? (value.role as AgentRole | 'single')
      : undefined;
  // 推断阶梯：无 owner → member；owner === id → 存量 single（降级为 member）；
  // 其余 → temporary。**绝不在 parse 阶段 reject**：丢一条记录等于把它全部会话变不可见。
  const inferredRole: AgentRole | 'single' =
    rawOwner === undefined ? 'member' : rawOwner === value.id ? LEGACY_SINGLE_ROLE : 'temporary';
  const declaredRole = explicitRole ?? inferredRole;
  // 0.28 迁移：`single` 降级为 `member`，可见性保持原值（private 仍按 owner 判定，
  // owner 恒为 self 所以升级后成员对自己可见、可寻址）。降级只发生一次，写回即 member。
  const role: AgentRole =
    declaredRole === LEGACY_SINGLE_ROLE ? 'member' : (declaredRole as AgentRole);
  // member 的 owner 恒为 self；temporary 保留雇佣者（v3 必填，缺失视为损坏）。
  if (role === 'temporary' && rawOwner === undefined) return undefined;
  const owner = role === 'temporary' ? (rawOwner as string) : value.id;

  const state = value.state as MemberState;
  const membership: MemberMembership =
    value.membership === 'present' || value.membership === 'left'
      ? value.membership
      : state === 'closed'
        ? 'left'
        : 'present';

  const record: PersistedAgentRecord = {
    id: value.id,
    session_id: value.session_id,
    role,
    owner,
    visibility: value.visibility as MemberVisibility,
    state,
    membership,
  };
  const name = optionalString(value.name);
  if (name !== undefined) record.name = name;
  // 0.19 S3：additive 字段；仍写 version 2（旧二进制忽略未知键）
  const teamId = optionalString(value.team_id);
  if (teamId !== undefined) record.team_id = teamId;
  const parentId = optionalString(value.parent_id);
  if (parentId !== undefined) record.parent_id = parentId;
  // model 仅在显式 pin 时存在（v5 语义）。v1–v4 把「有效 model」烧进记录，无法区分
  // 显式 pin 与旧默认值 → 读侧一次性全清（D2 批准）；写回即 v5，之后不再丢。
  const model = version >= AGENT_SNAPSHOT_VERSION ? optionalString(value.model) : undefined;
  if (model !== undefined) record.model = model;
  // thinkingLevel（q-thinking-agent-level-b2 additive）：新键，旧快照从未写过 ⇒ 无需
  // 版本闸（不存在 model 那种 v1–v4 烧默认值问题）；缺省 = 未设，跟随默认链。
  const thinkingLevel = optionalString(value.thinkingLevel);
  if (thinkingLevel !== undefined) record.thinkingLevel = thinkingLevel;
  const systemPrompt = optionalString(value.system_prompt);
  if (systemPrompt !== undefined) record.system_prompt = systemPrompt;
  // 0.51：成员 cwd 快照（additive；旧快照没有这个键 = 没有成员 cwd）
  // additive（q-active-workspace-binding-cli）：写侧 toPersistedRecord 一直带
  // `active_workspace`，读侧此前丢弃（写读不对称 ⇒ 绑定重启后静默失效）。
  // 用 typeof 判断而不是 optionalString：**空串 '（已解绑）必须保留**，
  // 与「键不存在（从未绑定）」区分开。
  if (typeof value.active_workspace === 'string') {
    record.active_workspace = value.active_workspace;
  }
  const cwd = optionalString(value.cwd);
  if (cwd !== undefined) record.cwd = cwd;
  // 0.53：释放时刻 / 原因（additive；旧快照没有 = 释放时刻未知，历史视图不补默认值）
  const closedAt =
    typeof value.closed_at === 'number' && Number.isFinite(value.closed_at)
      ? value.closed_at
      : undefined;
  if (closedAt !== undefined) record.closed_at = closedAt;
  const closeReason = optionalString(value.close_reason);
  if (closeReason !== undefined) record.close_reason = closeReason;
  // q-agent-self-close-deferred：待真 close 意图（additive；旧快照无此键 = 无意图）。
  if (value.pending_close === true) record.pending_close = true;
  const currentBinding = parseBindingPointer(value.current_body);
  if (currentBinding !== undefined) record.current_body = currentBinding;
  const bindingHistory = parseBindingHistory(value.body_history);
  if (bindingHistory !== undefined) record.body_history = bindingHistory;
  const lastSeen =
    typeof value.last_seen === 'number' && Number.isFinite(value.last_seen)
      ? value.last_seen
      : undefined;
  const explicitBodies = parsePersistedBodies(value.bodies);
  const explicitPrimary = optionalString(value.primary_body_id);
  const migrated = migrateBodies(
    version,
    currentBinding,
    bindingHistory,
    explicitBodies,
    explicitPrimary,
    value.session_id,
    lastSeen,
  );
  record.bodies = migrated.bodies;
  if (migrated.primary !== undefined) record.primary_body_id = migrated.primary;
  // CREATE-0.39：只识别新键；旧 `forked_from` 不读、不迁移、不报错。
  const sourceAgentId = optionalString(value.source_agent_id);
  if (sourceAgentId !== undefined) record.source_agent_id = sourceAgentId;
  const currentTool = optionalString(value.current_tool);
  if (currentTool !== undefined) record.current_tool = currentTool;
  if (lastSeen !== undefined) record.last_seen = lastSeen;
  if (isRecord(value.usage)) record.usage = value.usage;
  return record;
}

/** 快照读写；写失败只记录不抛出 */
/**
 * 快照文本 → 记录解析（**单一解析真源**）。
 *
 * `AgentSnapshotStore.load()` 与只读消费者（如 CLI 的 `active_workspace` 读面）共用本函数：
 * 校验规则、版本兼容、逐条 `parseMember` 语义只在这里存在一份，避免「两份解析两套真相」。
 *
 * **纯函数、零 IO**：不读文件、不隔离损坏文件、不迁移、不备份——需要那些副作用的调用方
 * （`load()`）自己负责，只读消费者因此天然满足「读面绝对只读」。
 */
export type AgentSnapshotParseResult =
  | {
      ok: true;
      version: number;
      members: PersistedAgentRecord[];
      /** 被丢弃的非法条目数 */
      skipped: number;
      /** 旧版本带 model 的条目数（v5 跟随模型语义的迁移计数） */
      modelFollowMigrated: number;
    }
  | {
      ok: false;
      /** unparsable=不是 JSON；unsupported_version=版本不认；invalid=结构不合法 */
      code: 'unparsable' | 'unsupported_version' | 'invalid';
      detail: string;
    };

export function parseAgentSnapshotText(raw: string): AgentSnapshotParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      code: 'unparsable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (
    !isRecord(parsed) ||
    (parsed.version !== 1 &&
      parsed.version !== 2 &&
      parsed.version !== 3 &&
      parsed.version !== 4 &&
      parsed.version !== AGENT_SNAPSHOT_VERSION)
  ) {
    return {
      ok: false,
      code: 'unsupported_version',
      detail: `unsupported snapshot version: ${String(isRecord(parsed) ? parsed.version : 'n/a')}`,
    };
  }

  if (!Array.isArray(parsed.members)) {
    return { ok: false, code: 'invalid', detail: 'members is not an array' };
  }

  const version = parsed.version;
  const members: PersistedAgentRecord[] = [];
  let skipped = 0;
  let modelFollowMigrated = 0;
  for (const entry of parsed.members) {
    const member = parseMember(entry, version);
    if (member === undefined) {
      skipped += 1;
      continue;
    }
    // v5 迁移计数：旧快照里带 model 的条目（parseMember 已按版本丢弃）。
    if (
      version < AGENT_SNAPSHOT_VERSION &&
      isRecord(entry) &&
      optionalString(entry.model) !== undefined
    ) {
      modelFollowMigrated += 1;
    }
    members.push(member);
  }
  return { ok: true, version, members, skipped, modelFollowMigrated };
}

export class AgentSnapshotStore {
  private readonly logger: Logger;
  private readonly throttleMs: number;
  private readonly mode: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: (() => PersistedAgentRecord[]) | undefined;
  /** 写入串行链；值表示该次 write 是否成功 */
  private chain: Promise<boolean> = Promise.resolve(true);
  /** 读到旧版且尚未成功备份时置位；write 前必须补做，否则放弃写入（避免无回滚） */
  private backupPendingFor: 1 | 2 | 3 | 4 | undefined;
  /** 是否已探测过现有文件版本（未 load 直接 write 时也要补备份） */
  private backupChecked = false;
  /** 损坏文件隔离失败时置位：write 直接放弃，避免覆盖唯一恢复副本 */
  private writeBlocked = false;

  constructor(
    private readonly filePath: string,
    options: {
      throttleMs?: number;
      mode?: number;
      logger?: Logger;
      now?: () => number;
    } = {},
  ) {
    this.throttleMs = Math.max(0, options.throttleMs ?? 0);
    this.mode = options.mode ?? 0o600;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
  }

  get path(): string {
    return this.filePath;
  }

  /** 读取；缺失返回空列表；损坏 / 版本不符先隔离再返回空列表；v1–v4 可读并在首次写 v5 前备份 */
  async load(): Promise<PersistedAgentRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        const detail = error instanceof Error ? error.message : String(error);
        this.logger.error('agent.snapshot.load_failed', {
          path: this.filePath,
          error: detail,
        });
        await this.quarantine(detail);
      }
      return [];
    }

    const parsedResult = parseAgentSnapshotText(raw);
    if (!parsedResult.ok) {
      this.logger.error('agent.snapshot.load_failed', {
        path: this.filePath,
        error: parsedResult.detail,
      });
      await this.quarantine(parsedResult.detail);
      return [];
    }
    this.backupChecked = true;
    // 旧二进制无法读 v5；首次写 v5 前先留一份对应版本的备份。
    if (
      parsedResult.version === 1 ||
      parsedResult.version === 2 ||
      parsedResult.version === 3 ||
      parsedResult.version === 4
    ) {
      this.backupPendingFor = parsedResult.version;
      await this.ensureBackup(parsedResult.version);
    }
    if (parsedResult.skipped > 0) {
      this.logger.warn('agent.snapshot.members_skipped', {
        path: this.filePath,
        count: parsedResult.skipped,
      });
    }
    if (parsedResult.modelFollowMigrated > 0) {
      this.logger.warn('agent.snapshot.model_follow_migrated', {
        path: this.filePath,
        count: parsedResult.modelFollowMigrated,
      });
    }
    return parsedResult.members;
  }

  /**
   * 把损坏文件移到 `<path>.corrupt-<timestamp>`；隔离失败时禁止后续写入。
   * 隔离是保留唯一恢复副本的手段，不是修复：不删除、不改写原字节。
   */
  private async quarantine(reason: string): Promise<void> {
    const base = `${this.filePath}.corrupt-${this.now()}`;
    let target = base;
    let suffix = 1;
    while (await fileExists(target)) {
      target = `${base}-${suffix}`;
      suffix += 1;
    }
    try {
      await rename(this.filePath, target);
      this.logger.error('agent.snapshot.corrupt_quarantined', {
        path: this.filePath,
        quarantine_path: target,
        error: reason,
      });
    } catch (error) {
      // 已被其它进程移走：恢复副本仍在，允许后续写入新文件。
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      this.writeBlocked = true;
      this.logger.error('agent.snapshot.corrupt_quarantine_failed', {
        path: this.filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 确保旧版本备份存在。返回 false 表示备份失败；调用方据此决定是否放弃写新版。
   * 备份已存在视为完成（幂等）。
   */
  private async ensureBackup(version: 1 | 2 | 3 | 4): Promise<boolean> {
    if (this.backupPendingFor !== version) return true;
    const suffix =
      version === 1
        ? V1_BACKUP_SUFFIX
        : version === 2
          ? V2_BACKUP_SUFFIX
          : version === 3
            ? V3_BACKUP_SUFFIX
            : V4_BACKUP_SUFFIX;
    const backupPath = `${this.filePath}${suffix}`;
    try {
      if (!(await fileExists(backupPath))) {
        await copyFile(this.filePath, backupPath);
      }
      this.backupPendingFor = undefined;
      return true;
    } catch (error) {
      this.logger.error('agent.snapshot.backup_failed', {
        path: this.filePath,
        backup_path: backupPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * 未调用 load 直接 write 时，探测现有文件版本并补做备份。
   * 损坏 / 不可读的文件已在 load 或 quarantine 中处理，这里不阻塞新文件写入。
   */
  private async ensureSourceBackup(): Promise<boolean> {
    if (this.backupPendingFor !== undefined) return this.ensureBackup(this.backupPendingFor);
    if (this.backupChecked) return true;
    this.backupChecked = true;
    let version: number | undefined;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, 'utf8'));
      if (isRecord(parsed) && typeof parsed.version === 'number') version = parsed.version;
    } catch {
      return true;
    }
    if (version !== 1 && version !== 2 && version !== 3 && version !== 4) return true;
    this.backupPendingFor = version;
    return this.ensureBackup(version);
  }

  /** 原子写；任何失败返回 false，不向上抛 */
  async write(members: PersistedAgentRecord[]): Promise<boolean> {
    // 损坏文件没能隔离：写入会覆盖唯一恢复副本，放弃本次写并记录失败。
    if (this.writeBlocked) {
      this.logger.error('agent.snapshot.write_failed', {
        path: this.filePath,
        error: 'quarantine_failed',
      });
      return false;
    }
    // 读到旧版本但备份失败过：写入会失去回滚点，放弃本次写。
    if (!(await this.ensureSourceBackup())) return false;
    const file: AgentSnapshotFile = {
      version: AGENT_SNAPSHOT_VERSION,
      updated_at: this.now(),
      members,
    };
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await atomicWrite(this.filePath, `${JSON.stringify(file, null, 2)}\n`, {
        mode: this.mode,
      });
      return true;
    } catch (error) {
      this.logger.error('agent.snapshot.write_failed', {
        path: this.filePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** 合并写入；同一窗口内多次调用只落最后一次快照 */
  schedule(getMembers: () => PersistedAgentRecord[]): void {
    this.pending = getMembers;
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.throttleMs);
    this.timer.unref?.();
  }

  /**
   * 立即写入待写快照；写入串行，失败不抛。
   * 无待写时返回 true（不返回上一次写入的结果），有待写时返回本次 write 的结果。
   */
  async flush(): Promise<boolean> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const getMembers = this.pending;
    this.pending = undefined;
    if (getMembers === undefined) {
      await this.chain;
      return true;
    }
    const members = getMembers();
    const write = this.chain.then(() => this.write(members));
    this.chain = write;
    return write;
  }

  /** 取消待写快照（进程退出用；不落盘） */
  dispose(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = undefined;
  }
}
