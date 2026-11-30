/**
 * 环境快照（上下文卡）的**发布指纹**：跨进程重启的去重凭据（0.52）。
 * @module @vessel-agent/core/context
 *
 * 解决的缺口：去重状态原来是 `ExecutionUnit.lastSystemContext` —— **纯内存**。每次重启
 * gateway 都是新 body、新 EU，于是 `last === undefined` ⇒ 下一条消息必然重发一张全量
 * 「上下文」卡，哪怕只有消息数/tokens 变了（用户报的「每次重启都发一次」）。
 *
 * 指纹按 session 落进 `SessionState`（RunJournal 单写口），重启后 seed 时恢复，于是：
 * - 新会话（无指纹）⇒ 发全量卡（用户要的「新会话开始才发」）；
 * - 重启且 hash 同 ⇒ **不发**；
 * - hash 变了 ⇒ 发卡（跨进程拿不到原文差：全量卡 + previous_hash，不猜是哪一段变了）。
 *
 * **去重键只有 hash**（q-env-notice-dedup P2，方案 B）：上下文卡专职「系统前缀变了没有」。
 * 指纹仍携带 model / tools_count 事实（落盘形状不变，旧指纹照常 normalize），但它们
 * **不参与判定**——模型过渡归 model-change 卡（读指纹 model），跨重启工具面差归
 * restart 卡摘要行（读指纹 tools_count），工具面中途变更归 EU tools 卡。三处判定形状
 * （live 去重键 / changed 词表 / 本指纹比较）必须一致 hash-only，否则 restart 后首卡误判。
 *
 * 这里只放纯函数与类型判定，落盘路径（file / sqlite backend）与 EU 都复用它。
 */

import type { PromptContextFingerprint } from '../types/context.js';

/** 校验一份落盘指纹；任何字段不合法即丢弃（宁可不建卡，也不要不准的去重）。 */
export function normalizePromptContextFingerprint(
  value: unknown,
): PromptContextFingerprint | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const { hash, model, tools_count: toolsCount, at } = raw;
  if (typeof hash !== 'string' || hash === '') return undefined;
  if (typeof model !== 'string') return undefined;
  if (typeof toolsCount !== 'number' || !Number.isFinite(toolsCount)) return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  return { hash, model, tools_count: toolsCount, at };
}

/**
 * 两份指纹是否代表「同一个系统前缀」——**只有 hash 参与判定**。
 * model / tools_count 是携带事实（各有专职卡），不是上下文卡的重发理由。
 */
export function samePromptContext(
  left: PromptContextFingerprint | undefined,
  right: PromptContextFingerprint | undefined,
): boolean {
  if (left === undefined || right === undefined) return false;
  return left.hash === right.hash;
}

/**
 * 本轮到底要不要发这张卡。
 *
 * - `live`（同进程上一份快照存在）⇒ 交给既有 `systemContextChanges` 逻辑（可能发布增量卡）；
 * - `live` 不在但有 `restored`（重启后从 SessionState 恢复）⇒ 只在 hash 不同才发；
 * - 都没有 ⇒ 发（新会话）。
 */
export function shouldPublishSystemContext(input: {
  live: boolean;
  restored?: PromptContextFingerprint;
  next: PromptContextFingerprint;
}): boolean {
  if (input.live) return true;
  if (input.restored === undefined) return true;
  return !samePromptContext(input.restored, input.next);
}
