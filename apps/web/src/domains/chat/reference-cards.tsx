/**
 * 宿主原生引用原子卡（q-reference-card-unify，宪法 15 统一单源）。
 *
 * 把 quote / sessionRefs 接入既有 RichComposer 原子卡管线（与图片/资源 vessel-ref
 * 完全同构），消灭「输入框上方 chrome 行」这第二套 placement 机制：
 * - 两条**宿主原生** AtomicScheme（`vessel-quote` / `vessel-session`，与 vessel-ref
 *   同族命名）直接 concat 进 Composer 喂 RichComposer 的 atomicSchemes —— **不经插件
 *   manifest / 贡献桥**（quote/session 是宿主功能，blocks.md「宿主原生动作」档）。
 * - 状态仍单源权威在 composerDraftStore（quote / sessionRefs 槽不动）；token 只是
 *   正文里的锚，卡片数据按 target 从 store 字段经 React context 解析（portal 保留
 *   React 树上下文，卡片拿得到宿主数据，无需插件端口）。
 * - 卡片视觉复用既有件：quote 卡 = {@link QuoteSummary}（与回落预览条共用条身）；
 *   session 卡 = sessionRefBadges / sessionRefDescription（与回落 chip 同一套数据规则）。
 * - 发送剥 token 后走既有信封 compose（wire 逐字节不变）；无 token 的旧草稿回落上方行。
 *
 * @module web/chat/reference-cards
 */

import { createContext, type ReactNode, useContext } from 'react';
import {
  type AtomicCardProps,
  type AtomicScheme,
  buildAtomicToken,
  segmentByKnownSchemes,
} from '../../components/ui/RichComposer';
import { t } from '../../i18n';
import type { ComposerQuote, ComposerSessionRef } from '../../stores/composerDraftStore';
import { QuoteRemoveButton, QuoteSummary } from './QuoteBlock';
import { type SessionRefScope, sessionRefBadges, sessionRefDescription } from './session-ref';

/** 宿主保留 scheme（vessel- 前缀，与 vessel-ref 同族；草稿 token 不发送，消息侧天然不见）。 */
export const QUOTE_SCHEME = 'vessel-quote';
export const SESSION_SCHEME = 'vessel-session';

const REFERENCE_SCHEMES: ReadonlySet<string> = new Set([QUOTE_SCHEME, SESSION_SCHEME]);

/** quote → 正文锚 token；无稳定 messageId（旧数据 / AI 引用）⇒ null（回落上方行）。 */
export function quoteTokenOf(quote: ComposerQuote): string | null {
  if (quote.messageId === undefined || quote.messageId.length === 0) return null;
  return buildAtomicToken(quote.snippet, QUOTE_SCHEME, quote.messageId);
}

/** session chip → 正文锚 token（target = sessionId）。 */
export function sessionTokenOf(chip: ComposerSessionRef): string | null {
  return buildAtomicToken(chip.title, SESSION_SCHEME, chip.sessionId);
}

/** 按已知 scheme 集剥原子段，文本段逐字保留（分段核心 = RichComposer，零第二解析器）。 */
function stripSchemes(text: string, known: ReadonlySet<string>): string {
  if (text.length === 0) return text;
  let out = '';
  let changed = false;
  for (const segment of segmentByKnownSchemes(text, known)) {
    if (segment.type === 'text') out += segment.text;
    else changed = true;
  }
  return changed ? out : text;
}

/**
 * 剥掉正文里的 vessel-quote / vessel-session token（发送前 / canSend 判据用）。
 * **只丢这两类宿主引用锚**；vessel-ref（图片/资源）token 不在已知集 ⇒ 当文本逐字保留
 * （blocks.md §3.2 token 留 body 裁定不动）。无命中时原样返回（同一引用）。
 */
export function stripReferenceTokens(text: string): string {
  return stripSchemes(text, REFERENCE_SCHEMES);
}

/** 只剥某一 scheme 的 token（quote 单槽顶替删旧锚用）。 */
export function stripSchemeTokens(text: string, scheme: string): string {
  return stripSchemes(text, new Set([scheme]));
}

/**
 * quote 单槽顶替插锚（一次纯值变换，避免「删旧 token / 插新 token」两步 DOM 竞态）：
 * 先剥旧 vessel-quote token（光标按删除量映射校正），再在校正后的光标处插新 token。
 * 无 messageId ⇒ 只剥旧锚不插新（回落上方行）。返回新正文，调用方一次 onChange。
 */
export function replaceQuoteToken(value: string, quote: ComposerQuote, caret: number): string {
  const known = new Set([QUOTE_SCHEME]);
  let out = '';
  let consumed = 0;
  let mappedCaret = 0;
  let caretPlaced = false;
  for (const segment of segmentByKnownSchemes(value, known)) {
    const length = segment.type === 'text' ? segment.text.length : segment.token.length;
    if (!caretPlaced && caret <= consumed + length) {
      // 光标落在本段内（含边界）：文本段映射到段内偏移；被剥原子段映射到段首。
      mappedCaret = out.length + (segment.type === 'text' ? caret - consumed : 0);
      caretPlaced = true;
    }
    if (segment.type === 'text') out += segment.text;
    consumed += length;
  }
  if (!caretPlaced) mappedCaret = out.length;
  const token = quoteTokenOf(quote);
  if (token === null) return out;
  const at = Math.max(0, Math.min(mappedCaret, out.length));
  return out.slice(0, at) + token + out.slice(at);
}

// ── 宿主数据 context（卡片经 portal 渲染，保留 React 树上下文）──────────────

export interface ReferenceCardsContextValue {
  quote?: ComposerQuote;
  sessionRefs: readonly ComposerSessionRef[];
  currentScope?: SessionRefScope;
  onJumpQuote?: (messageId: string) => void;
  onRemoveQuote?: () => void;
  onRemoveSessionRef?: (index: number) => void;
}

const ReferenceCardsContext = createContext<ReferenceCardsContextValue>({ sessionRefs: [] });

export function ReferenceCardsProvider({
  value,
  children,
}: {
  value: ReferenceCardsContextValue;
  children: ReactNode;
}) {
  return <ReferenceCardsContext.Provider value={value}>{children}</ReferenceCardsContext.Provider>;
}

/** × 删除（行内卡共用）：先回写 store 字段，再删 token（照 FileRefCard.remove 范式）。 */
function RemoveButton({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      className="reference-card-remove"
      onClick={onRemove}
      aria-label={label}
      title={label}
    >
      <svg
        width={11}
        height={11}
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />
      </svg>
    </button>
  );
}

/**
 * quote 行内原子卡：复用 {@link QuoteSummary} 条身（图标 + 来源 + 一行摘要）+ ×。
 * 数据按 target（messageId）从权威 quote 字段解析；字段缺 / 不匹配 ⇒ 不画死卡
 * （孤儿 token 由 Composer 守卫剥除）。删卡 = 清 quote 字段 + 删 token（双向）。
 */
function QuoteRefCard({ target, onRemove }: AtomicCardProps) {
  const ctx = useContext(ReferenceCardsContext);
  const quote = ctx.quote;
  if (quote === undefined || quote.messageId !== target) {
    return <span className="rich-atomic-fallback">{target}</span>;
  }
  const remove = () => {
    ctx.onRemoveQuote?.();
    onRemove();
  };
  return (
    <span className="reference-card quote-ref-card" title={quote.snippet}>
      <QuoteSummary quote={quote} onJump={ctx.onJumpQuote} />      <RemoveButton label={t('chat.quote.remove')} onRemove={remove} />
    </span>
  );
}

/**
 * session 行内原子卡：会话名 + 渐进披露徽章（与回落 chip 同一套 sessionRefBadges）+ ×。
 * 数据按 target（sessionId）从权威 sessionRefs 解析；删卡 = removeSessionRef + 删 token。
 */
function SessionRefCard({ target, onRemove }: AtomicCardProps) {
  const ctx = useContext(ReferenceCardsContext);
  const index = ctx.sessionRefs.findIndex((chip) => chip.sessionId === target);
  const chip = index >= 0 ? ctx.sessionRefs[index] : undefined;
  if (chip === undefined) {
    return <span className="rich-atomic-fallback">{target}</span>;
  }
  const badges = sessionRefBadges(chip, ctx.currentScope);
  const remove = () => {
    ctx.onRemoveSessionRef?.(index);
    onRemove();
  };
  return (
    <span
      className="reference-card session-ref-card"
      title={sessionRefDescription(chip)}
      data-session-ref={chip.sessionId}
    >
      <span className="reference-card-marker" aria-hidden="true">
        ref
      </span>
      <span className="reference-card-name">{chip.title}</span>
      {badges.map((badge) => (
        <span key={badge} className="reference-card-badge">
          {badge}
        </span>
      ))}
      <RemoveButton
        label={t('chat.sessionRef.remove', { name: chip.title })}
        onRemove={remove}
      />
    </span>
  );
}

/**
 * 宿主原生两条 AtomicScheme（concat 进 Composer 的 atomicSchemes，不经插件桥）。
 * 模块级常量：scheme 身份稳定，RichComposer schemesKey 不因渲染抖动重建。
 */
export const HOST_REFERENCE_SCHEMES: readonly AtomicScheme[] = [
  { scheme: QUOTE_SCHEME, render: QuoteRefCard },
  { scheme: SESSION_SCHEME, render: SessionRefCard },
];