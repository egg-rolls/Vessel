/**
 * @vessel-agent/doc-subscription - per-session 订阅状态
 * @module @vessel-agent/doc-subscription/store
 *
 * 状态只落在 `stateDir` 下：`<stateDir>/sessions/<encodeURIComponent(session_id)>.json`。
 * 损坏的状态文件按空状态处理（不崩溃、不删除）；写入走同目录临时文件 + rename，
 * 目录 0700、文件 0600（Windows 上 mode 语义有限，但保持同一调用形状）。
 *
 * 两个游标：
 * - `notified_rev`：短通知已返回给模型的最新 rev；推进后同一 rev 不再通知。
 * - `seen_rev`：`inspect` 成功返回正文后的最新 rev；失败 / 超限不推进。
 *
 * line-level 阅读订阅（蜂群协作增强）additive：
 * - `origin`：创建/升级来源（升级梯 manual > edit > read）；旧条目缺省 'manual'（永不自过期）。
 * - `reads`：read 引用记录，`reads.length` 即引用计数；清除按规范化请求值 (offset, limit)
 *   匹配删一条（相同请求的多次 read 记录可互换，删任一条语义等价）。
 * - `cleared_consumed`：单调增长的已消费清除 id ledger（段重置/pop 后同 id 再现不重复释放）。
 * 过期只由清除驱动：origin='read' 且 reads 归零才过期；压缩/pop 导致输出离开窗口不触发过期。
 *
 * 来源标记（P1 origin 存储层，additive，设计 §2）：
 * - `last_writer`（ChangeOrigin）：最近一次可归因写入；旧状态文件无此字段 ⇒ undefined，
 *   行为退回现状基线（零回归）。`origin`（订阅来源/过期策略）语义不动。
 * - `mutate(sessionId, fn)`：原子读改写，与 save 共用同一条 per-session 串行链，
 *   并发批不丢更新。
 */

import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { agentSubscriptionKey, isValidAgentTarget } from './agent.js';
import { isValidScriptName } from './config.js';
import { healthSubscriptionKey, isValidHealthTarget } from './health.js';
import {
  busSubscriptionKey,
  directorySubscriptionKey,
  implicitSubscriptionKey,
  isValidBusScope,
  isValidDirectoryTarget,
  isValidImplicitTarget,
  isValidTeamLogTarget,
  teamLogSubscriptionKey,
} from './implicit.js';
import { scriptSubscriptionKey } from './script.js';

/**
 * 一条 read 引用（line-level 订阅）。不存 tool_call_id（AfterTool 拿不到）：
 * 每次 read 订阅追加一条，清除释放按规范化请求值匹配删一条。
 */
export interface ReadRef {
  /** 规范化请求值：offset ?? 1（1-based；非法值的 read 整个不订阅） */
  offset: number;
  /** 规范化请求值：limit ?? DEFAULT_READ_LIMIT */
  limit: number;
  /** 订阅时 clamp 后的 1-based 闭区间起始行（请求范围 ∩ 文件实际行数） */
  start?: number;
  /** 订阅时 clamp 后的 1-based 闭区间结束行 */
  end?: number;
  /** 订阅时该范围内容（仅字节数 ≤ maxFullBytes 才存；缺省 ⇒ 观察时整文件兜底） */
  text?: string;
}

/**
 * 一次可归因写入的来源标记（设计 §2.1，P1 origin 存储层，additive）。
 *
 * 抑制主键 = `member_id`（跨 body 稳定）；缺省回退 `session_id` 判等。
 * `session_id` 只作诊断字段。bash/构建/git 等旁路写不可归因，不产生此标记。
 */
export interface ChangeOrigin {
  /** 写入时的 session（诊断用） */
  session_id: string;
  /** 写入者的成员 id（跨 body 稳定，抑制主键）；缺省 ⇒ 回退 session_id 判等 */
  member_id?: string;
  /** 产生该写入的工具 */
  tool: 'edit' | 'write' | 'read';
  /** 写入时间（Unix ms） */
  ts: number;
  /** 该次写入后的内容哈希（与 SubscriptionEntry.rev 同口径） */
  rev: string;
}

/**
 * 成员指针（设计 §2.6，rotate 订阅迁移）：`<stateDir>/members/<member_id>.json`，
 * 指向该成员当前订阅状态文件。store.mutate/save 落盘时同步更新（agent_id 可得时）；
 * 新 body 首访据此惰性收养旧 session 状态。订阅是成员级事实，body/session 只是当前化身。
 */
export interface MemberPointer {
  /** 该成员当前订阅状态所在的 session_id */
  session_id: string;
  /** 指针更新时间（Unix ms） */
  ts: number;
}

/**
 * script 条目的执行事实块（q-subscription-script，additive，设计 §2.2）。
 * 只持久化执行事实；schedule / output / 命令本体每次 kickoff 从 live 配置重读
 * （「订阅是用户事实、命令是配置信任」的分层，不落快照防陈旧）。
 * pending（已完成未投递结果）P0 仅内存（ScriptRunner 队列），持久化留 P1。
 */
export interface ScriptEntryState {
  /** 订阅名（allowlist 键） */
  name: string;
  /** 最近一次发起时间（Unix ms；0 = 从未发起） */
  last_started_at: number;
  /** 最近一次退出码；null = spawn 失败 / 超时 kill / 信号终止 */
  last_exit: number | null;
  /** 最近一次执行时长（ms） */
  last_duration_ms: number;
  /** 最近一次失败原因（诊断用；正常退出缺省） */
  last_error?: string;
}

/**
 * 好友边（q-sub-unify-p1，设计 §6.4）：成员级事实，记在 agent 订阅条目上。
 * 同 team create/hire 自动互记（origin:'auto'）；手动标记 origin:'manual'。
 */
export interface FriendEdge {
  /** 建立时间（Unix ms） */
  since: number;
  /** 来源：auto = create/hire 自动；manual = 手动 */
  origin: 'auto' | 'manual';
  /** 好友昵称（可选，展示用） */
  nick?: string;
}

/** 一个订阅条目 */
export interface SubscriptionEntry {
  /**
   * 'script' 条目的**内联脚本选项**（additive·用户裁 2026-12-09 去白名单）：
   * 未在 config.scripts 声明时用于执行（缺省 `['bun','run', path]`、cwd=`~/.vessel`）。
   */
  script_options?: {
    command?: string[];
    cwd?: string;
    timeoutMs?: number;
  };

  /** `sha256(canonicalPath).slice(0, 12)` */
  id: string;
  /** 规范化绝对路径（source='health' 时 = 订阅目标：node_id 或联邦地址） */
  path: string;
  /** 用户原始输入（相对路径 / `~` 形式，仅用于展示） */
  input: string;
  /**
   * 订阅源类型（q-health-subscription / q-subscription-script，additive）：
   * 缺省 'file'（旧状态零回归）。
   * 'health' 条目：状态键 = `health:<target>`（healthSubscriptionKey），rev = 健康签名
   * （healthSignature：`down` / `up:<version>:<started_at>:<node_id>`），
   * size / reads / snapshot / last_writer 不用；观察读宿主落的快照文件（health.ts）。
   * 'script' 条目：状态键 = `script:<name>`（scriptSubscriptionKey），path = 订阅名，
   * rev = 最近一次成功 stdout 的 sha256（空输出记 'empty' 哨兵）；snapshot = 最近一次
   * 成功 stdout 全文（≤ maxFullBytes 才存；diff 基准 + inspect 正文）；reads /
   * last_writer 不用；执行事实记 script 块（ScriptEntryState）。
   * 'agent' 条目（q-sub-unify-p1，additive）：状态键 = `agent:<target>`
   * （agentSubscriptionKey），path = 订阅目标（agent_id 或联邦地址），rev = 活动签名
   * （state:presence:last_run_ts:role）；size / reads / snapshot / last_writer 不用；
   * 观察读宿主 agent-activity-watch 落的活动快照（agent.ts）。
   * 'inbox' / 'bash-job' / 'bus' / 'team-log' 条目（q-sub-unify-p2，additive）：
   * 隐式源键空间见 implicit.ts（`inbox:*` / `bash-job:*` / `bus:<scope>` /
   * `teamlog:<team_id>`）。inbox/bash-job/bus 条目只在退订时落盘（muted=true，
   * lazy default-on D3）；team-log 是显式活动订阅（rev = offset 游标签名）。
   * 'directory' 条目（F3 D1，additive）：状态键 = `directory:*`（directorySubscriptionKey，
   * 单目标），path = '*'，rev = 成员集指纹（membershipSignature：排序限定 id 集 sha256）；
   * members = 上次观察的限定 id 集（node:/agent:/peer: 前缀，diff 基准）；
   * size / reads / snapshot / last_writer 不用；观察读宿主 directory-bridge 快照（directory.ts）。
   */
  source?:
    | 'file'
    | 'health'
    | 'script'
    | 'agent'
    | 'inbox'
    | 'bash-job'
    | 'bus'
    | 'team-log'
    | 'directory';
  /** 最近一次观察到的状态：sha256 hex / `deleted` / `too_large:<size>:<mtime>` / `binary:<hash>` */
  rev: string;
  /** 最近一次短通知里的 rev；`''` = 尚未通知 */
  notified_rev: string;
  /** 最近一次 inspect 成功返回的 rev；`''` = 模型尚未看过正文 */
  seen_rev: string;
  /** 最近一次观察到的字节数 */
  size: number;
  /** 最近一次观察到的 mtime（毫秒） */
  mtime_ms: number;
  /** 最近一次通知时间（Unix ms；0 = 从未） */
  notified_at: number;
  /** 最近一次 inspect 成功时间（Unix ms；0 = 从未） */
  seen_at: number;
  /** 上一版 `seen_rev` 对应的全文（仅文本且 <= maxFullBytes 时保留） */
  snapshot?: string;
  /**
   * 创建/升级来源；旧条目缺省 'manual'（安全：永不自过期）。升级梯 manual > edit > read。
   * 'implicit'（q-sub-unify-p1，additive）：系统自动建立（好友边），永不自过期。
   */
  origin: 'manual' | 'read' | 'edit' | 'implicit';
  /** read 引用记录（缺省 []）；origin='read' 且归零时条目过期 */
  reads: ReadRef[];
  /**
   * 静默标记（q-sub-unify-p1，additive）：true = 观察但不通知；
   * 缺省/false 不落字段（旧状态序列化字节不变）。
   */
  muted?: boolean;
  /**
   * 一次性订阅（feat/subscribe-once，additive）：true = 首次变化通知成功投递后，
   * 自动经既有 remove 路径（removeSubscriptionEntry 单源）移除本条目。
   * 缺省/false 不落字段（旧状态序列化字节不变，muted 先例）；不迁移不回填。
   * 只经显式 add 创建（origin manual/implicit ⇒ tierOf 天然 persistent ⇒ 收养携带跨 rotate，
   * 未触发不丢）；隐式固定推送源（inbox/bash-job/bus）add 时显式拒绝 once。
   * 无变化保持订阅直至首次变化（不设 TTL）；muted/自改抑制/空抑制等不出卡路径不触发。
   */
  once?: boolean;
  /**
   * once 触发标记（feat/subscribe-once，additive）：true = 变化通知素材已产出并随本 run
   * save 落盘，待自动移除。移除失败时下个 run 凭此标记幂等补移除（不重发变化通知）。
   * 仅 true 落字段；显式 re-add 清除（新意图重置契约）。**不可用 rev===notified_rev 派生**：
   * 基线抑制（auto-sub/read 订阅）/自改抑制/inspect 推进游标均不出卡，派生会误判已触发。
   */
  once_fired?: boolean;
  /** 好友边标记（q-sub-unify-p1，additive）：仅 agent 源条目用；非法整块丢弃 */
  friend?: FriendEdge;
  /**
   * 最近一次可归因写入（设计 §2.1）。旧状态文件无此字段 ⇒ undefined，
   * 行为退回现状基线抑制（零回归）。与 `origin`（订阅来源/过期策略）语义无关。
   */
  last_writer?: ChangeOrigin;
  /** script 源执行事实（q-subscription-script）；其它源不用 */
  script?: ScriptEntryState;
  /**
   * directory 源成员集基准（F3 D1，additive）：上次观察的限定 id 集
   * （`node:<node_id>` / `agent:<agent_id>` / `peer:<node_id>:<team_id>`，排序去重）。
   * signature 游标不可重建前集 ⇒ diff（added/removed）以本字段为基准；
   * 缺省 ⇒ 首观设基线零通知。其它源不用；防御解析有界（≤ MAX_DIRECTORY_MEMBERS）。
   */
  members?: string[];
}

/**
 * tier 派生单源（q-subscription-lifecycle B1 立 / B2 迁居 store——entry 类型拥有者，
 * 收养过滤与 list/RPC/面板投影共用，零新存储字段，宪法 15.5）：
 * auto 层 = read/edit（系统挂的工作集）；持久层 = manual/implicit（用户显式 / 成员级事实）。
 * tool.ts re-export 保 B1 既有 import 面不变。
 */
export function tierOf(entry: SubscriptionEntry): 'auto' | 'persistent' {
  return entry.origin === 'read' || entry.origin === 'edit' ? 'auto' : 'persistent';
}

/** 一个 session 的订阅状态 */
export interface SessionSubscriptionState {
  v: 1;
  session_id: string;
  /** key = canonicalPath（file 源）/ `health:<target>` / `script:<name>` / `agent:<target>` */
  subscriptions: Record<string, SubscriptionEntry>;
  /** 单调增长的已消费清除 id ledger（缺省 []）；边缘触发释放，同 id 再现不重复释放 */
  cleared_consumed: string[];
}

/** 空状态 */
export function emptyState(sessionId: string): SessionSubscriptionState {
  return { v: 1, session_id: sessionId, subscriptions: {}, cleared_consumed: [] };
}

/** 订阅 id：canonicalPath 的 sha256 前 12 个 hex 字符 */
export function subscriptionId(canonicalPath: string): string {
  return createHash('sha256').update(canonicalPath).digest('hex').slice(0, 12);
}

/** 类型守卫：值是否为对象记录 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 从记录读取有限数字（缺失 / 非法回落 fallback） */
function readNumber(record: Record<string, unknown>, key: string, fallback: number): number {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 从记录读取字符串（缺失 / 非法回落 fallback） */
function readString(record: Record<string, unknown>, key: string, fallback: string): string {
  const value = record[key];
  return typeof value === 'string' ? value : fallback;
}

/** reads 防御解析：只保留规范化请求值合法的 ref；start/end/text 缺失或非法即省略 */
function normalizeReads(value: unknown): ReadRef[] {
  if (!Array.isArray(value)) return [];
  const refs: ReadRef[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const offset = item.offset;
    const limit = item.limit;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 1) continue;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) continue;
    const ref: ReadRef = { offset, limit };
    const start = item.start;
    const end = item.end;
    if (
      typeof start === 'number' &&
      Number.isInteger(start) &&
      start >= 1 &&
      typeof end === 'number' &&
      Number.isInteger(end) &&
      end >= start
    ) {
      ref.start = start;
      ref.end = end;
    }
    if (typeof item.text === 'string') ref.text = item.text;
    refs.push(ref);
  }
  return refs;
}

/** cleared_consumed 防御解析：只留非空字符串并去重（ledger 单调增长，去重不改语义） */
function normalizeConsumedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((id): id is string => typeof id === 'string' && id.length > 0);
  return [...new Set(ids)];
}

/**
 * last_writer 防御解析：缺失 / 结构非法 ⇒ undefined（旧状态退回现状基线，零回归）。
 * 必需字段：非空 session_id、合法 tool、非空 rev；ts 非法回落 0；member_id 可选。
 */
function normalizeChangeOrigin(value: unknown): ChangeOrigin | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = readString(value, 'session_id', '');
  const rev = readString(value, 'rev', '');
  const tool = value.tool;
  if (sessionId === '' || rev === '' || (tool !== 'edit' && tool !== 'write' && tool !== 'read')) {
    return undefined;
  }
  const origin: ChangeOrigin = {
    session_id: sessionId,
    tool,
    ts: readNumber(value, 'ts', 0),
    rev,
  };
  if (typeof value.member_id === 'string' && value.member_id !== '') {
    origin.member_id = value.member_id;
  }
  return origin;
}

/**
 * 好友块防御解析（q-sub-unify-p1）：缺失 / 结构非法 ⇒ undefined（整块丢弃）。
 * 必需：since 有限数、origin 枚举；nick 非空串才收。
 */
function normalizeFriendEdge(value: unknown): FriendEdge | undefined {
  if (!isRecord(value)) return undefined;
  const since = value.since;
  if (typeof since !== 'number' || !Number.isFinite(since)) return undefined;
  if (value.origin !== 'auto' && value.origin !== 'manual') return undefined;
  const edge: FriendEdge = { since, origin: value.origin };
  if (typeof value.nick === 'string' && value.nick !== '') edge.nick = value.nick;
  return edge;
}

/**
 * script 块防御解析（q-subscription-script）：缺失 / 结构非法 ⇒ undefined
 * （条目仍有效，执行事实从零开始）。name 必须与条目 path（订阅名）逐字相符。
 */
function normalizeScriptState(value: unknown, name: string): ScriptEntryState | undefined {
  if (!isRecord(value)) return undefined;
  if (readString(value, 'name', '') !== name) return undefined;
  const exitRaw = value.last_exit;
  const block: ScriptEntryState = {
    name,
    last_started_at: readNumber(value, 'last_started_at', 0),
    last_exit: typeof exitRaw === 'number' && Number.isFinite(exitRaw) ? exitRaw : null,
    last_duration_ms: readNumber(value, 'last_duration_ms', 0),
  };
  if (typeof value.last_error === 'string' && value.last_error !== '') {
    block.last_error = value.last_error;
  }
  return block;
}

/**
 * directory 成员集基准防御解析（F3 D1）：只留合法限定 id（node:/agent:/peer: 前缀），
 * 去重排序，有界 ≤ MAX_DIRECTORY_MEMBERS（防手改/损坏状态膨胀；超限截断=基线漂移，
 * 下次观察按截断集 diff，fail-soft 不崩）。非法整块 ⇒ undefined（首观重设基线）。
 */
export const MAX_DIRECTORY_MEMBERS = 1000;
const DIRECTORY_MEMBER_RE =
  /^(?:node:[A-Za-z0-9_-]{1,64}|agent:[A-Za-z0-9_-]{1,64}|peer:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64})$/;
function normalizeDirectoryMembers(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter(
    (id): id is string => typeof id === 'string' && DIRECTORY_MEMBER_RE.test(id),
  );
  return [...new Set(ids)].sort().slice(0, MAX_DIRECTORY_MEMBERS);
}

/** 把磁盘上的 JSON 规整成状态；任何结构问题都降级为空状态 */
function normalizeState(sessionId: string, parsed: unknown): SessionSubscriptionState {
  if (!isRecord(parsed) || parsed.v !== 1 || !isRecord(parsed.subscriptions)) {
    return emptyState(sessionId);
  }
  const subscriptions: Record<string, SubscriptionEntry> = {};
  for (const value of Object.values(parsed.subscriptions)) {
    if (!isRecord(value)) continue;
    const canonical = readString(value, 'path', '');
    if (canonical === '') continue;
    // health / script / agent 源（additive）：path = 订阅目标 / 订阅名；非法目标丢弃。
    // 旧状态无 source ⇒ 'file'，键与行为逐字节不变（零回归）。
    const source =
      value.source === 'health'
        ? 'health'
        : value.source === 'script'
          ? 'script'
          : value.source === 'agent'
            ? 'agent'
            : value.source === 'inbox'
              ? 'inbox'
              : value.source === 'bash-job'
                ? 'bash-job'
                : value.source === 'bus'
                  ? 'bus'
                  : value.source === 'team-log'
                    ? 'team-log'
                    : value.source === 'directory'
                      ? 'directory'
                      : 'file';
    if (source === 'health' && !isValidHealthTarget(canonical)) continue;
    if (source === 'script' && !isValidScriptName(canonical)) continue;
    if (source === 'agent' && !isValidAgentTarget(canonical)) continue;
    // 隐式源（q-sub-unify-p2）：inbox/bash-job 目标恒 '*'；bus 按 scope 词表；
    // team-log 按 team_id 语法。非法目标丢弃（防御解析，与 health/script/agent 同口径）。
    if ((source === 'inbox' || source === 'bash-job') && !isValidImplicitTarget(canonical))
      continue;
    if (source === 'bus' && !isValidBusScope(canonical)) continue;
    if (source === 'team-log' && !isValidTeamLogTarget(canonical)) continue;
    // directory（F3 D1）：单目标 '*'（跨舰队 live directory phase2 不入）。
    if (source === 'directory' && !isValidDirectoryTarget(canonical)) continue;
    const rev = readString(value, 'rev', '');
    const entry: SubscriptionEntry = {
      id: readString(value, 'id', '') || subscriptionId(canonical),
      path: canonical,
      input: readString(value, 'input', canonical),
      // 只在非 file 时落字段：file 条目序列化形状与旧版逐字节一致（零回归）。
      ...(source !== 'file' ? { source } : {}),
      rev,
      // 旧状态（只有 rev / delivered_at）按“已通知”迁移，避免升级后重复通知。
      notified_rev: readString(value, 'notified_rev', rev),
      seen_rev: readString(value, 'seen_rev', ''),
      size: readNumber(value, 'size', 0),
      mtime_ms: readNumber(value, 'mtime_ms', 0),
      notified_at: readNumber(value, 'notified_at', readNumber(value, 'delivered_at', 0)),
      seen_at: readNumber(value, 'seen_at', 0),
      // 旧条目缺省 'manual'：永不自过期（安全方向）；非法值同样回落。
      // 'implicit'（q-sub-unify-p1）：系统建好友边，同样永不自过期。
      origin:
        value.origin === 'read' || value.origin === 'edit' || value.origin === 'implicit'
          ? value.origin
          : 'manual',
      reads: normalizeReads(value.reads),
    };
    // muted / friend（q-sub-unify-p1，additive）：有值才落字段，旧状态字节不变。
    if (value.muted === true) entry.muted = true;
    // once / once_fired（feat/subscribe-once，additive）：只认 true，缺省 ⇒ false（旧状态
    // 无字段零回归）；不迁移不回填。once_fired 独立容忍（消费方按 once && once_fired 双闸）。
    if (value.once === true) entry.once = true;
    if (value.once_fired === true) entry.once_fired = true;
    const friend = normalizeFriendEdge(value.friend);
    if (friend !== undefined) entry.friend = friend;
    if (typeof value.snapshot === 'string') entry.snapshot = value.snapshot;
    if (source === 'script') {
      const scriptState = normalizeScriptState(value.script, canonical);
      if (scriptState !== undefined) entry.script = scriptState;
    }
    // directory 成员集基准（F3 D1，additive）：有值才落字段，旧状态字节不变。
    if (source === 'directory') {
      const members = normalizeDirectoryMembers(value.members);
      if (members !== undefined) entry.members = members;
    }
    const lastWriter = normalizeChangeOrigin(value.last_writer);
    if (lastWriter !== undefined) entry.last_writer = lastWriter;
    // 以 canonical path 为唯一键，避免手改/旧文件里的键与 path 漂移造成重复条目。
    // health / script / agent 条目键空间隔离（health:<target> / script:<name> / agent:<target>），
    // 不与文件路径键碰撞。
    const key =
      source === 'health'
        ? healthSubscriptionKey(canonical)
        : source === 'script'
          ? scriptSubscriptionKey(canonical)
          : source === 'agent'
            ? agentSubscriptionKey(canonical)
            : source === 'inbox' || source === 'bash-job'
              ? implicitSubscriptionKey(source)
              : source === 'bus'
                ? busSubscriptionKey(canonical)
                : source === 'team-log'
                  ? teamLogSubscriptionKey(canonical)
                  : source === 'directory'
                    ? directorySubscriptionKey()
                    : canonical;
    subscriptions[key] = entry;
  }
  return {
    v: 1,
    session_id: sessionId,
    subscriptions,
    cleared_consumed: normalizeConsumedIds(parsed.cleared_consumed),
  };
}

/** per-session JSON 状态存储 */
export class SubscriptionStore {
  private readonly stateDir: string;
  /** 每个 session 串行：save 的写与 mutate 的读改写共用同一条链，避免同进程内并发批交错 */
  private readonly chains = new Map<string, Promise<void>>();
  /**
   * 状态观察口（q-sub-unify-p2 M1，additive）：load/save/mutate/adopt 后调，
   * 装配层静音镜像据此刷新（mute.ts SubscriptionMutePort）。缺省 undefined ⇒
   * 零回归；观察失败吞掉（镜像 best-effort，不阻断状态读写）。
   */
  private readonly onState?: (state: SessionSubscriptionState) => void;

  constructor(stateDir: string, onState?: (state: SessionSubscriptionState) => void) {
    this.stateDir = stateDir;
    this.onState = onState;
  }

  /** 观察口回调（失败隔离）+ 原样返回状态（load 返回路径复用） */
  private observed(state: SessionSubscriptionState): SessionSubscriptionState {
    try {
      this.onState?.(state);
    } catch {
      // 镜像刷新失败不阻断状态读写（fail-open：空镜像=on）。
    }
    return state;
  }

  /** 状态目录（供诊断/测试） */
  get dir(): string {
    return this.stateDir;
  }

  /** 状态文件路径 */
  filePath(sessionId: string): string {
    return path.join(this.stateDir, 'sessions', `${encodeURIComponent(sessionId)}.json`);
  }

  /** 读取状态；ENOENT / JSON 损坏 / 结构非法均返回空状态 */
  async load(sessionId: string): Promise<SessionSubscriptionState> {
    let raw: string;
    try {
      raw = await readFile(this.filePath(sessionId), 'utf-8');
    } catch {
      return this.observed(emptyState(sessionId));
    }
    try {
      return this.observed(normalizeState(sessionId, JSON.parse(raw)));
    } catch {
      return this.observed(emptyState(sessionId));
    }
  }

  /** 原子写入；失败时清理临时文件并抛出（调用方决定是否吞掉）。memberId 可得时同步更新成员指针（§2.6）。 */
  async save(state: SessionSubscriptionState, memberId?: string): Promise<void> {
    const key = state.session_id;
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous
      // benign: 串行链续接——前次失败经调用方 promise 可见（save 注释：调用方决定是否吞掉）。
      .catch(() => {})
      .then(async () => {
        await this.write(state);
        this.observed(state);
        if (memberId !== undefined) await this.writeMemberPointer(memberId, key);
      });
    this.chains.set(key, next);
    try {
      await next;
    } finally {
      if (this.chains.get(key) === next) this.chains.delete(key);
    }
  }

  /**
   * 原子读改写（设计 §2.2，修洞 3）：load→fn→save 整段挂进与 save 同一条
   * per-session 串行链——并发工具批不再 load-modify-save 交错丢更新
   * （基线 / reads / last_writer）。
   *
   * fn 拿到的是链内最新磁盘状态（前序写完成后才读），返回值即写回的新状态；
   * 返回 undefined ⇒ 无变化不写盘（保留调用方既有优化）；
   * 错误原样抛给调用方（与 save 同语义），失败任务不阻断后续链。
   */
  async mutate(
    sessionId: string,
    fn: (
      state: SessionSubscriptionState,
    ) => SessionSubscriptionState | undefined | Promise<SessionSubscriptionState | undefined>,
    memberId?: string,
  ): Promise<SessionSubscriptionState> {
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    let updated: SessionSubscriptionState = emptyState(sessionId);
    const next = previous
      // benign: 串行链续接——前次失败经调用方 promise 可见（save 注释：调用方决定是否吞掉）。
      .catch(() => {})
      .then(async () => {
        const current = await this.load(sessionId);
        const result = await fn(current);
        if (result === undefined) {
          updated = current;
          return;
        }
        updated = result;
        await this.write(updated);
        this.observed(updated);
        // 成员指针（设计 §2.6）：落盘同步更新，指向该成员当前 session 状态文件（agent_id 可得时）。
        if (memberId !== undefined) await this.writeMemberPointer(memberId, sessionId);
      });
    this.chains.set(sessionId, next);
    try {
      await next;
      return updated;
    } finally {
      if (this.chains.get(sessionId) === next) this.chains.delete(sessionId);
    }
  }

  /** 成员指针文件路径（设计 §2.6）：`<stateDir>/members/<encodeURIComponent(member_id)>.json` */
  memberPointerPath(memberId: string): string {
    return path.join(this.stateDir, 'members', `${encodeURIComponent(memberId)}.json`);
  }

  /** 读成员指针；ENOENT / JSON 损坏 / 结构非法均返回 undefined（不收养，行为=现状） */
  async readMemberPointer(memberId: string): Promise<MemberPointer | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.memberPointerPath(memberId), 'utf-8');
    } catch {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return undefined;
      const sessionId = readString(parsed, 'session_id', '');
      if (sessionId === '') return undefined;
      return { session_id: sessionId, ts: readNumber(parsed, 'ts', 0) };
    } catch {
      return undefined;
    }
  }

  /**
   * 写成员指针（best-effort）：同目录临时文件 + rename，内容 `{ session_id, ts }`。
   * 指针是迁移元数据，写失败不阻断状态落盘 / 观察（下次 mutate/save 重试）。
   */
  private async writeMemberPointer(memberId: string, sessionId: string): Promise<void> {
    const dir = path.join(this.stateDir, 'members');
    const target = this.memberPointerPath(memberId);
    const temp = path.join(
      dir,
      `.${encodeURIComponent(memberId)}.${process.pid}.${Date.now()}.tmp`,
    );
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(temp, `${JSON.stringify({ session_id: sessionId, ts: Date.now() })}\n`, {
        encoding: 'utf-8',
        mode: 0o600,
      });
      await rename(temp, target);
    } catch {
      try {
        await unlink(temp);
      } catch {
        // 临时文件可能未创建
      }
    }
  }

  /** 本 session 状态文件是否存在（收养判据：无文件才收养，避免复活已清除状态） */
  private async stateFileExists(sessionId: string): Promise<boolean> {
    try {
      await access(this.filePath(sessionId));
      return true;
    } catch {
      return false;
    }
  }

  /** 删旧 session 状态文件（best-effort：残留无活跃 body 写，无害；不阻断收养） */
  private async unlinkState(sessionId: string): Promise<void> {
    try {
      await unlink(this.filePath(sessionId));
    } catch {
      // 旧文件可能已不存在
    }
  }

  /**
   * rotate 订阅迁移·新 body 惰性收养（设计 §2.6，零 service 改动）。
   *
   * 新 body 首访 BeforeLlm（ctx.agent_id 已知、本 session 无状态文件）→ 读成员指针 →
   * 若指向旧 session 且旧状态文件存在 → 收养：**持久层**（manual/implicit）条目全量
   * （notified_rev 游标 / reads / last_writer / cleared_consumed）迁移为本 session 状态，
   * 更新指针，删旧文件；**auto 层**（read/edit）不携带（B2 rotate 退场，工作集自愈）。
   * 整段挂进新 session 的 per-session 串行链（与 mutate/save 同链），原子不丢更新。
   *
   * 安全守卫 = 单活跃 body 不变量：rotate 保证同成员同一时刻只有一个活跃 body
   * （旧 body 先退役再 spawn 新 body）⇒ 读旧 session 无并发写者，收养无竞争。
   * 无 agent_id（非成员 session）不调用本方法 ⇒ 不建指针、不收养，行为=现状。
   *
   * 返回收养后的状态；未收养（已有文件 / 无指针 / 指针即本 session / 旧状态不存在）⇒ undefined。
   */
  async adoptMemberSession(
    memberId: string,
    newSessionId: string,
  ): Promise<SessionSubscriptionState | undefined> {
    const previous = this.chains.get(newSessionId) ?? Promise.resolve();
    let adopted: SessionSubscriptionState | undefined;
    const next = previous
      // benign: 串行链续接——前次失败经调用方 promise 可见（save 注释：调用方决定是否吞掉）。
      .catch(() => {})
      .then(async () => {
        // 本 session 已有状态文件 ⇒ 非首访 / 已收养，不重复迁移。
        if (await this.stateFileExists(newSessionId)) return;
        const pointer = await this.readMemberPointer(memberId);
        if (pointer === undefined || pointer.session_id === newSessionId) return;
        const oldSessionId = pointer.session_id;
        // 旧状态文件不存在 ⇒ 无可迁移内容（指针可能滞后），不收养。
        if (!(await this.stateFileExists(oldSessionId))) return;
        const oldState = await this.load(oldSessionId);
        // auto 层 rotate 退场（B2，N3 三方认可）：read/edit 条目不携带新 body——
        // auto 层 = 当前身体的工作集，再触碰文件下次 edit/write 自动重挂（自愈）；
        // 持久层（manual/implicit，含旧条目 origin 缺省 manual）全量携带，
        // 游标/reads/last_writer/friend/muted 现态语义不变。旧文件 unlink ⇒ auto 条目真删无残留。
        const subscriptions = Object.fromEntries(
          Object.entries(oldState.subscriptions).filter(
            ([, entry]) => tierOf(entry) === 'persistent',
          ),
        );
        const migrated: SessionSubscriptionState = {
          v: 1,
          session_id: newSessionId,
          subscriptions,
          cleared_consumed: oldState.cleared_consumed,
        };
        await this.write(migrated);
        this.observed(migrated);
        await this.writeMemberPointer(memberId, newSessionId);
        await this.unlinkState(oldSessionId);
        // 旧 session 镜像清空（状态已迁移；残留镜像键会误静音新 body 之外的旧口）。
        this.observed(emptyState(oldSessionId));
        adopted = migrated;
      });
    this.chains.set(newSessionId, next);
    try {
      await next;
      return adopted;
    } finally {
      if (this.chains.get(newSessionId) === next) this.chains.delete(newSessionId);
    }
  }

  /**
   * 死主退场（q-subscription-lifecycle B3，设计 §6）：删该 session 订阅态文件 + 成员指针。
   * close 事件驱动（lifecycle-listener），affected session 经 MemberPointer O(1) 定位，零扫描。
   *
   * 整段挂进该 session 的 per-session 串行链（与 mutate/save 同链）；链内**重核指针仍指向
   * 该 session**（rotate 迁移 / 已清理 ⇒ 跳过，单活跃 body 不变量同收养守卫）。
   * 注册态仍 closed 的 rejoin 双核守卫由调用方（listener 经 port registryStateOf）在调用前核。
   *
   * 删指针前再读一次指针（防跨链竞态：收养链在另一 session 键上并发写新指针时，
   * 不误删已迁移的新指针）；态文件 / 指针文件删除均 best-effort（可能已不存在）。
   * 镜像清空（observed(emptyState)）与收养同口径。返回是否执行了退场。
   */
  async deleteSessionState(memberId: string, sessionId: string): Promise<boolean> {
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    let deleted = false;
    const next = previous
      // benign: 串行链续接——前次失败经调用方 promise 可见（save 注释：调用方决定是否吞掉）。
      .catch(() => {})
      .then(async () => {
        const pointer = await this.readMemberPointer(memberId);
        if (pointer === undefined || pointer.session_id !== sessionId) return;
        await this.unlinkState(sessionId);
        const recheck = await this.readMemberPointer(memberId);
        if (recheck !== undefined && recheck.session_id === sessionId) {
          await this.unlinkMemberPointer(memberId);
        }
        this.observed(emptyState(sessionId));
        deleted = true;
      });
    this.chains.set(sessionId, next);
    try {
      await next;
      return deleted;
    } finally {
      if (this.chains.get(sessionId) === next) this.chains.delete(sessionId);
    }
  }

  /** 删成员指针文件（best-effort：可能已不存在；死主退场用，B3） */
  private async unlinkMemberPointer(memberId: string): Promise<void> {
    try {
      await unlink(this.memberPointerPath(memberId));
    } catch {
      // 指针文件可能已不存在
    }
  }

  /** 实际落盘：同目录临时文件 + rename */
  private async write(state: SessionSubscriptionState): Promise<void> {
    const dir = path.join(this.stateDir, 'sessions');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const target = this.filePath(state.session_id);
    const temp = path.join(
      dir,
      `.${encodeURIComponent(state.session_id)}.${process.pid}.${Date.now()}.tmp`,
    );
    try {
      await writeFile(temp, `${JSON.stringify(state)}\n`, { encoding: 'utf-8', mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      try {
        await unlink(temp);
      } catch {
        // 临时文件可能未创建
      }
      throw error;
    }
  }
}
