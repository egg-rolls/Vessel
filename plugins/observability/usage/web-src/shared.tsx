import { Button, Section, SegmentedTabs, type TabOption } from '@vessel-agent/plugin-ui';
import type { ReactNode } from 'react';
import type { SourceCoverage } from '../src/aggregate.js';
import type { Translator } from './i18n';

/**
 * 视图需要的最小 RPC 调用面：iframe 档的 PluginRpcClient 与 embed 档的
 * host.rpc 适配器都满足它（同一份展示组件，两种档位共用）。
 */
export interface RpcCaller {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface ViewProps {
  client: RpcCaller;
  /** Bumped by `vessel.plugin.refresh` (iframe) or host events (embed). */
  refreshKey: number;
  t: Translator;
}

/**
 * "How much of the timeline is behind these numbers" — shared by Usage and Logs.
 *
 * Both pages are built from the same reader, so both can be looking at a partial
 * view; the two pages differ only in what they render, never in how coverage is
 * judged. Hence one component instead of a copy per view.
 *
 * Three notices, because the reader reports three different things and only one
 * of them hides runs silently: `files_truncated` means some session timelines
 * inside the range were never read (per-call budget / session cap),
 * `partial_files` means counted sessions whose timeline was only partially read,
 * and `unreadable_sessions` means sessions on disk that carry no readable
 * timeline at all (pre-0.54 `events.ndjson` only). A count that silently covers
 * 43 of 176 sessions of the selected range must never look like the total.
 */
export function CoverageNotice({
  source,
  t,
}: {
  source: SourceCoverage | null | undefined;
  t: Translator;
}) {
  if (source === null || source === undefined) return null;
  // A payload from before the split only carried `truncated`; read it as "some
  // session timelines were not counted".
  const legacy = source.files_truncated === undefined && source.partial_files === undefined;
  const filesTruncated = source.files_truncated ?? (legacy ? source.truncated : false);
  const partial = source.partial_files ?? 0;
  const unreadable = source.unreadable_sessions ?? 0;
  // 0.56: there are sessions, but none of them has a timeline this plugin can
  // read. Different from "did not read everything": this one cannot be fixed by
  // waiting for more data.
  const retired = source.source_retired === true;
  if (!filesTruncated && partial === 0 && !retired && unreadable === 0) return null;
  const total = source.files_in_window ?? source.files_total;
  return (
    <div className="flex flex-col gap-1 text-sm text-muted">
      {retired ? <p>{t('source.retired')}</p> : null}
      {unreadable > 0 ? <p>{t('source.unreadable', { files: unreadable })}</p> : null}
      {filesTruncated ? (
        <p>{t('logs.truncated.files', { files: source.files_read, total })}</p>
      ) : null}
      {partial > 0 ? <p>{t('logs.truncated.partial', { files: partial })}</p> : null}
    </div>
  );
}

export type RangeValue = '1' | '7' | '30' | '90' | '0';

function rangeTabs(t: Translator): readonly TabOption<RangeValue>[] {
  return [
    { id: '1', label: t('range.1') },
    { id: '7', label: t('range.7') },
    { id: '30', label: t('range.30') },
    { id: '90', label: t('range.90') },
    { id: '0', label: t('range.0') },
  ];
}

/** `days` is omitted for "all time" so the backend uses its default range. */
export function rangeParams(range: RangeValue): { days?: number } {
  const days = Number(range);
  return days > 0 ? { days } : {};
}

export function RangeTabs({
  value,
  onChange,
  t,
}: {
  value: RangeValue;
  onChange: (value: RangeValue) => void;
  t: Translator;
}) {
  return (
    <SegmentedTabs
      label={t('range.label')}
      tabs={rangeTabs(t)}
      value={value}
      onChange={onChange}
      className="mt-0"
    />
  );
}

export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function LoadingState({ label }: { label: string }) {
  return (
    <p className="py-6 text-md text-muted" aria-live="polite">
      {label}
    </p>
  );
}

/**
 * 细微「更新中」指示（SWR 规范）：有旧数据的后台刷新期间显示，绝不整页 loading。
 * 放 toolbar 右端，mono 小字，不占布局重心。
 */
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
 * 刷新失败的细微提示（SWR 规范）：旧数据保留不动，只说明「显示的是何时数据」+ 重试。
 * 与 ErrorState（无数据可显示时的整块错误态）严格区分。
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

export function EmptyState({ title, description }: { title: string; description: string }) {
  return <Section title={title} description={description} />;
}

/** Minimal rounded frame for tables: no card background, heading or padding. */
export function TableFrame({ children }: { children: ReactNode }) {
  return <div className="overflow-hidden rounded-md">{children}</div>;
}

export function ErrorState({
  error,
  onRetry,
  title,
  retryLabel,
  description,
}: {
  error: Error;
  onRetry: () => void;
  title: string;
  retryLabel: string;
  /** additive 接缝（R9-10）：覆盖 raw message；未知类仍传 error.message。 */
  description?: ReactNode;
}) {
  return (
    <Section
      role="alert"
      title={title}
      description={description ?? error.message}
      actions={
        <Button variant="primary" className="ml-auto" onClick={onRetry}>
          {retryLabel}
        </Button>
      }
    />
  );
}
