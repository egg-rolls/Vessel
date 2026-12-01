/**
 * Skills library card view (用户裁定：卡片重设计，参照工具页 ToolsPanel).
 * One page, two tiers: iframe (PluginRpcClient) and embed (host.rpc) share
 * this component.
 *
 * - 卡片网格：每技能一卡片，只展示名称 + 来源小标签；点击整卡 → 弹窗详情
 *   （描述 / 元信息 / 正文 / 信任态 / 会话加载），对齐工具页「卡片 + Modal」语言。
 * - 表面口径：共享组件默认表面（raised 卡片 / sunken 控件 / raised Section），
 *   卡片类串与 ToolsPanel 逐字同款；不再套 GHOST 局部皮肤（那是宿主设置域先例）。
 * - Trust badges are server-derived (trustState rule); the frontend only consumes.
 * - trust_set is the only trust write path; rescan rebuilds the index.
 * - Refresh strategy: SWR via shared useStaleWhileRevalidate (data-refresh-swr.md) —
 *   host refreshKey + mutations + manual refresh + window focus + 15s interval all
 *   revalidate (keep old data); filter/page/selected-id changes are new queries.
 * - Content preview is the human surface (§9.5): no trust gate, no loads write.
 *   P1 renders markdown as <pre> (plugin-ui has no embed-reachable markdown
 *   renderer yet; design §8.3 open question 2 — no third-party runtime dep).
 * - unknown_id 走 MissingSkill 优雅降级，错误一律内联告警卡，不渲染裸错误文本。
 */

import {
  Badge,
  type BadgeTone,
  Button,
  KeyValueList,
  Pager,
  PageScaffold,
  SearchInput,
  Section,
  Select,
  TableToolbar,
  useStaleWhileRevalidate,
} from '@vessel-agent/plugin-ui';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Translator } from './i18n';
import {
  EmptyState,
  ErrorState,
  fmtStaleTime,
  isUnknownIdError,
  LoadingState,
  Modal,
  RefreshingHint,
  StaleNotice,
  toError,
  type ViewProps,
} from './shared';
import type {
  GetResult,
  ListResult,
  LoadsResult,
  RescanResult,
  SkillSource,
  TrustSetResult,
  TrustState,
} from './types';

const PAGE_LIMIT = 50;

const TRUST_TONE: Record<TrustState, BadgeTone> = {
  trusted: 'success',
  stale: 'warn',
  unknown: 'neutral',
  revoked: 'danger',
};

function trustLabel(t: Translator, trust: TrustState | undefined): string {
  switch (trust) {
    case 'trusted':
      return t('trust.trusted');
    case 'stale':
      return t('trust.stale');
    case 'revoked':
      return t('trust.revoked');
    default:
      return t('trust.unknown');
  }
}

function TrustBadge({ trust, t }: { trust: TrustState | undefined; t: Translator }) {
  const state = trust ?? 'unknown';
  return <Badge tone={TRUST_TONE[state]}>{trustLabel(t, state)}</Badge>;
}

/** 会话短 id（前 8 位，审计展示用） */
function shortId(value: string): string {
  return value.length > 8 ? `${value.slice(0, 8)}…` : value;
}

/**
 * 选中技能已不存在（unknown_id）时的优雅降级：说明 + 重扫 / 返回列表动作，
 * 不渲染裸错误文本；id 仅作 faint 标识展示。
 */
function MissingSkill({
  id,
  t,
  busy,
  onRescan,
  onBack,
}: {
  id: string;
  t: Translator;
  busy: boolean;
  onRescan: () => void;
  onBack: () => void;
}) {
  return (
    <Section
      title={t('detail.missing.title')}
      description={t('detail.missing.description')}
      actions={
        <span className="inline-flex flex-wrap items-center gap-2">
          <Button size="small" disabled={busy} onClick={onRescan}>
            {t('skills.rescan')}
          </Button>
          <Button size="small" onClick={onBack}>
            {t('detail.backToList')}
          </Button>
        </span>
      }
    >
      <p className="font-mono text-xs text-faint wrap-anywhere">{id}</p>
    </Section>
  );
}

interface Notice {
  kind: 'saved' | 'error';
  text: string;
}

/** 后台轮询间隔（SWR 规范 §4：usage 同款 15s 基线；隐藏暂停由 hook 条款 6 保证）。 */
const SKILLS_POLL_MS = 15_000;

export function SkillsView({ client, refreshKey, t }: ViewProps) {
  const [query, setQuery] = useState('');
  /** 去抖后的查询（250ms）：只有落定的输入参与查询身份，逐键不清空旧列表。 */
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [source, setSource] = useState<'' | SkillSource>('');
  const [tag, setTag] = useState('');
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  /** 内部刷新计数：mutation / 手动刷新 / 聚焦统一驱动 */
  const [innerRefresh, setInnerRefresh] = useState(0);

  const refresh = useCallback(() => setInnerRefresh((value) => value + 1), []);

  // SWR（docs/architecture/data-refresh-swr.md）：list/loads/detail 三个独立 hook 实例。
  // 过滤 / 分页 / 选中 id = 查询身份（queryKey，变化 = 新查询清 data，条款 3）；
  // host refreshKey + 内部刷新计数 + 15s 轮询 = revalidate（保留旧数据，条款 2）。
  const swrRefreshKey = refreshKey + innerRefresh;

  const listSwr = useStaleWhileRevalidate<ListResult>({
    load: () =>
      client.call<ListResult>('list', {
        ...(debouncedQuery !== '' ? { query: debouncedQuery } : {}),
        ...(source !== '' ? { source } : {}),
        ...(tag !== '' ? { tag } : {}),
        offset,
        limit: PAGE_LIMIT,
      }),
    queryKey: [debouncedQuery, source, tag, offset],
    intervalMs: SKILLS_POLL_MS,
    refreshKey: swrRefreshKey,
  });

  const loadsSwr = useStaleWhileRevalidate<LoadsResult>({
    load: () => client.call<LoadsResult>('loads'),
    intervalMs: SKILLS_POLL_MS,
    refreshKey: swrRefreshKey,
  });

  const detailSwr = useStaleWhileRevalidate<GetResult>({
    load: () => client.call<GetResult>('get', { id: selectedId ?? '' }),
    queryKey: [selectedId],
    intervalMs: SKILLS_POLL_MS,
    refreshKey: swrRefreshKey,
    enabled: selectedId !== null,
  });

  // query 输入去抖 250ms；落定查询变化同批回第一页（避免新旧 offset 双发查询）。
  useEffect(() => {
    const timer = setTimeout(
      () => {
        setDebouncedQuery(query);
        setOffset(0);
      },
      query !== '' ? 250 : 0,
    );
    return () => clearTimeout(timer);
  }, [query]);

  // 页面聚焦重拉（设计 §8.2；不订阅宿主事件）
  useEffect(() => {
    const onFocus = (): void => refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const listData = listSwr.data;
  const items = listData?.items ?? [];
  const total = listData?.total ?? 0;

  /** 每技能加载会话计数（loads RPC 派生；详情标题徽章用） */
  const loadCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (loadsSwr.data === undefined) return counts;
    for (const session of loadsSwr.data.sessions) {
      const seen = new Set<string>();
      for (const load of session.loaded) {
        if (seen.has(load.id)) continue;
        seen.add(load.id);
        counts.set(load.id, (counts.get(load.id) ?? 0) + 1);
      }
    }
    return counts;
  }, [loadsSwr.data]);

  const tagOptions = useMemo(() => {
    const tags = new Set<string>();
    for (const item of items) for (const itemTag of item.tags) tags.add(itemTag);
    if (tag !== '') tags.add(tag);
    return [...tags].sort();
  }, [items, tag]);

  async function runRescan(): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      const result = await client.call<RescanResult>('rescan');
      if (result.error !== undefined) {
        setNotice({ kind: 'error', text: result.error.message });
      } else {
        setNotice({
          kind: 'saved',
          text: t('skills.rescanDone', {
            added: result.added?.length ?? 0,
            removed: result.removed?.length ?? 0,
            changed: result.changed?.length ?? 0,
          }),
        });
        refresh();
      }
    } catch (error) {
      setNotice({ kind: 'error', text: toError(error).message });
    } finally {
      setBusy(false);
    }
  }

  async function runTrustSet(id: string, action: 'trust' | 'revoke'): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      const result = await client.call<TrustSetResult>('trust_set', { id, action });
      if (result.error !== undefined) {
        if (isUnknownIdError(result.error)) {
          // 技能已不存在：友好提示 + 重拉（详情弹窗随之走 MissingSkill 降级）。
          setNotice({ kind: 'error', text: t('detail.missing.title') });
          refresh();
        } else {
          setNotice({ kind: 'error', text: result.error.message });
        }
      } else {
        setNotice({ kind: 'saved', text: t('trust.saved') });
        refresh();
      }
    } catch (error) {
      setNotice({ kind: 'error', text: toError(error).message });
    } finally {
      setBusy(false);
    }
  }

  function closeDetail(): void {
    // enabled=false 时 hook 自行清 data（条款 3）；无需手动重置详情态。
    setSelectedId(null);
  }

  const detail = detailSwr.data;
  const detailEntry = detail?.entry;
  const detailTrust = detail?.trust ?? 'unknown';
  const detailLoads =
    loadsSwr.data !== undefined && selectedId !== null
      ? loadsSwr.data.sessions.flatMap((session) =>
          session.loaded
            .filter((load) => load.id === selectedId)
            .map((load) => ({ ...load, sessionId: session.sessionId })),
        )
      : [];

  return (
    <PageScaffold title={t('skills.title')} subtitle={t('skills.subtitle')}>
      <TableToolbar label={t('skills.toolbar')}>
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('skills.searchPlaceholder')}
          ariaLabel={t('skills.searchAria')}
          className="grow basis-60 max-w-search"
        />
        <Select
          value={source}
          onChange={(event) => {
            setSource(event.target.value as '' | SkillSource);
            setOffset(0);
          }}
          aria-label={t('detail.source')}
          className="w-36"
        >
          <option value="">{t('skills.sourceAll')}</option>
          <option value="project">project</option>
          <option value="user">user</option>
          <option value="library">library</option>
        </Select>
        <Select
          value={tag}
          onChange={(event) => {
            setTag(event.target.value);
            setOffset(0);
          }}
          aria-label={t('detail.tags')}
          className="w-40"
        >
          <option value="">{t('skills.tagAll')}</option>
          {tagOptions.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </Select>
        <Button onClick={() => void runRescan()} disabled={busy}>
          {t('skills.rescan')}
        </Button>
        <Button onClick={refresh}>{t('common.refresh')}</Button>
        {listData !== undefined ? (
          <span className="ml-1.5 inline-block rounded-full bg-sunken px-1.5 py-0.5 font-mono text-xs text-muted">
            {items.length}/{total}
          </span>
        ) : null}
        {listSwr.isRefreshing ? <RefreshingHint label={t('common.updating')} /> : null}
      </TableToolbar>

      {notice !== null ? (
        <p
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-md border border-line px-3 py-2 text-sm wrap-anywhere ${notice.kind === 'error' ? 'bg-danger-soft text-danger' : 'bg-success-soft text-success'}`}
        >
          {notice.text}
        </p>
      ) : null}

      {listSwr.isLoading ? <LoadingState label={t('common.loading')} /> : null}
      {listSwr.error !== undefined && listData === undefined ? (
        <ErrorState
          error={listSwr.error}
          onRetry={listSwr.reload}
          title={t('common.loadError')}
          retryLabel={t('common.retry')}
        />
      ) : null}
      {/* 刷新失败但旧数据仍在：细微 stale 提示 + 重试，绝不撤数据（SWR 条款 2）。 */}
      {listSwr.error !== undefined && listData !== undefined ? (
        <StaleNotice
          message={t('common.stale', { time: fmtStaleTime(listSwr.updatedAt) })}
          onRetry={listSwr.reload}
          retryLabel={t('common.retry')}
        />
      ) : null}
      {listData !== undefined ? (
        total === 0 ? (
          debouncedQuery !== '' || source !== '' || tag !== '' ? (
            <EmptyState title={t('skills.noMatch')} description={t('skills.searchPlaceholder')} />
          ) : (
            <EmptyState
              title={t('skills.empty.title')}
              description={t('skills.empty.description')}
            />
          )
        ) : (
          <>
            {/* skills-cols-*：自定义列数 utility（embed.css / styles.css 定义）。
              不用 grid-cols-*：宿主 utilities 层含 .grid-cols-1（ToolsPanel 等），
              层序 plugin.skills < utilities（契约 §9 故意），embed 里响应式列数
              会被宿主 .grid-cols-1 级联压过恒 1 列；自定义类名避开冲突。 */}
            <div className="grid skills-cols-1 gap-3 min-compact:skills-cols-2 min-wide:skills-cols-3">
              {items.map((row) => (
                <article className="flex" key={row.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(row.id)}
                    className="flex min-h-control w-full items-center gap-2 rounded-md border border-transparent bg-raised px-3 py-2.5 text-left text-muted transition-colors duration-150 hover:border-line hover:bg-surface-hover hover:shadow-elev-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface pointer-coarse:min-h-touch forced-colors:border"
                    aria-haspopup="dialog"
                    title={t('skills.openDetails', { name: row.name })}
                  >
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span className="min-w-0 break-words font-mono text-sm font-medium text-ink">
                        {row.name}
                      </span>
                      <Badge>{row.source}</Badge>
                    </span>
                    <span
                      className="flex-none font-mono text-sm leading-none text-faint"
                      aria-hidden="true"
                    >
                      ›
                    </span>
                    <span className="sr-only">{t('skills.openDetails', { name: row.name })}</span>
                  </button>
                </article>
              ))}
            </div>
            {/* 分页条走 plugin-ui 共享 Pager（nav 语义 + 范围 tabular-nums +
              默认表面按钮）；边界判定与翻页回调逐字保留，数据流零改。 */}
            <Pager
              label={t('skills.pagination')}
              rangeLabel={t('skills.page', { from: offset + 1, to: offset + items.length, total })}
              prevLabel={t('common.prev')}
              nextLabel={t('common.next')}
              canPrev={offset > 0}
              canNext={offset + items.length < total}
              onPrev={() => setOffset(Math.max(0, offset - PAGE_LIMIT))}
              onNext={() => setOffset(offset + PAGE_LIMIT)}
            >
              <span className="text-faint">
                {t('skills.generatedAt', { ts: listData.generatedAt })}
              </span>
            </Pager>
          </>
        )
      ) : null}

      {selectedId !== null ? (
        <Modal
          label={t('skills.dialogLabel', { name: detailEntry?.name ?? shortId(selectedId) })}
          closeLabel={t('common.close')}
          onClose={closeDetail}
        >
          {detailSwr.isLoading ? <LoadingState label={t('common.loading')} /> : null}
          {detailSwr.error !== undefined && detailSwr.data === undefined ? (
            isUnknownIdError({ message: detailSwr.error.message }) ? (
              <MissingSkill
                id={selectedId}
                t={t}
                busy={busy}
                onRescan={() => void runRescan()}
                onBack={closeDetail}
              />
            ) : (
              <ErrorState
                error={detailSwr.error}
                onRetry={detailSwr.reload}
                title={t('common.loadError')}
                retryLabel={t('common.retry')}
              />
            )
          ) : null}
          {/* 详情 revalidate 失败但旧数据仍在：细微 stale 提示，不撤内容（SWR 条款 2）。 */}
          {detailSwr.error !== undefined && detailSwr.data !== undefined ? (
            <StaleNotice
              message={t('common.stale', { time: fmtStaleTime(detailSwr.updatedAt) })}
              onRetry={detailSwr.reload}
              retryLabel={t('common.retry')}
            />
          ) : null}
          {detailSwr.data !== undefined ? (
            detailEntry === undefined ? (
              isUnknownIdError(detail?.error) ? (
                <MissingSkill
                  id={selectedId}
                  t={t}
                  busy={busy}
                  onRescan={() => void runRescan()}
                  onBack={closeDetail}
                />
              ) : (
                <Section title={t('detail.contentError')}>
                  <p role="alert" className="text-sm text-muted wrap-anywhere">
                    {detail?.error?.message ?? selectedId}
                  </p>
                </Section>
              )
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2 pr-8">
                  <h2 className="m-0 min-w-0 break-words font-mono text-lg font-medium text-ink">
                    {detailEntry.name}
                  </h2>
                  <TrustBadge trust={detailTrust} t={t} />
                  <Badge>{detailEntry.source}</Badge>
                  {(loadCounts.get(detailEntry.id) ?? 0) > 0 ? (
                    <Badge tone="info">
                      {t('loads.count', { n: loadCounts.get(detailEntry.id) ?? 0 })}
                    </Badge>
                  ) : null}
                </div>
                {detailEntry.description !== '' ? (
                  <p className="m-0 max-w-prose text-md leading-relaxed text-muted">
                    {detailEntry.description}
                  </p>
                ) : null}
                <Section title={t('detail.meta')}>
                  <KeyValueList
                    items={[
                      { label: t('detail.source'), value: detailEntry.source },
                      { label: t('detail.path'), value: detailEntry.absPath },
                      ...(detailEntry.version !== undefined
                        ? [{ label: t('detail.version'), value: detailEntry.version }]
                        : []),
                      {
                        label: t('detail.tags'),
                        value: detailEntry.tags.length > 0 ? detailEntry.tags.join(', ') : '—',
                      },
                      {
                        label: t('detail.frontmatter'),
                        value: t(`frontmatter.${detailEntry.frontmatter}`),
                      },
                      { label: t('detail.bytes'), value: String(detailEntry.bytes) },
                    ]}
                  />
                  {detailEntry.warnings !== undefined && detailEntry.warnings.length > 0 ? (
                    <ul className="mt-2 list-disc pl-5 text-sm text-warn">
                      {detailEntry.warnings.map((warning) => (
                        <li key={warning} className="wrap-anywhere">
                          {warning}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </Section>
                {detailTrust === 'stale' ? (
                  <p role="alert" className="rounded-sm bg-warn-soft px-3 py-2 text-sm text-warn">
                    {t('trust.staleBanner')}
                  </p>
                ) : detailTrust === 'revoked' ? (
                  <p
                    role="alert"
                    className="rounded-sm bg-danger-soft px-3 py-2 text-sm text-danger"
                  >
                    {t('trust.revokedBanner')}
                  </p>
                ) : null}
                <Section title={t('detail.content')}>
                  {detail?.error !== undefined ? (
                    <div
                      role="alert"
                      className="rounded-sm border border-line bg-danger-soft px-3 py-2 text-sm text-danger"
                    >
                      <p className="font-medium">{t('detail.contentError')}</p>
                      <p className="mt-1 wrap-anywhere">{detail.error.message}</p>
                    </div>
                  ) : (
                    <>
                      {detail?.truncated === true ? (
                        <p className="mb-2 text-sm text-warn">{t('detail.contentTruncated')}</p>
                      ) : null}
                      <pre className="max-h-96 overflow-auto rounded-sm bg-sunken p-3 font-mono text-xs leading-relaxed text-ink whitespace-pre-wrap wrap-anywhere">
                        {detail?.content ?? ''}
                      </pre>
                    </>
                  )}
                  {detailEntry.auxFiles !== undefined && detailEntry.auxFiles.length > 0 ? (
                    <div className="mt-3">
                      <p className="text-sm font-medium text-ink">{t('detail.aux')}</p>
                      <p className="text-xs text-faint">{t('detail.auxHint')}</p>
                      <ul className="mt-1 list-disc pl-5 font-mono text-xs text-muted">
                        {detailEntry.auxFiles.map((aux) => (
                          <li key={aux} className="wrap-anywhere">
                            {aux}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </Section>
                <Section
                  title={t('trust.title')}
                  actions={<TrustBadge trust={detailTrust} t={t} />}
                >
                  {detailTrust === 'unknown' ? (
                    <p className="text-sm text-muted">{t('trust.unknownHint')}</p>
                  ) : null}
                  {detail?.trustRecord !== undefined ? (
                    <KeyValueList
                      items={[
                        {
                          label: t('trust.pinnedHash'),
                          value: (
                            <span className="font-mono text-xs">
                              {detail.trustRecord.sha256 === ''
                                ? '—'
                                : shortId(detail.trustRecord.sha256)}
                            </span>
                          ),
                        },
                        { label: t('trust.recordedAt'), value: detail.trustRecord.recordedAt },
                        { label: t('trust.origin'), value: detail.trustRecord.origin },
                      ]}
                    />
                  ) : null}
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      size="small"
                      disabled={busy || detailTrust === 'trusted'}
                      onClick={() => void runTrustSet(detailEntry.id, 'trust')}
                    >
                      {t('trust.trustButton')}
                    </Button>
                    <Button
                      variant="danger"
                      size="small"
                      disabled={busy || detailTrust === 'revoked'}
                      onClick={() => void runTrustSet(detailEntry.id, 'revoke')}
                    >
                      {t('trust.revokeButton')}
                    </Button>
                  </div>
                </Section>
                <Section title={t('loads.title')}>
                  {detailLoads.length === 0 ? (
                    <p className="text-sm text-muted">{t('loads.none')}</p>
                  ) : (
                    <ul className="flex flex-col gap-1.5 text-sm">
                      {detailLoads.map((load) => (
                        <li
                          key={`${load.sessionId}-${load.loadedAt}-${load.runId}`}
                          className="flex flex-wrap items-center gap-2 text-muted"
                        >
                          <Badge>{shortId(load.sessionId)}</Badge>
                          <span>{load.loadedAt}</span>
                          <span className="font-mono text-xs text-faint">
                            {t('loads.runId')} {shortId(load.runId)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Section>
              </>
            )
          ) : null}
        </Modal>
      ) : null}
    </PageScaffold>
  );
}
