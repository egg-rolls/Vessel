/**
 * `runtime.notice` → BeforeLlm 注入（CONTRACT-hot-apply §3）。
 *
 * 热应用结果要进模型上下文：hook 读取 notice 总线里该 session **尚未消费**的通知，
 * **按 scope 分组**、每个 scope 一条 `[runtime] <summary>` 消息追加到上下文尾部并持久化
 * （单 scope 不变量：一条 `vessel:notice` 只承载一个 scope，Web 卡头 = 首行 scope）。
 *
 * 每条通知的 `details`（例如 `peer-notices.ts` 的 `名字: kind (error_code)`）**跟着注入**，
 * 一条一行（`  · ` 前缀）：只给 summary 的话，模型看到「1 finished」却不知道是哪个成员。
 * 首行仍是单行摘要（Web 卡头是单行 ellipsis，拼进去只会被截断），细节行数总量受
 * `NOTICE_LINES_MAX` 约束，见该常量的注释。
 *
 * 为什么不写 system：
 * - system 是提示词前缀，只要它变，整段历史缓存全部失效；每轮重新计费远贵于多留
 *   几十个 token；
 * - 写成 `role=user` + `name='vessel:source'/'vessel:notice'` 的尾部消息后，前缀稳定，
 *   后续轮次按缓存读价计费；UI 侧按 name 前缀过滤，不污染人类可读的聊天记录。
 *
 * 同一条通知在一个 session 里只注入一次（总线按 session 游标推进，见 `runtime-notice.ts`）。
 * 只在 asm 装配层注册一次：成员 runtime 复制父 `PluginHost.getHooks()`，因此成员 turn
 * 天然共用这个 hook；成员各自用自己的 `ctx.session_id` 取游标，不会互吞。
 *
 * @module vessel/runtime-notice-hook
 */

import { ENV_INFO_SCOPES } from '../../packages/agent/src/env-info-scope.js';
import type {
  EnvCadence,
  EnvChannel,
  Hook,
  HookContext,
  Message,
  SessionEventLogPort,
} from '../../packages/core/src/index';
import {
  ENV_CARD_DETAIL_MARK,
  getPiiVault,
  HookType,
  noticeMessageIdOf,
} from '../../packages/core/src/index';
import {
  NOTICE_DETAILS_MAX,
  type RuntimeNotice,
  type RuntimeNoticeBus,
  type StoredNotice,
} from './runtime-notice';
import type { RuntimeNoticeLog } from './runtime-notice-log';

/** 注册名（幂等注册用） */
export const RUNTIME_NOTICE_HOOK = 'runtime-notice';

/** 单轮最多注入几条（避免一次刷屏） */
export const NOTICE_INJECT_LIMIT = 5;

/**
 * details 行的线格式前缀：两个空格 + `·` —— 派生 core 契约叶 ENV_CARD_DETAIL_MARK（L3-04 单源）。
 *
 * 为什么要前缀：Web 的 `env-notice.ts` 按**行首 token** 认 scope（`config:` / `agent:` …），
 * 若 details 行自己不带任何标记，某条 detail 恰好以 scope 词开头就会被误当成另一条通知。
 * 带一个 `·` 之后每条 detail 都落在 `context` 兜底里，卡头仍由首行 summary 决定。
 */
export const NOTICE_DETAIL_MARK = ENV_CARD_DETAIL_MARK;

/**
 * 一条注入消息的**总行数**上限（含每条通知的 `[runtime] …` 首行）。
 *
 * 逐条上限（details ≤ `NOTICE_DETAILS_MAX` = 10，每行 ≤ `NOTICE_SUMMARY_MAX` = 200 字符）
 * 乘以单轮条数（`NOTICE_INJECT_LIMIT` = 5）的最坏形状是 55 行 ≈ 1.1 万字符写进上下文
 * 并持久化：这不是「几条提示」，是一整页。24 行 = 两条打满的成员停下通知（2 × 11 行）
 * 加两条只有摘要的通知 —— 覆盖「一轮就能看全」的真实情况，同时把最坏量级压到 ≈ 4800 字符。
 *
 * 首行**永远保留**：丢掉 summary 等于丢掉「发生了什么」；能被省掉的只有 details，
 * 被省掉的行数用末尾一行 `· +N more` 报出来（与 `peer-notices.ts` 的 details 截断同口径，
 * 静默丢行不行）。
 */
export const NOTICE_LINES_MAX = 24;

/**
 * 需要订阅才投递的「环境/配置类」scope（q-runtime-notice-subscription-scoping）。
 * 未订阅这些 scope 的会话不再收到通知（fail-closed）；`safety` 告警豁免本闸。
 */
export const NOTICE_SCOPED_SCOPES = ['config', 'permission', 'tools', 'mcp', 'update'] as const;

/**
 * 通知投递判定（单一真源，hook 与测试共用）。
 *
 * - 订阅闸只作用于**环境/配置类** scope（`NOTICE_SCOPED_SCOPES`）；
 * - `safety` 告警豁免订阅闸（PM 裁决：安全告警的价值在全员可见）；
 * - `scopingEnabled === false`（kill-switch `VESSEL_NOTICE_SCOPING=off`）⇒ 恢复全员广播。
 */
export function shouldDeliverScopedNotice(input: {
  scope: string;
  safety: boolean;
  scopingEnabled: boolean;
  subscribed: boolean;
}): boolean {
  if (input.safety) return true;
  if (!input.scopingEnabled) return true;
  if (!(NOTICE_SCOPED_SCOPES as readonly string[]).includes(input.scope)) return true;
  return input.subscribed;
}

export interface RuntimeNoticeHookOptions {
  bus: RuntimeNoticeBus;
  /** 单轮注入上限；缺省 `NOTICE_INJECT_LIMIT` */
  limit?: number;
  /**
   * 会话事件日志端口：**注入那一刻**落一条 `runtime.notice.injected`。
   *
   * 为什么必须落：`runtime.notice` 是内存事件流（`MemoryEventStream`）上的广播，
   * `events.ndjson` 只由 `RunJournal`（run 内、带 session_id）写入 —— run 之外的
   * notice 从来不进盘。没有这条锚点，事后完全无法区分「没发」「发了没注入」
   * 「注入了模型没理」，只好去数内存里还剩几条（本项目的实际踩坑）。
   * 端口缺失（CLI 兜底装配 / 测试）时静默跳过，不阻断注入。
   */
  eventLog?: SessionEventLogPort;
  /**
   * 订阅正向查询（与 `RuntimeNoticeBusOptions.isMuted` **同源**，无双真相）。
   * 返回 false ⇒ 该会话未订阅此 scope，环境/配置类通知**不注入**（事件与落盘照旧）。
   * 缺省不注入 ⇒ 不设闸（旧行为，零回归；装配层按 kill-switch 决定是否给）。
   */
  isSubscribed?: (sessionId: string, scope: string) => boolean;
  /**
   * 订阅闸总开关（kill-switch）：`VESSEL_NOTICE_SCOPING=off` 时装配层传 `() => false`
   * ⇒ 恢复「全员广播」旧行为。缺省 `() => true`（闸生效）。
   */
  scopingEnabled?: () => boolean;
  /** 落盘口：被订阅闸挡下的通知也写一条（`suppressed:'unsubscribed'`）。 */
  log?: RuntimeNoticeLog;
  /**
   * 检测节奏（注入粒度框架轴 A；缺省 'request' = 今天行为，零回归）。
   *
   * 'run' ⇒ 每 run 只在首次请求取通知（`request_index > 0` 早退）。gate 在
   * `takeStored` **之前**：游标不推进，通知留在总线，下一 run 首请求照常取（不丢）。
   * 整 hook 取最细：装配层传 `finestCadence(['config','permission','tools','mcp','update','agent'], …)`。
   *
   * live resolver（P1）：可传 `() => EnvCadence` 闭包，每次发射实时求值⇒热改 cadence
   * 即时生效（装配层捕获 live 配置 getter，非注册时快照）；静态值仍兼容（旧 caller 零回归）。
   */
  cadence?: EnvCadence | (() => EnvCadence);
  /**
   * 投递通道 resolver（P2 轴 C）：按 scope 判 `ui-only` ⇒ 该 scope 的通知**只落 UI 卡
   * 事实**（message.injected，经 ctx.emitFact），不写 ctx.messages（模型不收）。
   * 游标已由 takeStored 推进 ⇒ 不阻塞后续通知。live 闭包 ⇒ 热改即时生效。
   * 缺省不注入 ⇒ 全 model+ui（零回归）。off 的通知已在 publish 入口丢弃，这里再防御性过滤。
   */
  channel?: (scope: string) => EnvChannel;
}

/** 注入落盘的事件类型（`runtime.*` 命名风格，与 `runtime.notice` 同族）。 */
export const NOTICE_INJECTED_EVENT = 'runtime.notice.injected';

/** `formatNoticeLine` 的入参：总线的 `RuntimeNotice`，但只要求这几个字段。 */
export type FormattableNotice = Pick<RuntimeNotice, 'scope' | 'summary' | 'ok'> & {
  details?: readonly string[];
};

/**
 * 一条通知 → 多行文本：首行 `[runtime] <summary>`，之后每条 detail 各占一行。
 *
 * 首行保持一行摘要：Web 的卡头是单行 ellipsis，把 details 拼进去只会被截断；模型侧
 * 一行一条也更好读。details 不拼进首行是**刻意的**，不是遗漏。
 */
export function formatNoticeLine(notice: FormattableNotice): string {
  // summary / details 已由总线裁剪到 200 字符与 10 条；这里只加作用域与结果标记。
  // agent 通知（★D5 统一词：成员停下 = agent 源隐式实例）的 `ok: false` 表示
  // 「有成员失败」，不是「热应用没生效」，不加该前缀。peer legacy 词只存于历史落盘
  // 消息（Web 解析保留），内存总线无 legacy 生产者，这里不认。
  const applied = notice.ok || notice.scope === 'agent';
  const head = applied
    ? `[runtime] ${notice.summary}`
    : `[runtime] (not applied) ${notice.summary}`;
  const details = (notice.details ?? []).slice(0, NOTICE_DETAILS_MAX);
  if (details.length === 0) return head;
  return [head, ...details.map((line) => `${NOTICE_DETAIL_MARK}${line}`)].join('\n');
}

/**
 * 多条通知 → 一段注入正文（总行数受 `maxLines` 约束，缺省 `NOTICE_LINES_MAX`）。
 *
 * 只在 hook 里用；导出是为了让「预算怎么花」可被单独读到（纯函数，无状态）。
 * `maxLines` 让调用方把**跨 scope 组共享的剩余预算**传进来：首行永远保留，details
 * 按剩余预算截断（与单卡同口径），于是按 scope 拆出的多条消息合计仍受 24 行约束。
 */
export function formatNotices(
  notices: readonly FormattableNotice[],
  maxLines: number = NOTICE_LINES_MAX,
): string {
  const lines: string[] = [];
  let dropped = 0;
  for (const notice of notices) {
    const [head = '', ...details] = formatNoticeLine(notice).split('\n');
    // 首行永远保留（见 NOTICE_LINES_MAX）。
    lines.push(head);
    for (const detail of details) {
      if (lines.length >= maxLines) {
        dropped += 1;
        continue;
      }
      lines.push(detail);
    }
  }
  if (dropped > 0) {
    const last = lines[lines.length - 1];
    // 预算已满且最后一行就是 details：用省略行顶替它（行数不超上限，被顶掉的那一行
    // 也算「没显示出来的明细」，所以计数 +1）；否则（首行把预算吃满的极端场景）直接
    // 追加一行，宁可超一行也不静默丢。
    if (lines.length >= maxLines && last !== undefined && last.startsWith(NOTICE_DETAIL_MARK)) {
      lines[lines.length - 1] = `${NOTICE_DETAIL_MARK}+${dropped + 1} more`;
    } else {
      lines.push(`${NOTICE_DETAIL_MARK}+${dropped} more`);
    }
  }
  return lines.join('\n');
}

/**
 * 合并卡内的 scope **显示序**优先级（只排序，不改选择 / 游标）。
 *
 * **派生单源**（q-single-source-derive ③F1，main 裁 (a)）：agent 最高（成员停下 =
 * 关键协调事实，★D5 统一 agent 词），其余按 agent `ENV_INFO_SCOPES` 词表序派生
 * （src→agent import 合法，`node-resume.ts` 先例）。词表加词自动跟随，结构上消漂移
 * ——此前手写副本缺 health/script/doc-lag/code-heaviness/team-log 五订阅词，
 * 订阅卡落最低 rank 失显示序保护，派生后自动补齐。
 *
 * 不在表里的 bus legacy 词（config / permission / mcp / update / selfcard …）同落
 * 最低 rank，稳定排序保持彼此的原游标序。目的：关键卡（agent / tools）不被热应用
 * 摘要挤出 `NOTICE_LINES_MAX` 的 24 行预算（details 先存活）。
 */
const NOTICE_SCOPE_PRIORITY: readonly string[] = [
  'agent',
  ...ENV_INFO_SCOPES.filter((word) => word !== 'agent'),
];

function noticeScopeRank(scope: string): number {
  const index = NOTICE_SCOPE_PRIORITY.indexOf(scope);
  return index >= 0 ? index : NOTICE_SCOPE_PRIORITY.length;
}

export function createRuntimeNoticeHook(options: RuntimeNoticeHookOptions): Hook {
  const limit = options.limit ?? NOTICE_INJECT_LIMIT;
  /**
   * run → 已经注入过的通知正文（一条通知的完整多行块，见 `formatNoticeLine`）。
   *
   * 为什么按 run 记而不是按 session 记：同一次 run 里第二次注入**一字不差**的通知对模型
   * 没有新信息（它已经在上下文里读到了），只会让会话时间线上多一张一模一样的卡；
   * 而换 run（新 body）必须照常收到 —— 那正是「新身体要知道环境变了」的通道。
   * **会话级内容去重是错的**：实测 main 会话 09f82ac6 里 9 张 PII 失效卡对应 9 条
   * `pii.handles.invalidated`、9 个不同 run（每次 broker 重启一张），按内容去重会吞掉
   * 真实的第二次重启。
   */
  const injectedByRun = new Map<string, Set<string>>();
  const RUNS_REMEMBERED_MAX = 64;
  return {
    name: RUNTIME_NOTICE_HOOK,
    type: HookType.BeforeLlm,
    async run(ctx): Promise<void> {
      // 节奏 gate 在 takeStored 之前：游标不推进 ⇒ 通知不丢，下一 run 首请求照常取。
      // request_index 缺省 0（旧 caller）⇒ 恒放行，零回归。
      // live resolver：cadence 是闭包则每次发射实时求值（热改即时生效）；静态值原样用。
      const cadence = typeof options.cadence === 'function' ? options.cadence() : options.cadence;
      // off（P2）：整 hook 静默（finestCadence 全 off ⇒ 'off'）。不取通知、不推游标。
      // **安全例外**（q-config-backup-3f-hardening ②-d，D5 极端形状 = 六词全 off）：
      // safety 告警仍送达——改走 takeSafetyStored 只取安全条目（非安全通知本就被
      // publish 入口 off 闸丢弃；历史残留被游标越过 = 按 off 意图静默，诚实注记）。
      // run 闸（request_index>0）是**延迟非静默**：安全告警候下一 run 首请求照常取
      // （UI 事件流在 publish 时已广播，人面即时可见），不另开旁路。
      const safetyOnly = cadence === 'off';
      if (!safetyOnly && cadence === 'run' && (ctx.request_index ?? 0) > 0) return;
      const stored = safetyOnly
        ? options.bus.takeSafetyStored(ctx.session_id, limit)
        : options.bus.takeStored(ctx.session_id, limit);
      if (stored.length === 0) return;
      const runId = typeof ctx.run_id === 'string' ? ctx.run_id : '';
      let seen = runId === '' ? undefined : injectedByRun.get(runId);
      if (runId !== '' && seen === undefined) {
        seen = new Set<string>();
        injectedByRun.set(runId, seen);
        // 环形上限：只留最近 N 个 run 的记帐（长时间运行的进程不无界增长）。
        while (injectedByRun.size > RUNS_REMEMBERED_MAX) {
          const oldest = injectedByRun.keys().next();
          if (oldest.done === true) break;
          injectedByRun.delete(oldest.value);
        }
      }
      const kept: StoredNotice[] = [];
      const uiOnly: StoredNotice[] = [];
      const scopingOn = options.scopingEnabled?.() ?? true;
      for (const entry of stored) {
        // 订阅闸（q-runtime-notice-subscription-scoping）：环境/配置类 scope 只投递给
        // **已订阅**该 scope 的会话；safety 告警豁免（PM 裁决：安全告警的价值在全员可见）。
        // 被挡下的通知不注入，但事件流与 JSONL 落盘照旧（通知不是唯一记录）。
        const scopeName = entry.notice.scope;
        const subscribed =
          options.isSubscribed === undefined ||
          ctx.session_id === undefined ||
          ctx.session_id === ''
            ? false
            : options.isSubscribed(ctx.session_id, scopeName);
        if (
          !shouldDeliverScopedNotice({
            scope: scopeName,
            safety: entry.safety === true,
            scopingEnabled: scopingOn,
            subscribed,
          })
        ) {
          void options.log
            ?.write({
              ts: new Date(entry.ts).toISOString(),
              event_id: entry.notice.event_id ?? '',
              scope: scopeName,
              ok: entry.notice.ok,
              summary: entry.notice.summary,
              ...(entry.notice.details !== undefined ? { details: entry.notice.details } : {}),
              suppressed: 'unsubscribed',
            })
            .catch(() => {});
          continue;
        }
        // 正文就是身份：同一次 run 里同样的块只注入一次（多行 details 全等才算同一条）。
        const block = formatNoticeLine(entry.notice);
        if (seen !== undefined) {
          if (seen.has(block)) continue;
          seen.add(block);
        }
        // P2 轴 C：ui-only ⇒ 只落 UI 卡事实（下方 emit），不进模型上下文。游标已推进。
        // **安全例外**（②-d，D5）：safety 告警豁免 ui-only 收窄——模型必须收到
        // （危险变更同批把 channels 设 ui-only 静默模型面告警的攻击形状在此被旁路）。
        if (entry.safety !== true && options.channel?.(entry.notice.scope) === 'ui-only') {
          uiOnly.push(entry);
        } else kept.push(entry);
      }
      // ui-only 卡：按 scope 分组（与注入同口径，单 scope 一条），经 ctx.emitFact 落
      // message.injected 事实 ⇒ Web 既有投影渲染 EnvCard（live + 回放）。缺省 emitFact
      // （旧 core / 裸宿主）⇒ 回退注入（model+ui 现状，additive 兼容）。
      if (uiOnly.length > 0 && ctx.emitFact !== undefined) {
        const uiGroups = new Map<string, StoredNotice[]>();
        for (const entry of uiOnly) {
          const bucket = uiGroups.get(entry.notice.scope);
          if (bucket === undefined) uiGroups.set(entry.notice.scope, [entry]);
          else bucket.push(entry);
        }
        const uiRunId = typeof ctx.run_id === 'string' ? ctx.run_id : '';
        for (const entries of uiGroups.values()) {
          const text = formatNotices(entries.map((entry) => entry.notice));
          if (text === '') continue;
          // q-pii-redaction-unify：ui-only 卡不进模型上下文（不经 append 闸），
          // 但事实事件会落 journal / 时间线——外部内容（wake 摘要等）同样过
          // 同一 vault.protect，真值不进事件载荷（只增不减遮蔽覆盖）。
          const maskedText = getPiiVault().protect(text, ctx.session_id ?? '').text;
          const timestamp = Date.now();
          const message: Message = {
            role: 'user',
            name: 'vessel:notice',
            content: maskedText,
            timestamp,
            message_id: noticeMessageIdOf(uiRunId === '' ? 'notice' : uiRunId, timestamp),
          };
          ctx.emitFact({
            type: 'message.injected',
            run_id: uiRunId,
            data: { run_id: uiRunId, session_id: ctx.session_id, message },
            ts: timestamp,
          });
        }
      }
      if (kept.length === 0) return;
      // 只对**已取出的那批**按 scope 优先级稳定排序（同 rank 保持游标序）。
      // takeStored 的 FIFO 选择与游标推进不动：低优先级通知不丢，只是排后。
      kept.sort((a, b) => noticeScopeRank(a.notice.scope) - noticeScopeRank(b.notice.scope));
      // 单 scope 不变量（P1）：按 scope 分组，每个 scope 一条 vessel:notice。
      // kept 已按优先级排序 ⇒ Map 插入序 = 组优先级序；组内保持游标序。
      const groups = new Map<string, StoredNotice[]>();
      for (const entry of kept) {
        const bucket = groups.get(entry.notice.scope);
        if (bucket === undefined) groups.set(entry.notice.scope, [entry]);
        else bucket.push(entry);
      }
      // 24 行预算跨组共享：首行永远保留（不丢通知），details 按剩余预算截断
      // （与单卡同口径，被省的行用 `· +N more` 报出）。高优先级组先花预算。
      let budget = NOTICE_LINES_MAX;
      const messages: Message[] = [];
      const injected: StoredNotice[][] = [];
      for (const entries of groups.values()) {
        const text = formatNotices(
          entries.map((entry) => entry.notice),
          Math.max(0, budget),
        );
        if (text === '') continue;
        budget -= text.split('\n').length;
        messages.push({
          role: 'user',
          name: 'vessel:notice',
          content: text,
          timestamp: Date.now(),
        });
        injected.push(entries);
      }
      if (messages.length === 0) return;
      ctx.messages = [...(ctx.messages ?? []), ...messages];
      // 顺序固定：先挂消息（模型的输入已经在手），再 best-effort 逐组落事件。
      for (const entries of injected) {
        await recordInjection(options.eventLog, ctx, entries);
      }
    },
  };
}

/**
 * 注入事件：`{scope, count, members, notice_ids}` 进 `data`，`session_id` / `run_id`
 * 落在事件信封（`events.ndjson` 的顶层字段，与其它事件同口径）。
 *
 * P1 起按 scope 拆消息，每次调用只承载**一个** scope 组 ⇒ `scope` 即该组 scope
 * （不再出现 `mixed`）。事件日志任何异常都吞掉：诊断信息不该反过来打断用户这一轮。
 */
async function recordInjection(
  eventLog: SessionEventLogPort | undefined,
  ctx: HookContext,
  stored: readonly StoredNotice[],
): Promise<void> {
  if (eventLog === undefined) return;
  const sessionId = ctx.session_id;
  if (sessionId === undefined || sessionId === '') return;
  const scope = stored[0]?.notice.scope ?? 'context';
  const members = stored.flatMap((entry) => entry.meta?.members ?? []);
  try {
    await eventLog.append({
      session_id: sessionId,
      run_id: ctx.run_id,
      type: NOTICE_INJECTED_EVENT,
      ts: Date.now(),
      data: {
        scope,
        count: stored.length,
        members,
        notice_ids: stored.map((entry) => entry.id),
      },
    });
  } catch {
    // best-effort：注入已经生效，落事件失败不该冒泡到这一轮。
  }
}
