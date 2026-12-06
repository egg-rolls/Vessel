import {
  Badge,
  Button,
  CARD_SURFACE_CLASS,
  DataTable,
  type DataTableColumn,
  Field,
  PageScaffold,
  Section,
  Select,
  useStaleWhileRevalidate,
} from '@vessel-agent/plugin-ui';
import { useEffect, useRef, useState } from 'react';
import type { GuidedIntent } from './GuidedSetup';
import { ModelForm } from './ModelForm';
import {
  ConfirmDelete,
  EmptyState,
  ErrorState,
  fmtStaleTime,
  LoadingState,
  type Notice,
  NoticeLine,
  RefreshingHint,
  StaleNotice,
  toError,
  type ViewProps,
} from './shared';
import type { ListResult, ModelEntryDto, ModelSetEntry, TestResult } from './types';

/**
 * 模型面（两面重构 §9.1，替换 VendorsView）：扁平条目列表 + 默认模型 + 迁移报告。
 * 行操作 = 编辑 / 测试 / 删除；条目键（id）= 唯一 vessel 侧名称（alias 已合并入
 * 条目键，q-model-alias-key-merge）。legacy provider.* 合成条目只读显示。
 * test 发真实请求（用户触发，成本提示先给）。
 */
/** 后台轮询间隔（SWR 规范 §4：usage 同款 15s 基线）。 */
const MODELS_POLL_MS = 15_000;

export function ModelsView({ client, refreshKey, t }: ViewProps) {
  // SWR（docs/architecture/data-refresh-swr.md）：扁平列表无过滤身份；
  // refreshKey + 15s 轮询 + 写后 reload = revalidate（保留旧数据，条款 2）。
  const swr = useStaleWhileRevalidate<ListResult>({
    load: () => client.call<ListResult>('list'),
    intervalMs: MODELS_POLL_MS,
    refreshKey,
  });
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<
    | { mode: 'add' }
    | { mode: 'edit'; entry: ModelEntryDto }
    | { mode: 'guided'; intent: GuidedIntent }
    | null
  >(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [defaultRef, setDefaultRef] = useState('');
  const [testing, setTesting] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ id: string; result: TestResult } | null>(null);

  // 服务端默认模型只在真正变化时同步下拉框：revalidate 不覆盖用户未保存的选择
  // （旧实现每次 load 重置 defaultRef，轮询化后会打断编辑，故改差量同步）。
  const prevServerDefault = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (swr.data === undefined) return;
    const next = swr.data.default ?? '';
    if (prevServerDefault.current !== next) {
      prevServerDefault.current = next;
      setDefaultRef(next);
    }
  }, [swr.data]);

  async function runWrite(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true);
    setNotice(null);
    try {
      await action();
      // 写后 revalidate（保留旧展示，就绪原子替换；SWR 条款 2）。
      swr.reload();
      setNotice({ kind: 'saved' });
      return true;
    } catch (error) {
      setNotice({ kind: 'error', text: toError(error).message });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveModel(id: string, entry: ModelSetEntry): Promise<void> {
    const ok = await runWrite(() => client.call('model_set', { id, entry }));
    if (ok) setForm(null);
  }

  async function removeModel(id: string): Promise<void> {
    const ok = await runWrite(() => client.call('model_remove', { id }));
    if (ok) setConfirmDelete(null);
  }

  async function saveDefault(): Promise<void> {
    if (defaultRef === '') return;
    await runWrite(() => client.call('default_set', { ref: defaultRef }));
  }

  async function testEntry(id: string): Promise<void> {
    setTesting(id);
    setTestResult(null);
    setNotice(null);
    try {
      const result = await client.call<TestResult>('test', { entry: id });
      setTestResult({ id, result });
    } catch (error) {
      setNotice({ kind: 'error', text: toError(error).message });
    } finally {
      setTesting(null);
    }
  }

  const data = swr.data;
  if (data === undefined) {
    // 无 data：仅首次 loading 或错误态（SWR 条款 1；整页 loading 只允许出现在这里）。
    return (
      <PageScaffold title={t('models.title')} subtitle={t('models.subtitle')}>
        {swr.isLoading ? <LoadingState label={t('common.loading')} /> : null}
        {swr.error !== undefined ? (
          <ErrorState
            error={swr.error}
            onRetry={swr.reload}
            title={t('common.loadError')}
            retryLabel={t('common.retry')}
          />
        ) : null}
      </PageScaffold>
    );
  }

  const { entries, credentials, effective, migration } = data;
  // default 下拉 options = ids only（alias 已合并入条目键，无第二 vessel 侧 ref）。
  const refOptions = entries.filter((entry) => !entry.legacy).map((entry) => entry.id);

  // Onboarding B2 引导态判定（onboarding-spec §4）：无注册模型且无 legacy 配置 ⇒ 未配置。
  // 已配置用户（含 legacy）零变化：引导面板不出现，现态逐字保留。
  const needsGuide = !data.legacyPresent && entries.every((entry) => entry.legacy);
  if (needsGuide && form === null) {
    const guideEntries: { intent: GuidedIntent; title: string; description: string }[] = [
      {
        intent: 'have-key',
        title: t('guide.haveKey.title'),
        description: t('guide.haveKey.description'),
      },
      {
        intent: 'apply',
        title: t('guide.apply.title'),
        description: t('guide.apply.description'),
      },
      {
        intent: 'local',
        title: t('guide.local.title'),
        description: t('guide.local.description'),
      },
    ];
    return (
      <PageScaffold title={t('models.title')} subtitle={t('models.subtitle')}>
        <NoticeLine notice={notice} t={t} />
        {swr.error !== undefined ? (
          <StaleNotice
            message={t('common.stale', { time: fmtStaleTime(swr.updatedAt) })}
            onRetry={swr.reload}
            retryLabel={t('common.retry')}
          />
        ) : null}
        <Section title={t('guide.title')} description={t('guide.description')}>
          <div className="grid gap-3 compact:grid-cols-3">
            {guideEntries.map((entry) => (
              <button
                key={entry.intent}
                type="button"
                className={CARD_SURFACE_CLASS}
                onClick={() => setForm({ mode: 'guided', intent: entry.intent })}
              >
                <span className="text-sm font-medium text-ink">{entry.title}</span>
                <span className="text-xs text-muted">{entry.description}</span>
              </button>
            ))}
          </div>
          <div className="mt-3">
            <Button size="small" variant="link" onClick={() => setForm({ mode: 'add' })}>
              {t('guide.advanced')}
            </Button>
          </div>
        </Section>
      </PageScaffold>
    );
  }

  const columns: readonly DataTableColumn<ModelEntryDto>[] = [
    {
      key: 'id',
      header: t('models.th.id'),
      cell: (row) => (
        <span className="inline-flex flex-wrap items-center gap-1">
          <span className="font-mono text-xs">{row.id}</span>
          {row.inUse ? <Badge tone="accent">{t('models.inUse')}</Badge> : null}
          {row.legacy ? <Badge tone="neutral">legacy</Badge> : null}
        </span>
      ),
    },
    {
      key: 'name',
      header: t('models.th.name'),
      cell: (row) => <span className="font-mono text-xs wrap-anywhere">{row.name}</span>,
    },
    {
      key: 'provider',
      header: t('models.th.provider'),
      cell: (row) => (
        <span className="text-xs">
          {row.provider}
          <span className="text-faint"> · {row.mode}</span>
        </span>
      ),
    },
    {
      key: 'credential',
      header: t('models.th.credential'),
      cell: (row) => <span className="font-mono text-xs">{row.credential ?? '—'}</span>,
    },
    {
      key: 'pricing',
      header: t('models.th.pricing'),
      hide: 'compact',
      cell: (row) =>
        row.pricing !== undefined ? (
          <span className="font-mono text-xs">
            {row.pricing.inputPerMillion} / {row.pricing.outputPerMillion}
          </span>
        ) : (
          <span className="text-xs text-faint">—</span>
        ),
    },
    {
      key: 'actions',
      header: t('common.actions'),
      cell: (row) =>
        confirmDelete === row.id ? (
          <ConfirmDelete
            question={t('models.deleteConfirm', { id: row.id })}
            busy={busy}
            t={t}
            onConfirm={() => void removeModel(row.id)}
            onCancel={() => setConfirmDelete(null)}
          />
        ) : (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <Button
              size="small"
              disabled={busy || row.legacy}
              title={row.legacy ? t('models.legacyHint') : undefined}
              onClick={() => setForm({ mode: 'edit', entry: row })}
            >
              {t('common.edit')}
            </Button>
            <Button
              size="small"
              disabled={busy || testing !== null}
              onClick={() => void testEntry(row.id)}
            >
              {testing === row.id ? t('models.testRunning') : t('models.test')}
            </Button>
            <Button
              size="small"
              variant="dangerGhost"
              disabled={busy || row.legacy}
              onClick={() => setConfirmDelete(row.id)}
            >
              {t('common.delete')}
            </Button>
          </span>
        ),
    },
  ];

  return (
    <PageScaffold title={t('models.title')} subtitle={t('models.subtitle')}>
      <NoticeLine notice={notice} t={t} />
      {/* 刷新失败但旧数据仍在：细微 stale 提示 + 重试，绝不撤数据（SWR 条款 2）。 */}
      {swr.error !== undefined ? (
        <StaleNotice
          message={t('common.stale', { time: fmtStaleTime(swr.updatedAt) })}
          onRetry={swr.reload}
          retryLabel={t('common.retry')}
        />
      ) : null}

      {form !== null ? (
        <ModelForm
          initial={form.mode === 'edit' ? form.entry : undefined}
          credentials={credentials}
          busy={busy}
          t={t}
          onSave={(id, entry) => void saveModel(id, entry)}
          onCancel={() => setForm(null)}
          guided={form.mode === 'guided' ? form.intent : undefined}
          client={client}
          presets={data.presets}
          onFinished={() => setForm(null)}
          onChanged={swr.reload}
        />
      ) : null}

      {testResult !== null ? (
        <Section title={t('models.testResult')}>
          <p className="text-sm">
            <span className="font-mono text-xs">{testResult.id}</span>{' '}
            {testResult.result.ok ? (
              <Badge tone="success">{t('models.testOk')}</Badge>
            ) : (
              <Badge tone="danger">{t('models.testFailed')}</Badge>
            )}{' '}
            <span className="text-xs text-muted">
              {t('models.latency', { ms: testResult.result.latencyMs })}
            </span>
          </p>
          {testResult.result.error !== undefined ? (
            <p className="text-sm text-danger wrap-anywhere">
              {testResult.result.error.code}: {testResult.result.error.message}
            </p>
          ) : null}
          {testResult.result.models !== undefined ? (
            <p className="text-xs text-muted">
              {t('models.testModels', { n: testResult.result.models.length })}
            </p>
          ) : null}
        </Section>
      ) : null}

      <Section title={t('default.title')} description={t('default.description')}>
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t('default.ref')}>
            <Select
              value={defaultRef}
              onChange={(event) => setDefaultRef(event.target.value)}
              disabled={busy}
            >
              <option value="">{t('default.choose')}</option>
              {refOptions.map((ref) => (
                <option key={ref} value={ref}>
                  {ref}
                </option>
              ))}
            </Select>
          </Field>
          <Button
            variant="primary"
            disabled={busy || defaultRef === ''}
            onClick={() => void saveDefault()}
          >
            {t('default.save')}
          </Button>
          <span className="text-sm text-muted">
            {t('default.current')}:{' '}
            {effective !== undefined ? (
              <span className="font-mono text-xs">
                {effective.entryId} ({effective.wireModel})
              </span>
            ) : (
              t('default.none')
            )}
          </span>
        </div>
      </Section>

      {migration !== undefined ? (
        <Section title={t('models.migration.title')}>
          <ul className="flex flex-col gap-1 text-sm text-muted">
            <li>{t('models.migration.split', { n: migration.credentialsSplit.length })}</li>
            {migration.needsReRecord.length > 0 ? (
              <li className="text-danger">
                {t('models.migration.reRecord', { ids: migration.needsReRecord.join(', ') })}
              </li>
            ) : null}
            {migration.droppedAliases.length > 0 ? (
              <li>
                {t('models.migration.droppedAliases', {
                  ids: migration.droppedAliases.map((a) => a.alias).join(', '),
                })}
              </li>
            ) : null}
            {migration.unmatchedPricing.length > 0 ? (
              <li>
                {t('models.migration.unmatchedPricing', {
                  ids: migration.unmatchedPricing.join(', '),
                })}
              </li>
            ) : null}
            <li>{t('models.migration.pins', { n: migration.pinsRewritten.length })}</li>
            {migration.pinsFailed.length > 0 ? (
              <li className="text-danger">
                {t('models.migration.pinsFailed', { ids: migration.pinsFailed.join(', ') })}
              </li>
            ) : null}
          </ul>
        </Section>
      ) : null}

      <Section
        title={t('models.section')}
        actions={
          <span className="inline-flex items-center gap-1.5">
            {swr.isRefreshing ? <RefreshingHint label={t('common.updating')} /> : null}
            <Button size="small" disabled={busy} onClick={swr.reload}>
              {t('common.refresh')}
            </Button>
            <Button
              size="small"
              variant="primary"
              disabled={busy}
              onClick={() => setForm({ mode: 'add' })}
            >
              {t('models.add')}
            </Button>
          </span>
        }
      >
        <p className="mb-2 text-xs text-faint">{t('models.testHint')}</p>
        {entries.length === 0 ? (
          <EmptyState title={t('models.empty.title')} description={t('models.empty.description')} />
        ) : (
          <div className="overflow-hidden rounded-md">
            <DataTable columns={columns} rows={entries} rowKey={(row) => row.id} />
          </div>
        )}
      </Section>
    </PageScaffold>
  );
}
