import {
  applyHostContext,
  type HostContext,
  PageScaffold,
  readHostContext,
  SegmentedTabs,
  type TabOption,
  useStaleWhileRevalidate,
  watchHostCatalog,
  watchHostContext,
} from '@vessel-agent/plugin-ui';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeError, MarketplaceApi, MarketplaceUiError } from './api';
import { mergeCatalogRows } from './catalog';
import { type JobState, JobStatus } from './components/JobStatus';
import { translator } from './i18n';
import type { CatalogItem, CatalogRow, StartJobResult, UpdatesResult } from './types';
import { InstalledView } from './views/InstalledView';
import { MarketplaceView } from './views/MarketplaceView';
import { UpdatesView } from './views/UpdatesView';

type Tab = 'browse' | 'installed' | 'updates';

const REFRESH_DEBOUNCE_MS = 250;

export function App() {
  const [host, setHost] = useState<HostContext>(() => readHostContext());
  const [tab, setTab] = useState<Tab>('browse');
  const [refreshToken, setRefreshToken] = useState(0);
  const [jobState, setJobState] = useState<JobState | null>(null);
  const [busy, setBusy] = useState(false);
  // CONTRACT-0.47 §2: the gateway pushes the catalog; `null` means it never
  // arrived (old gateway) and the plugin-owned views show an empty state.
  const [catalog, setCatalog] = useState<readonly CatalogItem[] | null>(null);

  const api = useMemo(() => new MarketplaceApi(), []);
  const t = useMemo(() => translator(host.lang), [host.lang]);

  useEffect(() => {
    applyHostContext(host);
  }, [host]);
  useEffect(() => watchHostContext(setHost), []);
  useEffect(() => watchHostCatalog<CatalogItem>((items) => setCatalog(items)), []);
  useEffect(() => {
    document.title = t('app.title');
  }, [t]);
  useEffect(() => () => api.dispose(), [api]);

  // Host -> plugin refresh: debounce bursts of `plugin.changed` into one reload.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = api.onRefresh(() => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => setRefreshToken((value) => value + 1), REFRESH_DEBOUNCE_MS);
    });
    return () => {
      off();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api]);

  const bumpRefresh = useCallback(() => setRefreshToken((value) => value + 1), []);

  // Registry lookup for the catalog ids. The child never scans disk; the
  // installed version lives in the catalog row.
  // SWR（docs/architecture/data-refresh-swr.md）：catalog ids 签名 = 查询身份
  // （catalog 推送变化 = 新查询，条款 3）；refreshToken = revalidate（条款 2，
  // 失败保留旧 updates + StaleNotice，消旧 setUpdates(null) 清空）。
  // catalog === null（旧 gateway 从未推送）→ enabled=false，降级语义保留。
  const updatesIds = useMemo(
    () =>
      catalog === null
        ? null
        : // Built-ins ship with the host and are never updated by the marketplace.
          catalog
            .filter((item) => item.scope !== 'builtin' && item.kind !== 'builtin')
            .map((item) => item.id),
    [catalog],
  );
  const updatesSwr = useStaleWhileRevalidate<UpdatesResult>({
    load: async () => {
      const ids = updatesIds ?? [];
      return ids.length === 0 ? { items: [] } : await api.updates(ids);
    },
    queryKey: [updatesIds === null ? null : JSON.stringify(updatesIds)],
    enabled: catalog !== null,
    refreshKey: refreshToken,
  });
  const updates = updatesSwr.data ?? null;
  const updatesError =
    updatesSwr.error !== undefined ? describeError(updatesSwr.error, t) : null;

  const rows = useMemo<CatalogRow[]>(
    () => (catalog === null ? [] : mergeCatalogRows(catalog, updates)),
    [catalog, updates],
  );

  const runJob = useCallback(
    async (label: string, start: () => Promise<StartJobResult>) => {
      setBusy(true);
      setJobState({ label, status: 'running' });
      try {
        const started = await start();
        if (started.job_id === undefined || started.job_id === '') {
          throw new MarketplaceUiError('missing_job_id', 'missing job id');
        }
        await api.waitForJob(started.job_id, (job) => {
          setJobState({ label, status: 'running', job });
        });
        setJobState({ label, status: 'done' });
        setRefreshToken((value) => value + 1);
      } catch (error) {
        setJobState({ label, status: 'failed', error: describeError(error, t) });
      } finally {
        setBusy(false);
      }
    },
    [api, t],
  );

  const tabs: TabOption<Tab>[] = [
    { id: 'browse', label: t('tab.marketplace') },
    { id: 'installed', label: t('tab.installed') },
    { id: 'updates', label: t('tab.updates') },
  ];

  const heading =
    tab === 'browse'
      ? { title: t('browse.title'), subtitle: t('browse.subtitle') }
      : tab === 'installed'
        ? { title: t('installed.title'), subtitle: t('installed.subtitle') }
        : { title: t('updates.title'), subtitle: t('updates.subtitle') };

  return (
    <PageScaffold title={heading.title} subtitle={heading.subtitle}>
      <SegmentedTabs
        label={t('tabs.label')}
        tabs={tabs}
        value={tab}
        onChange={setTab}
        panelId="marketplace-panel"
        className="mt-0"
      />

      <JobStatus state={jobState} t={t} />

      <main id="marketplace-panel" role="tabpanel" aria-labelledby={`marketplace-panel-tab-${tab}`}>
        {tab === 'browse' ? (
          <MarketplaceView
            api={api}
            t={t}
            refreshToken={refreshToken}
            busy={busy}
            onJob={runJob}
            catalog={catalog}
          />
        ) : null}
        {tab === 'installed' ? (
          <InstalledView
            api={api}
            t={t}
            busy={busy}
            onJob={runJob}
            catalogAvailable={catalog !== null}
            rows={rows}
            registry={updates?.registry}
            registryError={updates?.registry_error}
            onRefresh={bumpRefresh}
            onChanged={bumpRefresh}
          />
        ) : null}
        {tab === 'updates' ? (
          <UpdatesView
            api={api}
            t={t}
            busy={busy}
            onJob={runJob}
            catalogAvailable={catalog !== null}
            rows={rows}
            updatesLoading={updatesSwr.isLoading}
            updatesRefreshing={updatesSwr.isRefreshing}
            updatesAvailable={updatesSwr.data !== undefined}
            updatesUpdatedAt={updatesSwr.updatedAt}
            updatesError={updatesError}
            registry={updates?.registry}
            registryError={updates?.registry_error}
            onRefresh={bumpRefresh}
            onChanged={bumpRefresh}
          />
        ) : null}
      </main>
    </PageScaffold>
  );
}
