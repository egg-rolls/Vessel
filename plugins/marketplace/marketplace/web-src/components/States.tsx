import { Button, cn } from '@vessel-agent/plugin-ui';
import type { ReactNode } from 'react';

export type BannerTone = 'danger' | 'warn' | 'info' | 'success';

const BANNER_TONE: Record<BannerTone, string> = {
  danger: 'bg-danger-soft text-danger',
  warn: 'bg-warn-soft text-warn',
  info: 'bg-info-soft text-info',
  success: 'bg-success-soft text-success',
};

export function Banner({ tone = 'info', children }: { tone?: BannerTone; children: ReactNode }) {
  return (
    <p className={cn('rounded-sm px-3 py-2 text-sm wrap-anywhere', BANNER_TONE[tone])}>
      {children}
    </p>
  );
}

export function LoadingState({ label }: { label: string }) {
  return (
    <p role="status" className="py-10 text-center text-sm text-muted">
      {label}
    </p>
  );
}

export function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="rounded-md bg-raised px-6 py-10 text-center shadow-elev-1">
      <p className="text-md font-semibold text-ink">{title}</p>
      <p className="mx-auto mt-1.5 max-w-prose text-sm text-muted">{detail}</p>
    </div>
  );
}

export function ErrorState({
  message,
  retryLabel,
  onRetry,
}: {
  message: string;
  retryLabel: string;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="rounded-md bg-danger-soft px-4 py-4">
      <p className="text-md text-danger wrap-anywhere">{message}</p>
      <Button className="mt-3" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}

/** 后台刷新中的细微指示（SWR 规范 §2：不占整页，aria-live=polite）。 */
export function RefreshingHint({ label }: { label: string }) {
  return (
    <span
      className="ml-auto font-mono text-2xs uppercase tracking-widest text-faint"
      aria-live="polite"
    >
      {label}
    </span>
  );
}

/**
 * 刷新失败的细微提示（SWR 规范条款 2）：旧数据保留不动，只说明「显示的是何时数据」+ 重试。
 * 与 ErrorState（无数据可显示时的整块错误态）严格区分。usage 先例同款。
 */
export function StaleNotice({
  message,
  onRetry,
  retryLabel,
}: {
  message: string;
  onRetry: () => void;
  retryLabel: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-warn" role="status">
      <span>{message}</span>
      <Button size="small" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}

/** stale 提示时间戳（updatedAt ms → ISO；与 usage fmtTimeFull 同口径）。 */
export function fmtStaleTime(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '—';
}
