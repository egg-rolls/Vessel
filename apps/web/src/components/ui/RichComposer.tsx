/**
 * RichComposer：contenteditable 富编辑输入框（file-ref-ux A8，宿主通用基建）。
 *
 * 取代 `AutoGrowTextarea` 的两处使用面（会话 Composer / 团队 TeamComposer）：
 * - 文本流中可内嵌**原子卡片节点**（`contenteditable=false` 的 span），与文本混排；
 * - 卡片内容由**贡献插件**经 `atomicSchemes` 注册渲染器（宿主不认识任何具体功能）；
 * - 序列化口径：文本原样 + 卡片 → markdown 族 token `[name](<scheme:target>)`，
 *   token 就在用户插入的位置（A6 正文投影；结构化 refs 仍是单一真相源）；
 * - IME composition 守卫（composition 期间不同步外部值、不序列化）、
 *   粘贴纯文本化（clipboard 文件交 `onPasteFiles`；文本里的 token 解析还原卡片）、
 *   自管 undo 栈（覆盖原子节点插入/删除）、选区保持、自动增高、placeholder、disabled。
 *
 * 开放接口（`RichComposerHandle`）：focus / 取光标偏移 / 指针位置取偏移 /
 * 插入文本 / 插入原子节点 / 插入瞬态节点（上传占位，不参与序列化）。
 * 宿主端口（ComposerEditorPort）经此接口把能力交给插件，插件拿不到宿主 DOM。
 *
 * @module @vessel-agent/web/components/ui
 */

import {
  type ComponentType,
  forwardRef,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { applyAtomicCardAttrs } from './rich-atomic-card';
import {
  captureSelection,
  domRangeFromExternalOffset,
  externalOffsetFromDomPoint,
  hitTestPoint,
  isAtomicSpan,
  isTransientSpan,
  normalizedSelection,
  restoreSelection,
  serializeRoot,
  serializeSelectionText,
  spansInRange,
} from './rich-composer-dom';

/** 原子卡片渲染器收到的 props（插件组件；宿主只传形状，不认识内容）。 */
export interface AtomicCardProps {
  scheme: string;
  /** token 里的显示名。 */
  name: string;
  /** token 里的目标（如文件路径）；瞬态节点为空串。 */
  target: string;
  /** 瞬态节点附加数据（上传中 / 失败态等）；已落定 token 节点缺省。 */
  data?: unknown;
  /** 宿主编辑端口（不透明；贡献插件经 plugin-sdk 契约消费）。 */
  port?: unknown;
  /** 删除本节点（宿主回写序列化值）。 */
  onRemove: () => void;
}

/**
 * 一个已注册的原子 scheme：token 前缀 → 卡片渲染器。
 *
 * `paste`：粘贴时的复水合策略（缺省 `rehydrate`）。`plain` = **降级为纯文本**并由宿主汇总提示
 * （裁 A：本批 `vessel-ref` 走此档——token→refs 派生未实现，见后续卡 S-6；「卡片可见但附件不发」
 * 的静默丢失不可接受，故降级必须给可见提示）。
 */
export interface AtomicScheme {
  scheme: string;
  render: ComponentType<AtomicCardProps>;
  paste?: 'rehydrate' | 'plain';
}

/** 瞬态节点句柄（上传占位 → 落定 / 更新 / 删除）。 */
export interface TransientHandle {
  /** 落定为真实 token（进入序列化）。 */
  settle(token: string): void;
  /** 更新附加数据（重渲染卡片）。 */
  update(data: unknown): void;
  /** 删除节点。 */
  remove(): void;
}

export interface RichComposerHandle {
  focus(): void;
  element(): HTMLDivElement | null;
  /** 当前光标在序列化文本里的偏移。 */
  getCaretOffset(): number;
  /** 指针位置 → 序列化文本偏移（拖拽指针插入用）；不在编辑面内 = null。 */
  caretOffsetFromPoint(x: number, y: number): number | null;
  insertText(text: string, at?: number): void;
  insertAtomic(token: string, at?: number): void;
  insertTransient(scheme: string, data: unknown, at?: number): TransientHandle | null;
}

export interface RichComposerProps {
  value: string;
  onChange: (value: string) => void;
  /** 光标偏移变化（mention 等按序列化文本定位的功能用）。 */
  onCaretChange?: (offset: number) => void;
  /** 外部请求把光标放到指定偏移（nonce 变化触发；mention 选中后用）。 */
  caretRequest?: { offset: number; nonce: number } | null;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  maxHeightVar?: string;
  spellCheck?: boolean;
  enterKeyHint?: 'enter' | 'done' | 'go' | 'next' | 'previous' | 'search' | 'send';
  'aria-label'?: string;
  role?: string;
  'aria-expanded'?: boolean;
  'aria-controls'?: string;
  'aria-autocomplete'?: 'none' | 'list' | 'inline' | 'both';
  'aria-activedescendant'?: string;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  /** clipboard 文件（截图粘贴）；给了才接管，否则走浏览器默认。 */
  onPasteFiles?: (files: File[]) => void;
  /** 上传中瞬态占位卡存在性变化（q-composer-inline-card-lifecycle 裁⑥a：上传中 send 阻断）。 */
  onUploadingChange?: (uploading: boolean) => void;
  /**
   * 粘贴降级计数（裁 A：`paste:'plain'` 的 scheme 命中数；**一次粘贴动作回调一次**）。
   * 宿主据此给**可见提示**（不阻塞输入·不抢焦点）。
   */
  onPasteDowngrade?: (count: number) => void;
  /** 已注册的原子 scheme（缺省 = 纯文本编辑，token 按原文显示）。 */
  atomicSchemes?: readonly AtomicScheme[];
  /** 传给卡片渲染器的宿主编辑端口（不透明）。 */
  atomicPort?: unknown;
}

const FALLBACK_MAX_PX = 200;

/** 解析出的片段：纯文本或原子 token。 */
export type Segment =
  | { type: 'text'; text: string }
  | { type: 'atomic'; token: string; scheme: string; name: string; target: string };

/** token 形状：`[name](<scheme:target>)`（尖括号目标形，容空格 / 圆括号）。 */
const TOKEN_RE = /\[([^\]\n]*)\]\(<([A-Za-z][A-Za-z0-9+.-]*):([^>\n]*)>\)/g;

/** 构造规范 token（name 里的方括号剔除；target 含 `>` / 换行时返回 null）。 */
export function buildAtomicToken(name: string, scheme: string, target: string): string | null {
  if (target.length === 0 || /[>\n]/.test(target)) return null;
  const label = name.replace(/[[\]\n]/g, '').trim() || target;
  return `[${label}](<${scheme}:${target}>)`;
}

/**
 * 分段核心（composer 与气泡内联渲染 InlineText 共用，零第二解析器）：
 * 按已知 scheme 集切片段；未注册 scheme 的 token 原样留作文本。
 */
export function segmentByKnownSchemes(value: string, known: ReadonlySet<string>): Segment[] {
  if (known.size === 0 || value.length === 0) return [{ type: 'text', text: value }];
  const segments: Segment[] = [];
  let last = 0;
  TOKEN_RE.lastIndex = 0;
  for (let match = TOKEN_RE.exec(value); match !== null; match = TOKEN_RE.exec(value)) {
    const token = match[0];
    const name = match[1] ?? '';
    const scheme = match[2] ?? '';
    const target = match[3] ?? '';
    if (!known.has(scheme)) continue;
    if (match.index > last) segments.push({ type: 'text', text: value.slice(last, match.index) });
    segments.push({ type: 'atomic', token, scheme, name, target });
    last = match.index + token.length;
  }
  if (last < value.length) segments.push({ type: 'text', text: value.slice(last) });
  return segments;
}

/** 按已注册 scheme 把文本切成片段；未注册 scheme 的 token 原样留作文本。 */
export function parseSegments(value: string, schemes: readonly AtomicScheme[]): Segment[] {
  return segmentByKnownSchemes(value, new Set(schemes.map((entry) => entry.scheme)));
}

/** 从 token 反解 {scheme,name,target}；形状不对 = null。 */
export function parseAtomicToken(
  token: string,
): { scheme: string; name: string; target: string } | null {
  TOKEN_RE.lastIndex = 0;
  const match = TOKEN_RE.exec(token);
  if (match === null || match[0] !== token) return null;
  return { scheme: match[2] ?? '', name: match[1] ?? '', target: match[3] ?? '' };
} // ── DOM ⇄ 序列化：全部收敛到 `./rich-composer-dom`（单一偏移换算 seam）──────

function parsePx(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed.endsWith('px')) return null;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function resolveMaxPx(element: HTMLElement, maxHeightVar: string): number {
  const declared = getComputedStyle(element).getPropertyValue(maxHeightVar);
  const direct = parsePx(declared);
  if (direct !== null) return direct;
  return parsePx(getComputedStyle(element).maxHeight) ?? FALLBACK_MAX_PX;
}

/** portal 条目：一个原子 / 瞬态 span 的渲染描述。 */
interface PortalEntry {
  key: string;
  el: HTMLSpanElement;
  scheme: string;
  name: string;
  target: string;
  data?: unknown;
}

interface UndoEntry {
  value: string;
  caret: number;
}

const UNDO_COALESCE_MS = 800;
const UNDO_LIMIT = 200;
export const RichComposer = forwardRef<RichComposerHandle, RichComposerProps>(function RichComposer(
  {
    value,
    onChange,
    onCaretChange,
    caretRequest = null,
    placeholder,
    disabled = false,
    className,
    maxHeightVar = '--composer-input-max-h',
    spellCheck = false,
    enterKeyHint,
    onKeyDown,
    onCompositionStart,
    onCompositionEnd,
    onPasteFiles,
    onUploadingChange,
    onPasteDowngrade,
    atomicSchemes = [],
    atomicPort,
    ...aria
  },
  forwardedRef,
) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const pendingValueRef = useRef<string | null>(null);
  /** 最近一次「已发出 / 已同步」的序列化值（外部 value 与它相同就不重建 DOM）。 */
  const lastValueRef = useRef<string | null>(null);
  const caretRef = useRef(0);
  const lastNonceRef = useRef(0);
  const portalSeqRef = useRef(0);
  const undoRef = useRef<{ entries: UndoEntry[]; index: number; lastPush: number }>({
    entries: [],
    index: -1,
    lastPush: 0,
  });
  const [portals, setPortals] = useState<PortalEntry[]>([]);
  /** key → portal 条目（瞬态句柄 / 删除按 key 直查，不在 setState updater 里碰 DOM）。 */
  const portalMapRef = useRef(new Map<string, PortalEntry>());

  // 上传中瞬态存在性（q-composer-inline-card-lifecycle 裁⑥a）：portals 里 data.status==='uploading'
  // 的瞬态占位卡 ⇒ 通知宿主阻断 send（待落定才发，零静默丢附件）；settle/update/remove 改 portals 即重算。
  useEffect(() => {
    const uploading = portals.some(
      (entry) => (entry.data as { status?: string } | undefined)?.status === 'uploading',
    );
    onUploadingChange?.(uploading);
  }, [portals, onUploadingChange]);

  // live ref：imperative handle / 事件回调永远读最新 props（不重建句柄）。
  const live = useRef({
    onChange,
    onCaretChange,
    onKeyDown,
    onPasteFiles,
    onPasteDowngrade,
    atomicSchemes,
    disabled,
  });
  live.current = {
    onChange,
    onCaretChange,
    onKeyDown,
    onPasteFiles,
    onPasteDowngrade,
    atomicSchemes,
    disabled,
  };

  const resize = useCallback(() => {
    const element = rootRef.current;
    if (element === null) return;
    element.style.height = 'auto';
    const extra = element.offsetHeight - element.clientHeight;
    const maxPx = resolveMaxPx(element, maxHeightVar);
    element.style.height = `${Math.min(element.scrollHeight + extra + 1, maxPx)}px`;
  }, [maxHeightVar]);

  const updateEmpty = useCallback(() => {
    const element = rootRef.current;
    if (element === null) return;
    element.dataset.empty = serializeRoot(element) === '' ? 'true' : 'false';
  }, []);

  const registerPortal = useCallback((entry: PortalEntry) => {
    portalMapRef.current.set(entry.key, entry);
    setPortals((current) => [...current, entry]);
  }, []);

  const unregisterPortal = useCallback((key: string) => {
    portalMapRef.current.delete(key);
    setPortals((current) => current.filter((item) => item.key !== key));
  }, []);

  /** 把光标放到对外字符串偏移处（**经 seam 唯一换算**，勿在组件内自建第二套）。 */
  const placeCaretAt = useCallback((offset: number): void => {
    const root = rootRef.current;
    if (root === null) return;
    const selection = window.getSelection();
    if (selection === null) return;
    selection.removeAllRanges();
    selection.addRange(domRangeFromExternalOffset(root, offset));
  }, []);

  /** 读 live 选区对应的对外字符串偏移（**经 seam 唯一换算**；选区不在面内 = caretRef）。 */
  const readCaret = useCallback((): number => {
    const root = rootRef.current;
    if (root === null) return caretRef.current;
    const selection = window.getSelection();
    const point =
      selection !== null && selection.rangeCount > 0 && selection.anchorNode !== null
        ? { node: selection.anchorNode, offset: selection.anchorOffset }
        : null;
    return externalOffsetFromDomPoint(root, point, caretRef.current);
  }, []);

  /** 移除一个原子 / 瞬态 span 并注销其 portal 条目（选区删除 / cut 清理用）。 */
  const removeSpanEl = useCallback(
    (el: HTMLSpanElement): void => {
      const entry = [...portalMapRef.current.values()].find((item) => item.el === el);
      el.remove();
      if (entry !== undefined) unregisterPortal(entry.key);
    },
    [unregisterPortal],
  );

  /** 建一个原子 span（同时登记 portal 条目）。 */
  const makeAtomicSpan = useCallback(
    (segment: {
      token: string;
      scheme: string;
      name: string;
      target: string;
    }): {
      el: HTMLSpanElement;
      entry: PortalEntry;
    } => {
      const el = document.createElement('span');
      el.contentEditable = 'false';
      // S-5 共享行为基座：三类卡共用同一容器契约（data-atomic-* 钩子，不动序列化判定属性）。
      applyAtomicCardAttrs(el, {
        scheme: segment.scheme,
        target: segment.target,
        transient: false,
      });
      el.dataset.token = segment.token;
      el.dataset.scheme = segment.scheme;
      portalSeqRef.current += 1;
      const entry: PortalEntry = {
        key: `a${String(portalSeqRef.current)}`,
        el,
        scheme: segment.scheme,
        name: segment.name,
        target: segment.target,
      };
      return { el, entry };
    },
    [],
  );

  /** 全量重建 DOM（外部值变化 / 初始化 / undo 应用）。 */
  const rebuild = useCallback(
    (nextValue: string, caret: number) => {
      const root = rootRef.current;
      if (root === null) return;
      root.textContent = '';
      portalMapRef.current.clear();
      const entries: PortalEntry[] = [];
      for (const segment of parseSegments(nextValue, live.current.atomicSchemes)) {
        if (segment.type === 'text') {
          root.appendChild(document.createTextNode(segment.text));
        } else {
          const { el, entry } = makeAtomicSpan(segment);
          root.appendChild(el);
          entries.push(entry);
          portalMapRef.current.set(entry.key, entry);
        }
      }
      setPortals(entries);
      lastValueRef.current = nextValue;
      caretRef.current = caret;
      placeCaretAt(caret);
      updateEmpty();
      resize();
    },
    [makeAtomicSpan, placeCaretAt, resize, updateEmpty],
  );

  /** 序列化结果发出 + undo 入栈（coalesce：连续敲字合并成一条）。 */
  const emit = useCallback(
    (text: string, caret: number, coalesce: boolean) => {
      const undo = undoRef.current;
      const now = Date.now();
      const top = undo.entries[undo.index];
      if (
        coalesce &&
        undo.index === undo.entries.length - 1 &&
        top !== undefined &&
        now - undo.lastPush < UNDO_COALESCE_MS
      ) {
        undo.entries[undo.index] = { value: text, caret };
      } else {
        undo.entries = undo.entries.slice(0, undo.index + 1);
        undo.entries.push({ value: text, caret });
        if (undo.entries.length > UNDO_LIMIT) undo.entries.shift();
        undo.index = undo.entries.length - 1;
      }
      undo.lastPush = now;
      lastValueRef.current = text;
      caretRef.current = caret;
      live.current.onChange(text);
      live.current.onCaretChange?.(caret);
      updateEmpty();
      resize();
    },
    [resize, updateEmpty],
  );

  /** 从当前 DOM 序列化并发出（input / compositionend / 节点增删后）。 */
  const emitFromDom = useCallback(
    (coalesce: boolean) => {
      const root = rootRef.current;
      if (root === null) return;
      emit(serializeRoot(root), readCaret(), coalesce);
    },
    [emit, readCaret],
  );
  const applySnapshot = useCallback(
    (entry: UndoEntry) => {
      rebuild(entry.value, entry.caret);
      live.current.onChange(entry.value);
      live.current.onCaretChange?.(entry.caret);
    },
    [rebuild],
  );

  const undo = useCallback(() => {
    const state = undoRef.current;
    if (state.index <= 0) return;
    state.index -= 1;
    const entry = state.entries[state.index];
    if (entry !== undefined) applySnapshot(entry);
  }, [applySnapshot]);

  const redo = useCallback(() => {
    const state = undoRef.current;
    if (state.index >= state.entries.length - 1) return;
    state.index += 1;
    const entry = state.entries[state.index];
    if (entry !== undefined) applySnapshot(entry);
  }, [applySnapshot]);

  /**
   * 在指定偏移（或 live 选区）插入节点：先删选区内容，光标**以 DOM 级收尾**落到最后一个
   * 插入节点之后（不再用 text offset 重映射 ⇒ 插卡后 caretRef 真正前进）。
   *
   * `offset === null` = 用 live 选区（粘贴替换选区 / 无显式位置的插入）；显式偏移经 seam 换算。
   */
  const insertNodesAt = useCallback(
    (offset: number | null, nodes: Node[], entries: PortalEntry[]) => {
      const root = rootRef.current;
      if (root === null) return;
      root.focus();
      const selection = window.getSelection();
      if (selection === null) return;
      let range: Range;
      if (offset === null) {
        // live 选区（经 seam 夹到 token 边界）⇒ 先删选区内容（粘贴替换选区）；
        // 选区不在面内 ⇒ 回落 caretRef。
        const normalized = normalizedSelection(root);
        if (normalized !== null) {
          range = normalized.range;
          selection.removeAllRanges();
          selection.addRange(range);
          // 选区内的原子 / 瞬态 span 先按 portal 正规移除（否则删 DOM 留孤儿 portal）。
          for (const span of spansInRange(root, range)) removeSpanEl(span);
        } else {
          range = domRangeFromExternalOffset(root, caretRef.current);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } else {
        range = domRangeFromExternalOffset(root, offset);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      range.deleteContents();
      // insertNode 逐个插入会逆序：用 fragment 一次插入保持顺序。
      const fragment = document.createDocumentFragment();
      for (const node of nodes) fragment.appendChild(node);
      range.insertNode(fragment);
      for (const entry of entries) registerPortal(entry);
      const last = nodes[nodes.length - 1];
      if (last !== undefined) {
        const end = document.createRange();
        end.setStartAfter(last);
        end.collapse(true);
        selection.removeAllRanges();
        selection.addRange(end);
      }
      emitFromDom(false);
    },
    [emitFromDom, registerPortal, removeSpanEl],
  );

  const insertText = useCallback(
    (text: string, at?: number) => {
      if (text.length === 0) return;
      insertNodesAt(at ?? null, [document.createTextNode(text)], []);
    },
    [insertNodesAt],
  );

  const insertAtomic = useCallback(
    (token: string, at?: number) => {
      const parsed = parseAtomicToken(token);
      const known =
        parsed !== null &&
        live.current.atomicSchemes.some((entry) => entry.scheme === parsed.scheme);
      if (parsed === null || !known) {
        insertText(token, at);
        return;
      }
      const { el, entry } = makeAtomicSpan({ token, ...parsed });
      insertNodesAt(at ?? null, [el], [entry]);
    },
    [insertNodesAt, insertText, makeAtomicSpan],
  );

  /** 删除一个原子 / 瞬态 span（按 portal key）并发出序列化。 */
  const removeSpanByKey = useCallback(
    (key: string) => {
      const entry = portalMapRef.current.get(key);
      if (entry === undefined) return;
      entry.el.remove();
      unregisterPortal(key);
      emitFromDom(false);
    },
    [emitFromDom, unregisterPortal],
  );

  /** 瞬态节点（上传占位）：不参与序列化；settle 后落定为真实 token。 */
  const insertTransient = useCallback(
    (scheme: string, data: unknown, at?: number): TransientHandle | null => {
      const root = rootRef.current;
      if (root === null) return null;
      if (!live.current.atomicSchemes.some((entry) => entry.scheme === scheme)) return null;
      const el = document.createElement('span');
      el.contentEditable = 'false';
      applyAtomicCardAttrs(el, { scheme, target: '', transient: true });
      portalSeqRef.current += 1;
      const key = `t${String(portalSeqRef.current)}`;
      el.dataset.transient = key;
      el.dataset.scheme = scheme;
      const entry: PortalEntry = { key, el, scheme, name: '', target: '', data };
      // 插到指定偏移（drop 指针位置）或当前 DOM 光标处；瞬态不参与序列化（0 长度）。
      // 连续粘贴（stageFiles 多文件）：无显式偏移时用**当前 DOM 选区**（上一张卡之后），
      // 勿从 caretRef 重映射——瞬态 0 长度，text offset 重映射会落到上一张瞬态卡之前 → 序倒置。
      if (at !== undefined) {
        placeCaretAt(at);
      } else {
        const sel = window.getSelection();
        if (sel === null || sel.rangeCount === 0 || !root.contains(sel.anchorNode)) {
          placeCaretAt(caretRef.current);
        }
      }
      const selection = window.getSelection();
      if (selection !== null && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        range.insertNode(el);
        range.setStartAfter(el);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      } else {
        root.appendChild(el);
      }
      // 插入后同步 caretRef 为 live DOM 序列化光标（瞬态 0 长度 text offset 不变，但 DOM
      // 选区已在 el 之后；后续无偏移插入据此 DOM 选区续插，保粘贴序≡文本 token 序）。
      caretRef.current = readCaret();
      registerPortal(entry);
      updateEmpty();
      resize();
      return {
        settle(token: string) {
          const parsed = parseAtomicToken(token);
          if (parsed === null || !el.isConnected) return;
          // S-4：落定改 token（0 长 → token 长）会移动文本偏移 ⇒ 先捕获选区，改完再恢复。
          const snapshot = captureSelection(root);
          delete el.dataset.transient;
          el.dataset.token = token;
          const current = portalMapRef.current.get(key);
          if (current !== undefined) {
            current.name = parsed.name;
            current.target = parsed.target;
            current.data = undefined;
            setPortals((items) => [...items]);
          }
          restoreSelection(snapshot);
          emitFromDom(false);
        },
        update(nextData: unknown) {
          const snapshot = captureSelection(root);
          const current = portalMapRef.current.get(key);
          if (current === undefined) return;
          current.data = nextData;
          setPortals((items) => [...items]);
          restoreSelection(snapshot);
        },
        remove() {
          removeSpanByKey(key);
        },
      };
    },
    [emitFromDom, placeCaretAt, readCaret, registerPortal, removeSpanByKey, resize, updateEmpty],
  );
  useImperativeHandle(
    forwardedRef,
    () => ({
      focus() {
        const root = rootRef.current;
        if (root === null) return;
        root.focus();
        // toolbar 点击后聚焦：恢复上次光标位（caretRef 既有接缝，勿造第二套）。浏览器
        // contenteditable .focus() 默认 caret 置 start → toolbar 点击后光标跑最前；据此
        // 恢复 caretRef.current（末位/上次位），正常输入/粘贴序零回归（q-composer 光标微修）。
        placeCaretAt(caretRef.current);
      },
      element() {
        return rootRef.current;
      },
      getCaretOffset() {
        return readCaret();
      },
      caretOffsetFromPoint(x: number, y: number) {
        const root = rootRef.current;
        if (root === null) return null;
        const point = hitTestPoint(root, x, y);
        if (point === null) return null;
        // 命中测试（**非换算**）后经**同一** seam 换算 ⇒ 零第二套 walker。
        return externalOffsetFromDomPoint(root, point, caretRef.current);
      },
      insertText,
      insertAtomic,
      insertTransient,
    }),
    [insertText, insertAtomic, insertTransient, placeCaretAt, readCaret],
  );

  // 外部 value / caretRequest 同步（IME 期间挂起，compositionend 后补）。
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    if (caretRequest !== null && caretRequest.nonce !== lastNonceRef.current) {
      lastNonceRef.current = caretRequest.nonce;
      if (value === lastValueRef.current) {
        placeCaretAt(caretRequest.offset);
        caretRef.current = caretRequest.offset;
        return;
      }
    }
    if (value === lastValueRef.current) return;
    if (composingRef.current) {
      pendingValueRef.current = value;
      return;
    }
    const initial = lastValueRef.current === null;
    const caret =
      caretRequest !== null && caretRequest.nonce === lastNonceRef.current
        ? caretRequest.offset
        : Math.min(caretRef.current, value.length);
    rebuild(value, caret);
    if (initial) {
      // undo 栈底 = 初始草稿（第一次敲字可撤回到这里）。
      undoRef.current = { entries: [{ value, caret }], index: 0, lastPush: 0 };
    }
  }, [value, caretRequest, placeCaretAt, rebuild]);

  // scheme 注册变化（插件加载 / 撤离）：按当前值重解析（token ⇄ 纯文本）。
  const schemesKey = atomicSchemes.map((entry) => entry.scheme).join(',');
  const firstSchemesRef = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: schemesKey 是 scheme 集合的身份（内容驱动重建）
  useLayoutEffect(() => {
    if (firstSchemesRef.current) {
      firstSchemesRef.current = false;
      return;
    }
    if (lastValueRef.current !== null) rebuild(lastValueRef.current, caretRef.current);
  }, [schemesKey, rebuild]);

  useLayoutEffect(() => {
    // value 变化 → 内容高度变化，需重算（与 AutoGrowTextarea 同一口径）。
    void value;
    resize();
  }, [value, resize]);

  useEffect(() => {
    const element = rootRef.current;
    if (element === null) return;
    const observer = new ResizeObserver(() => resize());
    observer.observe(element);
    return () => observer.disconnect();
  }, [resize]);

  // beforeinput 同步退 placeholder：input 事件在字符插入后才触发，空态下首字符
  // 会与 placeholder 同帧重叠。这里在浏览器插入前按 updateEmpty 同一口径
  // （serializeRoot 判空）先置 data-empty=false；删尽回空由 input→updateEmpty
  // 恢复 true。IME 路径同样受益（insertCompositionText 也走 beforeinput），
  // composingRef 时序不受影响。用原生 listener：React 的 onBeforeInput 是
  // 合成 polyfill，时机不保证在 DOM 变更之前。
  useEffect(() => {
    const element = rootRef.current;
    if (element === null) return;
    const onBeforeInput = () => {
      if (serializeRoot(element) === '') element.dataset.empty = 'false';
    };
    element.addEventListener('beforeinput', onBeforeInput);
    return () => element.removeEventListener('beforeinput', onBeforeInput);
  }, []);

  const syncCaret = useCallback(() => {
    const caret = readCaret();
    caretRef.current = caret;
    live.current.onCaretChange?.(caret);
  }, [readCaret]);

  const handleInput = useCallback(() => {
    if (composingRef.current) return;
    emitFromDom(true);
  }, [emitFromDom]);

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
    onCompositionStart?.();
  }, [onCompositionStart]);

  const handleCompositionEnd = useCallback(() => {
    composingRef.current = false;
    onCompositionEnd?.();
    const pending = pendingValueRef.current;
    pendingValueRef.current = null;
    if (pending !== null && pending !== lastValueRef.current) {
      rebuild(pending, Math.min(caretRef.current, pending.length));
      return;
    }
    emitFromDom(false);
  }, [emitFromDom, onCompositionEnd, rebuild]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (live.current.disabled) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && !event.shiftKey && key === 'z') {
        event.preventDefault();
        undo();
        return;
      }
      if ((mod && key === 'y') || (mod && event.shiftKey && key === 'z')) {
        event.preventDefault();
        redo();
        return;
      }
      live.current.onKeyDown?.(event);
      if (event.defaultPrevented) return;
      if (event.key === 'Enter' && !event.nativeEvent.isComposing && !composingRef.current) {
        if (event.shiftKey) {
          event.preventDefault();
          insertText('\n');
        }
        return;
      }
      // Backspace 紧邻原子节点：整块删除（contenteditable=false 的原子语义）。
      if (event.key === 'Backspace' && !mod) {
        const root = rootRef.current;
        const selection = window.getSelection();
        if (root === null || selection === null || selection.rangeCount === 0) return;
        if (!selection.isCollapsed) return;
        const range = selection.getRangeAt(0);
        let candidate: Node | null = null;
        const node = range.startContainer;
        const offset = range.startOffset;
        if (node.nodeType === Node.TEXT_NODE && offset === 0) {
          candidate = node.previousSibling;
        } else if (node === root && offset > 0) {
          candidate = root.childNodes[offset - 1] ?? null;
        }
        if (candidate !== null && (isAtomicSpan(candidate) || isTransientSpan(candidate))) {
          event.preventDefault();
          const entry = [...portalMapRef.current.values()].find((item) => item.el === candidate);
          if (entry !== undefined) removeSpanByKey(entry.key);
          else {
            candidate.parentNode?.removeChild(candidate);
            emitFromDom(false);
          }
        }
      }
    },
    [emitFromDom, insertText, redo, removeSpanByKey, undo],
  );

  /**
   * S-1 复制：选区序列化写 `text/plain`（原子卡按 token 整块进出，瞬态占位卡不进剪贴板）。
   *
   * 无选区 / 选区不在编辑面内 ⇒ 不接管（浏览器默认）。
   */
  const handleCopy = useCallback((event: ReactClipboardEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    if (root === null) return;
    const serialized = serializeSelectionText(root);
    if (serialized === null) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', serialized.text);
  }, []);

  /** S-1 剪切：同复制序列化 + 正规移除选区内的原子 / 瞬态 span（不残留孤儿 portal）。 */
  const handleCut = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      const root = rootRef.current;
      if (root === null) return;
      const serialized = serializeSelectionText(root);
      if (serialized === null) return;
      event.preventDefault();
      event.clipboardData.setData('text/plain', serialized.text);
      for (const span of spansInRange(root, serialized.range)) removeSpanEl(span);
      serialized.range.deleteContents();
      emitFromDom(false);
    },
    [emitFromDom, removeSpanEl],
  );

  const handlePaste = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      if (live.current.disabled) return;
      const files = event.clipboardData?.files;
      if (files !== undefined && files.length > 0 && live.current.onPasteFiles !== undefined) {
        event.preventDefault();
        live.current.onPasteFiles(Array.from(files));
        return;
      }
      const text = event.clipboardData?.getData('text/plain');
      if (text === undefined || text === '') return;
      event.preventDefault();
      // 纯文本化 + token 还原卡片（卡片粘贴走 token 解析）；**用 live 选区**（S-2′：
      // 粘贴替换选区内容，勿用陈旧 caretRef 偏移重映射）。
      const root = rootRef.current;
      if (root === null) return;
      const nodes: Node[] = [];
      const entries: PortalEntry[] = [];
      let downgraded = 0;
      for (const segment of parseSegments(text, live.current.atomicSchemes)) {
        if (segment.type === 'text') {
          nodes.push(document.createTextNode(segment.text));
          continue;
        }
        const registered = live.current.atomicSchemes.find(
          (entry) => entry.scheme === segment.scheme,
        );
        if (registered?.paste === 'plain') {
          // 裁 A：本批 `vessel-ref` 粘贴降级纯文本（token→refs 派生未实现，见后续卡 S-6）；
          // 降级必须给可见提示 ⇒ 宿主汇总计数后一次回调（不静默丢附件）。
          nodes.push(document.createTextNode(segment.token));
          downgraded += 1;
          continue;
        }
        const { el, entry } = makeAtomicSpan(segment);
        nodes.push(el);
        entries.push(entry);
      }
      insertNodesAt(null, nodes, entries);
      if (downgraded > 0) live.current.onPasteDowngrade?.(downgraded);
    },
    [insertNodesAt, makeAtomicSpan],
  );

  const handleDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      // OS 文件 drop 交给卡片层（Composer onDrop → 插件 drop 处理器）；这里不接管。
      if (event.dataTransfer.files.length > 0) return;
      // 自定义 MIME（如会话引用 application/x-vessel-session-ref）交卡片层分流，
      // 编辑面不抢（否则会话卡拖拽会被当纯文本插入）。
      if (Array.from(event.dataTransfer.types).some((type) => type.startsWith('application/'))) {
        return;
      }
      const text = event.dataTransfer.getData('text/plain');
      if (text === '') return;
      event.preventDefault();
      const root = rootRef.current;
      const point = root !== null ? hitTestPoint(root, event.clientX, event.clientY) : null;
      const offset =
        root !== null && point !== null
          ? externalOffsetFromDomPoint(root, point, caretRef.current)
          : caretRef.current;
      insertText(text, offset);
    },
    [insertText],
  );
  const { role: roleProp, ...restAria } = aria;
  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: contenteditable 编辑面（role=textbox 动态传入），不是静态元素 */}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-multiline 对 textbox 合法；role 是动态 prop，静态分析认不出 */}
      <div
        ref={rootRef}
        className={`rich-composer${className !== undefined && className !== '' ? ` ${className}` : ''}`}
        contentEditable={!disabled}
        suppressContentEditableWarning
        role={roleProp ?? 'textbox'}
        aria-multiline="true"
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        spellCheck={spellCheck}
        enterKeyHint={enterKeyHint}
        data-rich-composer=""
        data-placeholder={placeholder}
        data-empty="true"
        style={{ maxHeight: `var(${maxHeightVar}, ${FALLBACK_MAX_PX}px)`, overflowY: 'auto' }}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onPaste={handlePaste}
        onCopy={handleCopy}
        onCut={handleCut}
        onDrop={handleDrop}
        onSelect={syncCaret}
        onClick={syncCaret}
        onKeyUp={syncCaret}
        onFocus={syncCaret}
        {...restAria}
      />
      {portals.map((entry) => {
        const registered = atomicSchemes.find((item) => item.scheme === entry.scheme);
        const Render = registered?.render;
        return createPortal(
          Render !== undefined ? (
            <Render
              scheme={entry.scheme}
              name={entry.name}
              target={entry.target}
              data={entry.data}
              port={atomicPort}
              onRemove={() => removeSpanByKey(entry.key)}
            />
          ) : (
            <span className="rich-atomic-fallback">{entry.name || entry.target}</span>
          ),
          entry.el,
          entry.key,
        );
      })}
    </>
  );
});
