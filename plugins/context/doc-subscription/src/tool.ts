/**
 * @vessel-agent/doc-subscription - `subscribe` 工具
 * @module @vessel-agent/doc-subscription/tool
 *
 * 显式订阅：add / remove / list / inspect / prune。只接受具体文件（无 glob、无目录），
 * 权限与路径边界在 handler 内复用 read 工具的同一条 `evaluatePath` 判定。
 *
 * - BeforeLlm 发短通知；有 read 引用的条目可带 line-level diff 明细行（hook.ts），
 *   其余正文只在模型显式 `inspect` 时返回。
 * - `inspect` 成功才推进 `seen_rev`；失败 / 超限不推进。
 * - 工具不写日志，不主动把正文写进 trace；正文随工具结果进入上下文。
 * - 自动订阅入口：autoSubscribePath（edit/write，Phase 1）与 readSubscribePath
 *   （read line-level，蜂群协作增强）；origin 升级梯 manual > edit > read。
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import {
  canonicalPath,
  DEFAULT_READ_LIMIT,
  evaluatePath,
  type PathBoundary,
  splitLines,
} from '@vessel-agent/basic-tools';
import type { ToolContext, ToolDefinition } from '@vessel-agent/core';
import {
  agentSignature,
  agentSubscriptionKey,
  describeAgentRev,
  isValidAgentTarget,
  readAgentSnapshot,
} from './agent.js';
import { type DocSubscriptionConfig, resolveInput, scriptSpecFor } from './config.js';
import { unifiedDiff } from './diff.js';
import {
  type DirectoryPort,
  describeDirectoryRev,
  directoryMemberIds,
  membershipSignature,
} from './directory.js';
import type { AgentRegistryState } from './friend-edges.js';
import {
  describeHealthRev,
  healthSignature,
  healthSubscriptionKey,
  isValidHealthTarget,
  readHealthSnapshot,
} from './health.js';
import { evaluateTargetDeath, observeEntry, type TargetDeathKind } from './hook.js';
import {
  BUS_SUBSCRIPTION_SCOPES,
  busSubscriptionKey,
  directorySubscriptionKey,
  implicitSubscriptionKey,
  isValidBusScope,
  isValidDirectoryTarget,
  isValidImplicitTarget,
  isValidTeamLogTarget,
  SOURCE_LEVEL_IMPLICIT_SOURCES,
  teamLogSubscriptionKey,
} from './implicit.js';
import { type ScriptRunner, scriptFlightKey, scriptSubscriptionKey } from './script.js';
import {
  type ChangeOrigin,
  type ReadRef,
  type SessionSubscriptionState,
  type SubscriptionEntry,
  type SubscriptionStore,
  subscriptionId,
  tierOf,
} from './store.js';
import { describeTeamLogRev, observeTeamLogEntry, type TeamLogPort } from './team-log.js';

// tier 派生单源在 store.ts（entry 类型拥有者；B2 迁居，收养过滤共用）；
// re-export 保 B1 既有 import 面（bulk 过滤 / RPC port）不变。
export { tierOf } from './store.js';

/** 与 read 工具同口径 */
export const MAX_SUBSCRIBE_BYTES = 8 * 1024 * 1024;

/** 工具依赖 */
export interface SubscribeToolDeps {
  boundary: PathBoundary;
  store: SubscriptionStore;
  config: DocSubscriptionConfig;
  /**
   * live 配置 getter（q-subscription-script；q-doc-subscription-hot-gate 扩到自动订阅入口）：
   * allowlist / 调度 / cwd / maxFullBytes / stateDir 热改即时生效；缺省回落 install 快照。
   */
  liveConfig?: () => DocSubscriptionConfig;
  /** script 执行器（inspect 诊断 peek 用）；缺省 ⇒ 无在飞诊断 */
  runner?: ScriptRunner;
  /** team-log 源端口（q-sub-unify-p2 M6，装配注入）；缺省 ⇒ 不可订（fail-closed） */
  teamLog?: TeamLogPort;
  /** directory 源端口（F3 D1，装配注入）；缺省 ⇒ 不可订（fail-closed） */
  directory?: DirectoryPort;
  /**
   * 注册态读（q-subscription-lifecycle B3 N2，装配经 agentEvents 端口注入）：
   * S3 remove / §14 prune 的死亡事实单源 evaluateTargetDeath 消费（registry-missing
   * 判据，§6.1）；缺省 ⇒ 无此判据（零回归）。与 BeforeLlmHookDeps 同形（结构兼容）。
   */
  registryStateOf?: (
    memberId: string,
  ) => Promise<AgentRegistryState | undefined> | AgentRegistryState | undefined;
}

/** add 的单个路径结果 */
export interface AddOutcome {
  entry?: SubscriptionEntry;
  input: string;
  reason?: string;
}

/** inspect 的结果 */
interface InspectOutcome {
  output: string;
  changed: boolean;
}

/** 类型守卫：值是否为对象记录 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * live 配置求值（hot-gate 同族修复，q-doc-subscription-hot-gate）：getter 缺省 / 抛错 ⇒
 * 回落 install 快照。工具 handler 与自动订阅入口（autoSubscribePath / readSubscribePath）
 * 共用同一口径 —— 热改 cwd / maxFullBytes / stateDir / allowlist 在两条路都即时生效。
 */
export function liveConfigOf(deps: SubscribeToolDeps): DocSubscriptionConfig {
  if (deps.liveConfig === undefined) return deps.config;
  try {
    return deps.liveConfig();
  } catch {
    return deps.config;
  }
}

/** XML 属性值转义（& < > "） */
function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 内容 hash */
function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 显式拒绝的敏感文件名 / 后缀（不依赖内容 redactor） */
function isSensitiveBasename(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key')) return true;
  if (lower === 'id_rsa' || lower === 'id_ed25519') return true;
  if (lower.startsWith('credentials')) return true;
  if (lower === '.netrc') return true;
  return false;
}

/** 通配符 / 花括号模式：订阅只接受具体文件 */
function hasWildcard(input: string): boolean {
  return /[*?[\]{}]/.test(input);
}

/**
 * 校验并构造条目；失败返回 reason（稳定错误码）。
 * 导出供控制面 RPC add 复用（q-subscription-control：校验单源，不造第二套）。
 */
export async function prepareEntry(
  input: string,
  deps: SubscribeToolDeps,
  existing: SubscriptionEntry | undefined,
): Promise<AddOutcome> {
  const trimmed = input.trim();
  if (trimmed === '') return { input, reason: 'empty' };
  if (hasWildcard(trimmed)) return { input, reason: 'wildcard' };

  const absolute = resolveInput(deps.config, trimmed);
  const canonical = canonicalPath(absolute);

  const decision = evaluatePath(canonical, deps.boundary);
  if (decision === 'deny') return { input, reason: 'path_denied' };
  if (decision === 'ask') return { input, reason: 'path_outside_allowed_roots' };

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(canonical);
  } catch {
    return { input, reason: 'not_found' };
  }
  if (info.isDirectory()) return { input, reason: 'not_a_file' };
  if (!info.isFile()) return { input, reason: 'not_a_file' };
  if (info.size > MAX_SUBSCRIBE_BYTES) return { input, reason: 'too_large' };
  if (isSensitiveBasename(path.basename(canonical))) return { input, reason: 'sensitive' };

  return {
    input: trimmed,
    entry: {
      id: subscriptionId(canonical),
      path: canonical,
      input: trimmed,
      // 重复 add 保留已有游标，避免无谓重通知 / 重新全量。
      rev: existing?.rev ?? '',
      notified_rev: existing?.notified_rev ?? '',
      seen_rev: existing?.seen_rev ?? '',
      size: info.size,
      mtime_ms: info.mtimeMs,
      notified_at: existing?.notified_at ?? 0,
      seen_at: existing?.seen_at ?? 0,
      // origin/reads 像 snapshot 一样携带 existing：重复订阅不丢引用计数；
      // 来源升级由各入口决定（manual add 恒 manual / edit-write 升 edit / read 只在新建时置 read）。
      origin: existing?.origin ?? 'manual',
      reads: existing?.reads ?? [],
      ...(existing?.snapshot !== undefined ? { snapshot: existing.snapshot } : {}),
      // last_writer 像 snapshot 一样携带 existing：重复订阅 / read 追加不丢来源归因。
      ...(existing?.last_writer !== undefined ? { last_writer: existing.last_writer } : {}),
      // once / once_fired 携带 existing（feat/subscribe-once）：隐式路径（auto-sub / RPC add）
      // 复订不剥标；显式 add 的重断言在 handler（reassertOnce），不在本纯函数。
      ...(existing?.once === true ? { once: true } : {}),
      ...(existing?.once_fired === true ? { once_fired: true } : {}),
    },
  };
}

/** 解析 add 的输入路径列表（path + paths，保持顺序） */
function collectAddInputs(args: Record<string, unknown>): string[] {
  const inputs: string[] = [];
  const single = args.path;
  if (typeof single === 'string' && single.trim() !== '') inputs.push(single);
  const multiple = args.paths;
  if (Array.isArray(multiple)) {
    for (const item of multiple) {
      if (typeof item === 'string') inputs.push(item);
    }
  }
  return inputs;
}

/** 格式化为删除结果（S3：死目标经 evaluateTargetDeath 单源求值 ⇒ 真删，含 friend 块）。 */
async function formatRemove(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  resolve: (input: string) => string,
  deps: SubscribeToolDeps,
): Promise<string> {
  const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined;
  const rawPath =
    typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : undefined;
  const rawNode =
    typeof args.node === 'string' && args.node.trim() !== '' ? args.node.trim() : undefined;
  const rawName =
    typeof args.name === 'string' && args.name.trim() !== '' ? args.name.trim() : undefined;
  const rawTarget =
    typeof args.target === 'string' && args.target.trim() !== '' ? args.target.trim() : undefined;

  if (
    id === undefined &&
    rawPath === undefined &&
    rawNode === undefined &&
    rawName === undefined &&
    rawTarget === undefined
  ) {
    return '错误：remove 需要 path、node、target、name 或 id。';
  }

  let key: string | undefined;
  if (id !== undefined) {
    key = Object.keys(state.subscriptions).find(
      (candidate) => state.subscriptions[candidate]?.id === id,
    );
    if (key === undefined) return `not_found: id=${id}`;
  } else if (rawNode !== undefined) {
    key = healthSubscriptionKey(rawNode);
  } else if (rawTarget !== undefined) {
    key = agentSubscriptionKey(rawTarget);
  } else if (rawName !== undefined) {
    key = scriptSubscriptionKey(rawName);
  } else if (rawPath !== undefined) {
    key = canonicalPath(resolve(rawPath));
  }

  if (key === undefined || state.subscriptions[key] === undefined) {
    return `not_found: ${rawPath ?? rawNode ?? rawTarget ?? rawName ?? id}`;
  }
  // S3 死亡事实单源求值（调用方评估传入纯决策，不第二套判据）；快照缺失/stat 失败不判死。
  const target = state.subscriptions[key];
  const death = target !== undefined ? await evaluateTargetDeath(target, deps) : undefined;
  const outcome = removeSubscriptionEntry(state, key, death);
  if (outcome === 'already_muted') return `muted: ${key} (already)`;
  if (outcome === 'muted') return `muted: ${key}`;
  return `removed: ${key}`;
}

/**
 * 删除一条订阅的纯决策（q-subscription-control 导出：控制面 RPC remove 复用，
 * 与工具面 formatRemove 同口径单源）。原地改 state：
 * - **死目标（death 非 undefined，S3）⇒ 真删**（含 friend/implicit agent 块——死亡终结
 *   D-4 保留语义；死亡事实由调用方经 evaluateTargetDeath 单源求值传入，本函数不第二套判据）；
 * - 活 agent 条目带 friend / origin implicit ⇒ 写 muted 保留（取关≠删好友，M5 D-4，逐字不动）；
 * - 隐式静音账本（inbox/bash-job/bus）⇒ mute 幂等（D3；bulk 也不真删，静音意图永不 prune）；
 * - 其余显式条目 ⇒ 删除（P1 现态语义）。
 * 调用方负责落盘；'not_found' 时 state 不动。death 缺省（旧 caller）⇒ 活目标语义零回归。
 */
export function removeSubscriptionEntry(
  state: SessionSubscriptionState,
  key: string,
  death?: TargetDeathKind,
): 'removed' | 'muted' | 'already_muted' | 'not_found' {
  const entry = state.subscriptions[key];
  if (entry === undefined) return 'not_found';
  if (death === undefined) {
    const source = entry.source ?? 'file';
    // 隐式静音账本（inbox/bash-job/bus）：remove=mute（D3 lazy default-on；条目只在
    // muted 时物化 ⇒ 恒 already_muted 幂等）。bulk 裸全清也不真删账本（静音意图永不 prune）。
    if (source === 'inbox' || source === 'bash-job' || source === 'bus') {
      if (entry.muted === true) return 'already_muted';
      entry.muted = true;
      return 'muted';
    }
    if (source === 'agent' && (entry.friend !== undefined || entry.origin === 'implicit')) {
      if (entry.muted === true) return 'already_muted';
      entry.muted = true;
      return 'muted';
    }
  }
  delete state.subscriptions[key];
  return 'removed';
}

/** bulk remove / prune 过滤器（设计 §14：组合选条目；缺省全不过滤 = 裸全清，须 confirm 闸）。 */
export interface SubscriptionBulkFilter {
  /** 源类型（file/agent/health/script/team-log/directory/inbox/bash-job/bus） */
  source?: string;
  /** tier（auto/persistent，origin 派生投影） */
  tier?: 'auto' | 'persistent';
  /** 路径/目标前缀 */
  prefix?: string;
  /** 只选死目标（死亡判据 evaluateTargetDeath 单源，fail-closed） */
  deadOnly?: boolean;
}

/** bulk 逐条结果（reuse formatRemove outcome 词表 removed/muted，additive preserved 计数）。 */
export interface SubscriptionBulkOutcome {
  removed: number;
  muted: number;
  preserved: number;
  /** 有界清单（L-073：≤ BULK_ENTRIES_MAX 条；计数恒完整） */
  entries: Array<{ key: string; outcome: 'removed' | 'muted' }>;
  truncated: boolean;
}

/** bulk 清单有界上限（L-073 表层原则；计数不受截断影响） */
export const BULK_ENTRIES_MAX = 50;

/** 过滤器是否命中（纯函数；death 由调用方单源求值传入）。 */
export function matchesBulkFilter(
  entry: SubscriptionEntry,
  filter: SubscriptionBulkFilter,
  death: TargetDeathKind | undefined,
): boolean {
  if (filter.source !== undefined && (entry.source ?? 'file') !== filter.source) return false;
  if (filter.tier !== undefined && tierOf(entry) !== filter.tier) return false;
  if (filter.prefix !== undefined && !entry.path.startsWith(filter.prefix)) return false;
  if (filter.deadOnly === true && death === undefined) return false;
  return true;
}

/**
 * bulk 逐条删除（设计 §14.1 单源）：一次调用内循环调 removeSubscriptionEntry 同一纯决策
 * （活 agent friend/implicit ⇒ mute 保 D-4；死目标 ⇒ 真删 S3；显式活条目 ⇒ 真删现态）。
 * 调用方把整段挂进 store.mutate per-session 串行链 ⇒ 原子落盘。
 * 本函数不触 runner（预览复用同函数跑 state 副本，零副作用）；script disarm 由调用方
 * 经 disarmRemovedScripts 在落盘后执行。
 */
export async function runBulkRemove(
  state: SessionSubscriptionState,
  filter: SubscriptionBulkFilter,
  deps: SubscribeToolDeps,
): Promise<SubscriptionBulkOutcome> {
  const outcome: SubscriptionBulkOutcome = {
    removed: 0,
    muted: 0,
    preserved: 0,
    entries: [],
    truncated: false,
  };
  for (const [key, entry] of Object.entries(state.subscriptions)) {
    const death = await evaluateTargetDeath(entry, deps);
    if (!matchesBulkFilter(entry, filter, death)) {
      outcome.preserved += 1;
      continue;
    }
    const result = removeSubscriptionEntry(state, key, death);
    if (result === 'removed') {
      outcome.removed += 1;
      if (outcome.entries.length < BULK_ENTRIES_MAX) {
        outcome.entries.push({ key, outcome: 'removed' });
      } else outcome.truncated = true;
    } else if (result === 'muted' || result === 'already_muted') {
      outcome.muted += 1;
      if (outcome.entries.length < BULK_ENTRIES_MAX) {
        outcome.entries.push({ key, outcome: 'muted' });
      } else outcome.truncated = true;
    } else {
      outcome.preserved += 1;
    }
  }
  return outcome;
}

/** bulk 落盘后 script disarm（与单条 remove 同口径；在飞进程不杀，受各自超时闸约束）。 */
export function disarmRemovedScripts(
  outcome: SubscriptionBulkOutcome,
  deps: SubscribeToolDeps,
  sessionId: string,
): void {
  for (const item of outcome.entries) {
    if (item.outcome === 'removed' && item.key.startsWith('script:')) {
      deps.runner?.disarmInterval(scriptFlightKey(sessionId, item.key.slice('script:'.length)));
    }
  }
}

/** bulk 结果格式化（工具面；预览/执行同形，additive 计数 + 有界清单）。 */
export function formatBulkOutcome(outcome: SubscriptionBulkOutcome, preview: boolean): string {
  const lines = [
    `${preview ? 'preview (not executed)' : 'bulk'}: removed=${outcome.removed} muted=${outcome.muted} preserved=${outcome.preserved}`,
  ];
  for (const item of outcome.entries) lines.push(`  ${item.outcome}: ${item.key}`);
  if (outcome.truncated)
    lines.push(`  … entries list truncated at ${BULK_ENTRIES_MAX} (counts complete)`);
  if (preview) {
    lines.push(
      'confirm:true required to execute (bare full clear includes live explicit entries).',
    );
  }
  return lines.join('\n');
}

/** bulk 过滤器解析（工具 args / RPC params 同形状单源）；非法值返回错误文案。 */
export function parseBulkFilter(args: Record<string, unknown>): SubscriptionBulkFilter | string {
  const filter: SubscriptionBulkFilter = {};
  if (typeof args.source === 'string' && args.source.trim() !== '') {
    const source = args.source.trim();
    if (
      source !== 'file' &&
      source !== 'health' &&
      source !== 'script' &&
      source !== 'agent' &&
      source !== 'inbox' &&
      source !== 'bash-job' &&
      source !== 'bus' &&
      source !== 'team-log' &&
      source !== 'directory'
    ) {
      return '错误：source 必须是 file / health / script / agent / inbox / bash-job / bus / team-log / directory。';
    }
    filter.source = source;
  }
  if (args.tier !== undefined) {
    if (args.tier !== 'auto' && args.tier !== 'persistent') {
      return '错误：tier 必须是 auto / persistent。';
    }
    filter.tier = args.tier;
  }
  if (typeof args.prefix === 'string' && args.prefix !== '') filter.prefix = args.prefix;
  if (args.dead_only === true) filter.deadOnly = true;
  return filter;
}

/**
 * 隐式源 remove = 静音（q-sub-unify-p2 M5，§4.4，D3）：无条目=on，muted 才物化
 * 条目（origin implicit）。幂等：已 muted 不重复写盘。bus 按 scope 词校验。
 */
async function muteImplicitSource(
  state: SessionSubscriptionState,
  source: 'inbox' | 'bash-job' | 'bus',
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
): Promise<string> {
  let target: string;
  let key: string;
  if (source === 'bus') {
    const raw = typeof args.target === 'string' ? args.target.trim() : '';
    if (!isValidBusScope(raw)) {
      return '错误：source:bus remove 需要 target 为 scope 词（config/permission/tools/mcp/update）。';
    }
    target = raw;
    key = busSubscriptionKey(raw);
  } else {
    const raw =
      typeof args.target === 'string' && args.target.trim() !== '' ? args.target.trim() : '*';
    if (!isValidImplicitTarget(raw)) return `错误：source:${source} target 恒 '*'。`;
    target = raw;
    key = implicitSubscriptionKey(source);
  }
  const existing = state.subscriptions[key];
  if (existing?.muted === true) return `muted: ${key} (already)`;
  state.subscriptions[key] = {
    ...(existing ?? {
      id: subscriptionId(key),
      path: target,
      input: target,
      source,
      rev: '',
      notified_rev: '',
      seen_rev: '',
      size: 0,
      mtime_ms: 0,
      notified_at: 0,
      seen_at: 0,
      origin: 'implicit' as const,
      reads: [],
    }),
    muted: true,
  };
  try {
    await deps.store.save(state);
  } catch {
    return '错误：保存订阅状态失败。';
  }
  return `muted: ${key}`;
}

/**
 * 隐式源 add = 复订（q-sub-unify-p2 M5，§4.4，D3）：muted 条目删除恢复无条目=on
 * 静息态（零物化）；本就无条目 ⇒ 默认开，不写盘。
 */
async function unmuteImplicitSource(
  state: SessionSubscriptionState,
  source: 'inbox' | 'bash-job' | 'bus',
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
): Promise<string> {
  let key: string;
  if (source === 'bus') {
    const raw = typeof args.target === 'string' ? args.target.trim() : '';
    if (!isValidBusScope(raw)) {
      return '错误：source:bus add 需要 target 为 scope 词（config/permission/tools/mcp/update）。';
    }
    key = busSubscriptionKey(raw);
  } else {
    const raw =
      typeof args.target === 'string' && args.target.trim() !== '' ? args.target.trim() : '*';
    if (!isValidImplicitTarget(raw)) return `错误：source:${source} target 恒 '*'。`;
    key = implicitSubscriptionKey(source);
  }
  const existing = state.subscriptions[key];
  if (existing === undefined || existing.muted !== true) return `on: ${key} (default)`;
  delete state.subscriptions[key];
  try {
    await deps.store.save(state);
  } catch {
    return '错误：保存订阅状态失败。';
  }
  return `unmuted: ${key}`;
}

/** rev 的展示形态 */
function describeRev(rev: string): string {
  if (rev === '') return 'never';
  if (rev === 'deleted') return 'deleted';
  if (rev === 'empty') return 'empty';
  if (rev.startsWith('too_large:')) return 'too_large';
  if (rev.startsWith('binary:'))
    return `binary:${rev.slice('binary:'.length, 'binary:'.length + 12)}`;
  return `sha256:${rev.slice(0, 12)}`;
}

/** 格式化 list；显示 changed（未通知）/ unread（未 inspect） */
function formatList(state: SessionSubscriptionState): string {
  const entries = Object.values(state.subscriptions).sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const lines = entries.length === 0 ? ['no subscriptions'] : [`subscribed ${entries.length}:`];
  for (const entry of entries) {
    const changeLabel =
      entry.rev === '' ? 'pending' : entry.rev !== entry.notified_rev ? 'changed' : 'notified';
    // tier 分账标注（B2，设计 §2/§5）：每条 additive tier=auto|persistent（origin 派生单源）。
    const tierLabel = `tier=${tierOf(entry)}`;
    // feat/subscribe-once：once 标记仅 true 时输出（缺省输出逐字节不变，零回归）。
    const onceLabel = entry.once === true ? ' once' : '';
    // 隐式源条目（q-sub-unify-p2 M5，additive）：只在 muted 时物化，独立展示行。
    if (entry.source === 'inbox' || entry.source === 'bash-job' || entry.source === 'bus') {
      lines.push(`  ${entry.path} id=${entry.id} source=${entry.source} muted ${tierLabel}`);
      continue;
    }
    // health 条目（additive）：独立展示行（B2 起各源行尾 additive tier 标注）。
    if (entry.source === 'health') {
      lines.push(
        `  ${entry.path} id=${entry.id} source=health rev=${describeHealthRev(entry.rev)} ${changeLabel} ${tierLabel}${onceLabel}`,
      );
      continue;
    }
    // agent 条目（q-sub-unify-p1，additive）：活动签名展示行；muted/friend 标记 additive。
    if (entry.source === 'agent') {
      const marks = `${entry.muted === true ? ' muted' : ''}${entry.friend !== undefined ? ` friend=${entry.friend.origin}` : ''}${onceLabel}`;
      lines.push(
        `  ${entry.path} id=${entry.id} source=agent rev=${describeAgentRev(entry.rev)}${marks} ${changeLabel} ${tierLabel}`,
      );
      continue;
    }
    // team-log 条目（q-sub-unify-p2 M6，additive）：offset 游标展示行。
    if (entry.source === 'team-log') {
      const marks = `${entry.muted === true ? ' muted' : ''}${onceLabel}`;
      lines.push(
        `  ${entry.path} id=${entry.id} source=team-log rev=${describeTeamLogRev(entry.rev)}${marks} ${changeLabel} ${tierLabel}`,
      );
      continue;
    }
    // directory 条目（F3 D1，additive）：signature 游标 + 成员集基准计数展示行。
    if (entry.source === 'directory') {
      const marks = `${entry.muted === true ? ' muted' : ''}${onceLabel}`;
      const memberCount = entry.members?.length ?? 0;
      lines.push(
        `  ${entry.path} id=${entry.id} source=directory rev=${describeDirectoryRev(entry.rev)} members=${memberCount}${marks} ${changeLabel} ${tierLabel}`,
      );
      continue;
    }
    // script 条目（additive）：执行事实行（last_exit / last_run）。
    if (entry.source === 'script') {
      const facts = entry.script;
      const exitLabel =
        facts === undefined
          ? 'never_run'
          : facts.last_exit === null
            ? facts.last_error !== undefined
              ? 'failed'
              : 'running'
            : String(facts.last_exit);
      const lastRun =
        facts !== undefined && facts.last_started_at > 0
          ? new Date(facts.last_started_at).toISOString()
          : 'never';
      lines.push(
        `  ${entry.path} id=${entry.id} source=script rev=${describeRev(entry.rev)} ` +
          `last_exit=${exitLabel} last_run=${lastRun} ${changeLabel} ${tierLabel}${onceLabel}`,
      );
      continue;
    }
    const unread = entry.seen_rev === '' || entry.seen_rev !== entry.rev;
    lines.push(
      `  ${entry.path} id=${entry.id} rev=${describeRev(entry.rev)} ` +
        `seen=${describeRev(entry.seen_rev)} bytes=${entry.size} ` +
        `${changeLabel} ${unread ? 'unread' : 'read'} ${tierLabel}${onceLabel}`,
    );
  }
  // q-sub-unify-p2 M5（§8 P2 项 3）：隐式源默认开/已静音投影（纯读注册表，不物化）。
  lines.push(...implicitSourceProjection(state));
  return lines.join('\n');
}

/** 隐式固定推送源状态投影（lazy default-on D3：无条目=on；muted 条目才显式落盘） */
function implicitSourceProjection(state: SessionSubscriptionState): string[] {
  const muted = (key: string): boolean => state.subscriptions[key]?.muted === true;
  const lines = ['implicit fixed-push sources (default on; remove=mute, add=unmute):'];
  for (const source of SOURCE_LEVEL_IMPLICIT_SOURCES) {
    lines.push(`  ${source}:* ${muted(implicitSubscriptionKey(source)) ? 'muted' : 'on'}`);
  }
  const mutedScopes = BUS_SUBSCRIPTION_SCOPES.filter((scope) => muted(busSubscriptionKey(scope)));
  lines.push(
    `  bus ${mutedScopes.length === 0 ? 'on (all scopes)' : `muted: ${mutedScopes.join(',')}`}`,
  );
  return lines;
}

/** 找到 inspect 的条目 key；id 优先于 node / path */
function resolveKey(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
): string | undefined {
  const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined;
  if (id !== undefined) {
    return Object.keys(state.subscriptions).find(
      (candidate) => state.subscriptions[candidate]?.id === id,
    );
  }
  const rawNode =
    typeof args.node === 'string' && args.node.trim() !== '' ? args.node.trim() : undefined;
  if (rawNode !== undefined) return healthSubscriptionKey(rawNode);
  const rawTarget =
    typeof args.target === 'string' && args.target.trim() !== '' ? args.target.trim() : undefined;
  if (rawTarget !== undefined) return agentSubscriptionKey(rawTarget);
  const rawName =
    typeof args.name === 'string' && args.name.trim() !== '' ? args.name.trim() : undefined;
  if (rawName !== undefined) return scriptSubscriptionKey(rawName);
  const rawPath =
    typeof args.path === 'string' && args.path.trim() !== '' ? args.path.trim() : undefined;
  if (rawPath === undefined) return undefined;
  return canonicalPath(resolveInput(deps.config, rawPath));
}

/** inspect 的 XML 信封 */
function inspectEnvelope(
  entry: SubscriptionEntry,
  attrs: Record<string, string>,
  body: string,
): string {
  const attrText = [
    `path="${escapeXmlAttr(entry.path)}"`,
    `id="${escapeXmlAttr(entry.id)}"`,
    ...Object.entries(attrs).map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`),
  ].join(' ');
  return `<subscription-inspect ${attrText}>\n${body}\n</subscription-inspect>`;
}

/**
 * 显式读取订阅正文：首次 / 无快照给全文，之后给 diff。
 * 只有成功返回正文才推进 seen_rev；失败 / 超限只更新观察值。
 */
async function inspectSubscription(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
  now: number,
): Promise<InspectOutcome> {
  const key = resolveKey(state, args, deps);
  if (key === undefined || state.subscriptions[key] === undefined) {
    return { output: 'not_found: inspect 需要已订阅的 path 或 id。', changed: false };
  }
  const entry = state.subscriptions[key];
  if (entry === undefined) return { output: 'not_found', changed: false };

  if (evaluatePath(entry.path, deps.boundary) !== 'allow') {
    return { output: 'path_denied: 路径已不在允许边界内。', changed: false };
  }

  let info: Awaited<ReturnType<typeof stat>> | undefined;
  try {
    info = await stat(entry.path);
  } catch {
    info = undefined;
  }

  if (info === undefined || info.isDirectory()) {
    if (entry.seen_rev === 'deleted') {
      return {
        output: inspectEnvelope(entry, { status: 'deleted', change: 'none' }, 'File is deleted.'),
        changed: false,
      };
    }
    const next: SubscriptionEntry = {
      ...entry,
      rev: 'deleted',
      notified_rev: 'deleted',
      seen_rev: 'deleted',
      size: 0,
      mtime_ms: 0,
      seen_at: now,
    };
    delete next.snapshot;
    state.subscriptions[key] = next;
    return {
      output: inspectEnvelope(entry, { status: 'deleted', rev: 'deleted' }, 'File was deleted.'),
      changed: true,
    };
  }

  if (!info.isFile()) {
    return { output: 'not_a_file: 订阅路径不是普通文件。', changed: false };
  }
  if (info.size > MAX_SUBSCRIBE_BYTES) {
    return {
      output: inspectEnvelope(
        entry,
        { status: 'too_large', bytes: String(info.size) },
        'File is too large; use bash to inspect it.',
      ),
      changed: false,
    };
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(entry.path);
  } catch {
    return { output: 'read_failed: 无法读取文件。', changed: false };
  }

  if (buffer.includes(0)) {
    return {
      output: inspectEnvelope(
        entry,
        { status: 'binary' },
        'File is binary; use bash to inspect it.',
      ),
      changed: false,
    };
  }

  const hash = sha256Hex(buffer);
  const text = buffer.toString('utf-8');

  // 已看过同一版：不重复返回正文。
  if (entry.seen_rev === hash) {
    state.subscriptions[key] = {
      ...entry,
      rev: hash,
      notified_rev: hash,
      size: buffer.byteLength,
      mtime_ms: info.mtimeMs,
    };
    return {
      output: inspectEnvelope(
        entry,
        { rev: `sha256:${hash}`, change: 'none' },
        'No changes since the last inspect.',
      ),
      changed: true,
    };
  }

  const baseAttrs = { rev: `sha256:${hash}` };

  // 第一次（或没有快照）：给全文；超限则降级。
  if (entry.snapshot === undefined) {
    if (buffer.byteLength > deps.config.maxFullBytes) {
      state.subscriptions[key] = {
        ...entry,
        rev: hash,
        size: buffer.byteLength,
        mtime_ms: info.mtimeMs,
      };
      return {
        output: inspectEnvelope(
          entry,
          { ...baseAttrs, status: 'too_large' },
          `File is ${buffer.byteLength} bytes; use read to view it.`,
        ),
        changed: true,
      };
    }
    const next: SubscriptionEntry = {
      ...entry,
      rev: hash,
      notified_rev: hash,
      seen_rev: hash,
      size: buffer.byteLength,
      mtime_ms: info.mtimeMs,
      seen_at: now,
      snapshot: text,
    };
    state.subscriptions[key] = next;
    return {
      output: inspectEnvelope(entry, { ...baseAttrs, change: 'full' }, text),
      changed: true,
    };
  }

  const diff = unifiedDiff(entry.snapshot, text, {
    maxBytes: deps.config.maxDiffBytes,
    maxLines: deps.config.maxDiffLines,
  });
  if (diff.truncated) {
    // 不推进 seen_rev / notified_rev；下一次仍可按需 inspect 或 read。
    state.subscriptions[key] = {
      ...entry,
      rev: hash,
      size: buffer.byteLength,
      mtime_ms: info.mtimeMs,
    };
    return {
      output: inspectEnvelope(
        entry,
        { ...baseAttrs, change: 'diff_omitted' },
        `Diff exceeded limits (${diff.bytes} bytes / ${diff.lines} lines); use read to view it.`,
      ),
      changed: true,
    };
  }

  const next: SubscriptionEntry = {
    ...entry,
    rev: hash,
    notified_rev: hash,
    seen_rev: hash,
    size: buffer.byteLength,
    mtime_ms: info.mtimeMs,
    seen_at: now,
  };
  if (buffer.byteLength <= deps.config.maxFullBytes) {
    next.snapshot = text;
  } else {
    delete next.snapshot;
  }
  state.subscriptions[key] = next;
  return {
    output: inspectEnvelope(entry, { ...baseAttrs, change: 'diff' }, diff.text),
    changed: true,
  };
}

/**
 * 校验并构造 team-log 条目（q-sub-unify-p2 M6；q-subscription-control 导出：
 * 控制面 RPC add 复用，与工具面同口径单源）。canRead fail-closed 只订本 team；
 * add 设基线 = 当前文件 size（不补历史）；重复 add 保留已有游标。
 */
export async function prepareTeamLogEntry(
  input: string,
  port: TeamLogPort,
  sessionId: string,
  existing: SubscriptionEntry | undefined,
): Promise<AddOutcome> {
  const target = input.trim();
  if (target === '') return { input, reason: 'empty' };
  if (!isValidTeamLogTarget(target)) return { input, reason: 'invalid_team_target' };
  if (!(await port.canRead(target, sessionId))) return { input: target, reason: 'not_your_team' };
  const filePath = port.pathFor(target);
  if (filePath === undefined) return { input: target, reason: 'team_log_unavailable' };
  let baseline = 0;
  try {
    baseline = (await stat(filePath)).size;
  } catch {
    // 日志尚未创建 ⇒ 基线 0（首条追加即通知）。
  }
  const key = teamLogSubscriptionKey(target);
  return {
    input: target,
    entry: {
      id: subscriptionId(key),
      path: target,
      input: target,
      source: 'team-log',
      rev: existing?.rev ?? `${baseline}:`,
      notified_rev: existing?.notified_rev ?? `${baseline}:`,
      seen_rev: existing?.seen_rev ?? '',
      size: 0,
      mtime_ms: existing?.mtime_ms ?? 0,
      notified_at: existing?.notified_at ?? 0,
      seen_at: existing?.seen_at ?? 0,
      origin: existing?.origin ?? 'manual',
      reads: [],
      ...(existing?.friend !== undefined ? { friend: existing.friend } : {}),
      // once / once_fired 携带 existing（feat/subscribe-once，隐式路径不剥标）。
      ...(existing?.once === true ? { once: true } : {}),
      ...(existing?.once_fired === true ? { once_fired: true } : {}),
    },
  };
}

/**
 * 校验并构造 directory 条目（F3 D1；q-subscription-control 同范式导出：
 * 控制面 RPC add 复用，与工具面同口径单源）。单目标 '*'；add 设基线 = 当前成员集
 * signature + members（订阅时的状态不出卡）；重复 add 保留已有游标。
 * 端口缺省 / 快照不可得 ⇒ directory_unavailable（fail-closed 不可订）。
 */
export async function prepareDirectoryEntry(
  input: string,
  port: DirectoryPort,
  sessionId: string,
  existing: SubscriptionEntry | undefined,
): Promise<AddOutcome> {
  const trimmed = input.trim();
  const target = trimmed === '' ? '*' : trimmed;
  if (!isValidDirectoryTarget(target)) return { input, reason: 'invalid_directory_target' };
  const snapshot = await port.snapshot(sessionId);
  if (snapshot === undefined) return { input: target, reason: 'directory_unavailable' };
  const baseline = membershipSignature(snapshot);
  const members = directoryMemberIds(snapshot);
  const key = directorySubscriptionKey();
  return {
    input: target,
    entry: {
      id: subscriptionId(key),
      path: target,
      input: target,
      source: 'directory',
      rev: existing?.rev ?? baseline,
      notified_rev: existing?.notified_rev ?? baseline,
      seen_rev: existing?.seen_rev ?? '',
      size: 0,
      mtime_ms: existing?.mtime_ms ?? 0,
      notified_at: existing?.notified_at ?? 0,
      seen_at: existing?.seen_at ?? 0,
      origin: existing?.origin ?? 'manual',
      reads: [],
      members: existing?.members ?? members,
      // once / once_fired 携带 existing（feat/subscribe-once，隐式路径不剥标）。
      ...(existing?.once === true ? { once: true } : {}),
      ...(existing?.once_fired === true ? { once_fired: true } : {}),
    },
  };
}

/** 解析 health add 的输入目标列表（node + nodes，保持顺序） */
function collectNodeInputs(args: Record<string, unknown>): string[] {
  const inputs: string[] = [];
  const single = args.node;
  if (typeof single === 'string' && single.trim() !== '') inputs.push(single);
  const multiple = args.nodes;
  if (Array.isArray(multiple)) {
    for (const item of multiple) {
      if (typeof item === 'string') inputs.push(item);
    }
  }
  return inputs;
}

/**
 * 校验并构造 health 条目（q-health-subscription）。
 * 基线：快照文件已在 ⇒ rev = notified_rev = 当前签名（订阅时的状态不出卡，与文件
 * manual add 同语义）；快照缺失（watcher 尚未探测）⇒ rev=''，首次观察通知当前状态
 * （health 的「首次通知」是基线确立，文件的首次全文在 inspect，口径差异有意）。
 * 重复 add 保留已有游标（避免无谓重通知）。
 */
export async function prepareHealthEntry(
  input: string,
  deps: SubscribeToolDeps,
  existing: SubscriptionEntry | undefined,
): Promise<AddOutcome> {
  const trimmed = input.trim();
  if (trimmed === '') return { input, reason: 'empty' };
  if (!isValidHealthTarget(trimmed)) return { input, reason: 'invalid_node_target' };

  const snapshot = await readHealthSnapshot(deps.config.stateDir, trimmed);
  const baseline = snapshot !== undefined ? healthSignature(snapshot) : '';
  return {
    input: trimmed,
    entry: {
      id: subscriptionId(trimmed),
      path: trimmed,
      input: trimmed,
      source: 'health',
      rev: existing?.rev ?? baseline,
      notified_rev: existing?.notified_rev ?? baseline,
      seen_rev: existing?.seen_rev ?? '',
      size: 0,
      mtime_ms: snapshot?.checked_at ?? 0,
      notified_at: existing?.notified_at ?? 0,
      seen_at: existing?.seen_at ?? 0,
      origin: 'manual',
      reads: [],
      // once / once_fired 携带 existing（feat/subscribe-once，隐式路径不剥标）。
      ...(existing?.once === true ? { once: true } : {}),
      ...(existing?.once_fired === true ? { once_fired: true } : {}),
    },
  };
}

/** health inspect 的 XML 信封（与文件 inspect 同族；target 替代 path 属性） */
function healthInspectEnvelope(
  entry: SubscriptionEntry,
  attrs: Record<string, string>,
  body: string,
): string {
  const attrText = [
    `node="${escapeXmlAttr(entry.path)}"`,
    `id="${escapeXmlAttr(entry.id)}"`,
    ...Object.entries(attrs).map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`),
  ].join(' ');
  return `<subscription-inspect ${attrText}>\n${body}\n</subscription-inspect>`;
}

/**
 * 显式读取 health 订阅快照：返回宿主最近一次探测的事实（reachable / version /
 * started_at / node_id / name / checked_at / error）。成功返回才推进 seen_rev
 * （与文件 inspect 同口径）；快照缺失不推进任何游标。
 */
async function inspectHealth(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
  now: number,
): Promise<InspectOutcome> {
  const key = resolveKey(state, args, deps);
  if (key === undefined || state.subscriptions[key] === undefined) {
    return { output: 'not_found: inspect 需要已订阅的 node 或 id。', changed: false };
  }
  const entry = state.subscriptions[key];
  if (entry === undefined) return { output: 'not_found', changed: false };

  const snapshot = await readHealthSnapshot(deps.config.stateDir, entry.path);
  if (snapshot === undefined) {
    return {
      output: healthInspectEnvelope(
        entry,
        { status: 'no_snapshot' },
        'No health snapshot yet; the host health watcher has not probed this node.',
      ),
      changed: false,
    };
  }

  const rev = healthSignature(snapshot);
  const attrs: Record<string, string> = {
    rev,
    status: snapshot.reachable ? 'up' : 'down',
    change: entry.seen_rev === rev ? 'none' : 'full',
  };
  if (snapshot.version !== undefined) attrs.version = snapshot.version;
  if (snapshot.started_at !== undefined) attrs.started_at = String(snapshot.started_at);
  if (snapshot.node_id !== undefined) attrs.node_id = snapshot.node_id;
  if (snapshot.name !== undefined) attrs.name = snapshot.name;
  if (snapshot.error !== undefined) attrs.error = snapshot.error;

  const lines: string[] = [
    `target: ${snapshot.target}`,
    `reachable: ${snapshot.reachable ? 'yes' : 'no'}`,
  ];
  if (snapshot.node_id !== undefined) lines.push(`node_id: ${snapshot.node_id}`);
  if (snapshot.name !== undefined) lines.push(`name: ${snapshot.name}`);
  if (snapshot.version !== undefined) lines.push(`version: ${snapshot.version}`);
  if (snapshot.started_at !== undefined) {
    lines.push(
      `started_at: ${snapshot.started_at} (${new Date(snapshot.started_at).toISOString()})`,
    );
  }
  if (snapshot.pid !== undefined) lines.push(`pid: ${snapshot.pid}`);
  if (snapshot.via !== undefined) lines.push(`via: ${snapshot.via}`);
  lines.push(`checked_at: ${snapshot.checked_at} (${new Date(snapshot.checked_at).toISOString()})`);
  if (snapshot.error !== undefined) lines.push(`error: ${snapshot.error}`);

  state.subscriptions[key] = {
    ...entry,
    rev,
    notified_rev: rev,
    seen_rev: rev,
    mtime_ms: snapshot.checked_at,
    seen_at: now,
    notified_at: entry.notified_rev === rev ? entry.notified_at : now,
  };
  return { output: healthInspectEnvelope(entry, attrs, lines.join('\n')), changed: true };
}

/** 解析 agent add 的输入目标列表（target + targets，保持顺序；q-sub-unify-p1） */
function collectAgentInputs(args: Record<string, unknown>): string[] {
  const inputs: string[] = [];
  const single = args.target;
  if (typeof single === 'string' && single.trim() !== '') inputs.push(single);
  const multiple = args.targets;
  if (Array.isArray(multiple)) {
    for (const item of multiple) {
      if (typeof item === 'string') inputs.push(item);
    }
  }
  return inputs;
}

/**
 * 校验并构造 agent 条目（q-sub-unify-p1，照抄 prepareHealthEntry）。
 * 基线：快照已在 ⇒ rev = notified_rev = 当前签名；快照缺失（watcher 尚未落 /
 * private fail-closed）⇒ rev=''，首次观察通知当前状态。重复 add 保留已有游标。
 * 已有 friend 块 / muted / origin 保留（好友边是成员级事实，不被手动 add 覆盖）。
 */
export async function prepareAgentEntry(
  input: string,
  deps: SubscribeToolDeps,
  existing: SubscriptionEntry | undefined,
): Promise<AddOutcome> {
  const trimmed = input.trim();
  if (trimmed === '') return { input, reason: 'empty' };
  if (!isValidAgentTarget(trimmed)) return { input, reason: 'invalid_agent_target' };

  const snapshot = await readAgentSnapshot(deps.config.stateDir, trimmed);
  const baseline = snapshot !== undefined ? agentSignature(snapshot) : '';
  return {
    input: trimmed,
    entry: {
      id: subscriptionId(trimmed),
      path: trimmed,
      input: trimmed,
      source: 'agent',
      rev: existing?.rev ?? baseline,
      notified_rev: existing?.notified_rev ?? baseline,
      seen_rev: existing?.seen_rev ?? '',
      size: 0,
      mtime_ms: snapshot?.checked_at ?? 0,
      notified_at: existing?.notified_at ?? 0,
      seen_at: existing?.seen_at ?? 0,
      origin: existing?.origin ?? 'manual',
      reads: [],
      // q-sub-unify-p2 M5（D-4）：add = 复订 ⇒ 清 muted（取关的逆操作；
      // friend 边保留——取关≠删好友，复订≠重建好友）。
      ...(existing?.friend !== undefined ? { friend: existing.friend } : {}),
      // once / once_fired 携带 existing（feat/subscribe-once，隐式路径不剥标）。
      ...(existing?.once === true ? { once: true } : {}),
      ...(existing?.once_fired === true ? { once_fired: true } : {}),
    },
  };
}

/** agent inspect 的 XML 信封（与 health inspect 同族；target 替代 node 属性） */
function agentInspectEnvelope(
  entry: SubscriptionEntry,
  attrs: Record<string, string>,
  body: string,
): string {
  const attrText = [
    `agent="${escapeXmlAttr(entry.path)}"`,
    `id="${escapeXmlAttr(entry.id)}"`,
    ...Object.entries(attrs).map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`),
  ].join(' ');
  return `<subscription-inspect ${attrText}>\n${body}\n</subscription-inspect>`;
}

/**
 * team-log inspect（q-sub-unify-p2 M6）：有界尾窗口回放近期条目（≤8MiB / ≤50 条素材），
 * 只推进 seen_rev 读标记，不动 notified_rev 通知游标。端口缺省 / 文件缺失 ⇒ 无观察。
 */
async function inspectTeamLog(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
  sessionId: string,
  now: number,
): Promise<InspectOutcome> {
  const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined;
  const rawTarget =
    typeof args.target === 'string' && args.target.trim() !== '' ? args.target.trim() : undefined;
  const key =
    id !== undefined
      ? Object.keys(state.subscriptions).find((k) => state.subscriptions[k]?.id === id)
      : rawTarget !== undefined
        ? teamLogSubscriptionKey(rawTarget)
        : undefined;
  const entry = key !== undefined ? state.subscriptions[key] : undefined;
  if (key === undefined || entry === undefined || entry.source !== 'team-log') {
    return { output: 'not_found: inspect 需要已订阅的 team-log 或 id。', changed: false };
  }
  let observation: Awaited<ReturnType<typeof observeTeamLogEntry>>;
  try {
    observation = await observeTeamLogEntry({ ...entry, rev: '0:' }, deps.teamLog, sessionId);
  } catch {
    observation = undefined;
  }
  if (observation === undefined) {
    return { output: 'no observation: team-log 端口 / 文件不可用。', changed: false };
  }
  const lines = observation.entries.map(
    (item) =>
      `  <entry from="${escapeXmlAttr(item.from)}" kind="${item.kind}" ` +
      `ts="${new Date(item.ts).toISOString()}" /> ${item.preview}`,
  );
  if (observation.truncated) lines.push('  … older entries skipped (8MiB window)');
  const body = lines.length > 0 ? lines.join('\n') : '  (no entries yet)';
  const output =
    `<subscription-inspect teamlog="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" ` +
    `entries="${observation.entries.length}">\n${body}\n</subscription-inspect>`;
  state.subscriptions[key] = { ...entry, seen_rev: entry.rev, seen_at: now };
  return { output, changed: true };
}

/**
 * directory inspect（F3 D1）：宿主快照有界投影（counts + 每类 ≤50 行元数据，L-073），
 * 只推进 seen_rev 读标记，不动 notified_rev 通知游标。端口缺省 / 快照不可得 ⇒ 无观察。
 * 事实=membership/topology，不含 liveness（①双源红线：无 state/presence/reachability 字段）。
 */
async function inspectDirectory(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
  sessionId: string,
  now: number,
): Promise<InspectOutcome> {
  const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined;
  const key =
    id !== undefined
      ? Object.keys(state.subscriptions).find((k) => state.subscriptions[k]?.id === id)
      : directorySubscriptionKey();
  const entry = key !== undefined ? state.subscriptions[key] : undefined;
  if (key === undefined || entry === undefined || entry.source !== 'directory') {
    return { output: 'not_found: inspect 需要已订阅的 directory 或 id。', changed: false };
  }
  let snapshot: Awaited<ReturnType<DirectoryPort['snapshot']>>;
  try {
    snapshot = await deps.directory?.snapshot(sessionId);
  } catch {
    snapshot = undefined;
  }
  if (snapshot === undefined) {
    return { output: 'no observation: directory 端口 / 快照不可用。', changed: false };
  }
  const ROW_CAP = 50;
  const lines: string[] = [];
  const pushRows = <T>(rows: readonly T[], render: (row: T) => string, label: string): void => {
    for (const row of rows.slice(0, ROW_CAP)) lines.push(`  ${render(row)}`);
    if (rows.length > ROW_CAP) lines.push(`  … ${rows.length - ROW_CAP} more ${label} (truncated)`);
  };
  pushRows(
    snapshot.nodes,
    (node) =>
      `<node node_id="${escapeXmlAttr(node.node_id)}" name="${escapeXmlAttr(node.name)}" />`,
    'nodes',
  );
  pushRows(
    snapshot.agents,
    (agent) =>
      `<agent agent_id="${escapeXmlAttr(agent.agent_id)}"` +
      `${agent.team_id !== undefined ? ` team_id="${escapeXmlAttr(agent.team_id)}"` : ''}` +
      `${agent.role !== undefined ? ` role="${escapeXmlAttr(agent.role)}"` : ''} />`,
    'agents',
  );
  pushRows(
    snapshot.peers,
    (peer) =>
      `<peer node_id="${escapeXmlAttr(peer.node_id)}" team_id="${escapeXmlAttr(peer.team_id)}" />`,
    'peers',
  );
  const body = lines.length > 0 ? lines.join('\n') : '  (empty membership)';
  const output =
    `<subscription-inspect directory="${escapeXmlAttr(entry.path)}" id="${escapeXmlAttr(entry.id)}" ` +
    `rev="${membershipSignature(snapshot)}" nodes="${snapshot.nodes.length}" ` +
    `agents="${snapshot.agents.length}" peers="${snapshot.peers.length}">\n${body}\n</subscription-inspect>`;
  state.subscriptions[key] = { ...entry, seen_rev: entry.rev, seen_at: now };
  return { output, changed: true };
}

/**
 * 显式读取 agent 订阅快照：返回宿主最近一次折叠的活动事实（state / presence /
 * role / last_run_ts / name / team_id / checked_at）。成功返回才推进 seen_rev；
 * 快照缺失不推进任何游标（照抄 inspectHealth）。
 */
async function inspectAgent(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
  now: number,
): Promise<InspectOutcome> {
  const key = resolveKey(state, args, deps);
  if (key === undefined || state.subscriptions[key] === undefined) {
    return { output: 'not_found: inspect 需要已订阅的 agent 或 id。', changed: false };
  }
  const entry = state.subscriptions[key];
  if (entry === undefined) return { output: 'not_found', changed: false };

  const snapshot = await readAgentSnapshot(deps.config.stateDir, entry.path);
  if (snapshot === undefined) {
    return {
      output: agentInspectEnvelope(
        entry,
        { status: 'no_snapshot' },
        'No activity snapshot yet; the host agent watcher has not observed this member (private members never produce snapshots).',
      ),
      changed: false,
    };
  }

  const rev = agentSignature(snapshot);
  const attrs: Record<string, string> = {
    rev,
    state: snapshot.state ?? '-',
    change: entry.seen_rev === rev ? 'none' : 'full',
  };
  if (snapshot.presence !== undefined) attrs.presence = snapshot.presence;
  if (snapshot.role !== undefined) attrs.role = snapshot.role;
  if (snapshot.last_run_ts !== undefined) attrs.last_run_ts = String(snapshot.last_run_ts);
  if (snapshot.name !== undefined) attrs.name = snapshot.name;
  if (snapshot.team_id !== undefined) attrs.team_id = snapshot.team_id;

  const lines: string[] = [`target: ${snapshot.target}`];
  if (snapshot.name !== undefined) lines.push(`name: ${snapshot.name}`);
  if (snapshot.team_id !== undefined) lines.push(`team_id: ${snapshot.team_id}`);
  if (snapshot.visibility !== undefined) lines.push(`visibility: ${snapshot.visibility}`);
  lines.push(`state: ${snapshot.state ?? '-'}`);
  lines.push(`presence: ${snapshot.presence ?? '-'}`);
  lines.push(`role: ${snapshot.role ?? '-'}`);
  if (snapshot.last_run_ts !== undefined) {
    lines.push(
      `last_run_ts: ${snapshot.last_run_ts} (${new Date(snapshot.last_run_ts).toISOString()})`,
    );
  }
  if (snapshot.last_event_type !== undefined)
    lines.push(`last_event_type: ${snapshot.last_event_type}`);
  if (snapshot.via !== undefined) lines.push(`via: ${snapshot.via}`);
  lines.push(`checked_at: ${snapshot.checked_at} (${new Date(snapshot.checked_at).toISOString()})`);
  if (entry.friend !== undefined) {
    lines.push(
      `friend: origin=${entry.friend.origin} since=${entry.friend.since}${entry.friend.nick !== undefined ? ` nick=${entry.friend.nick}` : ''}`,
    );
  }

  state.subscriptions[key] = {
    ...entry,
    rev,
    notified_rev: rev,
    seen_rev: rev,
    mtime_ms: snapshot.checked_at,
    seen_at: now,
    notified_at: entry.notified_rev === rev ? entry.notified_at : now,
  };
  return { output: agentInspectEnvelope(entry, attrs, lines.join('\n')), changed: true };
}

/** 解析 script add 的输入名列表（name + names，保持顺序） */
function collectNameInputs(args: Record<string, unknown>): string[] {
  const inputs: string[] = [];
  const single = args.name;
  if (typeof single === 'string' && single.trim() !== '') inputs.push(single);
  const multiple = args.names;
  if (Array.isArray(multiple)) {
    for (const item of multiple) {
      if (typeof item === 'string') inputs.push(item);
    }
  }
  return inputs;
}

/**
 * 校验并构造 script 条目（**用户裁 2026-12-09：去掉脚本白名单**）：
 * 名字即脚本路径（或已声明的脚本名）；`command`/`cwd`/`timeout` 可**内联**给出，
 * 未给则执行时按 `bun run <name>`、cwd=`~/.vessel` 兜底（见 `scriptSpecFor`）。
 * 仍拒：空名 / `..` 路径穿越 / 非法 argv。
 * 基线：rev=''（首次成功输出全量投递，裁点 2：存量问题立刻可见；不同于 file/health
 * 的订阅时基线抑制）。重复 add 保留已有游标 / snapshot / 执行事实。
 */
export function prepareScriptEntry(
  input: string,
  _config: DocSubscriptionConfig,
  existing: SubscriptionEntry | undefined,
  options?: { command?: string[]; cwd?: string; timeoutMs?: number },
): AddOutcome {
  const trimmed = input.trim();
  if (trimmed === '') return { input, reason: 'empty' };
  if (trimmed.length > 512 || trimmed.includes('\u0000') || trimmed.split(/[/]/).includes('..')) {
    return { input, reason: 'invalid_script_name' };
  }
  const command = options?.command;
  if (
    command !== undefined &&
    (command.length === 0 || command.some((arg) => typeof arg !== 'string' || arg.trim() === ''))
  ) {
    return { input, reason: 'invalid_command' };
  }
  if (
    options?.timeoutMs !== undefined &&
    !(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0)
  ) {
    return { input, reason: 'invalid_timeout' };
  }
  return {
    input: trimmed,
    entry: {
      id: subscriptionId(trimmed),
      path: trimmed,
      input: trimmed,
      source: 'script',
      rev: existing?.rev ?? '',
      notified_rev: existing?.notified_rev ?? '',
      ...(options?.command !== undefined ||
      options?.cwd !== undefined ||
      options?.timeoutMs !== undefined
        ? {
            script_options: {
              ...(options?.command !== undefined ? { command: options.command } : {}),
              ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
              ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            },
          }
        : {}),
      seen_rev: existing?.seen_rev ?? '',
      size: existing?.size ?? 0,
      mtime_ms: existing?.mtime_ms ?? 0,
      notified_at: existing?.notified_at ?? 0,
      seen_at: existing?.seen_at ?? 0,
      origin: 'manual',
      reads: [],
      ...(existing?.snapshot !== undefined ? { snapshot: existing.snapshot } : {}),
      ...(existing?.script !== undefined ? { script: existing.script } : {}),
      // once / once_fired 携带 existing（feat/subscribe-once，隐式路径不剥标）。
      ...(existing?.once === true ? { once: true } : {}),
      ...(existing?.once_fired === true ? { once_fired: true } : {}),
    },
  };
}

/** script inspect 的 XML 信封（与 file / health 同族；name 替代 path 属性） */
function scriptInspectEnvelope(
  entry: SubscriptionEntry,
  attrs: Record<string, string>,
  body: string,
): string {
  const attrText = [
    `name="${escapeXmlAttr(entry.path)}"`,
    `id="${escapeXmlAttr(entry.id)}"`,
    ...Object.entries(attrs).map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`),
  ].join(' ');
  return `<subscription-inspect ${attrText}>\n${body}\n</subscription-inspect>`;
}

/**
 * 显式读取 script 订阅：返回最近一次成功 stdout 全文（设计 §2.6：通知只带 diff /
 * 摘要，全文在 inspect）+ 执行事实（last_exit / duration / schedule / output）。
 * 成功返回才推进 seen_rev（与 file / health 同口径）；无输出不推进。
 * 命令本体来自 `scriptSpecFor`（config 声明 → 条目内联 → `bun run <name>` 兜底；只读展示）。
 */
function inspectScript(
  state: SessionSubscriptionState,
  args: Record<string, unknown>,
  deps: SubscribeToolDeps,
  config: DocSubscriptionConfig,
  now: number,
): InspectOutcome {
  const key = resolveKey(state, args, deps);
  if (key === undefined || state.subscriptions[key] === undefined) {
    return { output: 'not_found: inspect 需要已订阅的 name 或 id。', changed: false };
  }
  const entry = state.subscriptions[key];
  if (entry === undefined || entry.source !== 'script') {
    return { output: 'not_found', changed: false };
  }
  const spec = scriptSpecFor(entry, config);
  const facts = entry.script;
  const attrs: Record<string, string> = {
    rev:
      entry.rev === ''
        ? 'never'
        : entry.rev === 'empty'
          ? 'empty'
          : `sha256:${entry.rev.slice(0, 12)}`,
    exit:
      facts === undefined
        ? 'never_run'
        : facts.last_exit === null
          ? facts.last_error !== undefined
            ? 'failed'
            : 'running'
          : String(facts.last_exit),
  };
  attrs.schedule =
    typeof spec.schedule === 'object'
      ? `interval:${spec.schedule.intervalSeconds}s`
      : spec.schedule;
  attrs.output = spec.output;

  const factLines: string[] = [];
  if (facts !== undefined) {
    const exitText =
      facts.last_exit === null
        ? facts.last_error !== undefined
          ? 'failed'
          : 'running'
        : String(facts.last_exit);
    factLines.push(`last_exit: ${exitText}`);
    factLines.push(`last_duration_ms: ${facts.last_duration_ms}`);
    if (facts.last_started_at > 0) {
      factLines.push(
        `last_started_at: ${facts.last_started_at} (${new Date(facts.last_started_at).toISOString()})`,
      );
    }
    if (facts.last_error !== undefined) factLines.push(`last_error: ${facts.last_error}`);
  }
  if (spec !== undefined) factLines.push(`command: ${JSON.stringify(spec.command)}`);
  const inFlight = deps.runner?.isInFlight(scriptFlightKey(state.session_id, entry.path)) ?? false;
  if (inFlight) factLines.push('status: running (a new execution is in flight)');

  // 无全文可给：从未完成 / 空输出 / 超 maxFullBytes 未存 snapshot。
  if (entry.snapshot === undefined) {
    const body =
      entry.rev === 'empty'
        ? 'Script produced no output (empty = no issues).'
        : entry.rev === ''
          ? 'No output yet; the script has not completed a run.'
          : `Output is ${entry.size} bytes (over the full-content limit); use bash to run the script directly.`;
    return {
      output: scriptInspectEnvelope(entry, attrs, [...factLines, body].join('\n')),
      changed: false,
    };
  }

  state.subscriptions[key] = { ...entry, seen_rev: entry.rev, seen_at: now };
  const body = [...factLines, '', entry.snapshot].join('\n');
  return {
    output: scriptInspectEnvelope(entry, { ...attrs, change: 'full' }, body),
    changed: true,
  };
}

/** feat/subscribe-once：add 结果一次性提示（仅 once:true 时输出；缺省输出逐字节不变）。 */
const ONCE_ADD_HINT =
  'once=true: one-shot — the first change notice is followed by automatic removal.';

/**
 * 显式 add 的 once 意图重断言（feat/subscribe-once 裁点①）：once 是每次显式 add 的
 * 显式意图断言——传 once:true ⇒ 置位；不传 ⇒ 清 once 升 persistent（先例：file add 恒置
 * origin='manual'、agent add 清 muted）。once_fired 一并清除（re-add = 新契约，已触发
 * 未移除的残留不再补移除）。**只有显式 add 重断言**；隐式路径（auto-sub edit/write/read、
 * RPC add）经 prepare* 携带 existing.once / once_fired 不剥标。
 */
function reassertOnce(entry: SubscriptionEntry, onceRequested: boolean): void {
  if (onceRequested) entry.once = true;
  else delete entry.once;
  delete entry.once_fired;
}

/** 构造 subscribe 工具 */
export function createSubscribeTool(deps: SubscribeToolDeps): ToolDefinition {
  return {
    name: 'subscribe',
    description:
      'Manage per-session subscriptions. add/remove/list/inspect concrete files; ' +
      'changes produce a short notice, and inspect returns the diff (full content on first read). ' +
      'edit/write auto-subscribe the files they touch (subscribe:false on those tools opts out); ' +
      'read does NOT auto-subscribe by default (subscribe:true on read opts in). ' +
      "Entries carry a tier derived from origin: auto (read/edit, the current body's working set — " +
      'dropped on rotate, re-attached on the next edit/write) vs persistent (manual/implicit — ' +
      'kept across rotate). list shows tier per entry. ' +
      'once:true on add makes a one-shot subscription (explicit sources only): it waits for the ' +
      'first change notice, then auto-removes itself via the normal remove path (a removal notice ' +
      'follows the change notice); it persists across rotate until fired, and re-adding without ' +
      'once upgrades it to persistent. Implicit fixed-push sources reject once. ' +
      'source:"health" subscribes a node\'s health instead of a file: node is a local node_id ' +
      'or a federation address <principal>@<node_id>:<team_id> (for a node in another fleet, ' +
      'prefer the federation address form); reachability flips, version ' +
      'changes and restarts (started_at) produce a health notice, inspect returns the snapshot. ' +
      'source:"script" subscribes a detection script declared in the user config allowlist ' +
      '(plugins.doc-subscription.config.scripts): name must match a declared script (you cannot ' +
      'add or change commands); its stdout changes produce a script notice (empty output = no ' +
      'notice), inspect returns the latest full output. ' +
      'source:"agent" subscribes a member\'s activity instead of a file: target is a local ' +
      'agent_id or a federation address <principal>@<node_id>:<team_id>; state/presence flips, ' +
      'role changes and run completions produce an agent notice, inspect returns the activity ' +
      'snapshot (private members never produce snapshots). ' +
      'source:"directory" subscribes the local membership/topology directory (single target "*", ' +
      'the default): nodes registry entries, visible member roster and federation peers config; ' +
      'added/removed ids produce a directory notice, inspect returns the membership snapshot ' +
      '(membership facts only — liveness stays with the health source; private members never appear). ' +
      'use remove to clear subscriptions you no longer need (e.g. when switching tasks); ' +
      'remove on a dead target (deleted file / closed agent / agent confirmed missing from the ' +
      'registry) truly deletes it (including friend ' +
      'edges), while remove on a live agent friend/implicit entry only mutes it. ' +
      'action "prune" clears all dead-target subscriptions of this session in one call ' +
      '(including manual dead entries). remove without a single target accepts bulk filters ' +
      '(source/tier/prefix/dead_only); a bare full clear (no target, no filter) returns a ' +
      'preview unless confirm:true is passed.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'remove', 'list', 'inspect', 'prune'],
          description: 'add | remove | list | inspect | prune (default list)',
        },
        source: {
          type: 'string',
          enum: [
            'file',
            'health',
            'script',
            'agent',
            'inbox',
            'bash-job',
            'bus',
            'team-log',
            'directory',
          ],
          description:
            'Subscription source type (default file). inbox/bash-job/bus are implicit fixed-push ' +
            'sources (default on): remove = mute reminders, add = unmute. bus target = scope word ' +
            '(config/permission/tools/mcp/update); inbox/bash-job target = "*". ' +
            'directory = local membership/topology (single target "*", the default): nodes ' +
            'registry / member roster / federation peers config; added/removed ids produce a ' +
            'directory notice (no liveness — that is the health source).',
        },
        once: {
          type: 'boolean',
          description:
            'One-shot subscription (add only; explicit sources file/health/script/agent/team-log/' +
            'directory): keep the subscription until the first change notice, then auto-remove it ' +
            'via the normal remove path (a removal notice follows the change notice). Default ' +
            'false = existing behavior. Persists across rotate until fired; no TTL. Re-add ' +
            'without once upgrades to a persistent subscription. Not applicable to implicit ' +
            'fixed-push sources (inbox/bash-job/bus) — passing once:true there is an error.',
        },
        path: { type: 'string', description: 'Single file path (add / remove / inspect)' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple file paths (add only)',
        },
        node: {
          type: 'string',
          description:
            'Single node target (source:health add / remove / inspect): local node_id or <principal>@<node_id>:<team_id> (cross-fleet node: prefer the federation address form)',
        },
        nodes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple node targets (source:health add only)',
        },
        target: {
          type: 'string',
          description:
            'Single agent target (source:agent add / remove / inspect): local agent_id or <principal>@<node_id>:<team_id>; source:directory single target "*" (default)',
        },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple agent targets (source:agent add only)',
        },
        name: {
          type: 'string',
          description:
            'Single script name (source:script add / remove / inspect): must be declared in the user config allowlist',
        },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Multiple script names (source:script add only)',
        },
        id: { type: 'string', description: 'Subscription id (remove / inspect)' },
        tier: {
          type: 'string',
          enum: ['auto', 'persistent'],
          description:
            'Bulk remove filter: tier derived from origin (auto = read/edit auto-subscribed; ' +
            'persistent = manual/implicit). Combinable with source/prefix/dead_only.',
        },
        prefix: {
          type: 'string',
          description: 'Bulk remove filter: path/target prefix match.',
        },
        dead_only: {
          type: 'boolean',
          description:
            'Bulk remove filter: only dead targets (deleted files / closed agents / agents ' +
            'confirmed missing from the registry; fail-closed: a missing snapshot or a registry ' +
            'read failure is NOT dead).',
        },
        confirm: {
          type: 'boolean',
          description:
            'Required to execute a bare full clear (remove with no target and no filter). ' +
            'Without it, remove returns a preview (counts + entries) and does not execute.',
        },
      },
    },
    display: { label: 'Subscribe', kind: 'generic' },
    // 校验全部在 handler；工具不写日志
    checkPermission: async () => 'allow',
    handler: async (args: unknown, ctx: ToolContext): Promise<string> => {
      if (!isRecord(args)) return '错误：subscribe 需要 { action }';
      // 零参 peek 范式（对齐 skills/recall）：缺省 action = list，只读计数不消费。
      const action = args.action ?? 'list';
      if (
        action !== 'add' &&
        action !== 'remove' &&
        action !== 'list' &&
        action !== 'inspect' &&
        action !== 'prune'
      ) {
        return '错误：action 必须是 add / remove / list / inspect / prune。';
      }

      const sessionId = ctx.session_id ?? 'default';
      // live 配置（q-subscription-script）：allowlist / 调度每次调用求值，热改即时生效。
      const config = liveConfigOf(deps);
      const effectiveDeps: SubscribeToolDeps = { ...deps, config };
      let state: SessionSubscriptionState;
      try {
        state = await deps.store.load(sessionId);
      } catch {
        return '错误：读取订阅状态失败。';
      }

      if (action === 'list') return formatList(state);

      if (action === 'inspect') {
        // health / script 源（additive）：按条目 source 分派；file 路径逐字节不变。
        const inspectKey = resolveKey(state, args, effectiveDeps);
        const inspectSource =
          inspectKey !== undefined ? state.subscriptions[inspectKey]?.source : undefined;
        const outcome =
          inspectSource === 'health'
            ? await inspectHealth(state, args, effectiveDeps, Date.now())
            : inspectSource === 'agent'
              ? await inspectAgent(state, args, effectiveDeps, Date.now())
              : inspectSource === 'team-log'
                ? await inspectTeamLog(state, args, effectiveDeps, sessionId, Date.now())
                : inspectSource === 'directory' || args.source === 'directory'
                  ? await inspectDirectory(state, args, effectiveDeps, sessionId, Date.now())
                  : inspectSource === 'script'
                    ? inspectScript(state, args, effectiveDeps, config, Date.now())
                    : await inspectSubscription(state, args, effectiveDeps, Date.now());
        if (outcome.changed) {
          try {
            await deps.store.save(state);
          } catch {
            return '错误：保存订阅状态失败。';
          }
        }
        return outcome.output;
      }

      if (action === 'remove') {
        // F3 D1：directory 显式订阅 ⇒ remove 删除条目（单目标 '*'；id 路径走 formatRemove）。
        if (args.source === 'directory') {
          const key = directorySubscriptionKey();
          if (state.subscriptions[key] === undefined) {
            return `not_found: ${key}`;
          }
          delete state.subscriptions[key];
          try {
            await deps.store.save(state);
          } catch {
            return '错误：保存订阅状态失败。';
          }
          return `removed: ${key}`;
        }
        // q-sub-unify-p2 M6：team-log 显式订阅 ⇒ remove 删除条目（P1 语义；id 路径走 formatRemove）。
        if (args.source === 'team-log' && typeof args.target === 'string') {
          const raw = args.target.trim();
          const key = raw !== '' ? teamLogSubscriptionKey(raw) : undefined;
          if (key === undefined || state.subscriptions[key] === undefined) {
            return `not_found: ${raw}`;
          }
          delete state.subscriptions[key];
          try {
            await deps.store.save(state);
          } catch {
            return '错误：保存订阅状态失败。';
          }
          return `removed: ${key}`;
        }
        // q-sub-unify-p2 M5（§4.4）：隐式源 remove = 写 muted（退订提醒；lazy
        // default-on D3——无条目=on，静音才落条目）。bus 按 scope 词，inbox/bash-job 源级 '*'。
        const removeSource = args.source;
        if (removeSource === 'inbox' || removeSource === 'bash-job' || removeSource === 'bus') {
          return await muteImplicitSource(state, removeSource, args, deps);
        }
        const hasSingleSelector =
          (typeof args.path === 'string' && args.path.trim() !== '') ||
          (typeof args.node === 'string' && args.node.trim() !== '') ||
          (typeof args.target === 'string' && args.target.trim() !== '') ||
          (typeof args.name === 'string' && args.name.trim() !== '') ||
          (typeof args.id === 'string' && args.id.trim() !== '');
        if (hasSingleSelector) {
          const result = await formatRemove(
            state,
            args,
            (input) => resolveInput(config, input),
            effectiveDeps,
          );
          if (result.startsWith('removed:') || result.startsWith('muted:')) {
            // script 源 remove ⇒ disarm interval 真 timer（q-subscription-script-p1；
            // 在飞进程不杀，受各自超时闸约束，结果丢一次可接受——订阅已删不再 drain）。
            const removedKey = result.slice('removed: '.length);
            if (removedKey.startsWith('script:')) {
              deps.runner?.disarmInterval(
                scriptFlightKey(sessionId, removedKey.slice('script:'.length)),
              );
            }
            try {
              await deps.store.save(state);
            } catch {
              return '错误：保存订阅状态失败。';
            }
          }
          return result;
        }
        // 无单目标 ⇒ bulk 过滤 / 裸全清（下方与 prune 共用单源路径）。
      }

      // §14 bulk-prune（q-subscription-lifecycle B1，S7）：prune = dead-only 一键清
      // （含 manual 死条目 = S3 逃生口批量版，手动动作非自动 prune）；remove 无单目标 ⇒
      // 过滤 bulk（source/tier/prefix/dead_only）；裸全清（无过滤）缺省预览不执行，
      // confirm:true 才执行。逐条语义复用 removeSubscriptionEntry 单源；一次 store.mutate
      // per-session 串行链内循环原子落盘。
      if (action === 'remove' || action === 'prune') {
        const parsed = action === 'prune' ? { deadOnly: true } : parseBulkFilter(args);
        if (typeof parsed === 'string') return parsed;
        const filter = parsed;
        const bareFullClear =
          action === 'remove' &&
          filter.source === undefined &&
          filter.tier === undefined &&
          filter.prefix === undefined &&
          filter.deadOnly !== true;
        if (bareFullClear && args.confirm !== true) {
          // 预览：同一决策函数跑 state 副本（零副作用不写盘）；二次意图表达后才执行。
          const preview = await runBulkRemove(structuredClone(state), filter, effectiveDeps);
          return formatBulkOutcome(preview, true);
        }
        let outcome: SubscriptionBulkOutcome = {
          removed: 0,
          muted: 0,
          preserved: 0,
          entries: [],
          truncated: false,
        };
        try {
          await deps.store.mutate(sessionId, async (fresh) => {
            outcome = await runBulkRemove(fresh, filter, effectiveDeps);
            return outcome.removed > 0 || outcome.muted > 0 ? fresh : undefined;
          });
        } catch {
          return '错误：保存订阅状态失败。';
        }
        disarmRemovedScripts(outcome, deps, sessionId);
        return formatBulkOutcome(outcome, false);
      }

      // add：source 泛化（q-health-subscription / q-subscription-script / q-sub-unify-p1）——
      // 缺省 'file'（零回归）；'health' 走 node/nodes；'script' 走 name/names；'agent' 走 target/targets。
      const source = args.source ?? 'file';
      if (
        source !== 'file' &&
        source !== 'health' &&
        source !== 'script' &&
        source !== 'agent' &&
        source !== 'inbox' &&
        source !== 'bash-job' &&
        source !== 'bus' &&
        source !== 'team-log' &&
        source !== 'directory'
      ) {
        return '错误：source 必须是 file / health / script / agent / inbox / bash-job / bus / team-log / directory。';
      }

      // feat/subscribe-once：once 只适用显式源 add；隐式固定推送源（inbox/bash-job/bus）
      // 默认开、remove=静音，无一次性语义 ⇒ 显式报错（不得静默忽略，避免误解为「会一次性」）。
      // 缺省/false ⇒ 既有行为逐字不变（含隐式源 add=unmute）。
      const onceRequested = args.once === true;
      if (onceRequested && (source === 'inbox' || source === 'bash-job' || source === 'bus')) {
        return '错误：once 不适用于隐式固定推送源（inbox/bash-job/bus）——它们默认开、remove=静音，无一次性语义。';
      }

      // q-sub-unify-p2 M6：team-log 活动订阅（显式条目，offset 游标；canRead fail-closed
      // 只订本 team；端口缺省 ⇒ 不可订）。add 设基线 = 当前文件 size（不补历史）。
      if (source === 'team-log') {
        const inputs = collectAgentInputs(args);
        if (inputs.length === 0) return '错误：source:team-log add 需要 target 或 targets。';
        const port = deps.teamLog;
        if (port === undefined) return '错误：team-log 端口未装配，无法订阅。';
        const added: SubscriptionEntry[] = [];
        const rejected: Array<{ input: string; reason: string }> = [];
        const seen = new Set<string>();
        for (const input of inputs) {
          const target = input.trim();
          if (seen.has(target)) continue;
          seen.add(target);
          const key = teamLogSubscriptionKey(target);
          const outcome = await prepareTeamLogEntry(
            target,
            port,
            sessionId,
            state.subscriptions[key],
          );
          if (outcome.entry === undefined) {
            rejected.push({ input: outcome.input, reason: outcome.reason ?? 'invalid' });
            continue;
          }
          reassertOnce(outcome.entry, onceRequested);
          state.subscriptions[key] = outcome.entry;
          added.push(outcome.entry);
        }
        if (added.length > 0) {
          try {
            await deps.store.save(state);
          } catch {
            return '错误：保存订阅状态失败。';
          }
        }
        const lines: string[] = [];
        if (added.length > 0) {
          lines.push(`added ${added.length}:`);
          for (const entry of added) lines.push(`  ${entry.path} (team-log)`);
          lines.push(
            'New team log entries will produce a short notice; ' +
              'use action "inspect" to view recent entries.',
          );
          if (onceRequested) lines.push(ONCE_ADD_HINT);
        }
        if (rejected.length > 0) {
          lines.push(`rejected ${rejected.length}:`);
          for (const item of rejected) lines.push(`  ${item.reason}: ${item.input}`);
        }
        return lines.join('\n');
      }

      // F3 D1：directory 成员/拓扑订阅（显式条目，signature 游标；单目标 '*'，
      // target 缺省即 '*'；端口缺省 ⇒ 不可订）。add 设基线 = 当前成员集指纹（不补历史）。
      if (source === 'directory') {
        const port = deps.directory;
        if (port === undefined) return '错误：directory 端口未装配，无法订阅。';
        const raw =
          typeof args.target === 'string' && args.target.trim() !== '' ? args.target.trim() : '*';
        const key = directorySubscriptionKey();
        const outcome = await prepareDirectoryEntry(raw, port, sessionId, state.subscriptions[key]);
        if (outcome.entry === undefined) {
          return `rejected: ${outcome.reason ?? 'invalid'}: ${outcome.input}`;
        }
        reassertOnce(outcome.entry, onceRequested);
        state.subscriptions[key] = outcome.entry;
        try {
          await deps.store.save(state);
        } catch {
          return '错误：保存订阅状态失败。';
        }
        return (
          `added 1:\n  ${outcome.entry.path} (directory)\n` +
          'Membership changes (nodes / members / federation peers) will produce a short notice; ' +
          'use action "inspect" to view the membership snapshot.' +
          (onceRequested ? `\n${ONCE_ADD_HINT}` : '')
        );
      }

      // q-sub-unify-p2 M5（§4.4）：隐式源 add = 清 muted（复订；lazy D3——解静音
      // 删除条目恢复无条目=on 静息态，零物化）。
      if (source === 'inbox' || source === 'bash-job' || source === 'bus') {
        return await unmuteImplicitSource(state, source, args, deps);
      }

      if (source === 'agent') {
        const inputs = collectAgentInputs(args);
        if (inputs.length === 0) return '错误：source:agent add 需要 target 或 targets。';
        const added: SubscriptionEntry[] = [];
        const rejected: Array<{ input: string; reason: string }> = [];
        const seen = new Set<string>();
        for (const input of inputs) {
          const target = input.trim();
          if (seen.has(target)) continue;
          seen.add(target);
          const key = agentSubscriptionKey(target);
          const outcome = await prepareAgentEntry(target, deps, state.subscriptions[key]);
          if (outcome.entry === undefined) {
            rejected.push({ input: outcome.input, reason: outcome.reason ?? 'invalid' });
            continue;
          }
          reassertOnce(outcome.entry, onceRequested);
          state.subscriptions[key] = outcome.entry;
          added.push(outcome.entry);
        }
        if (added.length > 0) {
          try {
            await deps.store.save(state);
          } catch {
            return '错误：保存订阅状态失败。';
          }
        }
        const lines: string[] = [];
        if (added.length > 0) {
          lines.push(`added ${added.length}:`);
          for (const entry of added) {
            const friendMark = entry.friend !== undefined ? ` (friend=${entry.friend.origin})` : '';
            lines.push(`  ${entry.path} (agent)${friendMark}`);
          }
          lines.push(
            'Activity changes (state / presence / role / run completion) will produce a short notice; ' +
              'use action "inspect" to view the activity snapshot.',
          );
          if (onceRequested) lines.push(ONCE_ADD_HINT);
        }
        if (rejected.length > 0) {
          lines.push(`rejected ${rejected.length}:`);
          for (const item of rejected) lines.push(`  ${item.reason}: ${item.input}`);
        }
        return lines.join('\n');
      }

      if (source === 'script') {
        const inputs = collectNameInputs(args);
        if (inputs.length === 0) return '错误：source:script add 需要 name 或 names。';
        const added: SubscriptionEntry[] = [];
        const rejected: Array<{ input: string; reason: string }> = [];
        const seen = new Set<string>();
        for (const input of inputs) {
          const name = input.trim();
          if (seen.has(name)) continue;
          seen.add(name);
          const key = scriptSubscriptionKey(name);
          // 用户裁 2026-12-09：可内联 command/cwd/timeout；未给则执行时按 `bun run <name>` 兜底。
          const rawCommand = Array.isArray(args.command)
            ? args.command.filter((arg): arg is string => typeof arg === 'string')
            : undefined;
          const rawCwd =
            typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd : undefined;
          const rawTimeout =
            typeof args.timeout_ms === 'number' &&
            Number.isFinite(args.timeout_ms) &&
            args.timeout_ms > 0
              ? args.timeout_ms
              : undefined;
          const outcome = prepareScriptEntry(name, config, state.subscriptions[key], {
            ...(rawCommand !== undefined ? { command: rawCommand } : {}),
            ...(rawCwd !== undefined ? { cwd: rawCwd } : {}),
            ...(rawTimeout !== undefined ? { timeoutMs: rawTimeout } : {}),
          });
          if (outcome.entry === undefined) {
            rejected.push({ input: outcome.input, reason: outcome.reason ?? 'invalid' });
            continue;
          }
          reassertOnce(outcome.entry, onceRequested);
          state.subscriptions[key] = outcome.entry;
          added.push(outcome.entry);
        }
        if (added.length > 0) {
          try {
            await deps.store.save(state);
          } catch {
            return '错误：保存订阅状态失败。';
          }
        }
        const lines: string[] = [];
        if (added.length > 0) {
          lines.push(`added ${added.length}:`);
          for (const entry of added) lines.push(`  ${entry.path} (script)`);
          lines.push(
            'Script output changes will produce a short notice (empty output = no notice); ' +
              'use action "inspect" to view the latest full output.',
          );
          if (onceRequested) lines.push(ONCE_ADD_HINT);
        }
        if (rejected.length > 0) {
          lines.push(`rejected ${rejected.length}:`);
          for (const item of rejected) lines.push(`  ${item.reason}: ${item.input}`);
          lines.push(
            '可内联 command（argv）/ cwd / timeout_ms；未给则按 `bun run <name>`（cwd=~/.vessel）执行。',
          );
        }
        return lines.join('\n');
      }

      if (source === 'health') {
        const inputs = collectNodeInputs(args);
        if (inputs.length === 0) return '错误：source:health add 需要 node 或 nodes。';
        const added: SubscriptionEntry[] = [];
        const rejected: Array<{ input: string; reason: string }> = [];
        const seen = new Set<string>();
        for (const input of inputs) {
          const target = input.trim();
          if (seen.has(target)) continue;
          seen.add(target);
          const key = healthSubscriptionKey(target);
          // live deps（hot-gate 残留修复）：stateDir 热改后基线快照读新目录，与 inspect 同口径。
          const outcome = await prepareHealthEntry(target, effectiveDeps, state.subscriptions[key]);
          if (outcome.entry === undefined) {
            rejected.push({ input: outcome.input, reason: outcome.reason ?? 'invalid' });
            continue;
          }
          reassertOnce(outcome.entry, onceRequested);
          state.subscriptions[key] = outcome.entry;
          added.push(outcome.entry);
        }
        if (added.length > 0) {
          try {
            await deps.store.save(state);
          } catch {
            return '错误：保存订阅状态失败。';
          }
        }
        const lines: string[] = [];
        if (added.length > 0) {
          lines.push(`added ${added.length}:`);
          for (const entry of added) lines.push(`  ${entry.path} (health)`);
          lines.push(
            'Health changes (reachability / version / restart) will produce a short notice; ' +
              'use action "inspect" to view the snapshot.',
          );
          if (onceRequested) lines.push(ONCE_ADD_HINT);
        }
        if (rejected.length > 0) {
          lines.push(`rejected ${rejected.length}:`);
          for (const item of rejected) lines.push(`  ${item.reason}: ${item.input}`);
        }
        return lines.join('\n');
      }

      // add（file）
      const inputs = collectAddInputs(args);
      if (inputs.length === 0) return '错误：add 需要 path 或 paths。';

      const added: SubscriptionEntry[] = [];
      const rejected: Array<{ input: string; reason: string }> = [];
      const seen = new Set<string>();

      for (const input of inputs) {
        const existingCanonical = canonicalPath(resolveInput(config, input.trim()));
        if (seen.has(existingCanonical)) continue;
        seen.add(existingCanonical);

        // live deps（hot-gate 残留修复）：cwd 热改后条目解析与上方 dedup 键同一份活配置，
        // 不再「dedup 用 live、落盘用快照」分裂出两条不同 canonical 的重复条目。
        const outcome = await prepareEntry(
          input,
          effectiveDeps,
          state.subscriptions[existingCanonical] ?? undefined,
        );
        if (outcome.entry === undefined) {
          rejected.push({ input: outcome.input, reason: outcome.reason ?? 'invalid' });
          continue;
        }
        // manual add 恒置 'manual'（升级梯顶端：永不自过期）；reads 引用计数保留。
        outcome.entry.origin = 'manual';
        reassertOnce(outcome.entry, onceRequested);
        state.subscriptions[outcome.entry.path] = outcome.entry;
        added.push(outcome.entry);
      }

      if (added.length > 0) {
        try {
          await deps.store.save(state);
        } catch {
          return '错误：保存订阅状态失败。';
        }
      }

      const lines: string[] = [];
      if (added.length > 0) {
        lines.push(`added ${added.length}:`);
        for (const entry of added) lines.push(`  ${entry.path}`);
        lines.push('Changes will produce a short notice; use action "inspect" to view them.');
        if (onceRequested) lines.push(ONCE_ADD_HINT);
      }
      if (rejected.length > 0) {
        lines.push(`rejected ${rejected.length}:`);
        for (const item of rejected) lines.push(`  ${item.reason}: ${item.input}`);
      }
      return lines.join('\n');
    },
  };
}

/**
 * 自动订阅入口（edit/write AfterTool hook 用，蜂群 Phase 1 第二重保险）。
 * 复用 prepareEntry（边界 / 大小 / 敏感判定与手动 add 同口径）；成功后把当前观察记为
 * **基线**（rev = notified_rev）：自己刚做的改动不出卡，只有他人再改（rev 不同）才通知。
 * seen_rev 保持 ''（模型尚未 inspect）。任何拒绝（deny / 越界 / 不存在 / 过大 / 敏感）静默跳过。
 * 返回是否写入了状态（无变化不写盘）。
 */
/**
 * edit/write 来源事实（AfterTool hook 从 HookContext 取，设计 §2.2）。
 * 缺省（旧 caller / 装配未填）⇒ 不标 last_writer、cwd 回退 config.cwd（现状基线，零回归）。
 */
export interface WriteOrigin {
  tool: 'edit' | 'write';
  /** 成员 id（HookContext.agent_id）；缺省 ⇒ last_writer.member_id 缺省，抑制回退 session_id 判等 */
  member_id?: string;
  /** 成员实际 cwd（HookContext.cwd）；缺省回退 config.cwd（现状） */
  cwd?: string;
}

/** last_writer 实质判等：ts 只作诊断不参与（同 rev/成员/工具/session ⇒ 抑制语义相同） */
function sameOrigin(a: ChangeOrigin | undefined, b: ChangeOrigin | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.rev === b.rev &&
    a.member_id === b.member_id &&
    a.tool === b.tool &&
    a.session_id === b.session_id
  );
}

export async function autoSubscribePath(
  deps: SubscribeToolDeps,
  sessionId: string,
  rawPath: string,
  origin?: WriteOrigin,
): Promise<boolean> {
  const trimmed = rawPath.trim();
  if (trimmed === '') return false;
  // live 配置（hot-gate 残留修复）：自动订阅与手动 add 同口径读活配置（cwd / maxFullBytes
  // 热改即时生效）；洞1 修复不变：成员实际 cwd 优先（HookContext.cwd），缺省回退活 config.cwd。
  const base = liveConfigOf(deps);
  const config = origin?.cwd !== undefined ? { ...base, cwd: origin.cwd } : base;
  const effectiveDeps: SubscribeToolDeps = { ...deps, config };
  const canonical = canonicalPath(resolveInput(config, trimmed));
  let wrote = false;
  // 原子读改写（设计 §2.2 修洞 3）：load→改→save 整段在 per-session 串行链内，并发批不丢更新。
  await deps.store.mutate(
    sessionId,
    async (state) => {
      const existing = state.subscriptions[canonical] ?? undefined;
      const outcome = await prepareEntry(trimmed, effectiveDeps, existing);
      if (outcome.entry === undefined) return undefined;
      const entry = outcome.entry;
      // 升级梯 manual > edit > read：manual 不降级；read 条目被 edit/write 触碰升为 'edit'
      // （清除后不再自过期）；新建置 'edit'。
      entry.origin = existing?.origin === 'manual' ? 'manual' : 'edit';

      const observation = await observeEntry(entry, effectiveDeps);
      if (observation !== undefined) {
        entry.rev = observation.rev;
        entry.size = observation.size;
        entry.mtime_ms = observation.mtime_ms;
        // 基线抑制：该 rev 视为「已通知」，自己刚做的改动不出卡；他人再改时 BeforeLlm 才通知。
        entry.notified_rev = observation.rev;
        entry.notified_at = Date.now();
        // 来源标记（设计 §2.2）：基线化同时记 last_writer；origin 缺省（旧 caller）不标。
        if (origin !== undefined) {
          entry.last_writer = {
            session_id: sessionId,
            ...(origin.member_id !== undefined ? { member_id: origin.member_id } : {}),
            tool: origin.tool,
            ts: Date.now(),
            rev: observation.rev,
          };
        }
      }

      if (
        existing !== undefined &&
        existing.rev === entry.rev &&
        existing.notified_rev === entry.notified_rev &&
        existing.seen_rev === entry.seen_rev &&
        existing.size === entry.size &&
        existing.mtime_ms === entry.mtime_ms &&
        // origin 升级（read → edit）也算变化；reads 原样携带不改，无需比较。
        existing.origin === entry.origin &&
        // last_writer 实质判等（ts 除外）：同来源同内容重触不写盘。
        sameOrigin(existing.last_writer, entry.last_writer)
      ) {
        return undefined; // 无变化不写盘
      }
      state.subscriptions[entry.path] = entry;
      wrote = true;
      return state;
      // 成员指针（§2.6）：edit/write 落盘同步更新（origin.member_id 可得时）。
    },
    origin?.member_id,
  );
  return wrote;
}

/** 从记录读取有限数字（镜像 basic-tools readNumber：非有限数字 ⇒ undefined ⇒ 走缺省） */
function readRequestNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * read 自动订阅入口（line-level，蜂群协作增强；AfterTool hook 用）。
 *
 * 口径（CONTRACT-swarm-subscribe §0/§2）：
 * - **attempt-based + 自然成功近似**：offset/limit 校验镜像 read 工具，clamp 校验天然滤掉
 *   失败 read（不存在 / 目录 / 二进制 / 超 8MiB / offset>total / 非法 offset、limit ⇒ 不订阅）。
 * - **clamp 范围 = 请求范围 ∩ 文件实际行数**，是实际返回范围的超集（token 闸只裁不增）⇒
 *   只会多通知不会漏通知。诚实标注：clamp 用 AfterTool 时刻的文件行数，read 执行与 hook
 *   之间文件被改有小竞态，由观察期内容锚重定位兜底。
 * - 行切分用 basic-tools 导出的 splitLines（与 read 工具行号逐字同源）。
 * - 已有条目：只追加 ReadRef，**不动 rev/notified_rev/seen_rev 任何游标**（保留待发通知；
 *   ref.text = 当前内容 ⇒ 范围级天然基线抑制）。
 * - 新条目：prepareEntry 全套边界/敏感校验 + origin='read' + 基线抑制（notified_rev=当前
 *   观察 rev，autoSubscribePath 同款）；seen_rev=''。
 * - best-effort：任何失败静默跳过；无变化不写盘。
 * - 相对路径按成员实际 cwd 归一化（HookContext.cwd，P1 修洞1）；装配未填时回退 config.cwd（现状）。
 * 返回是否写入了状态。
 */
export async function readSubscribePath(
  deps: SubscribeToolDeps,
  sessionId: string,
  args: Record<string, unknown>,
  cwd?: string,
  memberId?: string,
): Promise<boolean> {
  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  if (rawPath === '') return false;

  // offset/limit 校验镜像 read（basic-tools readFileSlice）：非法 ⇒ 该 read 本身已失败，不订阅。
  const offset = readRequestNumber(args, 'offset') ?? 1;
  if (!Number.isInteger(offset) || offset < 1) return false;
  const limit = readRequestNumber(args, 'limit') ?? DEFAULT_READ_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) return false;

  // live 配置（hot-gate 残留修复）：与 autoSubscribePath / 手动 add 同口径读活配置；
  // 洞1 修复不变：成员实际 cwd 优先（HookContext.cwd），缺省回退活 config.cwd。
  const base = liveConfigOf(deps);
  const config = cwd !== undefined ? { ...base, cwd } : base;
  const canonical = canonicalPath(resolveInput(config, rawPath));
  // 边界前置（observeEntry / prepareEntry 同口径）：deny/ask 的 read 本身已失败，不订阅；
  // 也避免热应用收紧边界后仍把已拒路径的字节读进引用。
  if (evaluatePath(canonical, deps.boundary) !== 'allow') return false;

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(canonical);
  } catch {
    return false;
  }
  if (!info.isFile()) return false;
  if (info.size > MAX_SUBSCRIBE_BYTES) return false;
  let buffer: Buffer;
  try {
    buffer = await readFile(canonical);
  } catch {
    return false;
  }
  if (buffer.includes(0)) return false;

  const lines = splitLines(buffer.toString('utf-8'));
  const total = lines.length;
  if (offset > total) return false; // 含空文件（total=0）
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const ref: ReadRef = { offset, limit, start: offset, end: offset - 1 + slice.length };
  const rangeText = slice.join('\n');
  // 仅当字节数 ≤ maxFullBytes 才存 text；存不下 ⇒ 无 text 的 ref（仍计引用，观察时整文件兜底）。
  if (Buffer.byteLength(rangeText, 'utf-8') <= config.maxFullBytes) ref.text = rangeText;

  // 原子读改写（设计 §2.2 修洞 3）：read 只追加引用 / 新建条目，不记 last_writer（read 非编辑）。
  let wrote = false;
  await deps.store.mutate(
    sessionId,
    async (state) => {
      const existing = state.subscriptions[canonical];
      if (existing !== undefined) {
        existing.reads.push(ref);
        wrote = true;
        return state;
      }

      const outcome = await prepareEntry(rawPath, { ...deps, config }, undefined);
      if (outcome.entry === undefined) return undefined;
      const entry = outcome.entry;
      entry.origin = 'read';
      entry.reads = [ref];
      // 基线抑制：订阅时的观察视为「已通知」，read 本身不出卡；他人再改才通知。
      // rev 直接用刚读 buffer 的 hash（与 observeEntry 同口径），避免二次整文件读。
      entry.rev = sha256Hex(buffer);
      entry.notified_rev = entry.rev;
      entry.notified_at = Date.now();
      entry.size = buffer.byteLength;
      entry.mtime_ms = info.mtimeMs;
      state.subscriptions[entry.path] = entry;
      wrote = true;
      return state;
      // 成员指针（§2.6）：read 订阅落盘同步更新（memberId 可得时；read 不记 last_writer）。
    },
    memberId,
  );
  return wrote;
}
