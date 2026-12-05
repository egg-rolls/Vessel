/**
 * M2 任意会话 picker（cross-platform-parity v2，lead 裁 2026-12-05）。
 *
 * 入口 = composer 工具条扩展槽 pill（MemberModelSwitch 同族形态，零新图标/token）；
 * 移动 = ModalShell 底锚 sheet（align=end additive）／桌面 = FilterPopover 形态
 * popover（portal fixed + 视口 8px 夹取 + 下方不足上翻）。APG combobox/listbox，
 * 键盘范式照 CommandPalette（↑↓/Home/End/Enter/Esc，aria-activedescendant）。
 *
 * 选中即调既有 `addSessionRef`（与 A 菜单项同一落点，useChatSubmit）：去重静默 /
 * cap 8 toast / chip 落既有 ComposerAttachments 形态——零第二条引用路径、零第二种
 * chip、零第二套 store 写入、零新 RPC（会话列表 = 既有 sessions 资源 props 传入）。
 * 文案「引用任意会话」≠ A「引用此会话」（picker 选任意，A 指此卡）。
 */
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { ModalShell } from '../../components/Modal';
import { Tooltip } from '../../components/Tooltip';
import { Button, cn } from '../../components/ui';
import type { SessionInfo } from '../../gateway/types';
import { t, useLocale } from '../../i18n';
import { sessionTitle } from '../../state/sessions';
import { MAX_COMPOSER_SESSION_REFS } from '../../stores/composerDraftStore';
import { composerQuietIconTone } from './composer-controls';
import { type SessionRefAddress, type SessionRefChip, sessionRefPayloadOf } from './session-ref';

export interface SessionRefPickerProps {
  /** 既有 sessions 资源（useChatSessions.sessions 全量，非渲染窗）。 */
  sessions: readonly SessionInfo[];
  /** roster 派生地址（与 SessionList 拖拽同一份，chip 渐进披露同源）。 */
  agentAddresses?: ReadonlyMap<string, string>;
  agentAddressesById?: ReadonlyMap<string, SessionRefAddress>;
  /** 当前草稿已引用 chips（✓ 标记 + cap 提示派生源）。 */
  sessionRefs: readonly SessionRefChip[];
  /** 既有落点（useChatSubmit.addSessionRef 绑定态）：false = 去重/cap 拒绝。 */
  onAddSessionRef: (chip: SessionRefChip) => boolean;
  /** ≤680 移动壳（ChatView 既有判据，勿新造断点）：sheet / popover 分治。 */
  mobile?: boolean;
}

/** 工具条 pill：MemberModelSwitch memberModelPillClass 同族（高度/底色/描边/quiet 色调）。 */
const pickerPillClass = cn(
  'h-control flex-none gap-1 rounded-full border border-line-strong bg-sunken px-2.5 py-0 text-xs',
  'focus-visible:ring-line-strong focus-visible:ring-offset-0',
  composerQuietIconTone,
);

export function SessionRefPicker({
  sessions,
  agentAddresses,
  agentAddressesById,
  sessionRefs,
  onAddSessionRef,
  mobile = false,
}: SessionRefPickerProps) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [announce, setAnnounce] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<(HTMLDivElement | null)[]>([]);
  const listId = useId();
  const optionId = (index: number) => `${listId}-opt-${index}`;

  // 筛选 = 派生（事实归 sessions store）：标题 / session_id / agent 名包含匹配。
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === '') return sessions;
    return sessions.filter(
      (session) =>
        sessionTitle(session).toLowerCase().includes(q) ||
        session.session_id.toLowerCase().includes(q) ||
        (session.agent?.name ?? '').toLowerCase().includes(q),
    );
  }, [sessions, query]);
  const referenced = useMemo(
    () => new Set(sessionRefs.map((chip) => chip.sessionId)),
    [sessionRefs],
  );
  const atCap = sessionRefs.length >= MAX_COMPOSER_SESSION_REFS;
  const activeIndex = visible.length === 0 ? -1 : Math.min(Math.max(active, 0), visible.length - 1);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setQuery('');
    setActive(0);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  // 选中 = 既有 addSessionRef 唯一落点：去重静默 / cap toast 均在彼处既有语义。
  const pick = useCallback(
    (session: SessionInfo) => {
      const chip = sessionRefPayloadOf(session, agentAddressesById, agentAddresses);
      const added = onAddSessionRef(chip);
      if (added) setAnnounce(`${t('chat.sessionRef.picker.added')}: ${chip.title}`);
      close(true);
    },
    [agentAddresses, agentAddressesById, onAddSessionRef, close],
  );

  // APG 键盘（CommandPalette 范式）：Home/End 跳首尾选项，Enter 带 IME 合成守卫。
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const count = visible.length;
    if (count === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => (Math.min(Math.max(index, 0), count - 1) + 1) % count);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => (Math.min(Math.max(index, 0), count - 1) - 1 + count) % count);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActive(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActive(count - 1);
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      const session = visible[activeIndex];
      if (session) pick(session);
    }
  };

  // 桌面 popover 定位（FilterPopover 范式）：portal fixed + 视口 8px 夹取 +
  // 下方不足上翻（composer 贴底 ⇒ 常态在触发器上方）。宽 min(360, 100vw−16)、
  // 高 min(30vh, 320)（设计 v2.2 读数）。移动 sheet 不走此路径。
  const [position, setPosition] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxWidth: number;
    maxHeight: number;
  } | null>(null);
  useLayoutEffect(() => {
    if (!open || mobile) {
      setPosition(null);
      return;
    }
    const update = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const margin = 8;
      const maxWidth = Math.min(360, viewportWidth - margin * 2);
      const heightCap = Math.min(viewportHeight * 0.3, 320, viewportHeight - margin * 2);
      const spaceBelow = viewportHeight - rect.bottom - margin - 4;
      const spaceAbove = rect.top - margin - 4;
      const placeAbove = spaceBelow < heightCap && spaceAbove > spaceBelow;
      const available = Math.max(64, placeAbove ? spaceAbove : spaceBelow);
      const left = Math.max(margin, Math.min(rect.left, viewportWidth - maxWidth - margin));
      setPosition({
        left,
        ...(placeAbove
          ? { bottom: Math.max(margin, viewportHeight - rect.top + 4) }
          : { top: Math.min(rect.bottom + 4, viewportHeight - margin - 4) }),
        maxWidth,
        maxHeight: Math.min(heightCap, available),
      });
    };
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [open, mobile]);

  // 打开即聚焦搜索框（两形态同；sheet 的 ModalShell a11y 焦点闸随后不夺焦）。
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // 桌面点击外部关闭（FilterPopover 范式）；移动走 ModalShell backdrop 既有语义。
  useEffect(() => {
    if (!open || mobile) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open, mobile, close]);

  // 当前高亮项滚入视野（键盘态可达）。
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  // 内容层（sheet / popover 共用，原型 pickerPanel 逐字映射）：搜索头 + cap 提示 +
  // listbox（选项 min-h-8 / coarse 44）+ footer（键盘提示 + 计数 live）。
  const panelContent = (
    <>
      <div className="flex-none border-b border-line bg-raised p-1.5">
        <input
          ref={inputRef}
          className="h-control w-full rounded-sm border border-line bg-sunken px-2.5 text-sm text-ink placeholder:text-faint"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
          aria-label={t('chat.sessionRef.picker.searchLabel')}
          placeholder={t('chat.sessionRef.picker.search')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      {atCap && (
        <div className="flex-none px-2.5 py-1.5 text-2xs text-warn">
          {t('chat.sessionRef.reject.tooMany', { max: MAX_COMPOSER_SESSION_REFS })}
        </div>
      )}
      <div
        id={listId}
        role="listbox"
        aria-label={t('chat.sessionRef.picker.resultsLabel')}
        className={cn(
          'min-h-0 flex-1 overflow-y-auto overscroll-contain p-1',
          mobile && 'max-h-[46dvh]',
        )}
      >
        {visible.map((session, index) => {
          const isRef = referenced.has(session.session_id);
          const title = sessionTitle(session);
          const agentName = session.agent?.name?.trim();
          return (
            // biome-ignore lint/a11y/useFocusableInteractive: aria-activedescendant 模式下选项不接收焦点
            // biome-ignore lint/a11y/useKeyWithClickEvents: 键盘交互在搜索框 / 面板上（listbox 模式）
            <div
              key={session.session_id}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              id={optionId(index)}
              role="option"
              aria-selected={index === activeIndex}
              className={cn(
                'flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 text-sm text-ink transition-colors pointer-coarse:min-h-touch',
                index === activeIndex && 'bg-hover',
                isRef && 'bg-accent-soft text-accent-ink',
              )}
              onMouseDown={(event) => event.preventDefault()}
              onPointerEnter={() => setActive(index)}
              onClick={() => pick(session)}
            >
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {/* 未命名会话标题≡agent 名：同名时不渲染右列，避免左右逐字同文与读屏双读 */}
              {agentName && agentName !== title && (
                <span
                  className={cn(
                    'flex-none font-mono text-2xs',
                    isRef ? 'text-accent-ink' : 'text-faint',
                  )}
                >
                  {agentName}
                </span>
              )}
              {isRef && (
                <span className="flex-none text-2xs text-accent-ink">
                  ✓ {t('chat.sessionRef.picker.referenced')}
                </span>
              )}
            </div>
          );
        })}
        {visible.length === 0 && (
          <p className="px-3 py-4 text-center text-sm text-faint">
            {query.trim()
              ? t('chat.sessionRef.picker.noMatch', { query: query.trim() })
              : t('chat.sessionRef.picker.empty')}
          </p>
        )}
      </div>
      <div className="flex flex-none items-center justify-between gap-2 border-t border-line px-2.5 py-1.5 text-2xs text-faint">
        <span>{t('chat.sessionRef.picker.footer')}</span>
        <span aria-live="polite">{t('chat.sessionRef.picker.count', { n: visible.length })}</span>
      </div>
    </>
  );

  return (
    <>
      <Tooltip label={t('chat.sessionRef.picker.title')}>
        <Button
          ref={triggerRef}
          variant="plain"
          className={pickerPillClass}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            if (open) close(true);
            else setOpen(true);
          }}
        >
          <span aria-hidden="true">＋</span>
          <span className="truncate">{t('chat.sessionRef.picker.entry')}</span>
        </Button>
      </Tooltip>
      <span aria-live="polite" className="sr-only">
        {announce}
      </span>
      {open && mobile && (
        <ModalShell
          label={t('chat.sessionRef.picker.title')}
          onClose={() => close(true)}
          closeLabel={t('common.close')}
          align="end"
          overlayClassName="picker-sheet-backdrop"
          className="max-h-full max-w-none gap-0 rounded-b-none p-0 sheet-bottom-pad"
          bodyClassName="gap-0 overflow-hidden p-0 m-0"
        >
          {panelContent}
        </ModalShell>
      )}
      {open &&
        !mobile &&
        position !== null &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={t('chat.sessionRef.picker.title')}
            className="fixed z-tooltip flex flex-col overflow-hidden rounded-md bg-raised shadow-elev-3 forced-colors:border"
            style={{
              left: position.left,
              top: position.top,
              bottom: position.bottom,
              width: position.maxWidth,
              maxWidth: position.maxWidth,
              maxHeight: position.maxHeight,
            }}
            onKeyDown={handleKeyDown}
          >
            {panelContent}
          </div>,
          document.body,
        )}
    </>
  );
}
