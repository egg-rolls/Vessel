import { Button, TableToolbar } from '@vessel-agent/plugin-ui';
import { useState } from 'react';
import { describeError, type MarketplaceApi } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { InstalledTable } from '../components/InstalledTable';
import { RegistryBanners } from '../components/RegistryBanners';
import { RegistryErrorNote } from '../components/RegistrySetup';
import {
  Banner,
  EmptyState,
  ErrorState,
  fmtStaleTime,
  LoadingState,
  RefreshingHint,
  StaleNotice,
} from '../components/States';
import { SCOPE_MESSAGE_KEY, type Translator } from '../i18n';
import type { CatalogRow, RegistryMeta, StartJobResult } from '../types';

export function UpdatesView({
  api,
  t,
  busy,
  onJob,
  catalogAvailable,
  rows,
  updatesLoading,
  updatesRefreshing,
  updatesAvailable,
  updatesUpdatedAt,
  updatesError,
  registry,
  registryError,
  onRefresh,
  onChanged,
}: {
  api: MarketplaceApi;
  t: Translator;
  busy: boolean;
  onJob: (label: string, start: () => Promise<StartJobResult>) => Promise<void>;
  catalogAvailable: boolean;
  rows: readonly CatalogRow[];
  /** 仅首次（无 data）loading（SWR 条款 1）。 */
  updatesLoading: boolean;
  /** 有 data 的后台刷新中（细微指示，绝不整页 loading）。 */
  updatesRefreshing: boolean;
  /** 是否已有 updates 数据（失败保留旧数据时 true）。 */
  updatesAvailable: boolean;
  /** 最近成功时间（stale 提示用）。 */
  updatesUpdatedAt: number | undefined;
  updatesError: string | null;
  registry?: RegistryMeta;
  registryError?: string;
  onRefresh: () => void;
  onChanged: () => void;
}) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<CatalogRow | null>(null);
  const [pendingToggle, setPendingToggle] = useState<CatalogRow | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const removeItem = async (item: CatalogRow) => {
    setActionError(null);
    try {
      await api.remove(item.id);
      onChanged();
    } catch (caught) {
      setActionError(describeError(caught, t));
    }
  };

  const applyToggle = async (item: CatalogRow) => {
    setActionError(null);
    setTogglingId(item.id);
    try {
      await api.setEnabled(item.id, !item.enabled);
      onChanged();
    } catch (caught) {
      setActionError(describeError(caught, t));
    } finally {
      setTogglingId(null);
    }
  };

  // Disabling the marketplace itself unloads this page; confirm first.
  const toggleItem = (item: CatalogRow) => {
    if (item.id === 'marketplace' && item.enabled) {
      setPendingToggle(item);
      return;
    }
    void applyToggle(item);
  };

  const items = rows.filter((item) => item.update_available === true);

  return (
    <div className="flex flex-col gap-3">
      <TableToolbar label={t('updates.toolbar')} className="justify-end">
        {updatesRefreshing ? <RefreshingHint label={t('state.updating')} /> : null}
        <Button onClick={onRefresh} disabled={updatesLoading}>
          {t('button.check')}
        </Button>
      </TableToolbar>

      <RegistryBanners registry={registry} t={t} />
      {registryError !== undefined ? <RegistryErrorNote message={registryError} t={t} /> : null}
      {actionError !== null ? <Banner tone="danger">{actionError}</Banner> : null}

      {!catalogAvailable ? (
        <EmptyState title={t('catalog.unavailable')} detail={t('catalog.unavailableDetail')} />
      ) : updatesLoading ? (
        <LoadingState label={t('state.checking')} />
      ) : updatesError !== null && !updatesAvailable ? (
        <ErrorState message={updatesError} retryLabel={t('button.retry')} onRetry={onRefresh} />
      ) : (
        <>
          {/* 刷新失败但旧数据仍在：细微 stale 提示 + 重试，绝不清空（SWR 条款 2）。 */}
          {updatesError !== null && updatesAvailable ? (
            <StaleNotice
              message={t('state.stale', { time: fmtStaleTime(updatesUpdatedAt) })}
              onRetry={onRefresh}
              retryLabel={t('button.retry')}
            />
          ) : null}
          {items.length === 0 ? (
            <EmptyState
              title={registryError !== undefined ? t('updates.error') : t('updates.none')}
              detail={
                registryError !== undefined ? t('updates.errorDetail') : t('updates.noneDetail')
              }
            />
          ) : (
            <>
              <Banner tone="warn">
                {t(items.length === 1 ? 'updates.available.one' : 'updates.available.other', {
                  count: items.length,
                })}
              </Banner>
              <InstalledTable
                items={items}
                t={t}
                busy={busy}
                pendingId={togglingId}
                onToggle={toggleItem}
                onUpdate={(item) =>
                  void onJob(`${t('button.update')} ${item.name || item.id}`, () =>
                    api.update(item.id),
                  )
                }
                onRemove={(item) => setPendingRemove(item)}
              />
            </>
          )}
        </>
      )}

      <ConfirmDialog
        open={pendingToggle !== null}
        title={t('dialog.disableMarketplace.title')}
        confirmLabel={t('dialog.disableMarketplace.confirm')}
        confirmText={t('dialog.disableMarketplace.check')}
        cancelLabel={t('button.cancel')}
        danger
        onCancel={() => setPendingToggle(null)}
        onConfirm={() => {
          if (pendingToggle === null) return;
          const item = pendingToggle;
          setPendingToggle(null);
          void applyToggle(item);
        }}
      >
        <p className="text-md text-ink wrap-anywhere">{t('dialog.disableMarketplace.body')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={pendingRemove !== null}
        title={t('dialog.remove.title')}
        confirmLabel={t('dialog.remove.confirm')}
        confirmText={
          pendingRemove !== null
            ? t('dialog.remove.check', { name: pendingRemove.name || pendingRemove.id })
            : ''
        }
        cancelLabel={t('button.cancel')}
        danger
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => {
          if (pendingRemove === null) return;
          const item = pendingRemove;
          setPendingRemove(null);
          void removeItem(item);
        }}
      >
        {pendingRemove !== null ? (
          <p className="text-md text-ink wrap-anywhere">
            {t('remove.body', {
              name: pendingRemove.name || pendingRemove.id,
              version: pendingRemove.version,
              path: pendingRemove.path,
              scope: t(SCOPE_MESSAGE_KEY[pendingRemove.scope]),
            })}
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
