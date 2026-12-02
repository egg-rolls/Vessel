/** 统一状态展示：字形 + 文本 + 颜色（颜色只是增强）。 */
import { cva } from 'class-variance-authority';
import type { StatusKind } from '../gateway/types';
import { t } from '../i18n';
import { Tooltip } from './Tooltip';
import { cn } from './ui';

/**
 * 语义色 tone（**运行时数组 = 唯一事实源**）：`StatusMeta.tone` 与 `glyphOnly` 的
 * cva 键集合都由它派生，设计实验室遍历它出图，新增一档不用改预览。
 */
export const STATUS_GLYPH_TONES = ['muted', 'info', 'warn', 'ok', 'danger'] as const;

export type StatusGlyphTone = (typeof STATUS_GLYPH_TONES)[number];

/** `chip` 的 tone 表：字形/文本胶囊的语义色，多一档 `band`（有色卡带上的不透明底）。 */
export const CHIP_TONES = ['muted', 'info', 'warn', 'ok', 'danger', 'band'] as const;

export type ChipTone = (typeof CHIP_TONES)[number];

export interface StatusMeta {
  glyph: string;
  label: string;
  tone: StatusGlyphTone;
}

const STATUS_LABEL_KEYS: Record<StatusKind, string> = {
  queued: 'status.queued',
  running: 'status.running',
  waiting: 'status.waiting',
  cancelling: 'status.cancelling',
  resuming: 'status.resuming',
  interrupted: 'status.interrupted',
  completed: 'status.completed',
  failed: 'status.failed',
  cancelled: 'status.cancelled',
  skipped: 'status.skipped',
  pending: 'status.pending',
  connected: 'status.connected',
  disconnected: 'status.disconnected',
  unreachable: 'status.unreachable',
  disabled: 'status.disabled',
  unavailable: 'status.unavailable',
};

/** 字形与语义色不随语言变化；文案由 statusLabel() 从 catalog 读取。 */
export const STATUS_META: Record<StatusKind, Omit<StatusMeta, 'label'>> = {
  queued: { glyph: '○', tone: 'muted' },
  running: { glyph: '◐', tone: 'info' },
  waiting: { glyph: '!', tone: 'warn' },
  cancelling: { glyph: '◑', tone: 'warn' },
  // 客户端乐观在途态（q-run-ui-optimistic 批1）：amber「还没完成」色复用，非服务端终态。
  resuming: { glyph: '◐', tone: 'warn' },
  interrupted: { glyph: '‖', tone: 'warn' },
  completed: { glyph: '✓', tone: 'ok' },
  failed: { glyph: '✗', tone: 'danger' },
  cancelled: { glyph: '–', tone: 'muted' },
  skipped: { glyph: '·', tone: 'muted' },
  pending: { glyph: '·', tone: 'muted' },
  connected: { glyph: '✓', tone: 'ok' },
  disconnected: { glyph: '✗', tone: 'danger' },
  unreachable: { glyph: '!', tone: 'danger' },
  disabled: { glyph: '–', tone: 'muted' },
  unavailable: { glyph: '?', tone: 'muted' },
};

const ALIASES: Record<string, StatusKind> = {
  error: 'failed',
  passed: 'completed',
  pass: 'completed',
  ok: 'completed',
  active: 'running',
  waiting_permission: 'waiting',
  idle: 'pending',
  on: 'connected',
  off: 'disabled',
  open: 'connected',
  closed: 'disabled',
};

const KNOWN = new Set<string>(Object.keys(STATUS_META));

/**
 * `CHIP_TONES` → class；`satisfies` 双向钉住数组与 cva 键集合（漏写 / 多写都编译报错）。
 */
const CHIP_TONE_CLASS = {
  muted: 'bg-sunken text-faint',
  info: 'bg-info-soft text-info',
  warn: 'bg-warn-soft text-warn',
  ok: 'bg-success-soft text-success',
  danger: 'bg-danger-soft text-danger',
  /** 有色卡带上的胶囊（见 `StatusChip` 的 `variant`）：不透明底 + 正文色文字。 */
  band: 'bg-raised text-ink',
} satisfies Record<ChipTone, string>;

const chip = cva(
  'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 font-mono text-xs tracking-wide',
  {
    variants: { tone: CHIP_TONE_CLASS },
    defaultVariants: { tone: 'muted' },
  },
);

/** `STATUS_GLYPH_TONES` → class（一致性守卫同上；`band` 不属于字形档，故意不在这里）。 */
const GLYPH_TONE_CLASS = {
  muted: 'bg-sunken text-faint',
  info: 'bg-info-soft text-info',
  warn: 'bg-warn-soft text-warn',
  ok: 'bg-success-soft text-success',
  danger: 'bg-danger-soft text-danger',
} satisfies Record<StatusGlyphTone, string>;

const glyphOnly = cva(
  'inline-flex size-4 flex-none items-center justify-center rounded-full font-mono text-2xs leading-none',
  {
    variants: { tone: GLYPH_TONE_CLASS },
    defaultVariants: { tone: 'muted' },
  },
);

/** 原始状态字符串 → 统一语义；未知值保持原文展示。 */
export function normalizeStatus(raw: string | undefined): StatusKind {
  if (!raw) return 'pending';
  if (KNOWN.has(raw)) return raw as StatusKind;
  return ALIASES[raw] ?? 'pending';
}

export function statusMeta(raw: string | undefined): StatusMeta {
  return { ...STATUS_META[normalizeStatus(raw)], label: statusLabel(raw) };
}

export function statusLabel(raw: string | undefined): string {
  if (!raw) return t(STATUS_LABEL_KEYS.pending);
  if (KNOWN.has(raw)) return t(STATUS_LABEL_KEYS[raw as StatusKind]);
  return ALIASES[raw] ? t(STATUS_LABEL_KEYS[ALIASES[raw]]) : raw;
}

/**
 * Icon-only 状态胶囊：只保留字形与语义色。
 * `completed` 默认不渲染（列表里大量已完成会话会把噪音放大）。
 */
export function StatusGlyph({
  status,
  showCompleted = false,
  label,
}: {
  status: string | undefined;
  /** 为 true 时也渲染 completed。 */
  showCompleted?: boolean;
  /** 覆盖 aria-label / title；默认用状态文案。 */
  label?: string;
}) {
  const kind = normalizeStatus(status);
  if (kind === 'completed' && !showCompleted) return null;
  const meta = STATUS_META[kind];
  const text = label ?? statusLabel(status);
  return (
    <Tooltip label={text}>
      <span
        className={cn(glyphOnly({ tone: meta.tone }), kind === 'running' && 'pulse-soft')}
        data-status={kind}
        role="img"
        aria-label={text}
      >
        {meta.glyph}
      </span>
    </Tooltip>
  );
}

export function StatusChip({
  status,
  label,
  title,
  variant = 'default',
}: {
  status: string | undefined;
  /** 覆盖文本（例如 `queued · 第 2 位`）。字形仍由 status 决定。 */
  label?: string;
  title?: string;
  /**
   * 胶囊落在**有色卡带**上时（会话流的排队卡 = `--amber-soft` 底）用 `onBand`：
   * 底换成不透明的 `bg-raised`、文字提到 `text-ink`，于是文字对卡带和对自己那块底都
   * 是正文级对比（实测 14:1 以上），不再是 `bg-sunken + text-faint` 那种「淡底淡字」。
   * `default` 档的 class 逐字不变 —— 默认调用点的外观零变化。
   */
  variant?: 'default' | 'onBand';
}) {
  const kind = normalizeStatus(status);
  const meta = STATUS_META[kind];
  const text = label ?? statusLabel(status);
  // onBand 只换色板（`band` 档），不叠第二组 bg/text 类：同一属性两条 utility 谁赢
  // 取决于生成顺序，那种「看起来生效了」最容易在别的主题下翻车。
  const tone = variant === 'onBand' ? 'band' : meta.tone;
  return (
    <Tooltip label={title ?? statusLabel(status)}>
      <span className={chip({ tone })} data-status={kind}>
        <span className={cn('text-2xs', kind === 'running' && 'pulse-soft')} aria-hidden="true">
          {meta.glyph}
        </span>
        <span>{text}</span>
      </span>
    </Tooltip>
  );
}
