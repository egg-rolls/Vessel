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
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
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
import { sessionRefPayloadOf, type SessionRefAddress, type SessionRefChip } from './session-ref';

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
  const activeIndex =
    visible.length === 0 ? -1 : Math.min(Math.max(active, 0), visible.length - 1);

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