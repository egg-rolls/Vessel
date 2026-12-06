/**
 * ask authority 分类（capability-approval M4，设计 §5/§8）。
 *
 * 设计依据：`docs/dev/design/capability-approval-design.md`（外层仓）。
 * `ask` 分级：**授权类**（凭据／生产重启／破坏性／跨红线）必须人类；
 * **非授权类**（信息/澄清/非破坏）用**白名单枚举**，未在白名单内 ⇒ fail-closed 归人类。
 *
 * 三条硬口径（§8 backend-arch 会签）：
 * 1. **入口 fail-closed**：无法判定 ⇒ 人类。缺省（未声明白名单类别 / refs 未注入 /
 *    内容命中 A 档）一律 `human`，绝不默认放行、绝不静默降级。
 * 2. **分类清单与 A 档同源**：本模块**不自带**任何凭据路径 / never 键 / secret 键清单 ——
 *    全部经 {@link AskAuthorityRefs} 由装配层从既有单源注入：
 *    - `credentialPaths` ← basic-tools `DEFAULT_DENY_PATHS` + 配置 `deny_paths`
 *      （`plugins/tools/basic-tools/src/path-boundary.ts`，read/edit/bash 同一份边界）；
 *    - `neverAutoApprove` ← `DEFAULT_NEVER_AUTO_APPROVE`
 *      （`src/config/permission-defaults.ts`，perm-F1 单一真源）；
 *    - `isSensitiveKey` ← `packages/config/src/secrets.ts`（redact-secrets 写面自守同源）；
 *    - PII 句柄形状 ← 本包 `pii/rules.ts` `findHandles`（guardrail-pii / pii_reveal 同源）。
 *    唯一在本模块内联的常量是「864x 生产端口段 / 生产操作 / 破坏性操作」的**枚举模式**：
 *    864x 零触是运行铁律（无代码常量可引），模式即其字面编码；其余全部引用注入。
 * 3. **白名单枚举（非黑名单）**：非授权类只有 {@link NON_AUTHORITY_ASK_CATEGORIES}
 *    三个显式类别；调用方必须显式声明其一且内容零 A 档命中才判 `non_authority`。
 *
 * 本模块是**纯分类器**：不做放行、不发事件、不碰权限链。判定结果由 ask 工具写进
 * `ask.user.requested` 事件（additive `authority` 字段），供 bridge / serve / 待批页
 * 与未来的上级 agent 应答闸消费。ask 本身仍走同一 permission/guardrail/hook 管道
 * （`tool-pipeline.ts`），本模块不新增任何旁路。
 *
 * @module @vessel-agent/core/runtime
 */

import { findHandles } from '../pii/rules.js';

/**
 * 非授权类白名单（**枚举式**，设计 §5「信息/澄清/非破坏」）。
 *
 * 只有显式声明且命中本枚举的 ask 才可能判 `non_authority`；其余一律人类（fail-closed）。
 * 新增类别必须同时改这里与 ask 工具 inputSchema 的 enum（同源消费，不另立清单）。
 */
export const NON_AUTHORITY_ASK_CATEGORIES = [
  /** 信息类：向人类要一个只有人知道的事实（非凭据、非生产面）。 */
  'information',
  /** 澄清类：指令有歧义，请人类澄清意图（不涉及授权决定）。 */
  'clarification',
  /** 非破坏选择类：在若干**非破坏**选项里请人类挑一个（不触红线、不可逆操作除外）。 */
  'non_destructive_choice',
] as const;

export type NonAuthorityAskCategory = (typeof NON_AUTHORITY_ASK_CATEGORIES)[number];

/** authority 两档：`human` = 必须人类应答；`non_authority` = 白名单内的非授权类。 */
export type AskAuthorityClass = 'human' | 'non_authority';

/** 分类结果（additive 写进 `ask.user.requested` 事件的 `authority` 字段）。 */
export interface AskAuthorityDecision {
  authority: AskAuthorityClass;
  /**
   * 稳定原因码（审计 / 展示用）。`human` 档至少一条；`non_authority` 恒空。
   * 码名是契约：读侧（serve / 待批页）按码展示，不猜文本。
   */
  reasons: string[];
  /** 仅 `non_authority` 档有值：命中的白名单类别。 */
  category?: NonAuthorityAskCategory;
}

/**
 * A 档同源引用（装配层注入；**禁止**在消费侧另抄一份清单）。
 *
 * 缺省（undefined）= 无法判定 ⇒ 一律人类（入口 fail-closed）。
 */
export interface AskAuthorityRefs {
  /** deny_paths 凭据路径（basic-tools DEFAULT_DENY_PATHS + 配置 deny_paths，原样字符串）。 */
  credentialPaths: readonly string[];
  /** never_auto_approve 安全地板键（DEFAULT_NEVER_AUTO_APPROVE，含 scoped 键）。 */
  neverAutoApprove: readonly string[];
  /** secret 键判定（packages/config/secrets.ts isSensitiveKey，redact-secrets 同源）。 */
  isSensitiveKey: (key: string) => boolean;
}

/** 分类输入的一道题（ask 工具归一化后的形状子集）。 */
export interface AskAuthorityQuestion {
  question: string;
  header?: string;
  options?: readonly string[];
}

/**
 * 生产面 / 破坏性操作的**枚举模式**（A 档「生产 864x 零触 / 生产重启 / 破坏性」）。
 *
 * 864x 零触（含只读 GET）是运行铁律，仓内无对应代码常量 —— `\b864\d\b` 即该段的
 * 字面编码；`gateway.restart` / `plugins.reload` 是生产停/重启面 RPC 名（与
 * `src/runtime/vessel-meta.ts` 的方法名同一字面量）。其余为显式破坏性操作枚举。
 * 命中即人类；未命中**不代表安全**——白名单缺省仍 fail-closed 归人类。
 */
const PRODUCTION_PORT_PATTERN = /\b864\d\b/;
const PRODUCTION_RPC_PATTERN = /gateway\.restart|plugins\.reload/;
const PRODUCTION_CONTEXT_PATTERN = /production|生产/;
const PRODUCTION_OPERATION_PATTERN = /restart|重启|停机|停服|deactivate|reload|\bstop\b/;
const DESTRUCTIVE_OPERATION_PATTERN =
  /rm\s+-rf|mkfs|drop\s+table|git\s+push\s+(-f\b|--force)|reset\s+--hard|format\s+[a-z]:/;
/** master-key / root-secret：A 档「token·master-key 不进 agent 上下文」的字面形。 */
const MASTER_SECRET_PATTERN = /master[-_ ]?key|root[-_ ]?secret/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 白名单成员判定（单一真源 = NON_AUTHORITY_ASK_CATEGORIES）。 */
export function isNonAuthorityCategory(value: unknown): value is NonAuthorityAskCategory {
  return (
    typeof value === 'string' && (NON_AUTHORITY_ASK_CATEGORIES as readonly string[]).includes(value)
  );
}

/**
 * ask authority 分类（纯函数，入口 fail-closed）。
 *
 * 判定顺序：
 * 1. refs 未注入 ⇒ `human`（无法判定 ⇒ 人类）；
 * 2. 显式 `authority: true` 标记 ⇒ 记一条人类原因（标记只能收紧，`false` 不放宽）；
 * 3. 内容扫描（题面 + header + options）：A 档同源命中逐条记原因；
 * 4. 有任何原因 ⇒ `human`；否则类别在白名单内 ⇒ `non_authority`；
 *    类别缺失 / 不在白名单 ⇒ `human`（`category_not_whitelisted`）。
 */
export function classifyAskAuthority(
  questions: readonly AskAuthorityQuestion[],
  opts: { authority?: unknown; category?: unknown },
  refs: AskAuthorityRefs | undefined,
): AskAuthorityDecision {
  if (refs === undefined) {
    return { authority: 'human', reasons: ['authority_refs_unavailable'] };
  }
  const reasons: string[] = [];
  if (opts.authority === true) reasons.push('explicit_authority_marker');

  const rawText = questions
    .map((q) => [q.question, q.header ?? '', ...(q.options ?? [])].join('\n'))
    .join('\n');
  const text = rawText.toLowerCase();

  // A 档①：deny_paths 凭据路径（同源注入，原样子串匹配；大小写不敏感）。
  if (
    refs.credentialPaths.some(
      (entry) => entry.trim() !== '' && text.includes(entry.trim().toLowerCase()),
    )
  ) {
    reasons.push('a_tier_credential_path');
  }
  // A 档②：never_auto_approve 安全地板键（同源注入；含 scoped 键如 agent.close）。
  if (
    refs.neverAutoApprove.some(
      (entry) => entry.trim() !== '' && text.includes(entry.trim().toLowerCase()),
    )
  ) {
    reasons.push('a_tier_never_auto_approve');
  }
  // A 档③：secret 键（isSensitiveKey 同源）+ master-key / root-secret 字面形。
  const tokens = text.match(/[a-z_][a-z0-9_-]*/g) ?? [];
  if (tokens.some((token) => refs.isSensitiveKey(token)) || MASTER_SECRET_PATTERN.test(text)) {
    reasons.push('a_tier_secret_key');
  }
  // A 档④：PII 句柄（guardrail-pii / pii_reveal 同源形状判定）。
  if (findHandles(rawText).length > 0) {
    reasons.push('a_tier_pii_handle');
  }
  // A 档⑤：生产 864x 零触 / 生产停重启面。
  if (
    PRODUCTION_PORT_PATTERN.test(text) ||
    PRODUCTION_RPC_PATTERN.test(text) ||
    (PRODUCTION_CONTEXT_PATTERN.test(text) && PRODUCTION_OPERATION_PATTERN.test(text))
  ) {
    reasons.push('a_tier_production');
  }
  // A 档⑥：显式破坏性操作枚举。
  if (DESTRUCTIVE_OPERATION_PATTERN.test(text)) {
    reasons.push('a_tier_destructive');
  }

  if (reasons.length > 0) return { authority: 'human', reasons };
  if (!isNonAuthorityCategory(opts.category)) {
    return { authority: 'human', reasons: ['category_not_whitelisted'] };
  }
  return { authority: 'non_authority', reasons: [], category: opts.category };
}

/**
 * 读侧形状校验（serve / bridge 消费事件 `authority` 字段用）。
 *
 * 非法 / 缺省 ⇒ undefined；消费侧必须把 undefined 按 `human` 处理（fail-closed，
 * 旧事件 / 旧记录没有该字段，语义与「只能人类答」的现行为一致）。
 */
export function readAskAuthority(value: unknown): AskAuthorityDecision | undefined {
  if (!isRecord(value)) return undefined;
  const authority = value.authority;
  if (authority !== 'human' && authority !== 'non_authority') return undefined;
  // fail-closed：`non_authority` 必须携带白名单内的类别——缺类别 / 非法类别的
  // 「非授权」声明（伪造 / 脏数据）一律不认，读侧回落 human（只能人类答）。
  if (authority === 'non_authority' && !isNonAuthorityCategory(value.category)) return undefined;
  const reasons = Array.isArray(value.reasons)
    ? value.reasons.filter((item): item is string => typeof item === 'string')
    : [];
  const category = isNonAuthorityCategory(value.category) ? value.category : undefined;
  return {
    authority,
    reasons,
    ...(category !== undefined ? { category } : {}),
  };
}
