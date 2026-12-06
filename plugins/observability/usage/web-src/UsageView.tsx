import {
  Button,
  DataTable,
  type DataTableColumn,
  Pager,
  PageScaffold,
  Section,
  Stat,
  TableToolbar,
  useStaleWhileRevalidate,
} from '@vessel-agent/plugin-ui';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { DayBucket, LeaderboardResult, SummaryResult } from '../src/aggregate.js';
import { ChartFrame, RatioMeter } from './charts';
import { costHint, fmtBytes, fmtCost, fmtInt, fmtPct, fmtTimeLocal, ratioHint } from './format';
import type { Translator } from './i18n';
import { ModelTable } from './ModelTable';
import {
  CoverageNotice,
  EmptyState,
  ErrorState,
  RangeTabs,
  type RangeValue,
  RefreshingHint,
  rangeParams,
  StaleNotice,
  TableFrame,
  type ViewProps,
} from './shared';

function dayColumns(t: Translator): readonly DataTableColumn<DayBucket>[] {
  return [
    { key: 'date', header: t('usage.th.day'), cell: (row) => row.date },
    { key: 'requests', header: t('usage.th.requests'), cell: (row) => fmtInt(row.requests) },
    { key: 'prompt', header: t('usage.th.prompt'), cell: (row) => fmtInt(row.prompt_tokens) },
    {
      key: 'completion',
      header: t('usage.th.completion'),
      cell: (row) => fmtInt(row.completion_tokens),
    },
    {
      key: 'cache_read',
      header: t('usage.th.cacheRead'),
      cell: (row) => fmtInt(row.cache_read_tokens),
    },
    { key: 'failed', header: t('usage.th.failed'), cell: (row) => fmtInt(row.failed_runs) },
    {
      key: 'unpriced',
      header: t('usage.th.unpriced'),
      cell: (row) => fmtInt(row.unpriced_requests),
    },
    { key: 'cost', header: t('usage.th.cost'), cell: (row) => fmtCost(row.cost) },
  ];
}

interface StatEntry {
  key: string;
  label: string;
  value: string;
  /** C1 细条经此槽注入（q-usage-charts §12.2 M1）：ReactNode 以容纳 RatioMeter。 */
  hint?: ReactNode;
}

function summaryStats(data: SummaryResult, t: Translator): StatEntry[] {
  const totals = data.totals;
  return [
    {
      key: 'requests',
      label: t('usage.requests'),
      value: fmtInt(totals.requests),
      hint:
        totals.failed_runs > 0
          ? t('usage.failedRuns', { n: fmtInt(totals.failed_runs) })
          : undefined,
    },
    {
      key: 'prompt',
      label: t('usage.promptTokens'),
      value: fmtInt(totals.prompt_tokens),
      hint: t('usage.promptHint'),
    },
    {
      key: 'completion',
      label: t('usage.completionTokens'),
      value: fmtInt(totals.completion_tokens),
    },
    {
      key: 'cache_read',
      label: t('usage.cacheRead'),
      value: fmtInt(totals.cache_read_tokens),
      hint:
        totals.cache_read_tokens === undefined ? t('usage.cacheNotReported') : t('usage.cacheHint'),
    },
    {
      key: 'input_share',
      label: t('usage.inputShare'),
      value: fmtPct(data.input_share),
      // C1：服务端直出比率才画条（R6 不自算）；缺失＝不画条，保留既有原因 hint（§5.3）。
      hint:
        data.input_share === undefined ? (
          ratioHint(data.input_share_unavailable, t('usage.inputShareHint'), t)
        ) : (
          <RatioMeter value={data.input_share} />
        ),
    },
    {
      key: 'prefix_health',
      label: t('usage.prefixHealth'),
      value: fmtPct(data.prefix_health),
      hint:
        data.prefix_health === undefined ? (
          ratioHint(data.prefix_health_unavailable, t('usage.prefixHealthHint'), t)
        ) : (
          <RatioMeter value={data.prefix_health} />
        ),
    },
    {
      key: 'cost',
      label: t('usage.cost'),
      value: fmtCost(data.cost),
      hint: costHint(data, t),
    },
  ];
}

function TableHeading({ children }: { children: string }) {
  return <h2 className="font-mono text-2xs uppercase tracking-widest text-faint">{children}</h2>;
}

interface UsageData {
  summary: SummaryResult;
  models: LeaderboardResult;
}

/** by_day 前端分片页大小（q-pagination-rework）：summary RPC 无分页参数，零后端改 → 前端切片。 */
const DAY_PAGE_SIZE = 30;

/** S7′：截断≠错误——覆盖未完整是非终态，继续轮询收敛，不得显示误导空态。 */
function isIncomplete(data: UsageData): boolean {
  const source = data.summary.source;
  return (
    source?.truncated === true ||
    source?.files_truncated === true ||
    (source?.partial_files ?? 0) > 0
  );
}

/** S5d：RPC 成功但零 run 且语料非真·空（≥3 会话且 ≥1MiB）＝解析空，整页稳定异常态。 */
function isParseEmpty(data: UsageData): boolean {
  const source = data.summary.source;
  return (
    data.summary.totals.requests === 0 &&
    data.summary.totals.failed_runs === 0 &&
    data.models.items.length === 0 &&
    (source?.files_read ?? 0) >= 3 &&
    (source?.bytes_read ?? 0) >= 1_048_576
  );
}

function UsageBody({ data, t, onRetry }: { data: UsageData; t: Translator; onRetry: () => void }) {
  const { summary, models } = data;
  /** 换 range = 新查询清 data → 本组件卸载，页码自然归零；无需额外重置接线。 */
  const [dayPage, setDayPage] = useState(0);
  const dayRows = summary.by_day;
  const dayPageCount = Math.ceil(dayRows.length / DAY_PAGE_SIZE);
  // revalidate swap 可能缩短 by_day（同 range 数据收缩）：页码钳到有效域，不渲染空页。
  const safePage = Math.min(dayPage, Math.max(0, dayPageCount - 1));
  const daySlice = dayRows.slice(safePage * DAY_PAGE_SIZE, (safePage + 1) * DAY_PAGE_SIZE);
  const incomplete = isIncomplete(data);
  if (!summary.has_data) {
    // 0.56: with a retired source, do NOT say "no usage yet" — that turns "cannot be
    // computed" into "you never used it". CoverageNotice above states the real reason.
    if (summary.source?.source_retired === true) return null;
    return <EmptyState title={t('usage.empty.title')} description={t('usage.empty.description')} />;
  }

  return (
    <>
      <div className="grid grid-cols-2 gap-3 compact:grid-cols-3 wide:grid-cols-4">
        {summaryStats(summary, t).map((entry) => (
          <Stat key={entry.key} label={entry.label} value={entry.value} hint={entry.hint} />
        ))}
      </div>

      <div className="flex flex-col gap-2">
        <TableHeading>{t('usage.byDay')}</TableHeading>
        {/* 页内滚动（logs 同款）：限高容器 + 粘性表头；短表 max-h 无副作用。 */}
        <TableFrame>
          <div className="max-h-[65dvh] overflow-y-auto overscroll-contain">
            <DataTable
              columns={dayColumns(t)}
              rows={daySlice}
              rowKey={(row) => row.date}
              stickyHeader
            />
          </div>
        </TableFrame>
        {/* 离散页导航复用共享 Pager 置底居中；仅多页时渲染——少行不挂冗余导航
          （正是用户裁定要消灭的反模式）。 */}
        {dayPageCount > 1 ? (
          <Pager
            className="justify-center"
            label={t('usage.dayPagination')}
            rangeLabel={t('usage.dayPage', {
              from: safePage * DAY_PAGE_SIZE + 1,
              to: safePage * DAY_PAGE_SIZE + daySlice.length,
              total: dayRows.length,
            })}
            prevLabel={t('common.prev')}
            nextLabel={t('common.next')}
            canPrev={safePage > 0}
            canNext={safePage + 1 < dayPageCount}
            onPrev={() => setDayPage(Math.max(0, safePage - 1))}
            onNext={() => setDayPage(Math.min(dayPageCount - 1, safePage + 1))}
          />
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        <TableHeading>{t('usage.byModel')}</TableHeading>
        {/* S7′：截断未完时「按模型」空/偏少不得显示误导空态；非终态，继续轮询。 */}
        {incomplete ? (
          <Section
            description={t('leaderboard.empty.incomplete')}
            actions={
              <Button size="small" onClick={onRetry}>
                {t('common.retry')}
              </Button>
            }
          />
        ) : null}
        {models.items.length === 0 ? (
          incomplete ? null : summary.totals.failed_runs > 0 ? (
            <Section
              description={t('leaderboard.empty.failedOnly', {
                n: fmtInt(summary.totals.failed_runs),
              })}
            />
          ) : (
            <EmptyState
              title={t('leaderboard.empty.title')}
              description={t('leaderboard.empty.description')}
            />
          )
        ) : (
          <ModelTable items={models.items} t={t} />
        )}
      </div>
    </>
  );
}

/** 后台轮询间隔（用户裁定：usage 15s SWR——保留旧数据后台刷新，不整页 loading）。 */
const USAGE_POLL_MS = 15_000;
/** S4 慢态阈值：任一段在途 >8s 挂计时（两段分别计）。 */
const SLOW_MS = 8_000;
/** 30s 硬截止（R9-5）：钟自该段 RPC 实际发出起算，load 内 race reject。 */
const DEADLINE_MS = 30_000;
/** 首段加速窗口：90 天/全部档先出近 7 天。 */
const PARTIAL_DAYS = 7;

/** 本地硬截止错误＝S5b′ 主判据（辅判 code/message 模式见 classifyError）。 */
class UsageDeadlineError extends Error {
  constructor(segment: string) {
    super(`usage ${segment} segment exceeded local deadline (${DEADLINE_MS}ms)`);
    this.name = 'UsageDeadlineError';
  }
}

/** 迟到结果由已 settle 的 load promise 自然丢弃：不 bump generation、无视图层超时状态。 */
function withDeadline<T>(work: Promise<T>, segment: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new UsageDeadlineError(segment)), DEADLINE_MS);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason: unknown) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}

/** 门控槽：按代 key 懒创建（partial/full 谁先到谁建），同代共享同一 promise。 */
interface Gate {
  key: string;
  runId: number;
  promise: Promise<void>;
  settle: (error?: Error) => void;
}

function createGate(key: string): Gate {
  let settle: ((error?: Error) => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    settle = (error) => {
      if (error === undefined) resolve();
      else reject(error);
    };
  });
  // full 可能在 partial 已有结论时跳过 await；拒绝须恒有人接，防 unhandledrejection。
  void promise.catch(() => {});
  return { key, runId: 0, promise, settle: settle as (error?: Error) => void };
}

type ErrorClass = 'auth' | 'timeout' | 'network' | 'unknown';

/** S5d 整块态复用 ErrorState 接缝；description 覆盖 message，此 error 仅占位。 */
const PARSE_EMPTY_ERROR = new Error('usage parse empty');

const TIMEOUT_CODES = new Set([
  'plugin_timeout',
  'plugin_crashed',
  'plugin_payload_too_large',
  'rpc_timeout',
  // b 批 8db73e04：worker 主动超时（src/index.ts → RpcError data.code）。
  'usage_query_timeout',
]);

/** §5.5 优先级：401/会话 > 超时/被终止（主判本地截止）> 网络 > ≥8s 启发式 > 未知归网络。 */
function classifyError(error: Error, slowAtFail: boolean): ErrorClass {
  const code = (error as { code?: unknown }).code;
  const status = (error as { status?: unknown }).status;
  const message = error.message;
  if (
    status === 401 ||
    code === 'unauthorized' ||
    code === 'session_expired' ||
    // 闸 1 P1-2：显式失效语义，禁宽泛 session/登录 词根（防 session file 类消息误判 S5a）。
    /unauthorized|not authenticated|sign-?in (required|expired)|session (expired|invalid|required)|会话已(失效|过期)|登录(已)?(失效|过期|需要)/i.test(
      message,
    )
  ) {
    return 'auth';
  }
  if (
    error.name === 'UsageDeadlineError' ||
    (typeof code === 'string' && TIMEOUT_CODES.has(code)) ||
    /timed out after \d+ms/.test(message) ||
    /usage query exceeded local deadline \(\d+ms\)/.test(message)
  ) {
    return 'timeout';
  }
  if (
    error instanceof TypeError ||
    code === 'network' ||
    /failed to fetch|ECONNREFUSED|ENOTFOUND|unreachable/i.test(message)
  ) {
    return 'network';
  }
  // 优先级 5：未知兜底归 S5b 口径＋附原始 message（description 不覆盖）。
  return slowAtFail ? 'timeout' : 'unknown';
}

/** 骨架行/卡语义 key（禁 array-index-key）：占位行无数据身份，用固定 id 表。 */
const SKELETON_ROW_IDS = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'] as const;
const SKELETON_STAT_KEYS = [
  'requests',
  'prompt',
  'completion',
  'cache_read',
  'input_share',
  'prefix_health',
  'cost',
] as const;

/** S1 骨架占位条：Tailwind 类级 pulse（禁裸毫秒）＋reduced-motion 静止；暗档表体条改 deep 保对比。 */
function SkeletonBar({ className }: { className: string }) {
  return (
    <div
      aria-hidden="true"
      className={`animate-pulse motion-reduce:animate-none rounded-xs bg-sunken dark:bg-deep ${className}`}
    />
  );
}

function SkeletonTable({
  heading,
  headers,
  rows,
}: {
  /** 图框骨架（ChartFrame）自带图头时省略，避免双重标题（q-usage-charts §5.2 S1）。 */
  heading?: string;
  headers: readonly string[];
  rows: number;
}) {
  return (
    <div className="flex flex-col gap-2">
      {heading !== undefined ? <TableHeading>{heading}</TableHeading> : null}
      <TableFrame>
        <table className="w-full border-collapse">
          <thead>
            <tr>
              {headers.map((header) => (
                <th
                  key={header}
                  className="h-10 bg-sunken px-3 text-left font-mono text-2xs uppercase tracking-widest text-faint dark:bg-raised"
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {SKELETON_ROW_IDS.slice(0, rows).map((row) => (
              <tr key={row}>
                {headers.map((header, col) => (
                  <td key={header} className="h-10 bg-raised px-3 dark:bg-sunken">
                    <SkeletonBar className={col === 0 ? 'h-3 w-[72px]' : 'h-3 w-[50%]'} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableFrame>
    </div>
  );
}

/** S1：toolbar 真实可交互＋Stat×7＋两表骨架；与宿主 3 行裸骨架（无 toolbar）一眼可辨。 */
function UsageSkeleton({ t }: { t: Translator }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={t('loading.skeleton')}
      className="flex flex-col gap-5"
    >
      <div className="grid grid-cols-2 gap-3 compact:grid-cols-3 wide:grid-cols-4">
        {SKELETON_STAT_KEYS.map((key) => (
          <div
            key={key}
            className="flex flex-col gap-0.5 rounded-md bg-raised px-3.5 py-3 shadow-elev-1"
          >
            <SkeletonBar className="h-5 w-[60%]" />
            <SkeletonBar className="h-2.5 w-[40%]" />
            {/* 比率两卡的 hint 占位与 C1 细条同高（h-1.5），数据到达不跳动（§5.2 S1）。 */}
            <SkeletonBar
              className={
                key === 'input_share' || key === 'prefix_health' ? 'h-1.5 w-full' : 'h-2.5 w-[55%]'
              }
            />
          </div>
        ))}
      </div>
      {/* S1 图框骨架：绘图区 sunken 占位，不画假柱（§5.2）；图头即区块标题。
          图与表间距 8px（区块内 gap-2，§3.3）。 */}
      <div className="flex flex-col gap-2">
        <ChartFrame title={t('usage.byDay')} skeleton />
        <SkeletonTable
          headers={[
            t('usage.th.day'),
            t('usage.th.requests'),
            t('usage.th.prompt'),
            t('usage.th.completion'),
            t('usage.th.cacheRead'),
            t('usage.th.failed'),
            t('usage.th.unpriced'),
            t('usage.th.cost'),
          ]}
          rows={6}
        />
      </div>
      <div className="flex flex-col gap-2">
        <ChartFrame title={t('usage.byModel')} skeleton />
        <SkeletonTable
          headers={[
            t('leaderboard.th.model'),
            t('leaderboard.th.requests'),
            t('leaderboard.th.tokens'),
            t('leaderboard.th.cacheRead'),
            t('leaderboard.th.cost'),
          ]}
          rows={4}
        />
      </div>
    </div>
  );
}

/** S4 计时条：toolbar 第二行；role=timer aria-live=off（不逐秒播报），入慢态 polite 播报一次。 */
function SlowRow({
  seconds,
  onRequery,
  t,
}: {
  seconds: number;
  onRequery: () => void;
  t: Translator;
}) {
  // 入慢态播报一次（polite）：文案冻结在入场瞬间，不逐秒重播。
  const [announcement] = useState(() => t('loading.slow', { n: seconds }));
  return (
    <div className="flex w-full flex-wrap items-center gap-2 text-sm" role="timer" aria-live="off">
      <span className="text-muted">{t('loading.slow', { n: seconds })}</span>
      <Button size="small" onClick={onRequery}>
        {t('loading.requery')}
      </Button>
      <span className="text-xs text-faint max-compact:text-sm">
        {t('loading.trySmaller', { r1: t('range.1'), r7: t('range.7') })}
      </span>
      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}

export function UsageView({ client, refreshKey, t }: ViewProps) {
  const [range, setRange] = useState<RangeValue>('30');
  // 显式重试／重新登录／重新查询＝两实例同 nonce 新一代（B3/R9-2）。
  const [nonce, setNonce] = useState(0);
  const requery = (): void => setNonce((value) => value + 1);
  // 今天/7 天＝单段（不做两段）；90 天/全部 ⇒ 首段仍 7 天。
  const twoSegment = range !== '1' && range !== '7';
  const gateKey = `${range}|${nonce}`;
  const gateRef = useRef<Gate | undefined>(undefined);
  const partialRunSeq = useRef(0);
  const ensureGate = (key: string): Gate => {
    const current = gateRef.current;
    if (current !== undefined && current.key === key) return current;
    const gate = createGate(key);
    gateRef.current = gate;
    return gate;
  };

  const fetchWindow = (params: { days?: number }): Promise<UsageData> =>
    Promise.all([
      client.call<SummaryResult>('summary', params),
      client.call<LeaderboardResult>('leaderboard', params),
    ]).then(([summary, models]) => ({ summary, models }));

  // SWR（docs/architecture/data-refresh-swr.md）：range/nonce 是查询身份；refreshKey /
  // 15s 轮询是 revalidate。partial＝首屏加速器（不轮询、不接宿主事件，R10）。
  const partial = useStaleWhileRevalidate<UsageData | undefined>({
    load: async () => {
      // D1=A：单段档短路 resolve undefined（零 RPC），queryKey 形不变。
      if (!twoSegment) return undefined;
      const gate = ensureGate(gateKey);
      const runId = ++partialRunSeq.current;
      gate.runId = runId;
      try {
        const data = await withDeadline(fetchWindow({ days: PARTIAL_DAYS }), 'partial');
        // 只有最新一代 partial run 可 settle 门控（StrictMode/重跑防早开）。
        if (gateRef.current === gate && gate.runId === runId) gate.settle();
        return data;
      } catch (error) {
        if (gateRef.current === gate && gate.runId === runId) {
          gate.settle(error instanceof Error ? error : new Error(String(error)));
        }
        throw error;
      }
    },
    queryKey: [range, 'p7', nonce],
    intervalMs: 0,
  });

  // terminal 反馈进 full 的停轮询选项：渲染期派生同步（React derived-state 模式），
  // 保证 error/parseEmpty 落定当帧 commit 的 effect 即见 intervalMs:0＋冻结 refreshKey。
  const [terminal, setTerminal] = useState(false);
  const frozenHostKey = useRef({ frozen: false, key: refreshKey });
  // 上一帧实际传给 hook 的 refreshKey（＝hook seenRefreshKey）：冻结取它才保证零变化零 run。
  const seenHostKey = useRef(refreshKey);

  const full = useStaleWhileRevalidate<UsageData>({
    load: async () => {
      // 门控（闸 1 P0-1）：两段档恒 await 按代 key 的 gate——已 settle 立即放行、
      // reject 则以同代错误 reject（绝不挂起）；不读 partial 闭包（防上一代 stale）。
      if (twoSegment) await ensureGate(gateKey).promise;
      // 30s 钟自该段 RPC 实际发出起算（门控等待不计）。
      return withDeadline(fetchWindow(rangeParams(range)), 'full');
    },
    queryKey: [range, nonce],
    intervalMs: terminal ? 0 : USAGE_POLL_MS,
    refreshKey: terminal ? frozenHostKey.current.key : refreshKey,
    pauseWhenHidden: !terminal,
  });

  const display = full.data ?? partial.data;
  const hasAny = display !== undefined;
  const terminalError = !hasAny && (partial.error !== undefined || full.error !== undefined);
  const parseEmpty = display !== undefined && isParseEmpty(display);
  const terminalNow = terminalError || parseEmpty;
  if (terminalNow !== terminal) setTerminal(terminalNow);
  if (terminalNow && !frozenHostKey.current.frozen) {
    frozenHostKey.current = { frozen: true, key: seenHostKey.current };
  } else if (!terminalNow && frozenHostKey.current.frozen) {
    frozenHostKey.current = { frozen: false, key: refreshKey };
  }
  seenHostKey.current = refreshKey;

  // 门控等待期 full 不计 isLoading（B3）：骨架/RefreshingHint 用 eff 值。
  const gateWaiting = twoSegment && partial.data === undefined && partial.error === undefined;
  const fullLoadingEff = full.isLoading && !gateWaiting;
  const skeleton = !hasAny && !terminalNow && (partial.isLoading || fullLoadingEff);
  const refreshing = hasAny && (fullLoadingEff || full.isRefreshing);
  const stale = hasAny && full.error !== undefined;
  const staleTime = full.data !== undefined ? full.updatedAt : partial.updatedAt;
  // S2 标注：眼前数字是 partial 窗口且 full 在途；S3 到达即撤。
  const partialPhase =
    twoSegment &&
    display !== undefined &&
    display === partial.data &&
    full.data === undefined &&
    (fullLoadingEff || full.isRefreshing);
  const partialEmpty = partialPhase && display !== undefined && !display.summary.has_data;

  // S4 双计时：钟自该段 RPC 实际发出起算（门控等待不计）；到达即止、切换指向另一段。
  const [now, setNow] = useState(() => Date.now());
  const partialStart = useRef<number | undefined>(undefined);
  const fullStart = useRef<number | undefined>(undefined);
  const prevPartialLoading = useRef(false);
  const prevFullBusy = useRef(false);
  const fullBusy = fullLoadingEff || full.isRefreshing;
  if (partial.isLoading && !prevPartialLoading.current) partialStart.current = Date.now();
  if (!partial.isLoading) partialStart.current = undefined;
  prevPartialLoading.current = partial.isLoading;
  if (fullBusy && !prevFullBusy.current) fullStart.current = Date.now();
  if (!fullBusy) fullStart.current = undefined;
  prevFullBusy.current = fullBusy;
  const partialElapsed = partialStart.current === undefined ? 0 : now - partialStart.current;
  const fullElapsed = fullStart.current === undefined ? 0 : now - fullStart.current;
  const slowSegment =
    partialElapsed > SLOW_MS ? 'partial' : fullElapsed > SLOW_MS ? 'full' : undefined;
  const slowSeconds = Math.floor((slowSegment === 'partial' ? partialElapsed : fullElapsed) / 1000);
  // 在途期间 1s 步进保持 now 新鲜（慢态判定依赖它）；无在途即停表。
  useEffect(() => {
    if (!partial.isLoading && !fullBusy) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [partial.isLoading, fullBusy]);
  // ≥8s 在途后失败启发式（§5.5 优先级 4）：settle 后 elapsed 归零，故在途期间记住曾入 S4。
  const slowSeen = useRef(false);
  if (partialElapsed >= SLOW_MS || fullElapsed >= SLOW_MS) slowSeen.current = true;
  // biome-ignore lint/correctness/useExhaustiveDependencies: range/nonce 是查询代身份——新一代须清零启发式旗标（ref 不在依赖语义内）。
  useEffect(() => {
    slowSeen.current = false;
  }, [range, nonce]);

  const error = !hasAny ? (partial.error ?? full.error) : undefined;
  const errorClass = error !== undefined ? classifyError(error, slowSeen.current) : undefined;
  const smaller = { r1: t('range.1'), r7: t('range.7') };
  // 闸 1 P2-3：空变体优先于档位变体（全部档＋首段空不得说「正在补齐」假进度）。
  const partialLabel = partialEmpty
    ? range === '0'
      ? t('loading.partialEmptyAll', { days: PARTIAL_DAYS })
      : t('loading.partialEmpty', { days: PARTIAL_DAYS, target: range })
    : range === '0'
      ? t('loading.partialAll', { days: PARTIAL_DAYS })
      : t('loading.partialN', { days: PARTIAL_DAYS, target: range });

  return (
    <PageScaffold title={t('usage.title')} subtitle={t('usage.description')}>
      <TableToolbar label={t('usage.toolbar')}>
        <RangeTabs value={range} onChange={setRange} t={t} />
        {refreshing ? <RefreshingHint label={t('common.updating')} /> : null}
        {slowSegment !== undefined ? (
          <SlowRow seconds={slowSeconds} onRequery={requery} t={t} />
        ) : null}
      </TableToolbar>
      {/* S6 垂直序：stale ＞ S2 标注 ＞ coverage；S4 计时挂 toolbar 第二行不占数据上方。 */}
      {stale ? (
        <StaleNotice
          message={t('common.stale', { time: fmtTimeLocal(staleTime) })}
          onRetry={requery}
          retryLabel={t('common.retry')}
        />
      ) : null}
      {/* S2 标注条：grid 0fr 契约族收回（--motion-base=200ms 类级），禁 max-height 猜值。 */}
      <div
        className={`grid transition-[grid-template-rows] duration-200 motion-reduce:transition-none ${
          partialPhase ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
        }`}
      >
        <div className="overflow-hidden">
          {partialPhase ? (
            <p
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 text-sm text-muted"
              style={{ lineHeight: '20px' }}
            >
              <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--accent)]" />
              {partialLabel}
            </p>
          ) : null}
        </div>
      </div>
      {display !== undefined && !terminalNow ? (
        <CoverageNotice source={display.summary.source} t={t} />
      ) : null}
      {/* 显式优先级（R9-3）：terminal/error 整块态 ＞ 骨架 ＞ 数据。 */}
      {terminalError && error !== undefined ? (
        errorClass === 'auth' ? (
          <ErrorState
            error={error}
            onRetry={requery}
            title={t('error.auth.title')}
            description={t('error.auth.body')}
            retryLabel={t('error.auth.action')}
          />
        ) : errorClass === 'timeout' ? (
          <ErrorState
            error={error}
            onRetry={requery}
            title={t('error.pluginTimeout.title')}
            description={t('error.pluginTimeout.body', smaller)}
            retryLabel={t('common.retry')}
          />
        ) : (
          <ErrorState
            error={error}
            onRetry={requery}
            title={t('common.loadError')}
            description={errorClass === 'network' ? t('error.network.body') : undefined}
            retryLabel={t('common.retry')}
          />
        )
      ) : null}
      {parseEmpty && display !== undefined ? (
        <ErrorState
          error={PARSE_EMPTY_ERROR}
          onRetry={requery}
          title={t('error.parseEmpty.title')}
          description={t('error.parseEmpty.body', {
            files: fmtInt(display.summary.source?.files_read),
            size: fmtBytes(display.summary.source?.bytes_read),
          })}
          retryLabel={t('common.retry')}
        />
      ) : null}
      {skeleton ? <UsageSkeleton t={t} /> : null}
      {display !== undefined && !terminalNow ? (
        <UsageBody data={display} t={t} onRetry={requery} />
      ) : null}
    </PageScaffold>
  );
}
