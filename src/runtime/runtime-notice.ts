/**
 * 运行期通知总线（CONTRACT-hot-apply §3）。
 *
 * 热应用（config / permission / tools / mcp）的结果要让**人**和**模型**都知道：
 * - 人：`runtime.notice` 事件走现有事件流（Web / TUI 只消费事件，不需要新 RPC）；
 * - 模型：BeforeLlm hook 把最近未消费的通知追加为 `vessel:notice` 上下文消息
 *   （见 `runtime-notice-hook.ts`），**持久化在会话尾部**；不改 system 前缀，
 *   避免每轮让整段提示词缓存失效。
 *
 * 事件名是开放字符串（AGENTS.md），不新增常量表；形状按契约冻结：
 * `{ scope, summary, details?, ok }`。
 *
 * 消费语义按 **session 游标**（不是全局排空）：成员 runtime 与父 runtime 共用同一份
 * hook，若父 turn 排空队列，成员就再也看不到。每个 session 各自记录已读到的通知 id，
 * 因此同一条通知在每个 session 里只注入一次，且不会互相吞掉。
 *
 * @module vessel/runtime-notice
 */

import { type EnvInjectionConfig, resolveEnvCadence } from '../../packages/config/src/index';
import type { EventStream, Logger } from '../../packages/core/src/index';

/**
 * 通知作用域：与 `gateway.reload` 的 scope 同名（`update` 留给其它来源）。
 *
 * - 热应用：`config` / `permission` / `tools` / `mcp`；
 * - 版本检查：`update`；
 * - 成员停下（`peer-notices.ts`）：`agent`（★D5 统一 agent 词：agent 源类隐式实例，
 *   定向到父 session）。`peer` 是历史 legacy 词，只存于已落盘消息（Web 解析保留），
 *   内存总线无 legacy 生产者。
 */
export type RuntimeNoticeScope = 'config' | 'permission' | 'tools' | 'mcp' | 'update' | 'agent';

/** 契约 §3 的 `runtime.notice` data 形状。 */
export interface RuntimeNotice {
  scope: string;
  /** 一行、人类可读、≤200 字符 */
  summary: string;
  /** 可选，逐条差异，最多 10 行 */
  details?: string[];
  /** false = 未生效（校验失败 / applier 报错） */
  ok: boolean;
}

/** summary 的硬上限（契约 §3）。 */
export const NOTICE_SUMMARY_MAX = 200;
/** details 的硬上限（契约 §3）。 */
export const NOTICE_DETAILS_MAX = 10;
/** 保留的通知条数上限（防止长时间运行的进程无界增长）。 */
const MAX_RETAINED_NOTICES = 50;
/** 记录游标的 session 上限（超出按最旧丢弃）。 */
const MAX_TRACKED_SESSIONS = 200;

/** 一条已入队的通知（id 单调递增，供 session 游标比较）。 */
export interface StoredNotice {
  id: number;
  notice: RuntimeNotice;
  ts: number;
  /**
   * 安全告警标记（q-config-backup-3f-hardening ②-d，**内部字段不进契约 §3 payload**，
   * broadcast 只发 `{...notice}`）：publishSafety 入队的通知豁免三道用户侧闸——
   * publish 入口 off 闸 / hook 侧 channels ui-only 收窄 / isMuted 订阅静音。
   * D5 自静默防护：危险变更不可被同批 config 变更静默（地板哲学在 notice 面的同构）。
   * **安全例外成文**（main 硬约束 d）：isMuted 不豁免安全告警——用户静音让位于
   * 安全送达（静音是「不想看」，安全告警是「必须知道」；两者分清，例外只此一类）。
   */
  safety?: boolean;
  /**
   * 定向：只注入该 session（缺省 = 所有 session 的下一轮都能看到）。
   *
   * 成员停下这种「只对某一个父级有意义」的通知必须定向，否则先跑起来的别的
   * session 会把它消费掉（游标按 session 各自推进）。
   */
  to?: string;
  /**
   * 结构化的补充信息，**不进契约 payload**（`broadcast` 只发 `{...notice}`），
   * 只供注入时落一条 `runtime.notice.injected` 事件用（事后诊断「谁停了」）。
   */
  meta?: RuntimeNoticeMeta;
}

/** 通知涉及的结构化信息（不进契约 §3 的 payload，只进注入事件）。 */
export interface RuntimeNoticeMeta {
  /** 成员停下：本次合并涉及的成员与结局（`name` + `kind`）。 */
  members?: { name: string; kind: string }[];
}

/** `publish` 的可选投递范围（总线内部语义，不进事件 payload）。 */
export interface RuntimeNoticeTarget {
  /** session id；只注入该 session。缺省 = 广播给所有 session 的下一轮。 */
  to?: string;
  /** 见 `StoredNotice.meta`。 */
  meta?: RuntimeNoticeMeta;
}

export interface RuntimeNoticeBusOptions {
  /** 可选事件出口：同时把 `runtime.notice` 广播给订阅者 */
  events?: EventStream;
  /** 事件里的 run_id；缺省 `runtime`（热应用不属于某次 run） */
  runId?: string;
  tenantId?: string;
  now?: () => number;
  /**
   * 活配置 getter（P2 轴 A）：publish 入口按 scope 判 off —— `off` 的通知**整段丢弃**
   * （不入队、不广播），留一条诊断日志。live 闭包 ⇒ 热改 env_injection 下一发布即生效。
   * 缺省不注入 ⇒ 不丢任何通知（零回归）。
   */
  envInjection?: () => EnvInjectionConfig | undefined;
  /** 诊断日志（off 丢弃时记一条 debug）；缺省静默。 */
  logger?: Logger;
  /**
   * 订阅静音查询（q-sub-unify-p2 M3b，设计 §4.3，additive）：装配层注入静音镜像桥。
   * take/takeStored 选中后按 scope 过滤 muted 内容——**游标照常推进**（静音=不想看，
   * 不是延迟；解静音不洪水）。publish/broadcast 不动（UI 事件流照发）。
   * 缺省 ⇒ 不过滤（零回归）。agent 隐式实例（成员停下）无 bus 订阅条目恒 on
   * （停下闸在 router 的 agent:<child> muted + cadence，D-4；★D5 统一 agent 词）。
   */
  isMuted?: (sessionId: string, scope: string) => boolean;
}

/** 把任意输入裁剪成契约形状（防御 applier / 调用方传半成品）。 */
export function normalizeNotice(input: RuntimeNotice): RuntimeNotice {
  const summary = trimTo(input.summary, NOTICE_SUMMARY_MAX);
  const details = (input.details ?? [])
    .filter((line): line is string => typeof line === 'string' && line.trim() !== '')
    .slice(0, NOTICE_DETAILS_MAX)
    .map((line) => trimTo(line, NOTICE_SUMMARY_MAX));
  return {
    scope: input.scope,
    summary,
    ...(details.length > 0 ? { details } : {}),
    ok: input.ok,
  };
}

function trimTo(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 裁剪 `meta`（防御调用方传半成品）：没有成员信息就整条丢掉，绝不落空对象。 */
function normalizeMeta(meta: RuntimeNoticeMeta | undefined): RuntimeNoticeMeta | undefined {
  const members = (meta?.members ?? []).filter(
    (member) => typeof member.name === 'string' && member.name !== '',
  );
  if (members.length === 0) return undefined;
  return {
    members: members.slice(0, NOTICE_DETAILS_MAX).map((member) => ({
      name: trimTo(member.name, NOTICE_SUMMARY_MAX),
      kind: trimTo(typeof member.kind === 'string' ? member.kind : '', NOTICE_SUMMARY_MAX),
    })),
  };
}

export interface RuntimeNoticeBus {
  /**
   * 入队 + 可选广播；返回入队后的通知 id。
   *
   * `target.to` 指定只注入该 session（成员停下这类定向通知）；不传 = 广播给所有
   * session 的下一轮（热应用 / 版本通知）。
   */
  publish(notice: RuntimeNotice, target?: RuntimeNoticeTarget): number;
  /**
   * 安全告警发布（q-config-backup-3f-hardening ②-d，D5 自静默防护，additive）。
   *
   * 与 `publish` 的唯一差异：**跳过 publish 入口 off 闸**（resolveEnvCadence off
   * 不再整段丢弃），入队 + 广播恒执行，StoredNotice 打 `safety` 内部标记。
   * 契约 §3 形状零变更（ok:true 语义不变——危险变更**已应用**；严重度经 summary
   * 前缀 + details 表达，不加 severity 字段）。下游豁免（channels ui-only / isMuted）
   * 由 hook 与 takeEntries 按 safety 标记执行，见各消费点注记。
   *
   * 用途：watch 危险变更告警（分类器是唯一告警面，直写绕过 RPC 权限）——危险变更
   * 同批把 envInjection 设 off 静默自己告警的攻击形状（D5）在此被旁路捕获。
   */
  publishSafety(notice: RuntimeNotice, target?: RuntimeNoticeTarget): number;
  /**
   * 取出该 session 尚未消费的通知（最多 `limit` 条），并推进该 session 的游标。
   * 不传 sessionId 时用 `_` 作为匿名游标。定向给别的 session 的通知不取。
   */
  take(sessionId: string | undefined, limit?: number): RuntimeNotice[];
  /**
   * `take` 的完整版：同时返回 id / `meta`（定向注入那一刻要落事件，需要这两个）。
   *
   * 游标语义与 `take` 完全一致（两者共用同一实现），只是返回粒度更细。
   */
  takeStored(sessionId: string | undefined, limit?: number): StoredNotice[];
  /**
   * 只取 safety 标记通知（hook cadence off 时的安全专用取口，②-d additive）。
   *
   * 游标语义与 takeStored 一致（推进到已取出的最后一条）。cadence off 时非 safety
   * 通知本就被 publish 入口 off 闸丢弃（六词全 off ⇒ 无新非安全通知入队）；历史残留
   * 非安全通知被游标越过 = 按 off 意图静默（与入口闸同语义，诚实注记）。
   */
  takeSafetyStored(sessionId: string | undefined, limit?: number): StoredNotice[];
  /** 已入队通知的只读快照（诊断 / 测试） */
  recent(): StoredNotice[];
}

export function createRuntimeNoticeBus(options: RuntimeNoticeBusOptions = {}): RuntimeNoticeBus {
  const now = options.now ?? Date.now;
  const retained: StoredNotice[] = [];
  /** sessionId → 已消费到的通知 id */
  const cursors = new Map<string, number>();
  let nextId = 1;

  const broadcast = (notice: RuntimeNotice, ts: number): void => {
    const events = options.events;
    if (events === undefined) return;
    try {
      events.publish({
        type: 'runtime.notice',
        run_id: options.runId ?? 'runtime',
        data: { ...notice },
        ts,
      });
    } catch {
      // 订阅者异常不影响热应用结果
    }
  };

  /**
   * 取该 session 未消费的通知（`take` / `takeStored` 的唯一实现，保证两者游标语义一致）。
   */
  const takeEntries = (
    sessionId: string | undefined,
    limit: number,
    safetyOnly = false,
  ): StoredNotice[] => {
    const key = sessionId !== undefined && sessionId !== '' ? sessionId : '_';
    const cursor = cursors.get(key) ?? 0;
    // 定向给别的 session 的通知对本 session 不可见（它们各自的游标仍小于该 id，
    // 仍会在目标 session 的下一轮命中）。safetyOnly = cadence off 时的安全专用取口。
    const pending = retained.filter(
      (entry) =>
        entry.id > cursor &&
        (entry.to === undefined || entry.to === key) &&
        (!safetyOnly || entry.safety === true),
    );
    if (pending.length === 0) return [];
    const selected = pending.slice(0, Math.max(0, limit));
    // 游标只推进到**已取出**的最后一条：达到 limit 时剩下的留到下一轮。
    const last = selected[selected.length - 1];
    if (last !== undefined) {
      cursors.set(key, last.id);
      trimCursors(cursors);
    }
    // q-sub-unify-p2 M3b（§4.3）：静音闸——游标已推进，muted scope 内容丢弃
    // （take/takeStored 共用此实现，两口径一致；缺省 port ⇒ 原样返回零回归）。
    // **安全例外**（②-d，main 硬约束 d 成文）：safety 通知不豁免于送达——isMuted
    // 过滤跳过 safety 条目（用户静音让位安全告警；例外只此一类，普通通知语义不动）。
    if (options.isMuted !== undefined && sessionId !== undefined && sessionId !== '') {
      const isMuted = options.isMuted;
      return selected.filter(
        (entry) => entry.safety === true || !isMuted(sessionId, entry.notice.scope),
      );
    }
    return selected;
  };

  /** publish / publishSafety 共享入队体（契约形状裁剪 + 环形保留 + 广播）。 */
  const enqueue = (
    input: RuntimeNotice,
    target: RuntimeNoticeTarget | undefined,
    safety: boolean,
  ): number => {
    const notice = normalizeNotice(input);
    const ts = now();
    const id = nextId;
    nextId += 1;
    const to = target?.to;
    const meta = normalizeMeta(target?.meta);
    retained.push({
      id,
      notice,
      ts,
      ...(to !== undefined ? { to } : {}),
      ...(meta !== undefined ? { meta } : {}),
      // safety 是内部标记（不进契约 payload，broadcast 只发 {...notice}）。
      ...(safety ? { safety: true } : {}),
    });
    // 环形裁剪：只保留最近 N 条；同时把游标推进到裁剪后的最小 id 之前，
    // 避免游标落后于缓冲窗口时把旧通知反复当成「未读」。
    if (retained.length > MAX_RETAINED_NOTICES) {
      retained.splice(0, retained.length - MAX_RETAINED_NOTICES);
    }
    broadcast(notice, ts);
    return id;
  };

  return {
    publish(input, target) {
      const notice = normalizeNotice(input);
      // P2 轴 A：off 在 publish 入口丢（不入队、不广播），留诊断日志。live getter 每发布
      // 求值 ⇒ 热改即时生效。缺省 getter / 非 off ⇒ 照常（零回归）。
      if (resolveEnvCadence(notice.scope, options.envInjection?.()) === 'off') {
        options.logger?.debug('runtime.notice dropped (scope off)', {
          scope: notice.scope,
          summary: notice.summary,
        });
        return 0;
      }
      return enqueue(input, target, false);
    },

    publishSafety(input, target) {
      // D5 自静默旁路（②-d）：off 闸豁免——危险变更同批设 envInjection off 静默
      // 自己告警的攻击形状在此被捕获。仍走事件流 + 模型注入（hook 侧 channels/
      // isMuted 豁免见各消费点）；off 时留诊断日志（旁路事实可观测，不静默）。
      if (resolveEnvCadence(input.scope, options.envInjection?.()) === 'off') {
        options.logger?.debug('runtime.notice safety bypass (scope off)', {
          scope: input.scope,
          summary: input.summary,
        });
      }
      return enqueue(input, target, true);
    },

    take(sessionId, limit = 5) {
      return takeEntries(sessionId, limit).map((entry) => entry.notice);
    },

    takeStored(sessionId, limit = 5) {
      return takeEntries(sessionId, limit);
    },

    takeSafetyStored(sessionId, limit = 5) {
      return takeEntries(sessionId, limit, true);
    },

    recent() {
      return retained.slice();
    },
  };
}

/** session 游标表上界：超出的按插入顺序（最旧）丢弃，最坏只影响一次重复注入。 */
function trimCursors(cursors: Map<string, number>): void {
  while (cursors.size > MAX_TRACKED_SESSIONS) {
    const oldest = cursors.keys().next();
    if (oldest.done === true) return;
    cursors.delete(oldest.value);
  }
}
