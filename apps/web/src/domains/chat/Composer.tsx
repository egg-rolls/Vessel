import type { ComposerAttachment } from '@vessel-agent/plugin-ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from '../../components/ToastProvider';
import { Tooltip } from '../../components/Tooltip';
import {
  Button,
  Icon,
  parseSegments,
  RichComposer,
  type RichComposerHandle,
} from '../../components/ui';
import type { MessageRef } from '../../gateway/types';
import { t } from '../../i18n';
import type { ComposerQuote } from '../../stores/composerDraftStore';
import { useComposerExtensions } from '../plugins/composer-extensions';
import { ChatDock } from './ChatDock';
import {
  type ComposerContextUsage,
  ComposerField,
  ComposerRefsArea,
  ComposerSendButton,
  focusComposerInputOnBlankClick,
  refIndexForId,
} from './ComposerChrome';
import { MemberModelSwitch, type MemberModelSwitchProps } from './MemberModelSwitch';
import { ComposerQuoteBar } from './QuoteBlock';
import {
  HOST_REFERENCE_SCHEMES,
  QUOTE_SCHEME,
  type ReferenceCardsContextValue,
  ReferenceCardsProvider,
  replaceQuoteTokenWithCaret,
  SESSION_SCHEME,
  sessionTokenOf,
  stripReferenceTokens,
} from './reference-cards';
import { SessionRefPicker, type SessionRefPickerProps } from './SessionRefPicker';
import {
  parseSessionRefPayload,
  SESSION_REF_MIME,
  type SessionRefChip,
  type SessionRefScope,
  sessionRefBadges,
  sessionRefDescription,
} from './session-ref';
import { type ComposerListClient, useComposerEditorPort } from './useComposerEditorPort';

/**
 * 会话输入框卡片：卡片 > 引用区 > 字段容器 > (textarea + 工具栏)。
 *
 * - 上：引用区（附件 / 文档 / 引用项，受控 `refs` + `onRemoveRef`；空则不占高）；
 * - 下：{@link ComposerField} 把 textarea 与横向工具栏包成一块凹槽 —— 底色、圆角、
 *   内衬、焦点环都由容器承担，两者背景透明；
 * - textarea 行为不变：Enter 发送 / Shift+Enter 换行 / IME 保护；
 * - 指针：点卡片留白 / 引用区留白 / 工具栏空白都把焦点交给 textarea，
 *   按钮自己的点击不被接管（`focusComposerInputOnBlankClick`，两页共用）。
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  disabled,
  submitting,
  targetLabel,
  hasToken,
  connected,
  onOpenConnection,
  focusSignal = 0,
  onStop,
  stopping = false,
  refs,
  onRemoveRef,
  onAddRef,
  onUpdateRef,
  client,
  contextUsage,
  memberModel,
  sessionPicker,
  sessionRefs,
  onRemoveSessionRef,
  onAddSessionRef,
  currentScope,
  sessionId,
  quote,
  onRemoveQuote,
  onJumpQuote,
  quoteSignal = 0,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
  submitting: boolean;
  targetLabel: string;
  hasToken: boolean;
  connected: boolean;
  onOpenConnection: () => void;
  /** 值变化时把焦点移入输入框（新建会话草稿）。 */
  focusSignal?: number;
  /** 当前会话有 running run 时的停止入口（0.18，替代 run 卡片上的取消按钮）。 */
  onStop?: () => void;
  stopping?: boolean;
  /**
   * 待发送的附件引用（只有路径，没有正文）。缺省 / 空数组时不渲染 chip 行。
   * 状态由调用方持有（草稿槽）；工具栏的「引用文件」入口与文件选择共用这一份。
   */
  refs?: readonly MessageRef[];
  /** 删除一条引用（下标即 refs 里的位置）。 */
  onRemoveRef?: (index: number) => void;
  /**
   * 加一条引用（现有 `addRef`：本地只拦形状，路径边界在 `runs.start` 判）。
   * 缺省时不渲染「引用文件」入口。
   */
  onAddRef?: (ref: MessageRef) => boolean;
  /**
   * 回写既有引用旗标（file-ref-ux：图片卡片 inline 开关）。缺省时端口
   * `updateRef` 返回 false（插件侧能力探测后不渲染开关）。
   */
  onUpdateRef?: (index: number, patch: { inline?: boolean }) => boolean;
  /**
   * 目录浏览数据源（节点侧 `attachments.list`），经编辑端口交给插件
   * 「引用文件」弹层的浏览档（file-ref P3：入口归插件，数据源仍是页面节点）。
   */
  client?: ComposerListClient;
  /** 发送键左侧的上下文用量；缺省（未知）时不渲染。 */
  contextUsage?: ComposerContextUsage;
  /**
   * 会话归属成员的模型切换入口（工具栏紧凑 pill，model-registry P2）。
   * agent 模式：会话带归属成员时由 ChatView 喂入；draft 模式（B1）：草稿态
   * （agent 尚未创建）喂 draftModel/onDraftModelChange，选择落草稿槽。
   * 缺省（会话无归属成员且非草稿）不渲染。
   */
  memberModel?: MemberModelSwitchProps;
  /**
   * M2 任意会话 picker 数据源（cross-platform-parity v2）：sessions 全量 + roster
   * 地址（与 SessionList 拖拽同源）+ mobile 判据。缺省不渲染入口 pill；落点复用
   * 下方 onAddSessionRef（与 drop / A 菜单项同一函数，零第二条引用路径）。
   */
  sessionPicker?: Pick<
    SessionRefPickerProps,
    'sessions' | 'agentAddresses' | 'agentAddressesById' | 'mobile'
  >;
  /**
   * 待发送的会话引用（拖拽会话卡到输入框产生；草稿槽持有，与 refs 同族）。
   * 缺省 / 空数组时不渲染会话引用 chip。
   */
  sessionRefs?: readonly SessionRefChip[];
  /** 删除一条会话引用（下标即 sessionRefs 里的位置）。 */
  onRemoveSessionRef?: (index: number) => void;
  /**
   * 加一条会话引用（drop 落点）：去重 / 上限在草稿 store 判。
   * 缺省时整张卡片不作为会话引用 drop 目标（普通文本拖放行为不变）。
   */
  onAddSessionRef?: (chip: SessionRefChip) => boolean;
  /** 渐进披露基准：当前会话的节点 / 团队（同队同节点不显 team / node 徽章）。 */
  currentScope?: SessionRefScope;
  /** 当前会话 id（P3 思考强度菜单 sessionScoped write）；缺省（草稿态）菜单置灰（C3 止血）。 */
  sessionId?: string;
  /**
   * 待发送的消息引用（q-message-quote：hover 工具栏「引用」产生；草稿槽持有）。
   * 缺省时不渲染引用预览条。
   */
  quote?: ComposerQuote;
  /** 取消引用（预览条 ×）；只清引用，不动正文。 */
  onRemoveQuote?: () => void;
  /** 引用预览条点击跳转原消息；缺省条身纯展示。 */
  onJumpQuote?: (messageId: string) => void;
  /**
   * 引用插卡信号（q-reference-card-unify）：每次「引用」动作自增。Composer 据此把
   * quote 锚 token 插进正文（单槽顶替先删旧锚）；缺省 0 = 无动作（旧草稿/编辑回填
   * 只写字段不插锚 ⇒ 回落上方行）。与 focusSignal 同族的 nonce 入口。
   */
  quoteSignal?: number;
}) {
  const inputRef = useRef<RichComposerHandle | null>(null);
  const mountedRef = useRef(true);
  const wasSubmittingRef = useRef(submitting);
  const compositionEndRef = useRef(0);
  /** 会话卡 / OS 文件拖拽悬停在卡片上（drop 目标高亮）。 */
  const [dropActive, setDropActive] = useState(false);
  /** 上传中瞬态占位卡存在（裁⑥a：上传中 send 阻断，待落定才发，零静默丢附件）。 */
  const [uploading, setUploading] = useState(false);
  /** 粘贴降级提示（裁 A）：`vessel-ref` 粘贴转纯文本时给**可见提示**（不阻塞输入·不抢焦点）。 */
  const toast = useToast();
  /** 值路径插锚后的光标请求（S-3′ D3：把光标推进到新锚之后）。 */
  const [caretRequest, setCaretRequest] = useState<{ offset: number; nonce: number } | null>(null);
  // canSend 按**剥引用锚 token 后**的正文判（q-reference-card-unify 裁点①）：
  // quote-only / session-only 草稿不因 token 文本算正文而变可发送（保住「必须有正文」现语义）。
  // 上传中（uploading）阻断发送（裁⑥a）：附件未落定不发，待落定解阻；失败 chip retry/删后解阻不永久锁。
  const canSend =
    hasToken &&
    connected &&
    !disabled &&
    !submitting &&
    !uploading &&
    stripReferenceTokens(value).trim().length > 0;

  // composer 内嵌扩展（插件贡献的原子卡片 scheme / OS 文件处理器）+ 编辑端口。
  const { atomicSchemes, dropHandlers } = useComposerExtensions();
  // 宿主原生引用 scheme（vessel-quote/vessel-session）concat 进插件 scheme —— 同一
  // atomicSchemes 管线，不经插件桥（blocks.md「宿主原生动作」档）。host 在前，身份稳定。
  const allSchemes = useMemo(() => [...HOST_REFERENCE_SCHEMES, ...atomicSchemes], [atomicSchemes]);
  const port = useComposerEditorPort({
    editorRef: inputRef,
    refs: refs ?? [],
    onAddRef,
    onRemoveRef,
    onUpdateRef,
    listClient: client,
  });

  // live ref：插卡 / 守卫 effect 永远读最新值（不随每敲一个字重建 effect 身份）。
  const valueRef = useRef(value);
  valueRef.current = value;
  const quoteRef = useRef(quote);
  quoteRef.current = quote;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const sessionRefsRef = useRef(sessionRefs);
  sessionRefsRef.current = sessionRefs;
  const refsRef = useRef(refs);
  refsRef.current = refs;
  const onRemoveRefRef = useRef(onRemoveRef);
  onRemoveRefRef.current = onRemoveRef;
  const lastQuoteSignalRef = useRef(quoteSignal);

  // quote 插卡（入口③）：信号自增 ⇒ 单槽顶替插锚（replaceQuoteToken 先剥旧 vessel-quote
  // token 再在校正光标处插新锚，一次 onChange 避免删/插两步 DOM 竞态）。无 messageId 的
  // quote 只剥旧锚不插新（回落上方行）。信号不变时早退（敲字 / 字段刷新不触发）。
  useEffect(() => {
    if (quoteSignal === lastQuoteSignalRef.current) return;
    lastQuoteSignalRef.current = quoteSignal;
    if (quoteSignal === 0) return;
    const current = valueRef.current;
    const activeQuote = quoteRef.current;
    const caret = inputRef.current?.getCaretOffset() ?? current.length;
    const next =
      activeQuote === undefined
        ? { value: current, caret }
        : replaceQuoteTokenWithCaret(current, activeQuote, caret);
    if (next.value !== current) {
      onChangeRef.current(next.value);
      // 同步推进 live ref：同一 effect flush 里随后的孤儿守卫读到插锚后的值，
      // 不会把刚插的新锚当孤儿剥掉（顶替竞态守卫）。
      valueRef.current = next.value;
      // S-3′ D3：值路径插锚后把光标推进到**新锚之后**（否则 rebuild 用旧 caretRef ⇒
      // 光标落在新卡之前，即用户报的「插入后光标未后移」）。
      setCaretRequest({ offset: next.caret, nonce: quoteSignal });
    }
  }, [quoteSignal]);

  // hydration / 一致性守卫（fail-safe）：正文里的引用锚 token 必须有对应权威字段，
  // 否则剥除（不画死卡）。quote 单槽 ⇒ target 必须 === quote.messageId；session 按
  // sessionId 命中。只剥孤儿锚，不动 vessel-ref / 文本（与 refs 双视图去重同口径）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: allSchemes 身份稳定，值经 live ref 读现值
  useEffect(() => {
    const current = valueRef.current;
    const activeQuote = quoteRef.current;
    const activeSessionRefs = sessionRefsRef.current ?? [];
    let cleaned = '';
    let changed = false;
    for (const segment of parseSegments(current, allSchemes)) {
      if (segment.type === 'text') {
        cleaned += segment.text;
        continue;
      }
      const orphan =
        segment.scheme === QUOTE_SCHEME
          ? activeQuote?.messageId !== segment.target
          : segment.scheme === SESSION_SCHEME
            ? !activeSessionRefs.some((chip) => chip.sessionId === segment.target)
            : false;
      if (orphan) changed = true;
      else cleaned += segment.token;
    }
    if (changed) {
      onChangeRef.current(cleaned);
      valueRef.current = cleaned;
    }
  }, [value, quote, sessionRefs, allSchemes]);

  // vessel-ref 单源 reconcile（q-composer-inline-card-lifecycle，宪15.5 零双态）：
  // 附件**存在**派生自正文 vessel-ref token（token＝唯一真相，refs store 降格派生缓存
  // + kind/inline 等 sidecar 元数据）。删 token（×/Backspace/cut/clear 全路径，均改 value）
  // ⇒ 残留 ref 清除（零顶条复活、零 ghost 发送）。旧草稿 legacy ref（无 token）一次性
  // 迁移插锚（顶条退役后 inline 卡为 file-ref 唯一视图，迁移保旧附件不丢）。
  // uploading 瞬态占位卡（insertTransient）非 token 非 refs，不参与本 reconcile（落定才插 token+addRef）。
  const vesselMigratedRef = useRef<Set<string>>(new Set());
  // biome-ignore lint/correctness/useExhaustiveDependencies: allSchemes 身份稳定，值/refs 经 live ref 读现值
  useEffect(() => {
    const current = valueRef.current;
    const activeRefs = refsRef.current ?? [];
    const removeRef = onRemoveRefRef.current;
    const tokenCounts = new Map<string, number>();
    for (const segment of parseSegments(current, allSchemes)) {
      if (segment.type === 'atomic' && segment.scheme === 'vessel-ref') {
        tokenCounts.set(segment.target, (tokenCounts.get(segment.target) ?? 0) + 1);
      }
    }
    const migrationKey = sessionId ?? 'new';
    // 旧草稿一次性迁移：legacy ref（出现序 ≥ token 数）补插锚 token（保旧附件，顶条退役不丢）。
    if (!vesselMigratedRef.current.has(migrationKey)) {
      vesselMigratedRef.current.add(migrationKey);
      const seen = new Map<string, number>();
      let appended = '';
      for (const ref of activeRefs) {
        const occurrence = seen.get(ref.path) ?? 0;
        seen.set(ref.path, occurrence + 1);
        if (occurrence >= (tokenCounts.get(ref.path) ?? 0)) {
          const label =
            (ref.name ?? ref.path.split(/[\\/]/).pop() ?? ref.path)
              .replace(/[[\]\n]/g, '')
              .trim() || ref.path;
          appended += `[${label}](<vessel-ref:${ref.path}>)`;
        }
      }
      if (appended !== '') {
        const next = current + appended;
        onChangeRef.current(next);
        valueRef.current = next;
        return; // 迁移插锚后下一拍 reconcile 再核 delete-sync
      }
    }
    // delete-sync：ref 出现序 ≥ 该 path 的 token 数 ⇒ 残留（token 已删）⇒ 清除（高下标先删，避免位移）。
    if (removeRef === undefined) return;
    const seen = new Map<string, number>();
    const residual: number[] = [];
    activeRefs.forEach((ref, index) => {
      const occurrence = seen.get(ref.path) ?? 0;
      seen.set(ref.path, occurrence + 1);
      if (occurrence >= (tokenCounts.get(ref.path) ?? 0)) residual.push(index);
    });
    for (const index of residual.sort((a, b) => b - a)) removeRef(index);
  }, [value, refs, allSchemes, sessionId]);

  /** OS 文件（drop / 截图粘贴）→ 插件 drop 处理器（上传暂存 + 指针位置插卡）。 */
  const dispatchFiles = (files: File[], offset: number | null) => {
    if (port === undefined || dropHandlers.length === 0) return;
    for (const handler of dropHandlers) {
      try {
        void handler(files, port, { offset });
      } catch {
        // 插件处理器异常不阻断输入框（宿主 fail-safe）。
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (focusSignal > 0) inputRef.current?.focus();
  }, [focusSignal]);

  // 发送结束后把焦点还给输入框；用户已把焦点移走时不抢。
  useEffect(() => {
    if (wasSubmittingRef.current && !submitting && mountedRef.current) {
      const active = document.activeElement;
      const focusLeftInput =
        active === document.body ||
        (active instanceof Element && active.closest('.composer-field') !== null);
      if (focusLeftInput && hasToken && connected && !disabled) inputRef.current?.focus();
    }
    wasSubmittingRef.current = submitting;
  }, [submitting, hasToken, connected, disabled]);

  const placeholder = !hasToken
    ? t('chat.composer.placeholderNoToken')
    : !connected
      ? t('chat.composer.placeholderDisconnected')
      : t('chat.composer.placeholder');

  // 引用区唯一实现：MessageRef[] → 通用 chip 行（id 用 path），删除按 path 回写下标。
  // 正文里已有原子卡片 token 的引用**不进 chip 行**（卡片即其输入框内视图，
  // 删卡片 = 删 token，引用回落 chip 行；两条视图同一份 refs，不重复渲染）。
  // q-reference-card-unify：quote/session 同口径——正文有锚 token ⇒ 行内卡（不进上方
  // 回落行）；无 token（旧草稿/编辑回填）⇒ 回落上方行。上方行由此降格为同一双视图机制
  // 的回落视图，非第二套 placement（与 file-ref chip 行完全同构）。
  // q-composer-inline-card-lifecycle：file-ref 顶条**退役**——附件存在单源自正文 vessel-ref
  // token（reconcile effect 派生 refs），inline 卡为 file-ref 唯一视图，上方不再回落 chip
  // （删 token=删附件零复活零双态，宪15.5）。上方行仅余会话引用回落（session 双视图机制保留）。
  const quoteTargets = new Set<string>();
  const sessionTargets = new Set<string>();
  for (const segment of parseSegments(value, allSchemes)) {
    if (segment.type !== 'atomic') continue;
    if (segment.scheme === QUOTE_SCHEME) quoteTargets.add(segment.target);
    else if (segment.scheme === SESSION_SCHEME) sessionTargets.add(segment.target);
  }
  // 会话引用回落 chip：跳过正文已有锚 token 的会话（按 sessionId），与 refs 去重同口径。
  const sessionRefItems: ComposerAttachment[] = (sessionRefs ?? [])
    .filter((chip) => !sessionTargets.has(chip.sessionId))
    .map((chip) => ({
      id: `session-ref:${chip.sessionId}`,
      label: chip.title,
      kind: 'ref',
      note: t('chat.sessionRef.note'),
      description: sessionRefDescription(chip),
      badges: sessionRefBadges(chip, currentScope),
    }));
  const refItems = [...sessionRefItems];
  // quote 回落预览条：仅当权威 quote 无正文锚 token 时渲染（有锚 ⇒ 行内卡已表达）。
  const quoteInline = quote?.messageId !== undefined && quoteTargets.has(quote.messageId);
  // 行内卡数据面（经 portal 保留 React 树上下文）：权威字段 + 跳转/删除回调。
  const referenceCardsValue = useMemo<ReferenceCardsContextValue>(
    () => ({
      quote,
      sessionRefs: sessionRefs ?? [],
      currentScope,
      onJumpQuote,
      onRemoveQuote,
      onRemoveSessionRef,
    }),
    [quote, sessionRefs, currentScope, onJumpQuote, onRemoveQuote, onRemoveSessionRef],
  );
  const removeRef = (id: string) => {
    if (id.startsWith('session-ref:')) {
      const sessionId = id.slice('session-ref:'.length);
      const index = (sessionRefs ?? []).findIndex((chip) => chip.sessionId === sessionId);
      if (index >= 0) onRemoveSessionRef?.(index);
      return;
    }
    const index = refIndexForId(refs ?? [], id);
    if (index >= 0) onRemoveRef?.(index);
  };

  return (
    <ChatDock>
      {/* 焦点环由 `.composer-field` 的 `:has(.composer-input:focus)` 出（一层，标出
          「正在输入」整块；工具栏按钮聚焦不点亮，用户验收③），卡片自己不再叠加第二层环。
          点卡片留白（标题行 / 引用区 / 内衬）也进输入框，
          按钮与输入框自己的点击不被接管（见 `focusComposerInputOnBlankClick`）。 */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 点卡片留白聚焦 textarea 是鼠标便捷入口（卡片不是可点控件） */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: 键盘流不变：Tab 直接到输入框 / 按钮，留白处不需要键盘等价键 */}
      <div
        className={`w-full max-w-[var(--dock-width)] mx-auto px-3.5 pt-2.25 pb-3 rounded-lg bg-raised shadow-elev-2${
          dropActive ? ' ring-2 ring-accent' : ''
        }`}
        onClick={focusComposerInputOnBlankClick}
        onDragOver={(event) => {
          // 会话引用 MIME 照旧；OS 文件在有插件 drop 处理器时也接管（A2/A3）。
          const isSessionRef =
            onAddSessionRef !== undefined && event.dataTransfer.types.includes(SESSION_REF_MIME);
          const isOsFiles =
            port !== undefined &&
            dropHandlers.length > 0 &&
            event.dataTransfer.types.includes('Files');
          if (!isSessionRef && !isOsFiles) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          setDropActive(true);
        }}
        onDragLeave={(event) => {
          // 只在真正离开卡片时熄灯（子元素间移动 relatedTarget 仍在卡片内）。
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          ) {
            return;
          }
          setDropActive(false);
        }}
        onDrop={(event) => {
          setDropActive(false);
          // OS 文件优先交插件 drop 处理器（指针位置插卡）；会话引用 MIME 照旧。
          if (event.dataTransfer.files.length > 0) {
            if (port === undefined || dropHandlers.length === 0) return;
            event.preventDefault();
            const offset =
              inputRef.current?.caretOffsetFromPoint(event.clientX, event.clientY) ?? null;
            dispatchFiles(Array.from(event.dataTransfer.files), offset);
            inputRef.current?.focus();
            return;
          }
          if (onAddSessionRef === undefined) return;
          const raw = event.dataTransfer.getData(SESSION_REF_MIME);
          if (raw === '') return;
          event.preventDefault();
          const chip = parseSessionRefPayload(raw);
          if (chip === null) return;
          // 入口③：drop 指针位置插行内卡（与 OS 文件 drop 同款 caretOffsetFromPoint）。
          // 去重/上限仍由 store 判（addSessionRef）；只有真加进字段才插锚，避免重复卡。
          const offset =
            inputRef.current?.caretOffsetFromPoint(event.clientX, event.clientY) ?? null;
          const added = onAddSessionRef(chip);
          if (added) {
            const token = sessionTokenOf(chip);
            if (token !== null) inputRef.current?.insertAtomic(token, offset ?? undefined);
          }
          inputRef.current?.focus();
        }}
      >
        <div className="flex items-center justify-between gap-3 mb-1.5 text-xs text-faint">
          <Tooltip label={targetLabel}>
            <span className="composer-target">{targetLabel}</span>
          </Tooltip>
          <span className="flex-none flex items-center gap-2.5">
            <span className="flex-none font-mono text-xs text-muted max-compact:hidden">
              {t('chat.composer.hint')}
            </span>
          </span>
        </div>
        {/* 引用预览条（回落视图）：仅当 quote 无正文锚 token 时出现（旧草稿/编辑回填/
            无 messageId）。有锚 ⇒ 行内原子卡已表达，上方不再重复（q-reference-card-unify）。 */}
        {quote !== undefined && onRemoveQuote !== undefined && !quoteInline && (
          <ComposerQuoteBar quote={quote} onRemove={onRemoveQuote} onJump={onJumpQuote} />
        )}
        <ComposerRefsArea
          className="composer-refs-row"
          items={refItems}
          onRemove={
            onRemoveRef === undefined && onRemoveSessionRef === undefined ? undefined : removeRef
          }
          removeLabel={(item) =>
            item.kind === 'ref'
              ? t('chat.sessionRef.remove', { name: item.label })
              : t('composer.refs.remove', { name: item.label })
          }
        />
        <ReferenceCardsProvider value={referenceCardsValue}>
          <ComposerField
            contextUsage={contextUsage}
            sessionId={sessionId}
            port={port}
            slot={
              sessionPicker !== undefined || memberModel !== undefined ? (
                <>
                  {sessionPicker !== undefined &&
                    sessionRefs !== undefined &&
                    onAddSessionRef !== undefined && (
                      <SessionRefPicker
                        {...sessionPicker}
                        sessionRefs={sessionRefs}
                        onAddSessionRef={onAddSessionRef}
                      />
                    )}
                  {memberModel !== undefined && <MemberModelSwitch {...memberModel} />}
                </>
              ) : undefined
            }
            primary={
              !hasToken || !connected ? (
                <Button variant="primary" onClick={onOpenConnection}>
                  {t('common.configureConnection')}
                </Button>
              ) : (
                <>
                  {/* 停止键（用户反馈：位置与语义不清）：从卡头右上角的红色文字链接，挪到
                      发送键左侧的动作簇里，并带上实心方块 + 「停止生成」字样 —— 运行中
                      它和发送并排，但形状 / 颜色 / 文案都不同：发送仍是圆形主题色键，
                      停止是 danger 描边胶囊（发送不打断运行，可继续排队）。 */}
                  {onStop && (
                    <Button
                      type="button"
                      variant="plain"
                      className="h-control flex-none gap-1 rounded-full border border-danger px-2.5 py-0 text-xs text-danger hover:bg-danger-soft disabled:opacity-60"
                      onClick={onStop}
                      disabled={stopping}
                    >
                      <Icon name="stop" size={12} />
                      {stopping ? t('chat.run.stopping') : t('chat.composer.stop')}
                    </Button>
                  )}
                  <ComposerSendButton
                    label={
                      submitting
                        ? t('chat.composer.sending')
                        : uploading
                          ? t('chat.composer.uploading')
                          : t('chat.composer.send')
                    }
                    disabled={!canSend}
                    onClick={onSubmit}
                  />
                </>
              )
            }
          >
            <RichComposer
              ref={inputRef}
              className="composer-input"
              value={value}
              onChange={onChange}
              caretRequest={caretRequest}
              onPasteDowngrade={() => {
                // 裁 A：一次粘贴动作一条提示（多 token 合并；宿主侧计数已汇总，不刷屏）。
                toast.info(t('chat.composer.pasteRefDowngraded'));
              }}
              onCompositionEnd={() => {
                compositionEndRef.current = Date.now();
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                // chip/原子卡 button 焦点：放行原生激活（Enter 开预览/移除），不吞默认不发送（D-1）。
                if ((event.target as HTMLElement).closest('button')) return;
                // Ctrl / Cmd + Enter 是显式发送和弦；裸 Enter 保持既有发送行为，
                // Shift+Enter 仍换行（RichComposer 内部插入换行）。三条路径共用 canSend。
                const chord = event.ctrlKey || event.metaKey;
                if (!chord && event.shiftKey) return;
                event.preventDefault();
                // Safari 在 compositionend 后可能再补一个 Enter：时间窗内只阻止默认行为。
                if (Date.now() - compositionEndRef.current < 50) return;
                if (canSend) onSubmit();
              }}
              onPasteFiles={(files) => {
                dispatchFiles(files, inputRef.current?.getCaretOffset() ?? null);
              }}
              placeholder={placeholder}
              disabled={!hasToken || !connected || submitting || disabled}
              spellCheck={false}
              aria-label={t('chat.composer.input')}
              enterKeyHint="send"
              atomicSchemes={allSchemes}
              atomicPort={port}
              onUploadingChange={setUploading}
            />
          </ComposerField>
        </ReferenceCardsProvider>
      </div>
    </ChatDock>
  );
}
