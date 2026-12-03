/**
 * basic-tools 写协调表面记录 + 写锁临界区（W1-3 纯移动自 index.ts，零行为变更）：
 * lock / conflict 环境卡与 edit/write 共用的 runWithWriteLock。
 */

import type {
  EnvCadence,
  EnvChannel,
  Hook,
  HookContext,
  Message,
  ToolContext,
} from '@vessel-agent/core';
import { ENV_CARD_DETAIL_MARK, HookType } from '@vessel-agent/core';
import type { BasicToolsConfig } from './config.js';
import { resolveCallCwd } from './path-boundary.js';
import {
  ASYNC_NOTICE_MESSAGE_NAME,
  boundToolOutput,
  CANCELLED_TEXT,
  oneLineText,
} from './shared.js';
import { acquireWriteLock, type WriteLock, WriteLockError, writeLockPath } from './write-lock.js';

// ── 写协调表面记录（lock / conflict） ────────────────────────────────
//
// 注入粒度框架 M3：写锁争用 / expected_content 并发冲突这两类「写协调事实」除了照旧折进
// 工具错误文本，还额外记一条表面条目，在下一次 LLM 请求前以 `vessel:notice` 环境卡注入
// （与 async bash / doc-subscription 同一条通道）。**工具失败语义不变**：记录点仍返回原
// 错误文本，卡是 additive 表面（今天这两类事实没有卡 ⇒ 非回归）。
//
// scope 词是跨包契约的字面量副本（插件不 import agent）：必须与
// `packages/agent/src/env-info-scope.ts` 的 ENV_INFO_SCOPES 逐字相同，
// Web 的 `env-notice.ts` 按行首 token 认 scope、按行首标记认明细行。改 scope 词须人工核对 agent 侧；
// 明细标记派生 core 契约叶 ENV_CARD_DETAIL_MARK（L3-04 单源，与 agent ENV_INFO_DETAIL_MARK 同源）。

/** 环境信息 scope 词：工作区写锁争用 / 超时 / 不可用 */
export const WRITE_LOCK_SCOPE = 'lock';

/** 环境信息 scope 词：expected_content 并发修改冲突 */
export const WRITE_CONFLICT_SCOPE = 'conflict';

/**
 * basic-tools 插件产出的 env scope 词表（③F3 单源：谁知道产词谁声明）。
 *
 * 装配层（src/plugin/plugin-config.ts ENV_GRANULARITY_SCOPES）import 本表派生
 * envGranularity / envChannels 注入（src→plugins 合法向）；install 仍只读字面量。
 * 现态产词 = 写协调 lock / conflict 两词（bash-job 是固定推送 wake 源，
 * 不走 envGranularity gate，不入本表）。
 */
export const ENV_SCOPES = [WRITE_LOCK_SCOPE, WRITE_CONFLICT_SCOPE] as const;

/** 明细行标记：两个空格 + `·` —— 派生 core 契约叶 ENV_CARD_DETAIL_MARK（L3-04 单源） */
const ENV_DETAIL_MARK = ENV_CARD_DETAIL_MARK;

/** 写协调通知的 hook 注册名（幂等注册用，口径同 ASYNC_BASH_NOTICE_HOOK） */
export const WRITE_COORD_NOTICE_HOOK = 'write-coord-notice';

/** 一张卡最多带几条明细（与 agent ENV_INFO_DETAILS_MAX 同）；超出折 `+N more` */
const WRITE_COORD_DETAILS_MAX = 10;

/** 未注入条目的保留时长（ASYNC_RECORD_TTL_MS 同口径）：会话不再跑时事实仍在工具结果里，丢内存副本不算丢事实 */
const COORD_RECORD_TTL_MS = 60 * 60_000;

/** 已注入条目每会话只留最近这么多条（MAX_ASYNC_RECORDS 同口径）——它们是签名去重记忆，上限只淘汰已送达的 */
const MAX_COORD_RECORDS = 16;

/** lock 卡摘要（统一字面量；具体锁路径 / 错误进明细行） */
export const WRITE_LOCK_SUMMARY = 'write lock contention or lock unavailable; write not performed';

/** conflict 卡摘要（统一字面量；具体路径 / 字节数进明细行） */
export const WRITE_CONFLICT_SUMMARY =
  'concurrent modification conflict; write not performed (expected_content mismatch)';

/** 一条待注入的写协调事实 */
interface PendingCoordNotice {
  scope: typeof WRITE_LOCK_SCOPE | typeof WRITE_CONFLICT_SCOPE;
  summary: string;
  details: string[];
  /** 去重签名（同签名只注入一次） */
  signature: string;
  ts: number;
  /** 已注入过；announced 条目留在缓冲里作签名去重记忆，受 MAX_COORD_RECORDS 裁剪 */
  announced?: boolean;
}

/**
 * 待注入条目的唯一持有者：**进程级**（asyncJobs 同理）——热应用用旁路 host 反复 install，
 * 状态跟安装实例走会让记录落在 hook 永远看不到的表里。键 = session_id ?? '_'。
 */
const pendingCoordNotices = new Map<string, PendingCoordNotice[]>();

function coordSessionKey(sessionId: string | undefined): string {
  return sessionId ?? '_';
}

/**
 * 裁剪（pruneAsyncJobs 同形，两条常量上界）：
 * 1) 未注入条目超过 COORD_RECORD_TTL_MS 过期；
 * 2) 已注入（announced）条目每会话只留最近 MAX_COORD_RECORDS 条。
 * 未注入条目不受 MAX 裁剪 —— 「事实还没送到模型」不因保留上限而丢。
 */
function pruneCoordNotices(): void {
  const now = Date.now();
  for (const [key, entries] of pendingCoordNotices) {
    const announced = entries.filter((entry) => entry.announced === true);
    let droppedOldest: Set<PendingCoordNotice> | undefined;
    const excess = announced.length - MAX_COORD_RECORDS;
    if (excess > 0) {
      announced.sort((left, right) => left.ts - right.ts);
      droppedOldest = new Set(announced.slice(0, excess));
    }
    const kept = entries.filter((entry) => {
      if (droppedOldest?.has(entry) === true) return false;
      if (entry.announced === true) return true;
      return now - entry.ts <= COORD_RECORD_TTL_MS;
    });
    if (kept.length === 0) pendingCoordNotices.delete(key);
    else if (kept.length !== entries.length) pendingCoordNotices.set(key, kept);
  }
}

/** 记一条写协调事实（工具失败点调用；不改工具返回值）。 */
export function recordCoordNotice(
  sessionId: string | undefined,
  entry: Pick<PendingCoordNotice, 'scope' | 'summary' | 'details' | 'signature'>,
): void {
  const key = coordSessionKey(sessionId);
  const entries = pendingCoordNotices.get(key) ?? [];
  entries.push({ ...entry, ts: Date.now() });
  pendingCoordNotices.set(key, entries);
  pruneCoordNotices();
}

/** 一张卡的草稿（drain 时按 scope 聚合；每 scope 一条消息，混 scope 不合并） */
interface CoordCardDraft {
  summary: string;
  details: string[];
  events: number;
}

/**
 * 排空本会话待注入条目：**按条目 scope 的 cadence 过滤**（cadence 缺省 request）——
 * `cadence==='run' && requestIndex>0` 的条目跳过、留在缓冲（下个 run 首请求再 drain），
 * 其余 drain。gate 在 drain 而不是记录点：记录是工具侧事实，节奏只决定何时上表面，不丢事实。
 *
 * 签名去重：同签名只注入一次（announced 标记；缓冲里的 announced 条目是去重记忆）。
 * 返回的每张卡是一个 scope 的完整正文（formatEnvInfo 形状字面量拼）。
 */
function takeWriteCoordNotices(
  sessionId: string | undefined,
  granularity: Record<string, EnvCadence> | undefined,
  requestIndex: number,
): { scope: string; content: string }[] {
  const entries = pendingCoordNotices.get(coordSessionKey(sessionId));
  if (entries === undefined || entries.length === 0) return [];
  const announcedSignatures = new Set<string>();
  for (const entry of entries) {
    if (entry.announced === true) announcedSignatures.add(entry.signature);
  }
  const byScope = new Map<string, CoordCardDraft>();
  for (const entry of entries) {
    if (entry.announced === true) continue;
    const cadence = granularity?.[entry.scope] ?? 'request';
    if (cadence === 'run' && requestIndex > 0) continue;
    entry.announced = true;
    // off（P2 轴 A）：整段静默——消费掉（announced）但不产卡、不注入。
    if (cadence === 'off') continue;
    if (announcedSignatures.has(entry.signature)) continue;
    announcedSignatures.add(entry.signature);
    const draft = byScope.get(entry.scope) ?? { summary: entry.summary, details: [], events: 0 };
    draft.details.push(...entry.details);
    draft.events += 1;
    byScope.set(entry.scope, draft);
  }
  const cards: { scope: string; content: string }[] = [];
  for (const [scope, draft] of byScope) {
    // 首行 `scope: 摘要`（多事件带计数），明细行 `  · `；明细超预算折 `+N more`。
    const head =
      draft.events > 1
        ? `${scope}: ${draft.summary} (${draft.events} events)`
        : `${scope}: ${draft.summary}`;
    const kept = draft.details.slice(0, WRITE_COORD_DETAILS_MAX);
    const dropped = draft.details.length - kept.length;
    const lines = kept.map((detail) => `${ENV_DETAIL_MARK}${detail}`);
    if (dropped > 0) lines.push(`${ENV_DETAIL_MARK}+${dropped} more`);
    cards.push({ scope, content: [head, ...lines].join('\n') });
  }
  pruneCoordNotices();
  return cards;
}

/**
 * 写协调通知的 BeforeLlm hook：把 lock / conflict 表面记录作为 `vessel:notice` 环境卡
 * 追加到本次请求（每 scope 一条消息）。**每请求都跑**，cadence 过滤在 drain 内按条目
 * scope 生效（lock / conflict 可各配不同节奏，整 hook 早退会吞掉另一 scope 的卡）。
 * priority 165：排在 async bash（160）之后 —— 写协调是更近的工具侧事实，更靠近本轮请求。
 */
export function createWriteCoordNoticeHook(
  granularity?: Record<string, EnvCadence>,
  channels?: Record<string, EnvChannel>,
): Hook {
  return {
    name: WRITE_COORD_NOTICE_HOOK,
    type: HookType.BeforeLlm,
    priority: 165,
    run: async (ctx: HookContext): Promise<void> => {
      const cards = takeWriteCoordNotices(ctx.session_id, granularity, ctx.request_index ?? 0);
      if (cards.length === 0) return;
      const timestamp = Date.now();
      const injected: Message[] = [];
      for (const card of cards) {
        // P2 轴 C：ui-only ⇒ 只落 UI 卡事实（message.injected），不写 ctx.messages。
        // 缺省 emitFact（旧 core / 裸宿主）⇒ 回退注入（model+ui 现状，additive）。
        if (channels?.[card.scope] === 'ui-only' && ctx.emitFact !== undefined) {
          ctx.emitFact({
            type: 'message.injected',
            run_id: ctx.run_id,
            data: {
              run_id: ctx.run_id,
              session_id: ctx.session_id,
              message: {
                role: 'user',
                name: ASYNC_NOTICE_MESSAGE_NAME,
                content: card.content,
                timestamp,
                message_id: `${ctx.run_id}:notice:${String(timestamp)}:${card.scope}`,
              },
            },
            ts: timestamp,
          });
          continue;
        }
        injected.push({
          role: 'user',
          name: ASYNC_NOTICE_MESSAGE_NAME,
          content: card.content,
          timestamp,
        });
      }
      if (injected.length > 0) ctx.messages = [...(ctx.messages ?? []), ...injected];
    },
  };
}

/**
 * edit/write 共用：写临界区前持工作区写锁，临界区后释放（蜂群 Phase 1 第三重保险）。
 * action 是同步临界区（读→比对→写），在锁内求值；锁获取/释放是异步边缘，不阻塞事件循环。
 * 锁失败折稳定错误文本（run 继续）；取消优先（与 editFile/writeFileText 内部口径一致）。
 */
export async function runWithWriteLock(
  config: BasicToolsConfig,
  ctx: ToolContext,
  tool: string,
  action: () => string,
): Promise<string> {
  const baseCwd = resolveCallCwd(config, ctx.cwd);
  let lock: WriteLock;
  try {
    lock = await acquireWriteLock(baseCwd.path, ctx.signal);
  } catch (error) {
    if (ctx.signal?.aborted) return CANCELLED_TEXT;
    // 表面记录（additive）：锁争用 / 不可用是环境事实，下次请求前注入 lock 卡；
    // 工具失败语义不变，仍返回原错误文本。holder 身份不在 WriteLockError 上，不可得则不写。
    // S14：writeLockPath 含 realpath 归一，可能失败（如目录不存在）——表面记录 best-effort：
    // 失败时记原始 baseCwd（仅诊断）；锁仲裁路径恒走 writeLockPath 单产地，此处不拼第二份字面量。
    let lockPath: string;
    try {
      lockPath = writeLockPath(baseCwd.path);
    } catch {
      lockPath = baseCwd.path;
    }
    const errorClass = error instanceof Error ? error.name : 'Error';
    recordCoordNotice(ctx.session_id, {
      scope: WRITE_LOCK_SCOPE,
      summary: WRITE_LOCK_SUMMARY,
      details: [
        `lock: ${lockPath}`,
        `error: ${errorClass}: ${oneLineText(error instanceof Error ? error.message : String(error))}`,
      ],
      signature: `${WRITE_LOCK_SCOPE}|${lockPath}|${errorClass}`,
    });
    return error instanceof WriteLockError
      ? error.message
      : `错误：写入锁获取失败：${String(error)}`;
  }
  try {
    return await boundToolOutput(ctx, tool, action());
  } finally {
    await lock.release();
  }
}
