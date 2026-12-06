/**
 * 交互请求持久化（DECISION-024 Addendum A §2）。
 *
 * `<interactionsDir>/interactions-<tenant>.json`，0600 原子写。只保存权限请求：
 * pending（进程存活期间）与已应答/孤儿记录（幂等与准确的 `run_ended`）。
 * 文件损坏 / 不可读不阻断 gateway 启动：记录 stderr；损坏文件先改名隔离保留原始字节，
 * 其余合法记录照常加载。
 *
 * @module @vessel-agent/serve/interactions-store
 */

import { mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { type AskAuthorityDecision, atomicWrite, readAskAuthority } from '@vessel-agent/core';
import { logEvent } from './log-event.js';

/** 持久化状态；`orphaned` = run 已终止/进程重启后找不到 run。 */
export type StoredInteractionStatus = 'pending' | 'answered' | 'orphaned';

/** 交互类别；旧文件没有该字段时读成 `permission`。 */
export type StoredInteractionKind = 'permission' | 'ask' | 'notify';

/** 已应答结果（幂等重放）；`answered_at` 是唯一通用必填字段。 */
export interface StoredInteractionAnswer {
  /** permission 专用 */
  decision?: 'allow' | 'deny';
  /** permission 专用 */
  scope?: 'once' | 'session' | 'always';
  /** ask 专用 */
  answers?: unknown[];
  answered_at: number;
  /**
   * capability-approval M5（additive）：`'agent'` = 直接上级 agent 应答非授权类 ask
   * （仅经服务端权威校验路径生产；开关缺省关）。旧记录缺省读侧按 human 理解。
   */
  answered_by?: 'human' | 'policy' | 'agent';
  answered_via?: 'tui' | 'rpc' | 'cli' | 'policy';
  /**
   * capability-approval M5（additive）：应答者 agent id（仅 `answered_by:'agent'` 生产）。
   * 来源＝服务端从 responder 会话权威解析出的成员 id（非入参自报）；供读侧溯源。
   */
  responder_agent_id?: string;
  /**
   * capability-approval M5（additive）：逐题应答归属（question_id → 归属）。
   *
   * 「人类答案优先」的事实源：后到人类答案可覆盖 agent 已答的题（覆盖时改写该题
   * 归属为 human）；agent 答案不得覆盖已落人类答案的题。缺省（旧记录）= 全部按
   * human 理解（fail-closed：agent 不得覆盖）。仅 ask 记录生产。
   */
  question_actors?: Record<string, 'human' | 'policy' | 'agent'>;
  /** policy 专用：deny_after | auto_allow */
  policy?: 'deny_after' | 'auto_allow';
  latency_ms?: number;
  /**
   * 0.52：这次应答属于待批页的哪一次提交（`ask.respond` 的 additive `batch_id`）。
   *
   * 只用于「同批答案合成一条 user 消息」的投递归组：投放实现按
   * (agent, session, batch_id) 做短窗口合并。缺省 = 单条应答（旧行为）。
   */
  batch_id?: string;
  /**
   * **本批**新写入的答案（additive；`answers` 是这条请求累计的全部答案）。
   *
   * 分批提交后一条请求会有多批答案：`answers` 必须累积（它是事实源，答复卡 / resume
   * 注入都读它），但每次投递只该带**这一批**——否则人第二次只答第 3 题，模型却会再收到
   * 一遍第 1、2 题。缺省（旧记录）= 只有一批，投放实现退回读 `answers`。
   */
  batch_answers?: unknown[];
  /**
   * 0.52：async ask 的答案**已作为 user 消息投进成员 inbox**（并已起新 run）。
   *
   * 只用于幂等：同一 request 的重复应答（或进程重启后的重放）不再第二次投放。
   * 缺省 = 尚未投放过。**分批addition**：只有「整条请求收口」的那一批才会写它
   * （部分已答时请求仍是 pending，`markAnswerDelivered` 会拒绝落这个标记），
   * 因此分批投递的每一批各自投一次、终结后不再重投。
   */
  delivered_at?: number;
}

/** 单条持久化交互记录。 */
export interface StoredInteraction {
  requestId: string;
  run_id: string;
  kind?: StoredInteractionKind;
  agent_id?: string;
  team_id?: string;
  session_id?: string;
  /**
   * legacy：只读、不再生产。
   *
   * 0.19 起的旧文件里这个键可能装的是**父 agent id**（脏值）；0.51 一度改成真会话 id，
   * 随后裁定 ask 链路不再带父会话（归属只需 `parent_agent_id`）。这个声明只剩一个理由：
   * 读到旧快照时把那一位原样认下来、再落盘时不要假装它不存在 —— 新记录**不会**写它。
   */
  parent_session_id?: string;
  /**
   * 成员 bridge 请求的父 **agent** id（0.51 additive；ask 链路的唯一归属维度）。
   *
   * 与 legacy 的 `parent_session_id` 是两个键：后者可能装的是 agent id（0.19 的混用），
   * 读侧只能猜；新记录把「父 agent」写在这里，读侧不必再猜。
   */
  parent_agent_id?: string;
  tool_call_id?: string;
  tool: string;
  input: unknown;
  created_at: number;
  status: StoredInteractionStatus;
  /**
   * q-card-robust P-B（additive）：记录转 `orphaned` 的原因。
   *
   * 目前唯一生产者是 `tool.permission.expired` 收口（审批超时，如
   * `approval_timeout`）—— 与 run 终态孤儿化区分开，供节点侧诊断。
   * 缺省（旧记录 / run 终态孤儿化）= 不写该键，读侧无需迁移。
   */
  orphan_reason?: string;
  /**
   * 0.33：headless 因无人应答而挂起的 ask。
   *
   * 该 run 的 checkpoint 是 `interrupted`（可 resume），请求必须跨进程保留为
   * `pending`；gateway 启动 hydrate 时据此不把 `pending` 转 `orphaned`。
   * 普通交互（权限 / 活 run 的 ask）不写该字段。
   */
  suspended?: boolean;
  /**
   * 0.52：ask 的语义。`async` = 工具已立即返回成功，答案稍后投进成员 inbox 并起新 run。
   *
   * 两条后果（都在 `InteractionsRegistry` 里）：run 终态与进程重启都**不得**把这个
   * 仍 pending 的请求转 `orphaned`（提问的 run 早就结束了，请求本身仍然有效）；
   * 答案到达时要走「投放新 run」而不是「续跑旧 run」。缺省 = sync（阻塞型）。
   */
  mode?: 'sync' | 'async';
  /**
   * 已经答完的题 id（additive）。
   *
   * 为什么状态机不新增一档：一条请求的「部分已答」不需要一个新的 `status` —— 它就是
   * `pending`（还有题在等人），逐题进度抄在这里。这样所有「把 pending 当可回答」的既有
   * 代码（hydrate / run 终态 / 待批页 / interactions.list）一个字都不用改，未答的题自然
   * 留在队列里。**缺省 = 一道题都还没答**（旧记录天然如此，读侧不用迁移）。
   */
  answered_questions?: string[];
  /**
   * capability-approval M4（additive）：ask authority 分类（入口 fail-closed）。
   *
   * 来自 `ask.user.requested` 事件的 `authority` 字段（core 分类器单源）。
   * **缺省 / 非法（旧记录 / 脏文件）= 读侧按 `human` 处理**——只能人类答，
   * 与旧行为一致；绝不因缺字段而放宽应答归属。仅 ask 记录生产该字段。
   */
  authority?: AskAuthorityDecision;
  answer?: StoredInteractionAnswer;
}

const FILE_PREFIX = 'interactions-';
const FILE_SUFFIX = '.json';
const TENANT_FILE_PATTERN = /^[A-Za-z0-9._-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAnswer(value: unknown): StoredInteractionAnswer | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.answered_at !== 'number' || !Number.isFinite(value.answered_at)) {
    return undefined;
  }
  const answer: StoredInteractionAnswer = { answered_at: value.answered_at };
  if (value.decision === 'allow' || value.decision === 'deny') answer.decision = value.decision;
  if (value.scope === 'once' || value.scope === 'session' || value.scope === 'always') {
    answer.scope = value.scope;
  }
  if (Array.isArray(value.answers)) answer.answers = value.answers;
  if (
    value.answered_by === 'human' ||
    value.answered_by === 'policy' ||
    value.answered_by === 'agent'
  ) {
    answer.answered_by = value.answered_by;
  }
  // M5（additive）：应答者 agent id（仅 agent 归属生产；脏值丢弃不阻断整条记录）。
  const responderAgentId = nonEmptyString(value.responder_agent_id);
  if (responderAgentId !== undefined) answer.responder_agent_id = responderAgentId;
  // M5（additive）：逐题归属（人类答案优先的事实源）；非法键值丢弃，缺省读侧按 human。
  const questionActors = parseQuestionActors(value.question_actors);
  if (questionActors !== undefined) answer.question_actors = questionActors;
  if (
    value.answered_via === 'tui' ||
    value.answered_via === 'rpc' ||
    value.answered_via === 'cli' ||
    value.answered_via === 'policy'
  ) {
    answer.answered_via = value.answered_via;
  }
  if (value.policy === 'deny_after' || value.policy === 'auto_allow') answer.policy = value.policy;
  if (typeof value.latency_ms === 'number' && Number.isFinite(value.latency_ms)) {
    answer.latency_ms = value.latency_ms;
  }
  const batchId = nonEmptyString(value.batch_id);
  if (batchId !== undefined) answer.batch_id = batchId;
  if (Array.isArray(value.batch_answers)) answer.batch_answers = value.batch_answers;
  if (typeof value.delivered_at === 'number' && Number.isFinite(value.delivered_at)) {
    answer.delivered_at = value.delivered_at;
  }
  return answer;
}

/** 题 id 数组：只留非空字符串，其余丢弃（脏文件不该让整条记录读不出来）。 */
function parseQuestionIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return ids.length === 0 ? undefined : ids;
}

/**
 * M5（additive）：逐题归属 map 的防御解析——只留「非空字符串键 → 合法归属值」，
 * 其余丢弃（脏文件不该让整条记录读不出来）；空 map ⇒ undefined（不写该键）。
 */
function parseQuestionActors(
  value: unknown,
): Record<string, 'human' | 'policy' | 'agent'> | undefined {
  if (!isRecord(value)) return undefined;
  const actors: Record<string, 'human' | 'policy' | 'agent'> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (key.length === 0) continue;
    if (item === 'human' || item === 'policy' || item === 'agent') {
      actors[key] = item;
      count += 1;
    }
  }
  return count === 0 ? undefined : actors;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseRecord(value: unknown): StoredInteraction | null {
  if (!isRecord(value)) return null;
  const {
    requestId,
    run_id,
    kind,
    agent_id,
    team_id,
    session_id,
    parent_session_id,
    parent_agent_id,
    tool_call_id,
    tool,
    input,
    created_at,
    status,
  } = value;
  if (
    typeof requestId !== 'string' ||
    requestId.length === 0 ||
    typeof run_id !== 'string' ||
    typeof tool !== 'string' ||
    typeof created_at !== 'number' ||
    !Number.isFinite(created_at)
  ) {
    return null;
  }
  if (status !== 'pending' && status !== 'answered' && status !== 'orphaned') return null;
  const parsedAnswer = parseAnswer(value.answer);
  const answeredQuestions = parseQuestionIds(value.answered_questions);
  const agentId = nonEmptyString(agent_id);
  const teamId = nonEmptyString(team_id);
  const sessionId = nonEmptyString(session_id);
  // legacy：只读、不再生产 —— 旧快照里的那一位原样保留，重写文件时不丢。
  const parentSessionId = nonEmptyString(parent_session_id);
  const parentAgentId = nonEmptyString(parent_agent_id);
  const toolCallId = nonEmptyString(tool_call_id);
  const orphanReason = nonEmptyString(value.orphan_reason);
  // M4：authority 形状校验走 core 单源（readAskAuthority）；非法 ⇒ undefined ⇒ 读侧按 human。
  const authority = readAskAuthority(value.authority);
  return {
    requestId,
    run_id,
    kind: kind === 'ask' ? 'ask' : kind === 'notify' ? 'notify' : 'permission',
    ...(agentId !== undefined ? { agent_id: agentId } : {}),
    ...(teamId !== undefined ? { team_id: teamId } : {}),
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(parentSessionId !== undefined ? { parent_session_id: parentSessionId } : {}),
    ...(parentAgentId !== undefined ? { parent_agent_id: parentAgentId } : {}),
    ...(toolCallId !== undefined ? { tool_call_id: toolCallId } : {}),
    tool,
    input,
    created_at,
    status,
    ...(orphanReason !== undefined ? { orphan_reason: orphanReason } : {}),
    ...(value.suspended === true ? { suspended: true } : {}),
    ...(value.mode === 'async' ? { mode: 'async' as const } : {}),
    ...(answeredQuestions !== undefined ? { answered_questions: answeredQuestions } : {}),
    ...(authority !== undefined ? { authority } : {}),
    ...(parsedAnswer !== undefined ? { answer: parsedAnswer } : {}),
  };
}

/** 交互记录文件存储（按 tenant 分文件）。 */
export class InteractionsStore {
  readonly dir: string;
  /** 隔离失败的文件路径；后续 save 不得覆盖，否则会毁掉唯一恢复窗口。 */
  private readonly unquarantinable = new Set<string>();

  constructor(dir: string) {
    this.dir = dir;
  }

  /** tenant 名直接进文件名；只接受安全字符，其他 tenant 不落盘。 */
  pathFor(tenantId: string): string | null {
    if (!TENANT_FILE_PATTERN.test(tenantId)) return null;
    return join(this.dir, `${FILE_PREFIX}${tenantId}${FILE_SUFFIX}`);
  }

  /**
   * 启动时同步加载全部 tenant 文件。
   * 启动阶段还没有 run 存活，调用方负责把 `pending` 转成 `orphaned`。
   */
  loadAllSync(): StoredInteraction[] {
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch (error) {
      reportLoadError(this.dir, error);
      return [];
    }
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      reportLoadError(this.dir, error);
      return [];
    }
    const records: StoredInteraction[] = [];
    for (const name of names) {
      if (!name.startsWith(FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) continue;
      const path = join(this.dir, name);
      let raw: string;
      try {
        raw = readFileSync(path, 'utf8');
      } catch (error) {
        reportLoadError(path, error);
        this.quarantine(path, 'unreadable file');
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (error) {
        reportLoadError(path, error);
        this.quarantine(path, 'unparseable JSON');
        continue;
      }
      let list: unknown[];
      if (Array.isArray(parsed)) {
        list = parsed;
      } else if (isRecord(parsed) && Array.isArray(parsed.interactions)) {
        list = parsed.interactions;
      } else {
        this.quarantine(path, 'invalid top-level shape');
        continue;
      }
      let sawInvalid = false;
      for (const item of list) {
        const record = parseRecord(item);
        if (record === null) {
          sawInvalid = true;
          continue;
        }
        records.push(record);
      }
      if (sawInvalid) this.quarantine(path, 'invalid record');
    }
    return records;
  }

  /**
   * 把损坏文件改名隔离，保留原始字节。
   * 改名失败只报 stderr，并禁止后续 save 覆盖原文件。
   */
  private quarantine(path: string, reason: string): void {
    const target = `${path}.corrupt-${Date.now()}`;
    try {
      renameSync(path, target);
      this.unquarantinable.delete(path);
      // 0.60：单行 key=value（唯一排版口）—— `path` 用 path 类型，不截成半截路径。
      logEvent('warn', 'interactions.store.quarantined', { path, reason, to: target });
    } catch (error) {
      this.unquarantinable.add(path);
      logEvent('error', 'interactions.store.quarantine_failed', { path, reason, error });
    }
  }

  /** 原子重写某个 tenant 的记录；失败只报 stderr，不影响 RPC。 */
  async save(tenantId: string, records: readonly StoredInteraction[]): Promise<void> {
    const path = this.pathFor(tenantId);
    if (path === null) {
      logEvent('warn', 'interactions.store.skipped', { tenant: tenantId, reason: 'unsafe_tenant' });
      return;
    }
    if (this.unquarantinable.has(path)) {
      logEvent('warn', 'interactions.store.skipped', { path, reason: 'quarantine_failed' });
      return;
    }
    // gw-F1：compact JSON（去 pretty-print）。实测同一份 112 条记录 299,962 B →
    // 231,751 B（-23%）；这是给人排障时偶尔 cat 的文件，不是排版面，不值得每次
    // 全量重写多付 29% 字节 + fsync。读侧 JSON.parse 两种排版都认（loadAllSync）。
    const payload = `${JSON.stringify({ version: 1, interactions: records })}\n`;
    try {
      await atomicWrite(path, payload, { ensureDir: true, mode: 0o600 });
    } catch (error) {
      logEvent('error', 'interactions.store.persist_failed', { path, error });
    }
  }
}

function reportLoadError(path: string, error: unknown): void {
  logEvent('error', 'interactions.store.load_failed', { path, error });
}
