/**
 * 内存成员注册表。
 *
 * 一个 registry 实例只服务一个 tenant（跨 tenant 不可见 / 不可寻址由构造边界保证）。
 * 一个 Agent 恰好一具 live Binding（`body_id ≡ session_id`），唯一例外是 rotate 窗口：
 * 此时 `retiringBinding` 暂存待退役的旧 Binding。`bindingHistory` 是只追加的退役体记账（≤20 条）。
 *
 * @module @vessel-agent/agent
 */

import type { Usage } from '@vessel-agent/core';
import {
  AgentError,
  type AgentRole,
  type BindingHistoryEntry,
  type BindingPointer,
  type ExecutionUnitStatus,
  type ListFilter,
  MAX_BINDING_HISTORY,
  type MemberExecutionMember,
  type MemberMembership,
  type MemberPresence,
  type MemberRotation,
  type MemberState,
  type MemberStatus,
  type MemberVisibility,
  type PersistedAgentRecord,
  type PersistedBindingRecord,
} from './types.js';

/**
 * 管理面 viewer（human principal：无 agent_id 且非 team-scoped）。
 *
 * C3（q-c3-admin-full-visibility-no-private §7 S1′，推翻 0.28「admin 不旁路
 * private」）：`canView` 恢复 `*` 旁路——human（admin 与非 admin）全可见含
 * private。agent viewer＝agent_id、team-scoped viewer＝undefined ⇒ 仍 fail-closed。
 * `*` 与 wildcard admin principal 同值。
 */
export const ADMIN_VIEWER = '*';

/** 注册表内部 Binding 记录（camelCase；对外经 toMemberStatus 转 snake_case） */
export interface BindingRecord {
  bindingId: string;
  epoch: number;
  createdAt: number;
  lastActiveAt: number;
  retiredAt?: number;
  primary: boolean;
}

/** 注册表内部记录（camelCase；对外经 toMemberStatus 转 snake_case） */
export interface MemberRecord {
  id: string;
  /** 第一具 Binding 的 session（兼容旧数据；当前 Binding 见 binding） */
  sessionId: string;
  /**
   * 当前 Binding（恰一具；0.28 起不再有 N 具）。回收 / close 后**保留记录**并标
   * `retiredAt`——`body_id ≡ session_id` 是续接历史的唯一钥匙，绝不删。
   * 只有 rotate 失败回滚这类中间态才短暂缺省。
   */
  binding?: BindingRecord;
  /**
   * rotate 窗口内待退役的旧 Binding（`rotation === 'rotating'` 期间与新 Binding 共存）。
   * 窗口结束即清空：退役后进 `bindingHistory`。
   */
  retiringBinding?: BindingRecord;
  /** 已退役 Binding 的历史；只追加，最多 MAX_BINDING_HISTORY 条 */
  bindingHistory: BindingHistoryEntry[];
  name?: string;
  /**
   * 创建链（q-member-depth D-1/D-5 统一语义）：创建/来源者的成员 id。
   * temporary = 雇佣者（缺省 owner）；member = spawnedBy 在册成员（自动落盘，
   * 显式 input.parentId 仍拒绝）。与 owner（归属）正交，不参与权限判据。
   * depth 由 memberDepths 从本链派生（根 = 0）；旧快照无值 ⇒ 诚实回落 0。
   */
  parentId?: string;
  /** 成员角色（v3 持久化） */
  role: AgentRole;
  /** 归属 principal；member = self，temporary = 雇佣者 */
  owner: string;
  visibility: MemberVisibility;
  /** 显式 pin；缺省跟随当前 config（只在用户显式指定时落库） */
  model?: string;
  /** 显式 thinking 档位（q-thinking-agent-level-b2；只存显式 concrete 档，auto/缺省不写键） */
  thinkingLevel?: string;
  systemPrompt?: string;
  state: MemberState;
  /** 进程内 presence；不持久化 */
  presence: MemberPresence;
  /** 归属；持久化 */
  membership: MemberMembership;
  /** 所属 Team（0.19 S3）；unbound 时缺省，持久化 */
  teamId?: string;
  /**
   * 0.51：成员 cwd（工具默认工作目录）。只在 create 时**显式选中** Team 的情况下写入，
   * 值 = 该 Team 的 workspace（`packages/agent/src/member-cwd.ts` 说明锚点为何排除）。
   * 缺省 = 没有成员 cwd，工具退回 `agent.cwd` / `process.cwd()`。
   */
  cwd?: string;
  /**
   * 显式工作区绑定（additive；main 裁）：成员工具的**显式**工作目录，优先于 `cwd` 与
   * 一切派生值。create/update **写时校验**（绝对路径／存在且是目录／不落在主 checkout），
   * 运行期**不降级、不回落**（目录消失 ⇒ 工具面 fail-loud）。
   * 缺省 = 未绑定（沿用既有 `cwd` → Team → 全局默认链）。
   */
  activeWorkspace?: string;
  /** Binding 轮换相位；不持久化 */
  rotation: MemberRotation;
  /** 创建来源 agent（持久化；CREATE-0.39 `source_agent_id`） */
  sourceAgentId?: string;
  currentTool?: string;
  lastSeen?: number;
  usage?: Usage;
  /**
   * 0.53：释放时刻 / 原因（持久化；`close` 与空闲回收都写）。
   *
   * 只给历史视图（`listReleasedMembers`）用：已释放成员的记录永不删，但此前没有任何
   * 「什么时候没的 / 为什么没的」的落盘字段，释放后只剩 `state='closed'`。
   */
  closedAt?: number;
  closeReason?: string;
  /**
   * q-agent-self-close-deferred（持久化；`pending_close`）：self-close 在调用者 active
   * run 内受理时记下的「待真 close」意图。受理只置 `entry.closing` + 本标记，不置 retired；
   * 当前轮正常收口后由轮末钩子执行真 closeOne 并清除本标记。restart 跨窗口时启动对账据此
   * 恢复（无活轮即真 close / auto-resume 续轮重新 arm）。缺省 = 无待关意图。
   */
  pendingClose?: true;
}

/** 允许的状态转移；stale 不再写入（仅保留 read-only legacy 键以维持类型完整性） */
const TRANSITIONS: Readonly<Record<MemberState, readonly MemberState[]>> = {
  created: ['idle', 'closed'],
  idle: ['running', 'closed'],
  running: ['waiting_permission', 'completed', 'failed', 'cancelled', 'idle', 'closed'],
  // 0.27：多 body 聚合时「一个 body 退出等待、另一个仍在跑」需要 waiting → running；
  // 无 body 在跑则回 idle。
  waiting_permission: ['running', 'idle', 'failed', 'cancelled', 'closed'],
  completed: ['idle', 'closed'],
  failed: ['idle', 'closed'],
  cancelled: ['idle', 'closed'],
  closed: [],
  // legacy read-only：旧数据里可能仍有 stale 状态；不再有写入者，只允许 close
  stale: ['closed'],
};

/** 状态转移是否合法 */
export function canTransition(from: MemberState, to: MemberState): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * 所有 live Binding（未退役）。
 *
 * 0.28 起正常情况至多一具；rotate 共存窗（primary 切换 → 旧 run handoff settle，
 * q-rotate-settle-defer；窗内 `rotation` 可已归 `stable`）是两具（新 + 待退役），
 * rotate 的回滚 / flush 依赖这一点，所以这里**保持**返回列表的语义不变。
 */
export function liveBindings(record: MemberRecord): BindingRecord[] {
  const live: BindingRecord[] = [];
  if (record.binding !== undefined && record.binding.retiredAt === undefined)
    live.push(record.binding);
  if (record.retiringBinding !== undefined && record.retiringBinding.retiredAt === undefined) {
    live.push(record.retiringBinding);
  }
  return live;
}

/** primary Binding；缺省回落到唯一 live body / 兼容指针 */
export function primaryBinding(record: MemberRecord): BindingRecord | undefined {
  const live = liveBindings(record);
  return live.find((body) => body.primary) ?? live[0] ?? undefined;
}

/** 记录里该 id 的 Binding 槽位（当前或 rotate 窗口内的待退役体；含已退役） */
function findBinding(record: MemberRecord, bindingId: string): BindingRecord | undefined {
  if (record.binding?.bindingId === bindingId) return record.binding;
  if (record.retiringBinding?.bindingId === bindingId) return record.retiringBinding;
  return undefined;
}

/** 参与 session 寻址的 Binding session：primary 优先，否则当前 Binding，最后兼容 sessionId */
export function currentBindingSession(record: MemberRecord): string {
  return primaryBinding(record)?.bindingId ?? record.binding?.bindingId ?? record.sessionId;
}

/** 只读反查：某 session 在该记录里的状态（CREATE-0.39 §8.8） */
export type SessionBindingState = 'primary' | 'retiring' | 'history';

/**
 * 只读反查一个 session 在某 agent 记录里的状态；不新增持久字段。
 *
 * `retiringBinding` 只在进程内事务窗口存在，不作为外部可观察目标；
 * 调用方需要对 `retiring` 与 `history` 分别决定拒绝语义。
 */
export function findSessionState(
  record: MemberRecord,
  sessionId: string,
): SessionBindingState | undefined {
  if (
    record.binding?.bindingId === sessionId &&
    record.binding.retiredAt === undefined &&
    record.binding.primary
  ) {
    return 'primary';
  }
  if (record.retiringBinding?.bindingId === sessionId) return 'retiring';
  if (record.bindingHistory.some((entry) => entry.session_id === sessionId)) return 'history';
  if (record.binding?.bindingId === sessionId) return 'history';
  return undefined;
}

/** 注册表记录 → 对外状态 */
export function toMemberStatus(record: MemberRecord): MemberStatus {
  const primary = primaryBinding(record);
  const bodies: ExecutionUnitStatus[] = liveBindings(record)
    .sort((left, right) => Number(right.primary) - Number(left.primary))
    .map((body) => ({
      session_id: body.bindingId,
      epoch: body.epoch,
      state: 'idle',
      primary: body.primary,
      created_at: body.createdAt,
      last_active_at: body.lastActiveAt,
    }));
  return {
    id: record.id,
    session_id: currentBindingSession(record),
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.parentId !== undefined ? { parent_id: record.parentId } : {}),
    role: record.role,
    owner: record.owner,
    visibility: record.visibility,
    state: record.state,
    presence: record.presence,
    membership: record.membership,
    ...(record.teamId !== undefined ? { team_id: record.teamId } : {}),
    epoch: primary?.epoch ?? record.binding?.epoch ?? 0,
    ...(record.bindingHistory.length > 0 ? { body_history: record.bindingHistory } : {}),
    ...(bodies.length > 0 ? { bodies } : {}),
    ...(record.currentTool !== undefined ? { current_tool: record.currentTool } : {}),
    ...(record.lastSeen !== undefined ? { last_seen: record.lastSeen } : {}),
    ...(record.usage !== undefined ? { usage: record.usage } : {}),
    // 显式 pin 只读外露（model-registry A+B）；缺省跟随默认，不写键。
    ...(record.model !== undefined ? { model: record.model } : {}),
    // 显式 thinking 档位只读外露（q-thinking-agent-level-b2，照 model pin）；缺省不写键。
    ...(record.thinkingLevel !== undefined ? { thinking_level: record.thinkingLevel } : {}),
    // AP-1 R5：成员自身 cwd／显式工作区只读外露（供归属敏感闸判「目录属己」）。
    // 缺 key ＝ 未设置（旧快照兼容）；不得在此做任何派生/回落。
    ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
    ...(record.activeWorkspace !== undefined ? { active_workspace: record.activeWorkspace } : {}),
  };
}

/** 内部 Binding → 持久化形状（snake_case） */
export function toPersistedBinding(body: BindingRecord): PersistedBindingRecord {
  return {
    body_id: body.bindingId,
    epoch: body.epoch,
    created_at: body.createdAt,
    last_active_at: body.lastActiveAt,
    ...(body.retiredAt !== undefined ? { retired_at: body.retiredAt } : {}),
    ...(body.primary ? { primary: true } : {}),
  };
}

/** 注册表记录 → 快照持久化记录（不落 presence / rotation） */
export function toPersistedRecord(record: MemberRecord): PersistedAgentRecord {
  const primary = primaryBinding(record);
  // rotate 窗口内旧 Binding 还挂在 `retiringBinding` 上、尚未进 `bindingHistory`。若此刻落盘，
  // 旧 session id 会整体丢失（`bodies[]` 只写当前 Binding）→ 崩溃后接不回去。
  // 所以窗口内也把待退役体记进 `body_history`（写完即退役，不影响 live 判定）。
  const history =
    record.retiringBinding !== undefined && record.retiringBinding.retiredAt === undefined
      ? [
          ...record.bindingHistory,
          {
            session_id: record.retiringBinding.bindingId,
            epoch: record.retiringBinding.epoch,
            started_at: record.retiringBinding.createdAt,
            retired_at: record.retiringBinding.lastActiveAt,
          },
        ]
      : record.bindingHistory;
  return {
    id: record.id,
    session_id: record.sessionId,
    owner: record.owner,
    role: record.role,
    visibility: record.visibility,
    state: record.state,
    membership: record.membership,
    ...(record.teamId !== undefined ? { team_id: record.teamId } : {}),
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.parentId !== undefined ? { parent_id: record.parentId } : {}),
    // model 仅在显式 pin 时存在；缺省跟随 config，不写键。
    ...(record.model !== undefined ? { model: record.model } : {}),
    // thinkingLevel 仅在显式 concrete 档时存在；auto/缺省不写键（L-004）。
    ...(record.thinkingLevel !== undefined ? { thinkingLevel: record.thinkingLevel } : {}),
    ...(record.systemPrompt !== undefined ? { system_prompt: record.systemPrompt } : {}),
    // 0.51：成员 cwd 快照（additive：旧二进制会忽略未知键，本版读取时缺省即「没有」）
    ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
    // 显式工作区绑定（additive；旧二进制忽略未知键 ⇒ 缺省即「未绑定」）
    ...(record.activeWorkspace !== undefined ? { active_workspace: record.activeWorkspace } : {}),
    ...(primary !== undefined
      ? {
          current_body: {
            session_id: primary.bindingId,
            epoch: primary.epoch,
            started_at: primary.createdAt,
          },
        }
      : {}),
    ...(history.length > 0 ? { body_history: history.slice(-MAX_BINDING_HISTORY) } : {}),
    // 文件格式不变（v4 仍读 `bodies[]`），但 0.28 起恒写 1 项：当前 Binding。
    // rotate 期间待退役的旧 Binding 写在 `body_history`，不占 `bodies[]`。
    ...(record.binding !== undefined ? { bodies: [toPersistedBinding(record.binding)] } : {}),
    ...(primary !== undefined ? { primary_body_id: primary.bindingId } : {}),
    ...(record.sourceAgentId !== undefined ? { source_agent_id: record.sourceAgentId } : {}),
    ...(record.currentTool !== undefined ? { current_tool: record.currentTool } : {}),
    ...(record.lastSeen !== undefined ? { last_seen: record.lastSeen } : {}),
    ...(record.usage !== undefined ? { usage: record.usage } : {}),
    // 0.53：释放时刻 / 原因（additive；旧二进制忽略未知键）。历史视图的排序与展示来源。
    ...(record.closedAt !== undefined ? { closed_at: record.closedAt } : {}),
    ...(record.closeReason !== undefined ? { close_reason: record.closeReason } : {}),
    // q-agent-self-close-deferred：待真 close 意图（additive；旧二进制忽略未知键）。
    ...(record.pendingClose !== undefined ? { pending_close: record.pendingClose } : {}),
  };
}

/** 注册表记录 → 执行内核身份（primary binding；per-body 由 service 覆盖 session_id） */
export function toRuntimeMember(record: MemberRecord): MemberExecutionMember {
  return {
    id: record.id,
    session_id: currentBindingSession(record),
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.parentId !== undefined ? { parent_id: record.parentId } : {}),
    role: record.role,
    ...(record.owner !== undefined ? { owner: record.owner } : {}),
    visibility: record.visibility,
    ...(record.teamId !== undefined ? { team_id: record.teamId } : {}),
    // model 仅在显式 pin 时传；缺省时由执行内核回落宿主缺省（跟随 config）。
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.systemPrompt !== undefined ? { system_prompt: record.systemPrompt } : {}),
    ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
    // 显式工作区绑定随 spawn 透传（spawn 侧不降级、不回落）
    ...(record.activeWorkspace !== undefined ? { active_workspace: record.activeWorkspace } : {}),
  };
}

/**
 * 树深度解析（depth-color D1）：parent 链的**单一事实源**。
 *
 * depth 语义：根（无 parent_id 的成员，即 main）= 0，`depth(m) = depth(parent(m)) + 1`。
 * 环 / 孤儿防御与 TUI `buildAgentTree`「父缺失提升为根」同口径：parent 缺失 ⇒ 该节点
 * 按根计 0；parent 链成环 ⇒ 环上节点按根计 0，环外后代从环入口起累计深度。
 *
 * 纯函数、零副作用：四个暴露点（session.agent / agents.list / teams.get roster /
 * self-card）都经它解析，前端不重算 parent 链（设计稿 §4.1）。
 */
export function memberDepths(
  records: Iterable<Pick<MemberRecord, 'id' | 'parentId'>>,
): Map<string, number> {
  const parentOf = new Map<string, string | undefined>();
  for (const record of records) parentOf.set(record.id, record.parentId);
  const depths = new Map<string, number>();
  // parent 必须是**真实存在的记录**才继续上溯；指向缺失 id ⇒ 当前节点按根计 0
  // （孤儿防御，与 TUI buildAgentTree「父缺失提升为根」同口径）。
  const knownParent = (id: string): string | undefined => {
    const parent = parentOf.get(id);
    return parent !== undefined && parentOf.has(parent) ? parent : undefined;
  };
  for (const id of parentOf.keys()) {
    resolveChainDepth(id, knownParent, depths);
  }
  return depths;
}

/** 单条 parent 链行走（带记忆化）；memberDepths 与 MemberRegistry.depthOf 共用。 */
function resolveChainDepth(
  start: string,
  parentOf: (id: string) => string | undefined,
  depths: Map<string, number>,
): number {
  const path: string[] = [];
  const index = new Map<string, number>();
  let current: string | undefined = start;
  let anchor: number | undefined;
  while (current !== undefined) {
    const cached = depths.get(current);
    if (cached !== undefined) {
      anchor = cached;
      break;
    }
    const cycleAt = index.get(current);
    if (cycleAt !== undefined) {
      // 成环：环上节点按根计 0；环外节点从环入口起累计（cycleAt - i）。
      for (const node of path.slice(cycleAt)) depths.set(node, 0);
      for (let i = cycleAt - 1; i >= 0; i -= 1) {
        const node = path[i];
        if (node !== undefined) depths.set(node, cycleAt - i);
      }
      return depths.get(start) ?? 0;
    }
    index.set(current, path.length);
    path.push(current);
    current = parentOf(current);
  }
  // 链尾：parent 缺失 ⇒ 根 0；命中记忆化 ⇒ anchor + 1。回溯给整条路径落深度。
  let depth = anchor === undefined ? 0 : anchor + 1;
  for (let i = path.length - 1; i >= 0; i -= 1) {
    const node = path[i];
    if (node !== undefined) depths.set(node, depth);
    depth += 1;
  }
  return depths.get(start) ?? 0;
}

/**
 * 改上级防环（q-agents-update-parent-id·main 裁·用户裁）：把 target 的 parent 设为
 * newParent 是否成环。纯函数、零副作用（与 memberDepths 同口径，可单测）。
 * - 自环：newParent === target ⇒ true；
 * - 后代环：newParent 是 target 的后代（target 是 newParent 的祖先）⇒ 从 newParent
 *   沿 parent 链上溯命中 target ⇒ true（赋值后 target→…→newParent→target 成环）。
 * - seen 集防御**存量环**（链上已有环时不死循环；与 resolveChainDepth 环防御同精神）。
 * 注意：这是**写时预防**（拒绝成环赋值），不同于 memberDepths 的读时降级（环上按根 0）。
 * parent 缺失（孤儿）⇒ 链尾停止 ⇒ 不成环（与「父缺失提升为根」同口径）。
 */
export function parentChainHasCycle(
  getParent: (id: string) => string | undefined,
  targetId: string,
  newParentId: string,
): boolean {
  if (newParentId === targetId) return true;
  const seen = new Set<string>();
  let current: string | undefined = newParentId;
  while (current !== undefined && !seen.has(current)) {
    if (current === targetId) return true;
    seen.add(current);
    current = getParent(current);
  }
  return false;
}

/** 成员注册表 */
export class MemberRegistry {
  private readonly byId = new Map<string, MemberRecord>();
  /** live body session → agent id（rotate 窗口内含新旧两具） */
  private readonly bySession = new Map<string, string>();

  constructor(private readonly now: () => number = Date.now) {}

  /** 新增；id / 任一 live body session 重复直接拒绝，不覆盖旧记录 */
  add(record: MemberRecord): void {
    if (this.byId.has(record.id)) {
      throw new AgentError('invalid_input', `duplicate member id: ${record.id}`);
    }
    for (const body of liveBindings(record)) {
      const owner = this.bySession.get(body.bindingId);
      if (owner !== undefined && owner !== record.id) {
        throw new AgentError('invalid_input', `duplicate member id: ${record.id}`);
      }
    }
    this.byId.set(record.id, record);
    for (const body of liveBindings(record)) this.bySession.set(body.bindingId, record.id);
  }

  /** 成员 id、任一 live body session 寻址 */
  resolve(idOrSession: string): MemberRecord | undefined {
    const direct = this.byId.get(idOrSession);
    if (direct) return direct;
    const id = this.bySession.get(idOrSession);
    if (id !== undefined) return this.byId.get(id);
    for (const record of this.byId.values()) {
      if (liveBindings(record).some((body) => body.bindingId === idOrSession)) return record;
    }
    return undefined;
  }

  get(id: string): MemberRecord | undefined {
    return this.byId.get(id);
  }

  /**
   * 成员树深度（parent 链解析，与 `memberDepths` 同一行走核心）。
   * 未知 id 按孤儿防御计 0；每次 O(depth)，不缓存（记录可变，缓存会漂移）。
   */
  depthOf(id: string): number {
    return resolveChainDepth(
      id,
      (next) => {
        const parent = this.byId.get(next)?.parentId;
        return parent !== undefined && this.byId.has(parent) ? parent : undefined;
      },
      new Map(),
    );
  }

  /** 只按 live body session 直查，不走 id 兜底 */
  getBySession(sessionId: string): MemberRecord | undefined {
    const id = this.bySession.get(sessionId);
    if (id !== undefined) return this.byId.get(id);
    for (const record of this.byId.values()) {
      if (liveBindings(record).some((body) => body.bindingId === sessionId)) return record;
    }
    return undefined;
  }

  /**
   * 该 session 是否是**已退役**的 Binding（在 `bindingHistory` 或不 live 的 Binding 里）。
   *
   * 用途是拒绝对历史 session 的重新准入：否则惰性 `createBinding` 会把它复活成第二具
   * live Binding，D2 不变量破且没有任何报错。复活必须走 `reinstate`（原地 unretire）。
   */
  isRetiredSession(sessionId: string): boolean {
    for (const record of this.byId.values()) {
      if (record.bindingHistory.some((entry) => entry.session_id === sessionId)) return true;
      if (record.binding?.bindingId === sessionId && record.binding.retiredAt !== undefined)
        return true;
      if (record.retiringBinding?.bindingId === sessionId) return true;
    }
    return false;
  }

  remove(id: string): void {
    const record = this.byId.get(id);
    if (!record) return;
    this.byId.delete(id);
    for (const body of liveBindings(record)) {
      if (this.bySession.get(body.bindingId) === id) this.bySession.delete(body.bindingId);
    }
    if (this.bySession.get(currentBindingSession(record)) === id) {
      this.bySession.delete(currentBindingSession(record));
    }
  }

  /** 状态转移；非法转移抛 invalid_state_transition，缺失成员抛 unknown_member */
  setState(id: string, state: MemberState, currentTool?: string): MemberRecord {
    const record = this.byId.get(id);
    if (!record) throw new AgentError('unknown_member', `unknown member: ${id}`);
    if (record.state === state) {
      if (state === 'waiting_permission' && currentTool !== undefined) {
        record.currentTool = currentTool;
      }
      return record;
    }
    if (!canTransition(record.state, state)) {
      throw new AgentError(
        'invalid_state_transition',
        `invalid_state_transition: ${id} ${record.state} -> ${state}`,
      );
    }
    record.state = state;
    record.lastSeen = this.now();
    if (state === 'waiting_permission') {
      if (currentTool !== undefined) record.currentTool = currentTool;
    } else {
      record.currentTool = undefined;
    }
    return record;
  }

  /** 只刷新 last_seen（入队等非状态变化） */
  touch(id: string): void {
    const record = this.byId.get(id);
    if (record) record.lastSeen = this.now();
  }

  /** 刷新指定 Binding 的 last_active_at（body 域活动） */
  touchBinding(id: string, bindingId: string, at: number = this.now()): void {
    const record = this.byId.get(id);
    if (!record) return;
    const body = findBinding(record, bindingId);
    if (body === undefined) return;
    body.lastActiveAt = at;
    record.lastSeen = at;
  }

  setUsage(id: string, usage: Usage): void {
    const record = this.byId.get(id);
    if (record) record.usage = usage;
  }

  /** 进程内 presence；缺失成员静默忽略（close 与 dispose 可能竞争） */
  setPresence(id: string, presence: MemberPresence): void {
    const record = this.byId.get(id);
    if (record) record.presence = presence;
  }

  /** 所属 Team；缺失成员静默忽略（与 setPresence 一致） */
  setTeamId(id: string, teamId: string | undefined): void {
    const record = this.byId.get(id);
    if (!record) return;
    if (teamId === undefined) delete record.teamId;
    else record.teamId = teamId;
  }

  /** 归属；缺失成员静默忽略（reinstate 用，绕过 closed: [] 状态机） */
  setMembership(id: string, membership: MemberMembership): void {
    const record = this.byId.get(id);
    if (record) record.membership = membership;
  }

  /**
   * 新增 live Binding 并迁移 session 寻址键。
   *
   * 单 body 模型下只有两种情形能走到这里：(a) 记录当前没有 live Binding（首次 / 回收后
   * 已被 `reinstate` 清槽）；(b) rotate 窗口——旧 Binding 先挪进 `retiringBinding`，新 Binding 占
   * `binding`，窗口结束后旧 Binding 由 `retireBinding` 记入 `bindingHistory`。
   */
  addBinding(id: string, body: BindingRecord): void {
    const record = this.byId.get(id);
    if (!record) throw new AgentError('unknown_member', `unknown member: ${id}`);
    const existing = findBinding(record, body.bindingId);
    if (existing !== undefined && existing.retiredAt === undefined) {
      throw new AgentError('invalid_input', `duplicate body: ${body.bindingId}`);
    }
    const owner = this.bySession.get(body.bindingId);
    if (owner !== undefined && owner !== id) {
      throw new AgentError('invalid_input', `duplicate body: ${body.bindingId}`);
    }
    const replaced = record.binding;
    if (replaced !== undefined) {
      if (replaced.retiredAt === undefined) {
        // rotate：旧 Binding 暂存到 retiringBinding，等窗口结束再退役。
        record.retiringBinding = replaced;
      } else {
        // 已退役的 Binding 让位给新 Binding：先进 history，绝不静默丢弃。
        this.pushBindingHistory(id, {
          session_id: replaced.bindingId,
          epoch: replaced.epoch,
          started_at: replaced.createdAt,
          retired_at: replaced.retiredAt,
        });
      }
    }
    record.binding = body;
    this.bySession.set(body.bindingId, id);
    if (body.primary) this.setPrimaryBinding(id, body.bindingId);
  }

  /**
   * 退役 Binding：标 retiredAt、清 primary、从 session 索引移除、记入 `body_history`。
   *
   * body 记录**保留**（不删）：`body_id ≡ session_id` 是续接历史的唯一钥匙，
   * `reinstate` 靠原地 unretire 复活。
   */
  retireBinding(id: string, bindingId: string, at: number = this.now()): BindingRecord | undefined {
    const record = this.byId.get(id);
    if (!record) return undefined;
    const body = findBinding(record, bindingId);
    if (body === undefined || body.retiredAt !== undefined) return body;
    body.retiredAt = at;
    body.primary = false;
    if (this.bySession.get(bindingId) === id) this.bySession.delete(bindingId);
    if (record.retiringBinding === body) delete record.retiringBinding;
    this.pushBindingHistory(id, {
      session_id: body.bindingId,
      epoch: body.epoch,
      started_at: body.createdAt,
      retired_at: at,
    });
    return body;
  }

  /**
   * 原地复活一个已退役的 Binding（`reinstate` 用）：清 `retiredAt`、重设 primary、
   * 从 `body_history` 移除该 session（否则 DTO 同时显示 live 和已退役）。
   * 返回是否真的发生了复活。
   */
  unretireBinding(id: string, bindingId?: string): boolean {
    const record = this.byId.get(id);
    if (!record) return false;
    const body = bindingId === undefined ? record.binding : findBinding(record, bindingId);
    if (body === undefined || body.retiredAt === undefined) return false;
    delete body.retiredAt;
    record.bindingHistory = record.bindingHistory.filter(
      (entry) => entry.session_id !== body.bindingId,
    );
    this.bySession.set(body.bindingId, id);
    this.setPrimaryBinding(id, body.bindingId);
    return true;
  }

  /** 完全移除一个 Binding（rotate 失败回滚用）；只用于从未提交的中间态 */
  removeBinding(id: string, bindingId: string): void {
    const record = this.byId.get(id);
    if (!record) return;
    if (this.bySession.get(bindingId) === id) this.bySession.delete(bindingId);
    if (record.retiringBinding?.bindingId === bindingId) {
      delete record.retiringBinding;
      return;
    }
    if (record.binding?.bindingId !== bindingId) return;
    const previous = record.retiringBinding;
    if (previous === undefined) {
      delete record.binding;
      return;
    }
    // 回滚：待退役的仍是当前 Binding，primary 由它自己带着。
    delete record.retiringBinding;
    record.binding = previous;
    this.bySession.set(previous.bindingId, id);
  }

  /** 设置 primary（undefined = 清空）；live Binding 的 primary 标记同步 */
  setPrimaryBinding(id: string, bindingId: string | undefined): void {
    const record = this.byId.get(id);
    if (!record) return;
    const target =
      bindingId === undefined
        ? undefined
        : liveBindings(record).find((body) => body.bindingId === bindingId);
    if (bindingId !== undefined && target === undefined) return;
    for (const body of liveBindings(record)) body.primary = body === target;
  }

  /** 兼容旧调用：把指针设为 primary binding（同步 bodies）。 */
  setCurrentBinding(id: string, body: BindingPointer): void {
    this.setPrimaryBinding(id, body.session_id);
  }

  /** 读轮换相位（缺成员 ⇒ `stable`；进程内状态，不持久化）。 */
  getRotation(id: string): MemberRotation {
    const record = this.byId.get(id);
    return record?.rotation === 'rotating' ? 'rotating' : 'stable';
  }

  /** Binding 轮换相位（进程内，不持久化） */
  setRotation(id: string, rotation: MemberRotation): void {
    const record = this.byId.get(id);
    if (record) record.rotation = rotation;
  }

  /** 追加退役 Binding；超过 MAX_BINDING_HISTORY 时丢弃最旧条目 */
  pushBindingHistory(id: string, entry: BindingHistoryEntry): void {
    const record = this.byId.get(id);
    if (!record) return;
    record.bindingHistory.push(entry);
    if (record.bindingHistory.length > MAX_BINDING_HISTORY) {
      record.bindingHistory.splice(0, record.bindingHistory.length - MAX_BINDING_HISTORY);
    }
  }

  /** 整组覆盖 binding history（rotate 失败回滚用） */
  setBindingHistory(id: string, entries: readonly BindingHistoryEntry[]): void {
    const record = this.byId.get(id);
    if (record) record.bindingHistory = [...entries];
  }

  /** 按 name 查找（tenant 内可能重名：旧快照容忍重名，new 强制唯一） */
  findByName(name: string): MemberRecord[] {
    const matches: MemberRecord[] = [];
    for (const record of this.byId.values()) {
      if (record.name === name) matches.push(record);
    }
    return matches;
  }

  /**
   * private 仅 owner（member = self，temporary = 雇佣者）＋ human 管理面 viewer（`*`）；
   * 缺失查看者不可见（fail-closed）；team / tenant 对同 tenant 的任何查看者可见。
   *
   * C3（§7 S1′）：`*` 旁路恢复——human principal（无 agent_id 且非 team-scoped，
   * admin 与非 admin）全可见含 private。agent viewer＝自身 id、team-scoped＝undefined
   * ⇒ 仍 fail-closed（旁路只认 `*`，不认 role）。推翻 0.28「管理面不旁路 private」。
   */
  canView(record: MemberRecord, viewer?: string): boolean {
    if (record.visibility !== 'private') return true;
    if (viewer === undefined) return false;
    if (viewer === ADMIN_VIEWER) return true;
    return viewer === record.owner;
  }

  /** 列表过滤；不触发任何 run / 状态变化 */
  list(filter: ListFilter = {}): MemberRecord[] {
    const states: readonly MemberState[] | undefined =
      filter.state === undefined
        ? undefined
        : typeof filter.state === 'string'
          ? [filter.state]
          : filter.state;
    const records: MemberRecord[] = [];
    for (const record of this.byId.values()) {
      if (!this.canView(record, filter.viewer)) continue;
      if (filter.visibility !== undefined && record.visibility !== filter.visibility) continue;
      if (states !== undefined && !states.includes(record.state)) continue;
      if (filter.parentId !== undefined && record.parentId !== filter.parentId) continue;
      records.push(record);
    }
    return records;
  }

  all(): MemberRecord[] {
    return [...this.byId.values()];
  }

  get size(): number {
    return this.byId.size;
  }
}
