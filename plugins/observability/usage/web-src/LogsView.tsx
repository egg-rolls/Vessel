import {
  Badge,
  Button,
  DataTable,
  type DataTableColumn,
  Field,
  Pager,
  PageScaffold,
  SearchInput,
  Select,
  TableToolbar,
  useStaleWhileRevalidate,
} from '@vessel-agent/plugin-ui';
import { useCallback, useRef, useState } from 'react';
import type { LogItem, LogsResult } from '../src/aggregate.js';
import { fmtCost, fmtDuration, fmtInt, fmtTime, fmtTimeFull, MISSING } from './format';
import type { Translator } from './i18n';
import {
  CoverageNotice,
  EmptyState,
  ErrorState,
  LoadingState,
  RangeTabs,
  type RangeValue,
  RefreshingHint,
  rangeParams,
  StaleNotice,
  TableFrame,
  type ViewProps,
} from './shared';

const LOG_LIMIT = 50;

/** 一页的起点（后端 logs RPC 现成的 before_ts/before_id 游标；首页无游标）。 */
type Cursor = NonNullable<LogsResult['next_cursor']>;

/** 游标 → queryKey 可序列化身份（原始值，SWR queryKey 契约）。 */
function cursorKey(cursor: Cursor | null): string {
  return cursor !== null ? `${cursor.before_ts}:${cursor.before_id}` : '';
}

type StatusFilter = '' | 'ok' | 'failed';

/** An explicit `[from, until)` interval, as the two `datetime-local` inputs hold it. */
interface CustomRange {
  from: string;
  to: string;
}

interface Filters {
  session: string;
  model: string;
  status: StatusFilter;
  /** Preset range; ignored when `custom` is set (the RPC rejects both at once). */
  range: RangeValue;
  custom: CustomRange | null;
}

/**
 * The range the Logs page opens on: last 7 days.
 *
 * Logs are the highest-volume view (one row per request), so the page starts
 * scoped instead of on "all time"; the tab row still offers "All time" in one
 * click. Usage keeps its own default — this constant is Logs-only.
 */
const DEFAULT_RANGE: RangeValue = '7';

const EMPTY_FILTERS: Filters = {
  session: '',
  model: '',
  status: '',
  range: DEFAULT_RANGE,
  custom: null,
};

/** `datetime-local` value -> ms epoch (interpreted in the user's local zone). */
function toEpoch(value: string): number | undefined {
  if (value.trim() === '') return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

/** The preset label for a tab value, without relying on template-literal keys. */
function rangeLabel(t: Translator, range: RangeValue): string {
  switch (range) {
    case '1':
      return t('range.1');
    case '7':
      return t('range.7');
    case '30':
      return t('range.30');
    case '90':
      return t('range.90');
    default:
      return t('range.0');
  }
}

/**
 * RPC params for the current selection.
 *
 * `days` and `since`/`until` are two ways to name one range and the backend
 * rejects both together, so a custom interval replaces the preset entirely
 * instead of narrowing it.
 */
function logsParams(filters: Filters): Record<string, unknown> {
  const params: Record<string, unknown> = { limit: LOG_LIMIT };
  if (filters.custom !== null) {
    const since = toEpoch(filters.custom.from);
    const until = toEpoch(filters.custom.to);
    if (since !== undefined) params.since = since;
    if (until !== undefined) params.until = until;
  } else {
    Object.assign(params, rangeParams(filters.range));
  }
  const session = filters.session.trim();
  const model = filters.model.trim();
  if (session !== '') params.session_id = session;
  if (model !== '') params.model = model;
  if (filters.status !== '') params.status = filters.status;
  return params;
}

/** `true` when the interval cannot be sent (nothing filled in, or inverted). */
function customInvalid(custom: CustomRange): boolean {
  const since = toEpoch(custom.from);
  const until = toEpoch(custom.to);
  if (since === undefined && until === undefined) return true;
  if (custom.from.trim() !== '' && since === undefined) return true;
  if (custom.to.trim() !== '' && until === undefined) return true;
  return since !== undefined && until !== undefined && since >= until;
}

function toStatus(value: string): StatusFilter {
  return value === 'ok' || value === 'failed' ? value : '';
}

/** A `datetime-local` control; the plugin-ui package has no date input. */
function DateTimeInput({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} htmlFor={id} className="w-52">
      <input
        id={id}
        type="datetime-local"
        className="h-control w-full min-w-0 rounded-sm border-0 bg-sunken px-3 text-sm text-ink shadow-elev-inset transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={label}
      />
    </Field>
  );
}

/**
 * "What am I looking at, and how much of it is loaded."
 *
 * The toolbar holds the *draft* filter values (they only take effect on Apply),
 * so the applied range and conditions are spelled out here — otherwise a user
 * who typed a model and did not press Apply would read the row count as that
 * model's.
 */
function StateLine({
  applied,
  pageNumber,
  loaded,
  hasMore,
  t,
}: {
  applied: Filters;
  pageNumber: number;
  loaded: number;
  hasMore: boolean;
  t: Translator;
}) {
  const range =
    applied.custom !== null
      ? t('logs.state.custom', {
          from: applied.custom.from === '' ? '…' : applied.custom.from,
          to: applied.custom.to === '' ? '…' : applied.custom.to,
        })
      : rangeLabel(t, applied.range);
  const conditions: string[] = [];
  const model = applied.model.trim();
  const session = applied.session.trim();
  if (model !== '') conditions.push(`${t('logs.model')}: ${model}`);
  if (session !== '') conditions.push(`${t('logs.session')}: ${session}`);
  if (applied.status !== '') {
    conditions.push(
      `${t('logs.status')}: ${
        applied.status === 'ok' ? t('logs.optionOk') : t('logs.optionFailed')
      }`,
    );
  }
  const count = `${t('logs.state.page', { page: pageNumber, n: loaded })} · ${
    hasMore ? t('logs.state.more') : t('logs.state.end')
  }`;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
      <span>{t('logs.state.range', { range })}</span>
      <span>{count}</span>
      {conditions.length > 0 ? (
        <span>{t('logs.state.conditions', { conditions: conditions.join(' · ') })}</span>
      ) : null}
    </div>
  );
}

function logColumns(t: Translator): readonly DataTableColumn<LogItem>[] {
  return [
    {
      key: 'time',
      header: t('logs.th.time'),
      cell: (row) => <span title={fmtTimeFull(row.ts)}>{fmtTime(row.ts)}</span>,
    },
    {
      key: 'status',
      header: t('logs.th.status'),
      cell: (row) => (
        <Badge tone={row.status === 'failed' ? 'danger' : 'success'}>
          {row.status === 'failed' ? t('common.status.failed') : t('common.status.ok')}
        </Badge>
      ),
    },
    {
      key: 'model',
      header: t('logs.th.model'),
      cell: (row) => <span title={row.model}>{row.model}</span>,
    },
    {
      key: 'session',
      header: t('logs.th.session'),
      cell: (row) => (
        <span className="font-mono text-sm text-muted">{row.session_id ?? MISSING}</span>
      ),
    },
    { key: 'prompt', header: t('logs.th.prompt'), cell: (row) => fmtInt(row.prompt_tokens) },
    {
      key: 'completion',
      header: t('logs.th.completion'),
      cell: (row) => fmtInt(row.completion_tokens),
    },
    {
      key: 'cache_read',
      header: t('logs.th.cacheRead'),
      cell: (row) => fmtInt(row.cache_read_input_tokens),
    },
    { key: 'duration', header: t('logs.th.duration'), cell: (row) => fmtDuration(row.duration_ms) },
    { key: 'cost', header: t('logs.th.cost'), cell: (row) => fmtCost(row.cost) },
  ];
}

/** 后台轮询间隔（SWR 规范；与 Usage 同口径 15s）。 */
const LOGS_POLL_MS = 15_000;

export function LogsView({ client, refreshKey, t }: ViewProps) {
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS);
  /**
   * 离散页导航（q-pagination-rework 用户裁定）：前端 cursor 栈记各页起点，零后端改。
   * stack[i] = 第 i+2 页的起点游标；当前页起点 = 栈顶（空栈 = 首页）。
   * Next push 当前页 next_cursor；Prev pop；换过滤同批重置回首页。
   */
  const [cursorStack, setCursorStack] = useState<Cursor[]>([]);
  /** The typed interval cannot be sent (empty or inverted); nothing was applied. */
  const [rangeInvalid, setRangeInvalid] = useState(false);
  const cursor = cursorStack.at(-1) ?? null;

  // SWR（docs/architecture/data-refresh-swr.md）：applied 过滤 + 当前页起点游标 =
  // 查询身份（翻页 / 换过滤 = 新查询，首次 loading，条款 3）；refreshKey / 15s 轮询 =
  // revalidate（保留旧数据无缝替换，条款 2）。§5 分页条款：深层页（cursor !== null）
  // 暂停后台 revalidate——interval 置 0 且冻结 refreshKey，避免后台 swap 抽走正在
  // 浏览的页；手动刷新（swr.reload）仍作用当前页，换过滤重置回首页。
  const paged = cursor !== null;
  const frozenRefreshKey = useRef(refreshKey);
  if (!paged) frozenRefreshKey.current = refreshKey;
  const swr = useStaleWhileRevalidate<LogsResult>({
    load: () =>
      client.call<LogsResult>('logs', {
        ...logsParams(applied),
        ...(cursor !== null ? { before_ts: cursor.before_ts, before_id: cursor.before_id } : {}),
      }),
    queryKey: [JSON.stringify(applied), cursorKey(cursor)],
    intervalMs: paged ? 0 : LOGS_POLL_MS,
    refreshKey: paged ? frozenRefreshKey.current : refreshKey,
  });
  const page = swr.data;
  const items: LogItem[] = page?.items ?? [];
  const nextCursor = page?.next_cursor ?? null;
  /** Which run files the backend actually read; null until the first page lands. */
  const source = page?.source ?? null;

  /** 换过滤统一入口：applied 与 cursor 栈同批重置（避免旧页起点配新过滤的瞬态查询）。 */
  const applyFilters = useCallback((next: Filters) => {
    setCursorStack([]);
    setApplied(next);
  }, []);

  const goNext = useCallback(() => {
    if (nextCursor === null) return;
    setCursorStack((stack) => [...stack, nextCursor]);
  }, [nextCursor]);

  const goPrev = useCallback(() => {
    setCursorStack((stack) => stack.slice(0, -1));
  }, []);

  /**
   * Session / model / status take effect on Apply; the range does not wait for
   * it (a scope is obviously meant to be taken, and the tab must react at once).
   */
  const applyDraft = useCallback(() => {
    const customIsBad = draft.custom !== null && customInvalid(draft.custom);
    setRangeInvalid(customIsBad);
    // A half-typed interval must not be sent: keep the previously applied one.
    applyFilters({ ...draft, custom: customIsBad ? applied.custom : draft.custom });
  }, [applied.custom, applyFilters, draft]);

  const applyRange = useCallback(
    (next: RangeValue) => {
      setRangeInvalid(false);
      setDraft((value) => ({ ...value, range: next, custom: null }));
      applyFilters({ ...applied, range: next, custom: null });
    },
    [applied, applyFilters],
  );

  const editCustom = useCallback((patch: Partial<CustomRange>) => {
    setRangeInvalid(false);
    setDraft((value) => ({ ...value, custom: { from: '', to: '', ...value.custom, ...patch } }));
  }, []);

  const applyCustom = useCallback(() => {
    const custom = draft.custom ?? { from: '', to: '' };
    if (customInvalid(custom)) {
      setRangeInvalid(true);
      return;
    }
    setRangeInvalid(false);
    const next: Filters = { ...draft, custom };
    setDraft(next);
    applyFilters(next);
  }, [applyFilters, draft]);

  const clearCustom = useCallback(() => {
    setRangeInvalid(false);
    setDraft((value) => ({ ...value, custom: null }));
    applyFilters({ ...applied, custom: null });
  }, [applied, applyFilters]);

  // The default range is not a "filter": an empty first load should say "no logs
  // yet", not "no matching requests".
  const hasFilters =
    applied.session.trim() !== '' ||
    applied.model.trim() !== '' ||
    applied.status !== '' ||
    applied.custom !== null ||
    applied.range !== DEFAULT_RANGE;

  return (
    <PageScaffold title={t('logs.title')} subtitle={t('logs.description')}>
      <TableToolbar label={t('logs.toolbar')} className="items-end">
        {draft.custom === null ? (
          <RangeTabs value={draft.range} onChange={applyRange} t={t} />
        ) : (
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm text-muted">
              {t('logs.state.custom', {
                from: draft.custom.from === '' ? '…' : draft.custom.from,
                to: draft.custom.to === '' ? '…' : draft.custom.to,
              })}
            </span>
            <Button onClick={clearCustom}>{t('range.clear')}</Button>
          </div>
        )}
        <Field label={t('logs.session')} className="w-44">
          <SearchInput
            value={draft.session}
            onChange={(session) => setDraft((value) => ({ ...value, session }))}
            placeholder={t('logs.sessionPlaceholder')}
            ariaLabel={t('logs.session')}
          />
        </Field>
        <Field label={t('logs.model')} className="w-44">
          <SearchInput
            value={draft.model}
            onChange={(model) => setDraft((value) => ({ ...value, model }))}
            placeholder={t('logs.modelPlaceholder')}
            ariaLabel={t('logs.model')}
          />
        </Field>
        <Field label={t('logs.status')} htmlFor="logs-status" className="w-36">
          <Select
            id="logs-status"
            value={draft.status}
            onChange={(event) => {
              const status = toStatus(event.target.value);
              setDraft((value) => ({ ...value, status }));
            }}
            aria-label={t('logs.status')}
          >
            <option value="">{t('logs.allStatuses')}</option>
            <option value="ok">{t('logs.optionOk')}</option>
            <option value="failed">{t('logs.optionFailed')}</option>
          </Select>
        </Field>
        <Button variant="primary" onClick={applyDraft}>
          {t('common.apply')}
        </Button>
        <Button onClick={swr.reload}>{t('common.refresh')}</Button>
        {swr.isRefreshing ? <RefreshingHint label={t('common.updating')} /> : null}
      </TableToolbar>

      <details className="flex flex-col gap-2">
        <summary className="cursor-pointer font-mono text-2xs uppercase tracking-widest text-faint">
          {t('range.custom')}
        </summary>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <DateTimeInput
            id="logs-range-from"
            label={t('range.from')}
            value={draft.custom?.from ?? ''}
            onChange={(from) => editCustom({ from })}
          />
          <DateTimeInput
            id="logs-range-to"
            label={t('range.to')}
            value={draft.custom?.to ?? ''}
            onChange={(to) => editCustom({ to })}
          />
          <Button variant="primary" onClick={applyCustom}>
            {t('range.apply')}
          </Button>
          {rangeInvalid ? <p className="text-sm text-danger">{t('range.invalid')}</p> : null}
        </div>
      </details>

      <StateLine
        applied={applied}
        pageNumber={cursorStack.length + 1}
        loaded={items.length}
        hasMore={nextCursor !== null}
        t={t}
      />

      <CoverageNotice source={source} t={t} />

      {swr.isLoading ? <LoadingState label={t('common.loading')} /> : null}
      {swr.error !== undefined && page === undefined ? (
        <ErrorState
          error={swr.error}
          onRetry={swr.reload}
          title={t('common.loadError')}
          retryLabel={t('common.retry')}
        />
      ) : null}
      {/* 刷新失败但旧数据仍在：细微 stale 提示 + 重试，绝不撤掉数据（SWR 条款 2）。 */}
      {swr.error !== undefined && page !== undefined ? (
        <StaleNotice
          message={t('common.stale', { time: fmtTimeFull(swr.updatedAt) })}
          onRetry={swr.reload}
          retryLabel={t('common.retry')}
        />
      ) : null}
      {!swr.isLoading && swr.error === undefined && items.length === 0 ? (
        <EmptyState
          title={hasFilters ? t('logs.empty.filtered') : t('logs.empty.title')}
          description={t('logs.empty.description')}
        />
      ) : null}

      {items.length > 0 ? (
        <>
          {/* 页内滚动（用户裁定）：表格在限高容器内滚动 + 粘性表头（DataTable 注释
            明言自带滚动容器时才传 stickyHeader）；底部导航不随整页滚走。 */}
          <TableFrame>
            <div className="max-h-[65dvh] overflow-y-auto overscroll-contain">
              <DataTable
                columns={logColumns(t)}
                rows={items}
                rowKey={(row) => row.id}
                stickyHeader
              />
            </div>
          </TableFrame>
          {/* 离散页导航：复用共享 Pager 置底居中（禁造第二套）；边界由真实
            cursor 栈 / 当前页 next_cursor 推导，组件不算页码。 */}
          <Pager
            className="justify-center"
            label={t('logs.pagination')}
            rangeLabel={t('logs.state.page', { page: cursorStack.length + 1, n: items.length })}
            prevLabel={t('common.prev')}
            nextLabel={t('common.next')}
            canPrev={cursorStack.length > 0}
            canNext={nextCursor !== null}
            onPrev={goPrev}
            onNext={goNext}
          />
        </>
      ) : null}
    </PageScaffold>
  );
}
