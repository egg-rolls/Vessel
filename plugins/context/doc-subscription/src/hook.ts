/**
 * @vessel-agent/doc-subscription - BeforeLlm 变更通知
 * @module @vessel-agent/doc-subscription/hook
 *
 * 默认每个 run 的第一次 BeforeLlm 检查一次订阅文件（`envGranularity.files='request'` 时
 * 每请求检查），向 `ctx.messages` 追加一条
 * **只含元数据**的持久化尾部消息（`role: user` + `name: 'vessel:notice'`，正文首行
 * `files: …`，明细行 `  · …`），不改写 system、不再经 `HookResult.additionalContext` 注入。
 *
 * 为什么走 `vessel:notice` 而不是自造一个 kind（0.51 及以前是 `vessel:subscription`）：
 * 「模型需要知道的改变」只有一类东西 —— 环境信息（同一通道、同一张 Web 卡，scope 决定
 * 卡头标签）。文件变更就是其中一个 scope（`files`），自造 kind 等于在模型上下文里开第二种
 * 卡片形态。代价是**可见性变了**：以前订阅通知跟随 `ui.showInternalEvents`（默认隐藏），
 * 现在默认可见、渲染成「文件变更」环境卡 —— 这是有意的（订阅是用户自己开的）。老会话里的
 * `vessel:subscription` 消息不做特判，走「未登记 kind」的兜底渲染，仍是可读卡。
 *
 * - 通知默认只列 path、id、rev、bytes；**有 read 引用的条目**走 line-level 观察：
 *   内容锚重定位 + 范围 diff，第一个（path 序）line-level 变化条目可带 `  · <diff line>`
 *   明细行（行/字节预算见 notice.ts）；任一 ref 无 text / 锚歧义 / diff 超限 ⇒ 整文件兜底。
 * - 通知写入后推进 `notified_rev`，同一 rev 不再重复通知；全部 ref 未变 ⇒ 只刷新观察值，
 *   notified_rev 不动（下 run 幂等重查）。
 * - health 源（q-health-subscription，additive）：`source:'health'` 条目读宿主落的
 *   快照文件（health.ts），签名（reachable/version/started_at/node_id）变化 ⇒ 独立
 *   `health:` 通知（同一 vessel:notice 通道）；节奏 envGranularity.health 独立 gate。
 * - 整文件正文只在模型显式调用 `subscribe inspect` 时返回，届时才推进 `seen_rev`。
 * - 观察循环前先消费会话壳清除集合（lifecycle.ts，每 run 一次）：read 引用释放 / 过期；
 *   与观察循环合并落盘（每 run 一次 load/save）。
 * - 文件正文不进入 trace / 日志（插件不主动写）。
 */

import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { evaluatePath, type PathBoundary, splitLines } from '@vessel-agent/basic-tools';
import type { Hook, HookContext, HookResult } from '@vessel-agent/core';
import {
  type AgentSnapshot,
  agentSignature,
  agentSubscriptionKey,
  isLocalAgentTarget,
  readAgentSnapshot,
} from './agent.js';
import {
  type DocSubscriptionConfig,
  REGISTERED_SCRIPT_SCOPES,
  type ScriptSchedule,
  type ScriptSpec,
  scriptSpecFor,
} from './config.js';
import { splitDisplayLines, unifiedDiff } from './diff.js';
import { type DirectoryPort, observeDirectoryEntry } from './directory.js';
import type { AgentRegistryState } from './friend-edges.js';
import {
  type HealthSnapshot,
  healthSignature,
  healthSubscriptionKey,
  readHealthSnapshot,
} from './health.js';
import { directorySubscriptionKey, teamLogSubscriptionKey } from './implicit.js';
import { consumeClearedToolResults } from './lifecycle.js';
import {
  formatAgentNotice,
  formatDirectoryNotice,
  formatHealthNotice,
  formatOnceRemovedNotice,
  formatScriptNotice,
  formatSubscriptionNotice,
  formatTeamLogNotice,
  type OnceRemovedEntry,
  type ScriptNoticeEntry,
  SUBSCRIPTION_NOTICE_DETAILS_MAX,
  SUBSCRIPTION_NOTICE_MESSAGE_NAME,
  type SubscriptionNoticeContent,
} from './notice.js';
import { ScriptRunner, scriptFlightKey, scriptSubscriptionKey } from './script.js';
import type {
  ReadRef,
  ScriptEntryState,
  SessionSubscriptionState,
  SubscriptionEntry,
  SubscriptionStore,
} from './store.js';
import { observeTeamLogEntry, type TeamLogPort } from './team-log.js';
// once 自动移除复用既有 remove 纯决策单源（feat/subscribe-once；不造第二删除链）。
// 与 tool.ts 的 import 互为函数级引用（双方顶层均无对方求值依赖），ESM 循环安全。
import { removeSubscriptionEntry } from './tool.js';
import { type WakeDispatchPort, wakeWatchesFromEntries } from './wake.js';

/** 与 read 工具同口径的单文件上限 */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

/** 单 run 处理的 run_id 上限；超过即清空（只影响“每 run 一次”的去重精度） */
const MAX_TRACKED_RUNS = 1000;

/** 单条通知最多列出的文件数；其余用 and N more 概括（口径见 notice.ts） */
const MAX_NOTICE_ENTRIES = SUBSCRIPTION_NOTICE_DETAILS_MAX;

/** hook 依赖 */
export interface BeforeLlmHookDeps {
  boundary: PathBoundary;
  store: SubscriptionStore;
  config: DocSubscriptionConfig;
  /**
   * live 配置 getter（q-subscription-script，hot-gate 同族修复）：装配层注入，
   * 每次 run 求值 ⇒ cadence / channel / scripts 热改即时生效；成员 runtime 复制
   * 父 hook 引用后读的也是活配置（非 install 快照）。缺省 ⇒ 回落 config 快照。
   */
  liveConfig?: () => DocSubscriptionConfig;
  /** script 源执行器（q-subscription-script）；缺省 ⇒ 本 hook 自建一份 */
  runner?: ScriptRunner;
  /** team-log 源端口（q-sub-unify-p2 M6，装配注入）；缺省 ⇒ 无观察（零回归） */
  teamLog?: TeamLogPort;
  /** directory 源端口（F3 D1，装配注入）；缺省 ⇒ 无观察（零回归） */
  directory?: DirectoryPort;
  /**
   * 注册态读（q-subscription-lifecycle B3 N2，装配经 agentEvents 端口注入）：
   * evaluateTargetDeath 的 registry-missing 判据（§6.1）用；缺省 ⇒ 无此判据（零回归）。
   * undefined = 读失败 / private fail-closed ⇒ 不判死。
   */
  registryStateOf?: (
    memberId: string,
  ) => Promise<AgentRegistryState | undefined> | AgentRegistryState | undefined;
  /**
   * wake 投递端口（q-subscription-wake，additive·**缺省不注入 ⇒ 整条 wake 路径休眠**）。
   * 只有装配方显式注入 + `wakeScopes` 非空时才会被调用；`ambient` 环境注入分支一字未改。
   */
  wake?: WakeDispatchPort;
  /** 允许走 wake 投递的源 scope 词（缺省空 ⇒ 没有源声明 `delivery: 'wake'`）。 */
  wakeScopes?: readonly string[];
}

/** 一次观察结果 */
interface Observation {
  rev: string;
  size: number;
  mtime_ms: number;
  /** 文件文本（仅文本、≤8MiB 且本次真正读了文件；便宜路径 / deleted / 超限 / 二进制不带） */
  text?: string;
}

/** 内容 hash */
function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** XML 属性值转义（& < > "） */
function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** rev 的短展示形态（通知里不暴露完整 hash） */
function shortRev(rev: string): string {
  if (rev === '') return 'never';
  if (rev === 'deleted') return 'deleted';
  if (rev.startsWith('too_large:')) return 'too_large';
  if (rev.startsWith('binary:'))
    return `binary:${rev.slice('binary:'.length, 'binary:'.length + 12)}`;
  return `sha256:${rev.slice(0, 12)}`;
}

/**
 * 单文件通知行：元数据；line-level 变化条目 additive 带 `lines="a-b"`（变化 ref 重定位范围并集）。
 * 来源可见（P1 origin）：last_writer 存在时附 `by="<短名>"`——member_id 优先、session_id 回退，
 * 取前 8 位（roster 全名解析候 Web 侧）；无 last_writer（旧状态 / 旁路写）不带 by=（零回归）。
 */
function noticeLine(entry: SubscriptionEntry, observation: Observation, lines?: string): string {
  const attrs = [
    `path="${escapeXmlAttr(entry.path)}"`,
    `id="${escapeXmlAttr(entry.id)}"`,
    `rev="${escapeXmlAttr(shortRev(observation.rev))}"`,
    `bytes="${observation.size}"`,
  ];
  if (lines !== undefined) attrs.push(`lines="${lines}"`);
  if (observation.rev === 'deleted') attrs.push('status="deleted"');
  else if (observation.rev.startsWith('too_large:')) attrs.push('status="too_large"');
  else if (observation.rev.startsWith('binary:')) attrs.push('status="binary"');
  if (entry.last_writer !== undefined) {
    const writer = entry.last_writer;
    attrs.push(`by="${escapeXmlAttr((writer.member_id ?? writer.session_id).slice(0, 8))}"`);
  }
  return `<file ${attrs.join(' ')} />`;
}

/**
 * 组装短通知。
 *
 * 「报哪几条」是本 hook 的事（边界 / 大小 / 二进制判定都在这边）；线格式交给 `notice.ts`：
 * 首行 `files: …` + 明细行 `  · …`，与 `tools:` / `identity:` 同形，Web 才认得出这是
 * 「文件变更」环境卡。`content` = 第一个 line-level 变化条目的 diff 明细（可缺省）。
 */
function buildNotice(lines: string[], total: number, content?: SubscriptionNoticeContent): string {
  return formatSubscriptionNotice(lines, total, content);
}

/** 有 reads 条目的 line-level 分析结果 */
type ReadsAnalysis =
  | { kind: 'unchanged'; reads: ReadRef[] }
  | { kind: 'line'; reads: ReadRef[]; diffLines: string[]; start: number; end: number }
  | { kind: 'fallback' };

/**
 * 逐 ref 内容锚重定位 + 范围 diff（CONTRACT-swarm-subscribe §4）。
 *
 * - oldLines = splitLines(ref.text)，在新文件行中找首尾行都匹配的候选；**恰 1 个**才重定位
 *   成功，0 或 >1 ⇒ 歧义 ⇒ 整条目整文件兜底（重复行多的文件漂移率待实测）。
 * - diff.text==='' ⇒ 范围未变：只更新 start/end；truncated ⇒ 整文件兜底；
 *   否则收集 diff 行并更新 ref.text/start/end。
 * - 任一 ref 无 text / 歧义 / truncated ⇒ fallback；ref 更新是**全有或全无**（兜底时不动 refs，
 *   旧锚仍是下次重定位的基准）。
 * - 全部 ref 未变 ⇒ unchanged（notified_rev 不动，下 run 幂等重查）。
 */
function analyzeReads(
  reads: readonly ReadRef[],
  text: string | undefined,
  config: DocSubscriptionConfig,
): ReadsAnalysis {
  if (text === undefined) return { kind: 'fallback' };
  const newLines = splitLines(text);
  const updated: ReadRef[] = [];
  const diffLines: string[] = [];
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (const ref of reads) {
    if (ref.text === undefined) return { kind: 'fallback' };
    const oldLines = splitLines(ref.text);
    const len = oldLines.length;
    if (len === 0 || len > newLines.length) return { kind: 'fallback' };
    let found = -1;
    let count = 0;
    for (let i = 0; i + len <= newLines.length; i += 1) {
      if (newLines[i] === oldLines[0] && newLines[i + len - 1] === oldLines[len - 1]) {
        count += 1;
        if (count > 1) break;
        found = i;
      }
    }
    if (count !== 1) return { kind: 'fallback' };
    const start = found + 1;
    const end = found + len;
    const newRangeText = newLines.slice(found, found + len).join('\n');
    const diff = unifiedDiff(ref.text, newRangeText, {
      maxBytes: config.maxDiffBytes,
      maxLines: config.maxDiffLines,
    });
    if (diff.text === '') {
      // 范围未变：只刷新位置；ref 对象尽量复用（调用方按引用判 reads 是否变化）。
      updated.push(start === ref.start && end === ref.end ? ref : { ...ref, start, end });
      continue;
    }
    if (diff.truncated) return { kind: 'fallback' };
    updated.push({ ...ref, text: newRangeText, start, end });
    diffLines.push(...diff.text.split('\n'));
    if (start < minStart) minStart = start;
    if (end > maxEnd) maxEnd = end;
  }
  if (diffLines.length === 0) return { kind: 'unchanged', reads: updated };
  return { kind: 'line', reads: updated, diffLines, start: minStart, end: maxEnd };
}

/**
 * 观察一个条目：边界、stat、大小、二进制、hash。
 * `undefined` = 跳过（边界拒绝 / 非普通文件 / 读取失败），不推进任何游标。
 */
export async function observeEntry(
  entry: SubscriptionEntry,
  deps: BeforeLlmHookDeps,
): Promise<Observation | undefined> {
  if (evaluatePath(entry.path, deps.boundary) !== 'allow') return undefined;

  let info: Stats | undefined;
  try {
    info = await stat(entry.path);
  } catch {
    info = undefined;
  }

  if (info === undefined || info.isDirectory()) {
    return { rev: 'deleted', size: 0, mtime_ms: 0 };
  }
  if (!info.isFile()) return undefined;

  // 便宜路径：stat 未变且**无待发通知**，不读文件。
  // rev ≠ notified_rev 意味着待处理的 line-level 重查（上次全部 ref 未变、notified_rev 没动），
  // 必须读内容才能重定位锚点 —— 走便宜路径会缺 text，被误判成整文件兜底通知。
  if (
    entry.rev !== '' &&
    entry.rev === entry.notified_rev &&
    info.mtimeMs === entry.mtime_ms &&
    info.size === entry.size
  ) {
    return { rev: entry.rev, size: entry.size, mtime_ms: entry.mtime_ms };
  }

  if (info.size > MAX_FILE_BYTES) {
    return {
      rev: `too_large:${info.size}:${info.mtimeMs}`,
      size: info.size,
      mtime_ms: info.mtimeMs,
    };
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(entry.path);
  } catch {
    return undefined;
  }
  const hash = sha256Hex(buffer);
  if (buffer.includes(0)) {
    return { rev: `binary:${hash}`, size: buffer.byteLength, mtime_ms: info.mtimeMs };
  }
  // 顺手给出文本（line-level 观察用；仅文本且 ≤8MiB —— 超限在上面已走 too_large）。
  return {
    rev: hash,
    size: buffer.byteLength,
    mtime_ms: info.mtimeMs,
    text: buffer.toString('utf-8'),
  };
}

/**
 * 死亡事实种类（q-subscription-lifecycle B1，architect 裁定：开放可扩展形状）。
 * B1 产出 deleted/closed/delisted 三种；B3（§6.1）扩展产出 'missing'（registry 确证
 * 缺失⇒死）——扩展只改评估函数单源，不触消费方接口（removeSubscriptionEntry /
 * bulk 循环 / dead_only 过滤均按「非 undefined ⇒ 死」消费）。
 */
/** 注：`'delisted'` 保留为**历史值**（旧状态可能仍持有）；脚本源已不再产出该值。 */
export type TargetDeathKind = 'deleted' | 'closed' | 'delisted' | 'missing';

/**
 * 死亡事实评估（q-subscription-lifecycle B1 单源，设计 §3.1/§5 S3/§14）：
 * remove 死目标真删 / bulk-prune / 过滤 remove 的调用方共用同一判据，不造第二套。
 * 层①观察 prune 用观察循环已算出的死亡事实（rev='deleted' / 快照 state='closed'），
 * 判据口径与本函数一致（file=stat ENOENT/目录；agent=快照 state；script=无除名死因）。
 * 返回 undefined = 不判死（活目标 / fail-closed）。
 *
 * fail-closed（宁保留不判死）：
 * - file：边界拒绝 / stat 非 ENOENT 失败（权限 / IO）⇒ 不判死；ENOENT / 目录 ⇒ 'deleted'
 *   （与 observeEntry rev='deleted' 同口径；observeEntry 把一切 stat 失败记 deleted 是
 *   通知侧现态，删除侧只认 ENOENT，更保守）。
 * - agent：快照 state='closed' ⇒ 'closed'；否则 registry **确证缺失** ⇒ 'missing'
 *   （B3 §6.1，仅本机目标——远端联邦地址本机 registry 必然无记录，判死会误杀远端订阅，
 *   D7 候 P3）；快照缺失 / 读失败 / private fail-closed / 注册态读失败 ⇒ 不判死。
 * - script：**不再有「除名」死因**（用户裁 2026-12-09 去白名单；脚本缺失在执行期报 not_found）。
 * - health down ≠ 死（节点重启瞬态）；team-log / directory / 隐式账本（inbox/bash-job/bus）无死亡判据 ⇒ undefined。
 */
export async function evaluateTargetDeath(
  entry: SubscriptionEntry,
  deps: BeforeLlmHookDeps,
): Promise<TargetDeathKind | undefined> {
  const source = entry.source ?? 'file';
  if (source === 'file') {
    if (evaluatePath(entry.path, deps.boundary) !== 'allow') return undefined;
    let info: Stats | undefined;
    try {
      info = await stat(entry.path);
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
        ? 'deleted'
        : undefined;
    }
    return info.isDirectory() ? 'deleted' : undefined;
  }
  if (source === 'agent') {
    const snapshot = await readAgentSnapshot(deps.config.stateDir, entry.path);
    if (snapshot?.state === 'closed') return 'closed';
    // §6.1 registry-missing（B3 单源扩展）：确证无记录 ⇒ 死；读错误 ≠ 缺失。
    // 判据 = 快照 closed OR registry 确证缺失；其余（alive / undefined / 读失败）不判死。
    if (deps.registryStateOf !== undefined && isLocalAgentTarget(entry.path)) {
      let registry: AgentRegistryState | undefined;
      try {
        registry = await deps.registryStateOf(entry.path);
      } catch {
        registry = undefined; // 读失败 ⇒ 不判死（fail-closed）
      }
      if (registry === 'missing') return 'missing';
    }
    return undefined;
  }
  // 用户裁 2026-12-09：脚本无白名单 ⇒ 不存在「除名」死因（脚本缺失在执行期报 not_found）。
  return undefined;
}

/**
 * 条目 → 注册表键（feat/subscribe-once）：与 store.normalizeState 同一键空间，
 * once 自动移除段链内定位用。file 源键 = entry.path（canonical path）；其余源各键
 * 函数单源，不造第二套键空间。隐式源（inbox/bash-job/bus）add 拒绝 once，不会到达。
 */
function subscriptionKeyOf(entry: SubscriptionEntry): string {
  const source = entry.source ?? 'file';
  if (source === 'health') return healthSubscriptionKey(entry.path);
  if (source === 'script') return scriptSubscriptionKey(entry.path);
  if (source === 'agent') return agentSubscriptionKey(entry.path);
  if (source === 'team-log') return teamLogSubscriptionKey(entry.path);
  if (source === 'directory') return directorySubscriptionKey();
  return entry.path;
}

/** 一条 once 自动移除记录（feat/subscribe-once）：键 + 通知素材 + 通道 scope 词。 */
interface OnceRemovalRecord {
  key: string;
  scope: string;
  metaLine: string;
  /** true = friend/implicit agent 按 D-4 保留 muted（消费标记已清，裁点②） */
  consumed: boolean;
}

/**
 * once 移除通知元数据行（feat/subscribe-once）：与各源变化通知行同族
 * （<file …/> / <node …/> / <agent …/> / <script …/> / <entry …/> / directory 目标），
 * additive once="fired"（真删）/ once="consumed"（friend D-4 保留 muted，裁点②）。
 * 只报元数据不报正文（与变化通知同口径）。
 */
function onceRemovalMetaLine(entry: SubscriptionEntry, consumed: boolean): string {
  const mark = consumed ? 'consumed' : 'fired';
  const source = entry.source ?? 'file';
  if (source === 'health') {
    return `<node target="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" once="${mark}" />`;
  }
  if (source === 'agent') {
    return `<agent target="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" once="${mark}" />`;
  }
  if (source === 'script') {
    return `<script name="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" once="${mark}" />`;
  }
  if (source === 'team-log') {
    return `<entry team="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" once="${mark}" />`;
  }
  if (source === 'directory') {
    return `<directory target="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" once="${mark}" />`;
  }
  return `<file path="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" once="${mark}" />`;
}

/**
 * 观察侧自改抑制判定（设计 §2.3，sameOrigin 跳过）。
 *
 * 即将通知的变更恰是本 session/agent 最近一次写入的内容（观察 rev === last_writer.rev）
 * 且写入者与自身同源 ⇒ 跳过通知、静默推进 notified_rev（自改不提示，用户裁定）。
 * 身份以 member_id 为主键（跨 body 稳定）、缺省回退 session_id —— 与 tool.ts sameOrigin
 * 的「同源」语义一致；观察侧没有第二个写入事件可逐字段比 tool/session，故按身份标量判等。
 * 无 last_writer（旧状态 / bash 等旁路写）⇒ false ⇒ 照常通知（外部改动）。
 */
function isSelfWrite(
  entry: SubscriptionEntry,
  observedRev: string,
  agentId: string | undefined,
  sessionId: string,
): boolean {
  const writer = entry.last_writer;
  if (writer === undefined) return false;
  if (observedRev !== writer.rev) return false;
  return (writer.member_id ?? writer.session_id) === (agentId ?? sessionId);
}

/**
 * health 源观察（q-health-subscription）：读宿主落的快照文件，算变化签名。
 * `undefined` = 跳过（快照缺失 / 读失败），不推进任何游标（与文件读失败同语义）。
 * 探测本身在宿主侧（node-health-watch）；插件只消费事实，不 import 宿主模块。
 */
export async function observeHealthEntry(
  entry: SubscriptionEntry,
  deps: BeforeLlmHookDeps,
): Promise<{ rev: string; snapshot: HealthSnapshot } | undefined> {
  const snapshot = await readHealthSnapshot(deps.config.stateDir, entry.path);
  if (snapshot === undefined) return undefined;
  return { rev: healthSignature(snapshot), snapshot };
}

/**
 * 单 node 通知行：元数据（与文件 `<file … />` 同族）。status=up/down 是核心信号；
 * version / started_at / node_id / name / error 只在快照有时附带（additive）。
 */
function healthNoticeLine(entry: SubscriptionEntry, snapshot: HealthSnapshot): string {
  const attrs = [
    `target="${escapeXmlAttr(entry.path)}"`,
    `id="${escapeXmlAttr(entry.id)}"`,
    `status="${snapshot.reachable ? 'up' : 'down'}"`,
  ];
  if (snapshot.version !== undefined) attrs.push(`version="${escapeXmlAttr(snapshot.version)}"`);
  if (snapshot.started_at !== undefined) attrs.push(`started_at="${snapshot.started_at}"`);
  if (snapshot.node_id !== undefined) attrs.push(`node_id="${escapeXmlAttr(snapshot.node_id)}"`);
  if (snapshot.name !== undefined) attrs.push(`name="${escapeXmlAttr(snapshot.name)}"`);
  if (snapshot.error !== undefined) attrs.push(`error="${escapeXmlAttr(snapshot.error)}"`);
  return `<node ${attrs.join(' ')} />`;
}

/**
 * agent 源观察（q-sub-unify-p1）：读宿主落的活动快照文件，算变化签名。
 * `undefined` = 跳过（快照缺失 / 读失败 / private fail-closed 无快照），不推进任何游标。
 * 探测本身在宿主侧（agent-activity-watch 双流）；插件只消费事实，不 import 宿主模块。
 */
export async function observeAgentEntry(
  entry: SubscriptionEntry,
  deps: BeforeLlmHookDeps,
): Promise<{ rev: string; snapshot: AgentSnapshot } | undefined> {
  const snapshot = await readAgentSnapshot(deps.config.stateDir, entry.path);
  if (snapshot === undefined) return undefined;
  return { rev: agentSignature(snapshot), snapshot };
}

/**
 * 单 agent 通知行：元数据（与文件 `<file … />` / health `<node … />` 同族）。
 * state/presence 是核心信号；role / last_run_ts / name / team_id 只在快照有时附带。
 */
function agentNoticeLine(entry: SubscriptionEntry, snapshot: AgentSnapshot): string {
  const attrs = [
    `target="${escapeXmlAttr(entry.path)}"`,
    `id="${escapeXmlAttr(entry.id)}"`,
    `state="${escapeXmlAttr(snapshot.state ?? '-')}"`,
  ];
  if (snapshot.presence !== undefined) attrs.push(`presence="${escapeXmlAttr(snapshot.presence)}"`);
  if (snapshot.role !== undefined) attrs.push(`role="${escapeXmlAttr(snapshot.role)}"`);
  if (snapshot.last_run_ts !== undefined) attrs.push(`last_run_ts="${snapshot.last_run_ts}"`);
  if (snapshot.name !== undefined) attrs.push(`name="${escapeXmlAttr(snapshot.name)}"`);
  if (snapshot.team_id !== undefined) attrs.push(`team_id="${escapeXmlAttr(snapshot.team_id)}"`);
  return `<agent ${attrs.join(' ')} />`;
}

/** script 源单条目处理结果 */
export interface ScriptProcessOutcome {
  /** 更新后的条目（无变化时原引用） */
  entry: SubscriptionEntry;
  /** 需要投递的通知素材（空抑制 / diff 空 / 非零 exit 时缺省） */
  notice?: ScriptNoticeEntry;
  /** 是否有状态变化需要落盘 */
  dirty: boolean;
}

/**
 * script 源单条目处理（q-subscription-script，设计 §2.3/§2.4）：
 * drain 已完成结果（只读，绝不等待子进程）→ 空抑制 / diff 去重 / 首次全量 →
 * 按 schedule 发起下一次 kickoff（fire-and-forget，单飞由 runner 保证）。
 *
 * - 非零 exit / 超时 / spawn 失败：P0 静默记录 last_exit（不出卡；连续失败限频错误卡 P1）。
 * - 空 stdout：静默推进 rev='empty'（问题消失不出卡；再次出现按首次全量重投）。
 * - diff 模式：与上一版成功 stdout（entry.snapshot）做 unifiedDiff；空 diff 只刷新观察值。
 * - full 模式 / 首次（无 snapshot）：全量投递（裁点 2：存量问题立刻可见）。
 * - snapshot 只在 ≤ maxFullBytes 时存（diff 基准 + inspect 正文，与 file 源同口径）。
 */
export function processScriptEntry(
  entry: SubscriptionEntry,
  spec: ScriptSpec | undefined,
  runner: ScriptRunner,
  sessionId: string,
  config: DocSubscriptionConfig,
  now: number,
  kickoffDue: boolean,
): ScriptProcessOutcome {
  const key = scriptFlightKey(sessionId, entry.path);
  let next = entry;
  let dirty = false;
  let notice: ScriptNoticeEntry | undefined;

  for (const result of runner.drain(key)) {
    const scriptState: ScriptEntryState = {
      name: entry.path,
      last_started_at: result.startedAt,
      last_exit: result.exit,
      last_duration_ms: result.durationMs,
      ...(result.error !== undefined ? { last_error: result.error } : {}),
    };
    const previousExit = entry.script?.last_exit;
    next = { ...next, script: scriptState };
    dirty = true;
    // 用户裁 2026-12-09：**文件不存在 ⇒ 订阅成功但首次执行明写 not_found（不静默）**。
    // ScriptRunner 对 `bun run <name>` 缺文件会产 `script not_found: <path>`  stdout（exit 2）；
    // 这里把**首次**出现转成一张明写卡（同一状态重复不再刷屏），其余非零 exit 仍只记事实。
    if (
      result.stdout.startsWith('script not_found:') &&
      (previousExit === undefined || previousExit !== 2)
    ) {
      notice = {
        name: entry.path,
        scope: spec?.scope ?? 'script',
        metaLine: `<script name="${escapeXmlAttr(entry.path)}" exit="not_found" />`,
        contentLines: splitDisplayLines(result.stdout),
        maxBytes: config.maxTotalBytesPerRun,
      };
    }
    // 非零 exit / 超时 / spawn 失败：只记执行事实，不动游标 / snapshot（P0 静默）。
    if (result.exit !== 0 || result.timedOut) continue;

    const text = result.stdout;
    const bytes = Buffer.byteLength(text, 'utf-8');
    if (text.trim() === '') {
      // 空抑制：无输出不出卡；清 snapshot（问题消失），游标推进 'empty' 哨兵。
      const emptied: SubscriptionEntry = {
        ...next,
        rev: 'empty',
        notified_rev: 'empty',
        size: 0,
        mtime_ms: result.completedAt,
        notified_at: now,
      };
      delete emptied.snapshot;
      next = emptied;
      continue;
    }

    const rev = sha256Hex(Buffer.from(text, 'utf-8'));
    const outputMode = spec?.output ?? 'diff';
    let change: 'full' | 'diff' = 'full';
    let contentLines: string[] = splitDisplayLines(text);
    if (outputMode === 'diff' && next.snapshot !== undefined) {
      const diff = unifiedDiff(next.snapshot, text, {
        maxBytes: config.maxDiffBytes,
        maxLines: config.maxDiffLines,
      });
      if (diff.text === '') {
        // diff 空：只刷新观察值（内容等同已通知版），notified_rev 幂等推进。
        next = { ...next, rev, notified_rev: rev, size: bytes, mtime_ms: result.completedAt };
        continue;
      }
      if (!diff.truncated) {
        change = 'diff';
        contentLines = diff.text.split('\n');
      }
      // diff 超限 ⇒ 全文兜底（通知层行/字节预算再裁 + inspect 提示）。
    }
    const updated: SubscriptionEntry = {
      ...next,
      rev,
      notified_rev: rev,
      size: bytes,
      mtime_ms: result.completedAt,
      notified_at: now,
    };
    if (bytes <= config.maxFullBytes) updated.snapshot = text;
    else delete updated.snapshot;
    next = updated;
    notice = {
      name: entry.path,
      scope: spec?.scope ?? 'script',
      metaLine: `<script name="${escapeXmlAttr(entry.path)}" exit="0" bytes="${bytes}" change="${change}"${result.truncated ? ' truncated="true"' : ''} />`,
      contentLines,
      maxBytes: config.maxTotalBytesPerRun,
    };
  }

  // kickoff（fire-and-forget）：spec 由 scriptSpecFor 解析（声明→内联→bun run 兜底）。
  if (spec !== undefined && kickoffDue) {
    const started = runner.kickoff(key, spec, spec.cwd ?? config.cwd);
    if (started) {
      next = {
        ...next,
        script: {
          name: entry.path,
          last_exit: next.script?.last_exit ?? null,
          last_duration_ms: next.script?.last_duration_ms ?? 0,
          ...(next.script?.last_error !== undefined ? { last_error: next.script.last_error } : {}),
          last_started_at: Date.now(),
        },
      };
      dirty = true;
    }
  }
  return { entry: next, ...(notice !== undefined ? { notice } : {}), dirty };
}

/**
 * script 源 kickoff 时机（设计 §2.3；q-subscription-script-p1 裁点变更：interval 改真 timer）：
 * - 轴 A per-scope cadence='off' ⇒ 整段静默（调用方已 gate）；
 * - schedule='run'（缺省）：每 run 首请求；
 * - schedule='request'：每请求（单飞约束实际频率）；
 * - interval：**真 timer**（ScriptRunner.armInterval，idle 也跑）——hook 检查点不再
 *   惰性发起，这里恒 false；hook 只负责幂等 arm / disarm + drain 已完成结果。
 */
function scriptKickoffDue(schedule: ScriptSchedule, firstRequestOfRun: boolean): boolean {
  if (typeof schedule === 'object') return false; // timer-driven
  if (schedule === 'request') return true;
  return firstRequestOfRun;
}

/**
 * 创建 BeforeLlm hook。
 * 每个插件实例持有自己的 run 去重集合（每 run 只检查一次）。
 */
export function createBeforeLlmHook(deps: BeforeLlmHookDeps): Hook {
  const processedRuns = new Set<string>();
  // health 源独立 run gate（q-health-subscription）：files / health 节奏可独立配置，
  // 互不拖累（files='off' 时 health 仍观察；反之亦然）。
  const processedHealthRuns = new Set<string>();
  // agent 源独立 run gate（q-sub-unify-p1）：与 files / health 节奏互不拖累。
  const processedAgentRuns = new Set<string>();
  // team-log 源（q-sub-unify-p2 M6）：独立 run gate（同 health / agent 框架）。
  const processedTeamLogRuns = new Set<string>();
  // directory 源（F3 D1）：独立 run gate（同 team-log 框架）；cadence 合并窗 = 源级
  // debounce（一 run 一观察，窗口内多次变更折叠一次 baseline→current diff；零新 timer）。
  const processedDirectoryRuns = new Set<string>();
  // script 源独立 run gate（q-subscription-script）：schedule='run' 的 kickoff 时机。
  const processedScriptRuns = new Set<string>();
  // 执行器：装配层注入（dispose 可达）；裸宿主缺省自建。
  const runner = deps.runner ?? new ScriptRunner();

  // interval 真 timer 的 tick 闭包（q-subscription-script-p1）：每次触发 live 重读
  // 声明/cadence —— scope off / 调度不再是 interval ⇒ 自 disarm
  // （idle 期间热改也即时生效，不等到下个 run 边界）；周期变更 ⇒ 幂等重 arm
  // （q-doc-subscription-hot-gate）；否则 kickoff（单飞由 runner 保证：在飞 ⇒ 跳过
  // 本轮）。结果入队，下个 BeforeLlm drain（ambient 非打断）。
  const intervalTick =
    (key: string, name: string): (() => void) =>
    () => {
      let cfg = deps.config;
      if (deps.liveConfig !== undefined) {
        try {
          cfg = deps.liveConfig();
        } catch {
          cfg = deps.config;
        }
      }
      const spec = scriptSpecFor({ path: name }, cfg);
      const cadence = cfg.envGranularity?.[spec?.scope ?? 'script'] ?? 'run';
      if (spec === undefined || cadence === 'off' || typeof spec.schedule !== 'object') {
        runner.disarmInterval(key);
        return;
      }
      // period 热改（q-doc-subscription-hot-gate 残留修复）：幂等重 arm —— 同周期保留
      // 相位（no-op），周期变了重设 timer ⇒ idle 期间改 intervalSeconds 下个 tick 即按
      // 新周期走，不等到下个 run 边界才由 hook 重 arm。
      runner.armInterval(key, spec.schedule.intervalSeconds * 1000, intervalTick(key, name));
      runner.kickoff(key, spec, spec.cwd ?? cfg.cwd);
    };

  return {
    name: 'doc-subscription',
    // 插件不做 core 的**运行时值**导入（见 docs/architecture/plugins.md「插件与宿主的模块边界」）：
    // 这里用字面量 + `Hook['type']` 保住类型一致性 —— core 里 HookType 改了值这里会报错，
    // 但运行时不再从 core 取枚举对象（.tgz 插件不共享宿主模块实例时也不会崩）。
    type: 'before_llm' as Hook['type'],
    priority: 150,
    run: async (ctx: HookContext): Promise<HookResult | undefined> => {
      const runId = ctx.run_id;
      // live 配置（hot-gate 同族修复）：每次 run 求值，cadence / channel / scripts 热改
      // 即时生效；成员持父 hook 引用也读活配置。getter 缺省 / 抛错 ⇒ 回落 install 快照。
      let config = deps.config;
      if (deps.liveConfig !== undefined) {
        try {
          config = deps.liveConfig();
        } catch {
          config = deps.config;
        }
      }
      const effectiveDeps: BeforeLlmHookDeps = { ...deps, config };
      // files 检测节奏（env_injection 框架轴 A）：装配层经 envGranularity.files 注入，
      // 缺省 'run' = 原 processedRuns gate（每 run 首请求观察一次，零回归）；
      // 'request' 跳过该 gate，每请求观察（去重轴 notified_rev 不动，不会重复发卡）。
      const filesCadence = config.envGranularity?.files ?? 'run';
      // health 检测节奏（同框架）：缺省 'run'；与 files 独立 gate。
      const healthCadence = config.envGranularity?.health ?? 'run';
      // agent 检测节奏（q-sub-unify-p1，同框架）：缺省 'run'；与 files / health 独立 gate。
      const agentCadence = config.envGranularity?.agent ?? 'run';
      // team-log 检测节奏（q-sub-unify-p2 M6，同框架）：缺省 'run'；独立 gate。
      const teamLogCadence = config.envGranularity?.['team-log'] ?? 'run';
      // directory 检测节奏（F3 D1，同框架）：缺省 'run'；独立 gate（cadence 合并窗）。
      const directoryCadence = config.envGranularity?.directory ?? 'run';
      // script 检测节奏（同框架）：per-scope（通用兜底词 script + 内置专词 doc-lag /
      // code-heaviness，案 B 注册制，q-subscription-script-p1），缺省 'run'；某词 off ⇒
      // 该词下订阅整段静默（不 kickoff / drain / 出卡），词与词互不拖累。
      const scriptScopeCadence = (scope: string): string => config.envGranularity?.[scope] ?? 'run';
      const scriptAnyActive = REGISTERED_SCRIPT_SCOPES.some(
        (scope) => scriptScopeCadence(scope) !== 'off',
      );
      // off（P2 轴 A）：所有源都 off 才整段跳过（不观察、不产卡、不注入）。
      if (
        filesCadence === 'off' &&
        healthCadence === 'off' &&
        agentCadence === 'off' &&
        teamLogCadence === 'off' &&
        directoryCadence === 'off' &&
        !scriptAnyActive
      )
        return;
      const runGate = (cadence: string, processed: Set<string>): boolean => {
        if (cadence === 'off') return false;
        if (cadence === 'request') return true;
        if (processed.has(runId)) return false;
        if (processed.size >= MAX_TRACKED_RUNS) processed.clear();
        processed.add(runId);
        return true;
      };
      const filesDue = runGate(filesCadence, processedRuns);
      const healthDue = runGate(healthCadence, processedHealthRuns);
      const agentDue = runGate(agentCadence, processedAgentRuns);
      const teamLogDue = runGate(teamLogCadence, processedTeamLogRuns);
      const directoryDue = runGate(directoryCadence, processedDirectoryRuns);
      // script 段：drain 每请求（结果完成即投递，ambient）；kickoff 时机另按 schedule gate。
      // 便宜路径：run 边界必查；mid-run 只在 runner 有工作（drain）或可选声明了
      // request 调度（需每请求检查）时才 load —— 无脚本订阅时零额外开销。
      // interval 真 timer（P1）：kickoff 不经过 hook 检查点，无需每请求检查。
      const scriptRunDue = scriptAnyActive && runGate('run', processedScriptRuns);
      const scriptNeedsRequestCheck = config.scripts.some(
        (spec) => spec.schedule === 'request' && scriptScopeCadence(spec.scope) !== 'off',
      );
      const scriptHasWork =
        scriptAnyActive && (scriptRunDue || runner.hasWork() || scriptNeedsRequestCheck);
      if (!filesDue && !healthDue && !agentDue && !teamLogDue && !directoryDue && !scriptHasWork)
        return;

      const sessionId = ctx.session_id ?? 'default';

      // rotate 订阅迁移（设计 §2.6）：新 body 首访惰性收养旧 session 状态（member 指针，
      // notified_rev/reads/last_writer 全量）。ctx.agent_id 可得才收养；无 agent_id（非成员
      // session）行为=现状。best-effort：收养失败退回现状基线，不阻断观察/通知。
      if (ctx.agent_id !== undefined) {
        try {
          await deps.store.adoptMemberSession(ctx.agent_id, sessionId);
        } catch {
          // 收养失败不阻断观察。
        }
      }

      let state: SessionSubscriptionState;
      try {
        state = await deps.store.load(sessionId);
      } catch {
        return;
      }

      let dirty = false;
      // 生命周期消费在观察循环前（每 run 一次）：清除驱动的引用释放 / 过期。
      // subscriptions 为空也要消费 ledger —— 否则「remove 清空 → 同段再 read」后，
      // 旧 cleared id 会误释放新引用（见 lifecycle.ts）。
      // 只在 files 观察 due 时消费（ledger 是文件 read 引用机器；files off / 非首请求
      // 时不消费，与旧 gate 语义一致）。
      if (filesDue) {
        try {
          dirty = await consumeClearedToolResults(state, sessionId, config);
        } catch {
          // best-effort：生命周期失败不打断观察 / 通知。
        }
      }

      const entries = Object.values(state.subscriptions).sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );

      const now = Date.now();
      const lines: string[] = [];
      let changedCount = 0;
      let content: SubscriptionNoticeContent | undefined;
      // health 源（q-health-subscription）：独立清单 / 计数，与 files 通知分发两条消息。
      const healthLines: string[] = [];
      let healthChangedCount = 0;
      // agent 源（q-sub-unify-p1）：独立清单 / 计数，第三张卡（同 vessel:notice 通道）。
      const agentLines: string[] = [];
      let agentChangedCount = 0;
      // team-log 源（q-sub-unify-p2 M6）：按 team 分组各一张卡（同 script scope 分组范式）。
      const teamLogGroups = new Map<string, { lines: string[]; total: number }>();
      // directory 源（F3 D1）：单目标 '*' ⇒ 单卡（同 agent 清单范式）；diff 行 +kind:id/-kind:id。
      const directoryLines: string[] = [];
      let directoryChangedCount = 0;
      // script 源（q-subscription-script）：按 scope 分组（案 B 专词 vs 通用兜底词），
      // 同 scope 折叠一条消息，不同 scope 各一张卡（q-subscription-script-p1）。
      const scriptNoticeGroups = new Map<string, { entries: ScriptNoticeEntry[]; total: number }>();
      // 本请求是否 run 首请求（script schedule='run' 的 kickoff 时机；interval 走真 timer）：
      // runGate 已在上方消费并标记，scriptRunDue 即首请求判据。
      const scriptFirstOfRun = scriptRunDue;

      for (const entry of entries) {
        // 隐式固定推送源条目（q-sub-unify-p2 M5）：inbox/bash-job/bus 是静音-only
        // 账本（lazy D3），观察事实由生产者自身机器承载，hook 不观察（防落 file 兜底）。
        if (entry.source === 'inbox' || entry.source === 'bash-job' || entry.source === 'bus') {
          continue;
        }
        // health 分支：读快照 → 签名比对 → 游标推进；无自改抑制 / reads 机器。
        if (entry.source === 'health') {
          if (!healthDue) continue;
          let healthObservation: Awaited<ReturnType<typeof observeHealthEntry>>;
          try {
            healthObservation = await observeHealthEntry(entry, effectiveDeps);
          } catch {
            healthObservation = undefined;
          }
          if (healthObservation === undefined) continue;
          // 签名未变：不通知、不写盘（checked_at 不进签名，避免每 run 磁盘抖动）。
          if (healthObservation.rev === entry.notified_rev) continue;
          healthChangedCount += 1;
          if (healthLines.length < MAX_NOTICE_ENTRIES) {
            healthLines.push(healthNoticeLine(entry, healthObservation.snapshot));
          }
          state.subscriptions[healthSubscriptionKey(entry.path)] = {
            ...entry,
            rev: healthObservation.rev,
            notified_rev: healthObservation.rev,
            notified_at: now,
            mtime_ms: healthObservation.snapshot.checked_at,
            // once 触发标记（feat/subscribe-once）：实际产出通知素材才置位，随游标同写落盘。
            ...(entry.once === true ? { once_fired: true } : {}),
          };
          dirty = true;
          continue;
        }
        // agent 分支（q-sub-unify-p1）：读活动快照 → 签名比对 → 游标推进；
        // 照抄 health 分支（无自改抑制 / reads 机器）。muted ⇒ 观察推进但不出卡。
        if (entry.source === 'agent') {
          if (!agentDue) continue;
          let agentObservation: Awaited<ReturnType<typeof observeAgentEntry>>;
          try {
            agentObservation = await observeAgentEntry(entry, effectiveDeps);
          } catch {
            agentObservation = undefined;
          }
          // 层①死目标 prune（B1，设计 §3）：死亡按快照 state='closed' 判，**非签名变化判**，
          // 置于 rev===notified_rev 短路之前（N1：存量已通知 closed 条目签名不变仍可达 prune）。
          // 死亡超越 D-4 保留（含 friend 边——死友边无发现价值）；manual 死目标通知一次+保留
          // （S1）；muted 条目静默退场（静音=用户不要卡）；已通知过 ⇒ 直接删（存量脱痂）。
          if (
            agentObservation !== undefined &&
            agentObservation.snapshot.state === 'closed' &&
            entry.origin !== 'manual' &&
            // once 守护（feat/subscribe-once）：once 条目（含 implicit friend 上显式 add）
            // 不走静默 prune——走下方通知路径触发 once，移除段同口径 evaluateTargetDeath
            // 判死真删（含 friend，S3 既有）；否则「等到发生」语义被静默退场破坏。
            entry.once !== true
          ) {
            if (entry.notified_rev !== agentObservation.rev && entry.muted !== true) {
              agentChangedCount += 1;
              if (agentLines.length < MAX_NOTICE_ENTRIES) {
                agentLines.push(agentNoticeLine(entry, agentObservation.snapshot));
              }
            }
            delete state.subscriptions[agentSubscriptionKey(entry.path)];
            dirty = true;
            continue;
          }
          // §6.1 registry-missing（B3）：快照缺失或非 closed ⇒ 单源 evaluateTargetDeath
          // 补 'missing' 产出（registry 确证缺失；读失败 / private / 远端 ⇒ 不判死）。
          // 静默退场（无快照素材可出卡，script 除名同口径）；manual 死目标保留（S1）。
          // 与 S3 remove / §14 prune 共用同一判据单源，无第二套。
          if (agentObservation === undefined || agentObservation.snapshot.state !== 'closed') {
            let death: TargetDeathKind | undefined;
            try {
              death = await evaluateTargetDeath(entry, effectiveDeps);
            } catch {
              death = undefined; // 判据求值失败 ⇒ 不判死（fail-closed）
            }
            if (death === 'missing' && entry.origin !== 'manual' && entry.once !== true) {
              delete state.subscriptions[agentSubscriptionKey(entry.path)];
              dirty = true;
              continue;
            }
          }
          if (agentObservation === undefined) continue;
          // 签名未变：不通知、不写盘（checked_at 不进签名，避免每 run 磁盘抖动）。
          if (agentObservation.rev === entry.notified_rev) continue;
          if (entry.muted !== true) {
            agentChangedCount += 1;
            if (agentLines.length < MAX_NOTICE_ENTRIES) {
              agentLines.push(agentNoticeLine(entry, agentObservation.snapshot));
            }
          }
          state.subscriptions[agentSubscriptionKey(entry.path)] = {
            ...entry,
            rev: agentObservation.rev,
            notified_rev: agentObservation.rev,
            notified_at: now,
            mtime_ms: agentObservation.snapshot.checked_at,
            // once 触发标记（feat/subscribe-once）：出卡才置位（muted 不出卡不触发），随游标同写。
            ...(entry.once === true && entry.muted !== true ? { once_fired: true } : {}),
          };
          dirty = true;
          continue;
        }
        // team-log 分支（q-sub-unify-p2 M6）：offset 游标尾增量；照抄 agent 分支
        // （muted ⇒ 观察推进但不出卡）。按 team 分组各一张卡；截断重置 / 窗口跳过有标记行。
        if (entry.source === 'team-log') {
          if (!teamLogDue) continue;
          let teamLogObservation: Awaited<ReturnType<typeof observeTeamLogEntry>>;
          try {
            teamLogObservation = await observeTeamLogEntry(entry, effectiveDeps.teamLog, sessionId);
          } catch {
            teamLogObservation = undefined;
          }
          if (teamLogObservation === undefined) continue;
          if (teamLogObservation.rev === entry.notified_rev) continue;
          if (entry.muted !== true) {
            const group = teamLogGroups.get(entry.path) ?? { lines: [], total: 0 };
            group.total += teamLogObservation.entries.length;
            if (teamLogObservation.reset) {
              if (group.lines.length < MAX_NOTICE_ENTRIES) {
                group.lines.push(
                  `<entry team="${escapeXmlAttr(entry.path)}" reset="truncated" /> baseline reset (log truncated/rotated)`,
                );
              }
            } else {
              for (const item of teamLogObservation.entries) {
                if (group.lines.length >= MAX_NOTICE_ENTRIES) break;
                group.lines.push(
                  `<entry team="${escapeXmlAttr(entry.path)}" from="${escapeXmlAttr(item.from)}" ` +
                    `kind="${item.kind}" ts="${new Date(item.ts).toISOString()}" /> ${item.preview}`,
                );
              }
              if (teamLogObservation.truncated && group.lines.length < MAX_NOTICE_ENTRIES) {
                group.lines.push(
                  `<entry team="${escapeXmlAttr(entry.path)}" truncated="window" /> older entries skipped (8MiB window)`,
                );
              }
            }
            teamLogGroups.set(entry.path, group);
          }
          state.subscriptions[teamLogSubscriptionKey(entry.path)] = {
            ...entry,
            rev: teamLogObservation.rev,
            notified_rev: teamLogObservation.rev,
            notified_at: now,
            mtime_ms: now,
            // once 触发标记（feat/subscribe-once）：出卡才置位（muted 不出卡不触发），随游标同写。
            ...(entry.once === true && entry.muted !== true ? { once_fired: true } : {}),
          };
          dirty = true;
          continue;
        }
        // directory 分支（F3 D1）：signature 游标成员集 diff；照抄 agent 分支
        // （muted ⇒ 观察推进但不出卡）。单目标 '*' 单卡；无自改抑制（本 agent
        // spawn/close 自身引起的 roster 变更照常通知——成员面事实，设计 §3）。
        if (entry.source === 'directory') {
          if (!directoryDue) continue;
          let directoryObservation: Awaited<ReturnType<typeof observeDirectoryEntry>>;
          try {
            directoryObservation = await observeDirectoryEntry(
              entry,
              effectiveDeps.directory,
              sessionId,
            );
          } catch {
            directoryObservation = undefined;
          }
          if (directoryObservation === undefined) continue;
          // signature 未变：不通知、不写盘（零噪音）。
          if (directoryObservation.rev === entry.notified_rev) continue;
          if (entry.muted !== true) {
            directoryChangedCount += directoryObservation.entries.length;
            for (const item of directoryObservation.entries) {
              if (directoryLines.length >= MAX_NOTICE_ENTRIES) break;
              const sign = item.action === 'added' ? '+' : '-';
              const nameSuffix = item.name !== undefined ? ` (${item.name})` : '';
              directoryLines.push(`${sign}${item.kind}:${item.id}${nameSuffix}`);
            }
          }
          state.subscriptions[directorySubscriptionKey()] = {
            ...entry,
            rev: directoryObservation.rev,
            notified_rev: directoryObservation.rev,
            notified_at: now,
            mtime_ms: now,
            members: directoryObservation.members,
            // once 触发标记（feat/subscribe-once）：出卡才置位（muted 不出卡不触发），随游标同写。
            ...(entry.once === true && entry.muted !== true ? { once_fired: true } : {}),
          };
          dirty = true;
          continue;
        }
        // script 分支（q-subscription-script）：drain 已完成结果 + 按 schedule kickoff。
        // spec 每次经 scriptSpecFor 重读（热改命令 / 停跑即时生效；订阅本身是用户事实）。
        // cadence / channel 按 spec.scope per-scope 解析（案 B 专词，P1）。
        if (entry.source === 'script') {
          const spec = scriptSpecFor(entry, config);
          const scope = spec?.scope ?? 'script';
          const key = scriptFlightKey(sessionId, entry.path);
          // 本词 off ⇒ 整段静默（不 drain / 不出卡）+ disarm timer。
          if (scriptScopeCadence(scope) === 'off') {
            runner.disarmInterval(key);
            continue;
          }
          // interval 真 timer（P1）：幂等 arm（interval 变更重设相位）；非 interval 调度
          // ⇒ disarm（tick 闭包内另有 live 自校验，idle 热改双保险；除名已在上方 prune）。
          if (typeof spec.schedule === 'object') {
            runner.armInterval(
              key,
              spec.schedule.intervalSeconds * 1000,
              intervalTick(key, entry.path),
            );
          } else {
            runner.disarmInterval(key);
          }
          const kickoffDue = scriptKickoffDue(spec.schedule, scriptFirstOfRun);
          let outcome: ScriptProcessOutcome;
          try {
            outcome = processScriptEntry(entry, spec, runner, sessionId, config, now, kickoffDue);
          } catch {
            continue; // best-effort：脚本机器失败不打断 files / health 观察
          }
          if (outcome.dirty) {
            state.subscriptions[scriptSubscriptionKey(entry.path)] = outcome.entry;
            dirty = true;
          }
          if (outcome.notice !== undefined) {
            // once 触发标记（feat/subscribe-once）：空抑制 / diff 空 / 非零 exit 无 notice 不触发。
            if (outcome.entry.once === true) {
              state.subscriptions[scriptSubscriptionKey(entry.path)] = {
                ...outcome.entry,
                once_fired: true,
              };
            }
            const group = scriptNoticeGroups.get(scope) ?? { entries: [], total: 0 };
            group.total += 1;
            if (group.entries.length < MAX_NOTICE_ENTRIES) group.entries.push(outcome.notice);
            scriptNoticeGroups.set(scope, group);
          }
          continue;
        }
        if (!filesDue) continue;
        let observation: Observation | undefined;
        try {
          observation = await observeEntry(entry, effectiveDeps);
        } catch {
          observation = undefined;
        }
        if (observation === undefined) continue;

        // 层①死目标 prune（q-subscription-lifecycle B1，设计 §3）：死亡判据置于
        // rev===notified_rev 短路**之前**（N1）——存量已通知死条目签名不变仍可达 prune。
        // manual 死目标通知一次+保留（S1 分层消解：显式意图神圣，文件可重建）；
        // auto 层（read/edit）通知一次后退场；已通知过 deleted ⇒ 直接删（存量脱痂）。
        // 删条目在通知行入 lines 后同一 dirty/save 链原子（线格式素材已提取，不依赖条目存活）。
        if (observation.rev === 'deleted' && entry.origin !== 'manual' && entry.once !== true) {
          if (entry.notified_rev !== 'deleted') {
            changedCount += 1;
            if (lines.length < MAX_NOTICE_ENTRIES) lines.push(noticeLine(entry, observation));
          }
          delete state.subscriptions[entry.path];
          dirty = true;
          continue;
        }

        // 已在通知里出现过：只刷新观察值，不再通知。
        if (observation.rev === entry.notified_rev) {
          if (
            entry.rev !== observation.rev ||
            entry.size !== observation.size ||
            entry.mtime_ms !== observation.mtime_ms
          ) {
            state.subscriptions[entry.path] = {
              ...entry,
              rev: observation.rev,
              size: observation.size,
              mtime_ms: observation.mtime_ms,
            };
            dirty = true;
          }
          continue;
        }

        // 自改抑制（设计 §2.3，sameOrigin 跳过）：即将通知的变更恰是本 session/agent
        // 最近一次写入 ⇒ 静默推进 notified_rev，不出卡、不出 diff；外部改动（无 last_writer /
        // 异源 / rev 不符）落到下面照常通知。reads 不动（下次外部变更观察时重定位锚）。
        if (isSelfWrite(entry, observation.rev, ctx.agent_id, sessionId)) {
          state.subscriptions[entry.path] = {
            ...entry,
            rev: observation.rev,
            size: observation.size,
            mtime_ms: observation.mtime_ms,
            notified_rev: observation.rev,
            notified_at: now,
          };
          dirty = true;
          continue;
        }

        // 有 reads 的条目走 line-level 分析；无 reads ⇒ 既有整文件路径逐字节不变。
        let lineLevel: Extract<ReadsAnalysis, { kind: 'line' }> | undefined;
        if (entry.reads.length > 0) {
          const analysis = analyzeReads(entry.reads, observation.text, config);
          if (analysis.kind === 'unchanged') {
            // 全部 ref 未变：只刷新观察值（及重定位后的 start/end），notified_rev 不动，
            // 下 run 幂等重查。无变化不写盘。
            const readsChanged = analysis.reads.some((ref, i) => ref !== entry.reads[i]);
            if (
              readsChanged ||
              entry.rev !== observation.rev ||
              entry.size !== observation.size ||
              entry.mtime_ms !== observation.mtime_ms
            ) {
              state.subscriptions[entry.path] = {
                ...entry,
                rev: observation.rev,
                size: observation.size,
                mtime_ms: observation.mtime_ms,
                reads: analysis.reads,
              };
              dirty = true;
            }
            continue;
          }
          if (analysis.kind === 'line') lineLevel = analysis;
          // kind === 'fallback' ⇒ 整文件通知（既有 noticeLine 语义），refs 不动。
        }

        changedCount += 1;
        if (lines.length < MAX_NOTICE_ENTRIES) {
          if (lineLevel !== undefined) {
            lines.push(noticeLine(entry, observation, `${lineLevel.start}-${lineLevel.end}`));
            // 内容行只跟第一个（path 序）line-level 变化条目；其元数据行被 8 条上限
            // 裁掉时没有插入点，content 保持缺省。
            if (content === undefined) {
              content = {
                afterIndex: lines.length - 1,
                diffLines: lineLevel.diffLines,
                maxBytes: config.maxTotalBytesPerRun,
              };
            }
          } else {
            lines.push(noticeLine(entry, observation));
          }
        }
        state.subscriptions[entry.path] = {
          ...entry,
          rev: observation.rev,
          size: observation.size,
          mtime_ms: observation.mtime_ms,
          notified_rev: observation.rev,
          notified_at: now,
          ...(lineLevel !== undefined ? { reads: lineLevel.reads } : {}),
          // once 触发标记（feat/subscribe-once）：实际产出通知素材才置位（超 8 条上限被
          // 「… and N more」概括的也算已通知），随游标同写落盘；自改抑制 / line-level
          // unchanged 不触达此处（不出卡不触发）。
          ...(entry.once === true ? { once_fired: true } : {}),
        };
        dirty = true;
      }

      // once 待移除清单（feat/subscribe-once）：once_fired=true 的条目 = 本 run 刚触发
      // （观察循环置位）或上 run 已触发但 remove 失败的残留（凭盘上标记幂等补移除，
      // 不重发变化通知——游标已推进）。无 once 订阅 ⇒ 空数组，下方各段零开销零回归。
      const oncePending: Array<{ key: string; scope: string }> = [];
      for (const entry of Object.values(state.subscriptions)) {
        if (entry.once !== true || entry.once_fired !== true) continue;
        const source = entry.source ?? 'file';
        oncePending.push({
          key: subscriptionKeyOf(entry),
          // scope 词 = 该源变化通知所用词（file 源通知词是 'files' 复数，非源名 'file'）。
          scope:
            source === 'file'
              ? 'files'
              : source === 'script'
                ? scriptSpecFor(entry, config).scope
                : source,
        });
      }

      // ── wake 投递（q-subscription-wake，additive）────────────────────────────
      // 顺序短路由 `wake.ts` 的 `WakeGate` 负责（闸门 1..8）；这里只是**接缝**：
      // 未注入端口 / 无源声明 `delivery: 'wake'` ⇒ 一个调用都不发（零回归）。
      // 放在 early-return **之前**：存在性检测每轮都要看，不能因为「本轮无变更」被跳过。
      // 与 ambient 注入互斥：wake 走 inbox 消息，不写 `ctx.messages`。
      if (deps.wake !== undefined) {
        const watches = wakeWatchesFromEntries(
          Object.values(state.subscriptions),
          deps.wakeScopes ?? [],
        );
        if (watches.length > 0) {
          await deps.wake.dispatch({
            runId: runId ?? '',
            sessionId: ctx.session_id ?? '',
            agentId: ctx.agent_id ?? '',
            now,
            watches,
          });
        }
      }

      if (!dirty && oncePending.length === 0) return;

      if (dirty) {
        try {
          // 成员指针（§2.6）：观察落盘同步更新，指向本成员当前 session（agent_id 可得时）。
          await deps.store.save(state, ctx.agent_id);
        } catch {
          // 保存失败时通知仍返回；下个 run 可能重复一次（at-most-once 风险）。
        }
      }

      if (changedCount > 0) {
        const message = {
          role: 'user' as const,
          name: SUBSCRIPTION_NOTICE_MESSAGE_NAME,
          content: buildNotice(lines, changedCount, content),
          timestamp: now,
        };
        // P2 轴 C：ui-only ⇒ 只落 UI 卡事实（message.injected，Web 既有投影渲染 EnvCard），
        // 不写 ctx.messages（模型不收）。notified_rev 游标已推进（上方 save）⇒ 不重复发卡。
        // 缺省 emitFact（旧 core / 裸宿主）⇒ 回退 ctx.messages 注入（model+ui 现状，additive）。
        if (config.envChannels?.files === 'ui-only' && ctx.emitFact !== undefined) {
          ctx.emitFact({
            type: 'message.injected',
            run_id: runId,
            data: {
              run_id: runId,
              session_id: ctx.session_id,
              message: { ...message, message_id: `${runId}:notice:${String(now)}` },
            },
            ts: now,
          });
        } else {
          ctx.messages = [...(ctx.messages ?? []), message];
        }
      }

      // health 通知（q-health-subscription）：与 files 同一投递通道 / 同一 vessel:notice
      // 消息名，scope 词 'health' 决定卡头标签；两源同 run 都变 ⇒ 两条消息（各自一张卡）。
      if (healthChangedCount > 0) {
        const message = {
          role: 'user' as const,
          name: SUBSCRIPTION_NOTICE_MESSAGE_NAME,
          content: formatHealthNotice(healthLines, healthChangedCount),
          timestamp: now,
        };
        if (config.envChannels?.health === 'ui-only' && ctx.emitFact !== undefined) {
          ctx.emitFact({
            type: 'message.injected',
            run_id: runId,
            data: {
              run_id: runId,
              session_id: ctx.session_id,
              message: { ...message, message_id: `${runId}:health-notice:${String(now)}` },
            },
            ts: now,
          });
        } else {
          ctx.messages = [...(ctx.messages ?? []), message];
        }
      }

      // agent 通知（q-sub-unify-p1）：与 files / health 同一投递通道 / 同一 vessel:notice
      // 消息名，scope 词 'agent' 决定卡头标签（★D5）；三源同 run 都变 ⇒ 三条消息各自一张卡。
      if (agentChangedCount > 0) {
        const message = {
          role: 'user' as const,
          name: SUBSCRIPTION_NOTICE_MESSAGE_NAME,
          content: formatAgentNotice(agentLines, agentChangedCount),
          timestamp: now,
        };
        if (config.envChannels?.agent === 'ui-only' && ctx.emitFact !== undefined) {
          ctx.emitFact({
            type: 'message.injected',
            run_id: runId,
            data: {
              run_id: runId,
              session_id: ctx.session_id,
              message: { ...message, message_id: `${runId}:agent-notice:${String(now)}` },
            },
            ts: now,
          });
        } else {
          ctx.messages = [...(ctx.messages ?? []), message];
        }
      }

      // team-log 通知（q-sub-unify-p2 M6）：同一 vessel:notice 通道，scope 词 'team-log'
      // 决定卡头标签；按 team 分组各一条消息（channel per-scope 热改同口径）。
      for (const [teamId, group] of teamLogGroups) {
        if (group.lines.length === 0) continue;
        const message = {
          role: 'user' as const,
          name: SUBSCRIPTION_NOTICE_MESSAGE_NAME,
          content: formatTeamLogNotice(group.lines, group.total, teamId),
          timestamp: now,
        };
        if (config.envChannels?.['team-log'] === 'ui-only' && ctx.emitFact !== undefined) {
          ctx.emitFact({
            type: 'message.injected',
            run_id: runId,
            data: {
              run_id: runId,
              session_id: ctx.session_id,
              message: {
                ...message,
                message_id: `${runId}:team-log-notice:${teamId}:${String(now)}`,
              },
            },
            ts: now,
          });
        } else {
          ctx.messages = [...(ctx.messages ?? []), message];
        }
      }

      // directory 通知（F3 D1）：同一 vessel:notice 通道，scope 词 'directory' 决定卡头
      // 标签；单目标单卡（channel per-scope 热改同口径）；事实=membership/topology 不含 liveness。
      if (directoryChangedCount > 0) {
        const message = {
          role: 'user' as const,
          name: SUBSCRIPTION_NOTICE_MESSAGE_NAME,
          content: formatDirectoryNotice(directoryLines, directoryChangedCount),
          timestamp: now,
        };
        if (config.envChannels?.directory === 'ui-only' && ctx.emitFact !== undefined) {
          ctx.emitFact({
            type: 'message.injected',
            run_id: runId,
            data: {
              run_id: runId,
              session_id: ctx.session_id,
              message: { ...message, message_id: `${runId}:directory-notice:${String(now)}` },
            },
            ts: now,
          });
        } else {
          ctx.messages = [...(ctx.messages ?? []), message];
        }
      }

      // script 通知（q-subscription-script）：同一 vessel:notice 通道，scope 词决定卡头
      // 标签；按 scope 分组各一条消息（同 scope 折叠多明细行；专词 doc-lag / code-heaviness
      // 与通用兜底词 script 各一张卡，q-subscription-script-p1）；channel per-scope 热改。
      for (const [scope, group] of scriptNoticeGroups) {
        const message = {
          role: 'user' as const,
          name: SUBSCRIPTION_NOTICE_MESSAGE_NAME,
          content: formatScriptNotice(group.entries, group.total, scope),
          timestamp: now,
        };
        if (config.envChannels?.[scope] === 'ui-only' && ctx.emitFact !== undefined) {
          ctx.emitFact({
            type: 'message.injected',
            run_id: runId,
            data: {
              run_id: runId,
              session_id: ctx.session_id,
              message: { ...message, message_id: `${runId}:script-notice:${scope}:${String(now)}` },
            },
            ts: now,
          });
        } else {
          ctx.messages = [...(ctx.messages ?? []), message];
        }
      }

      // once 自动移除段（feat/subscribe-once）：变化通知成功投递后，经既有 remove 路径
      // （evaluateTargetDeath 单源求值 + removeSubscriptionEntry 纯决策，不造第二删除链）
      // 移除已触发条目。链内重读 fresh state 重核（main 补 b / 裁点③共同落点，不得省）：
      // - 条目已被手动 remove / bulk / prune ⇒ 跳过且不发移除通知；
      // - re-add 清掉 once / once_fired ⇒ 跳过（尊重最新意图）；
      // - muted ⇒ 仍移除但移除通知静音（裁点③：mute=不要卡，不是不要移除）。
      // 移除失败 ⇒ 吞掉留痕：once_fired 已落盘 ⇒ 下 run 幂等补移除（判据①）。
      if (oncePending.length > 0) {
        const removals: OnceRemovalRecord[] = [];
        try {
          await deps.store.mutate(
            sessionId,
            async (fresh) => {
              let changed = false;
              for (const pending of oncePending) {
                const entry = fresh.subscriptions[pending.key];
                if (entry === undefined) continue;
                if (entry.once !== true || entry.once_fired !== true) continue;
                const wasMuted = entry.muted === true;
                let death: TargetDeathKind | undefined;
                try {
                  death = await evaluateTargetDeath(entry, effectiveDeps);
                } catch {
                  death = undefined; // 判据求值失败 ⇒ 不判死（fail-closed，与 formatRemove 同口径）
                }
                const outcome = removeSubscriptionEntry(fresh, pending.key, death);
                if (outcome === 'removed') {
                  changed = true;
                  // script 源移除 ⇒ disarm interval 真 timer（与工具面 remove 同口径）。
                  if ((entry.source ?? 'file') === 'script') {
                    runner.disarmInterval(scriptFlightKey(sessionId, entry.path));
                  }
                  if (!wasMuted) {
                    removals.push({
                      key: pending.key,
                      scope: pending.scope,
                      metaLine: onceRemovalMetaLine(entry, false),
                      consumed: false,
                    });
                  }
                } else if (outcome === 'muted' || outcome === 'already_muted') {
                  // 裁点②（保 D-4）：活 agent friend/implicit ⇒ muted 账本保留（取关≠删好友）；
                  // 追加清 once 消费标记（契约已消费；非第二删除链，只是标记清除）。
                  const kept = fresh.subscriptions[pending.key];
                  if (kept !== undefined && (kept.once === true || kept.once_fired === true)) {
                    const { once: _once, once_fired: _onceFired, ...rest } = kept;
                    fresh.subscriptions[pending.key] = rest;
                    changed = true;
                  }
                  if (!wasMuted) {
                    removals.push({
                      key: pending.key,
                      scope: pending.scope,
                      metaLine: onceRemovalMetaLine(entry, true),
                      consumed: true,
                    });
                  }
                }
                // not_found ⇒ 条目已不在（并发手动 remove 等）⇒ 跳过，不发通知。
              }
              return changed ? fresh : undefined;
            },
            ctx.agent_id,
          );
          // 移除通知仅在落盘成功后发（mutate 失败 ⇒ 不发，下 run 补移除时补发，不重复）。
          // 按 scope 分组各一条（同 vessel:notice 通道、同 envChannels 档位，裁点④：
          // ui-only 算触发，移除通知同走 ui-only）；措辞区分「已触发并移除」vs「订阅丢失」。
          const removalGroups = new Map<string, OnceRemovedEntry[]>();
          for (const record of removals) {
            const group = removalGroups.get(record.scope) ?? [];
            group.push({
              metaLine: record.metaLine,
              ...(record.consumed ? { consumed: true } : {}),
            });
            removalGroups.set(record.scope, group);
          }
          for (const [scope, group] of removalGroups) {
            const message = {
              role: 'user' as const,
              name: SUBSCRIPTION_NOTICE_MESSAGE_NAME,
              content: formatOnceRemovedNotice(group, group.length, scope),
              timestamp: now,
            };
            if (config.envChannels?.[scope] === 'ui-only' && ctx.emitFact !== undefined) {
              ctx.emitFact({
                type: 'message.injected',
                run_id: runId,
                data: {
                  run_id: runId,
                  session_id: ctx.session_id,
                  message: {
                    ...message,
                    message_id: `${runId}:once-removed:${scope}:${String(now)}`,
                  },
                },
                ts: now,
              });
            } else {
              ctx.messages = [...(ctx.messages ?? []), message];
            }
          }
        } catch {
          // remove 失败：once_fired 已落盘 ⇒ 下 run 凭标记幂等补移除（判据①）。
        }
      }
      return;
    },
  };
}
