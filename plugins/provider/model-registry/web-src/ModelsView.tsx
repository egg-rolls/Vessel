import {
  Badge,
  Button,
  CARD_SURFACE_CLASS,
  DataTable,
  type DataTableColumn,
  Field,
  type KeyValueItem,
  KeyValueList,
  PageScaffold,
  Section,
  Select,
  useStaleWhileRevalidate,
} from '@vessel-agent/plugin-ui';
import { useEffect, useRef, useState } from 'react';
import type { GuidedIntent } from './GuidedSetup';
import type { Translator } from './i18n';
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
import type {
  ListResult,
  ModelEntryDto,
  ModelSetEntry,
  ModelsListResult,
  TestResult,
} from './types';

/**
 * 模型面（两面重构 §9.1，替换 VendorsView）：扁平条目列表 + 默认模型 + 迁移报告。
 * 行操作 = 编辑 / 测试 / 删除 / 详情；条目键（id）= 唯一 vessel 侧名称（alias 已合并入
 * 条目键，q-model-alias-key-merge）。legacy provider.* 合成条目只读显示。
 * test 发真实请求（用户触发，成本提示先给）。
 * 详情（q-model-registry-list-info phase 1）= 只读条目投影（live 派生，不存快照）
 * ＋用户触发的 models_list（只读 GET /models，绝不发 chat、绝不自动调用）；
 * 与测试结果互斥、同槽位；不含「导入为条目」（零写控件）。
 */
/** 后台轮询间隔（SWR 规范 §4：usage 同款 15s 基线）。 */
const MODELS_POLL_MS = 15_000;

/** 已知 info 键（与 ModelForm knownInfoKeys 同集）；未知键折叠原样 JSON。 */
const KNOWN_INFO_KEYS = new Set([
  'displayName',
  'description',
  'contextWindow',
  'maxOutputTokens',
  'capabilities',
]);
/** 已知 capabilities 键；未知键折叠原样 JSON。 */
const KNOWN_CAPABILITY_KEYS = new Set(['vision', 'thinking', 'tools']);
/** 能力行标签（复用 form 既有文案，零新增键）。 */
const CAPABILITY_LABEL_KEYS = {
  vision: 'models.form.capVision',
  thinking: 'models.form.capThinking',
  tools: 'models.form.capTools',
} as const;

/** models_list 结果态（loading / DTO 结果 / RPC reject 错误行；id 防跨条目串味）。 */
type ModelsListFetch =
  | { id: string; status: 'loading' }
  | { id: string; status: 'result'; result: ModelsListResult }
  | { id: string; status: 'error'; message: string };

/** 折叠原样 JSON（未知 info 键 / 未知 capabilities 键 / param.extra 共用；既有 details 形态）。 */
function JsonDetails({ label, value }: { label: string; value: unknown }) {
  return (
    <details className="mt-1">
      <summary className="cursor-pointer text-xs text-muted">{label}</summary>
      <p className="mt-1 font-mono text-xs text-muted whitespace-pre-wrap wrap-anywhere">
        {JSON.stringify(value, null, 2)}
      </p>
    </details>
  );
}

/**
 * 只读模型详情（phase 1：无「导入为条目」，零写控件）。数据源 = 当前 list 条目的
 * live 派生（不存快照）；缺省/未设置字段不画行（不写 0／—／占位符）。
 * 「从该凭证拉取模型列表」用户点击才发（models_list，只读 GET /models，绝不发 chat）。
 */
function ModelDetail({
  entry,
  fetchState,
  unsupported,
  copiedId,
  onFetch,
  onClose,
  onCopy,
  t,
}: {
  entry: ModelEntryDto;
  fetchState: ModelsListFetch | null;
  unsupported: boolean;
  copiedId: string | null;
  onFetch: () => void;
  onClose: () => void;
  onCopy: (text: string) => void;
  t: Translator;
}) {
  const info = entry.info;
  const identity: KeyValueItem[] = [
    {
      key: 'id',
      label: t('models.th.id'),
      // F4：legacy 标记附在条目键值旁（Badge 文字「旧版」），不再单独画行。
      value: (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-xs">{entry.id}</span>
          {entry.legacy ? <Badge tone="neutral">{t('models.detail.legacyMark')}</Badge> : null}
        </span>
      ),
    },
    {
      key: 'name',
      label: t('models.detail.wireModel'),
      value: <span className="font-mono text-xs">{entry.name}</span>,
    },
    {
      key: 'provider',
      label: t('models.detail.providerMode'),
      value: (
        <span className="text-xs">
          {entry.provider}
          <span className="text-muted"> · {entry.mode}</span>
        </span>
      ),
    },
  ];
  if (entry.credential !== undefined) {
    identity.push({
      key: 'credential',
      label: t('models.th.credential'),
      value: <span className="font-mono text-xs">{entry.credential}</span>,
    });
  }
  if (entry.baseUrl !== undefined) {
    identity.push({
      key: 'baseUrl',
      label: t('models.detail.baseUrl'),
      value: <span className="font-mono text-xs">{entry.baseUrl}</span>,
    });
  }
  if (entry.inUse) {
    identity.push({
      key: 'inUse',
      label: t('models.detail.inUse'),
      value: t('models.detail.inUseMark'),
    });
  }
  if (typeof info?.displayName === 'string' && info.displayName !== '') {
    identity.push({
      key: 'displayName',
      label: t('models.form.displayName'),
      value: info.displayName,
    });
  }

  // 规格：contextWindow 是注册表声明值（标「注册表值」），不与运行时 context.maxTokens 混同。
  const specs: KeyValueItem[] = [];
  if (typeof info?.contextWindow === 'number') {
    specs.push({
      key: 'contextWindow',
      label: t('models.detail.contextWindow'),
      value: (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-xs">{info.contextWindow}</span>
          <Badge tone="info">{t('models.detail.registryValue')}</Badge>
        </span>
      ),
    });
  }
  if (typeof info?.maxOutputTokens === 'number') {
    specs.push({
      key: 'maxOutputTokens',
      label: t('models.detail.maxOutputTokens'),
      value: <span className="font-mono text-xs">{info.maxOutputTokens}</span>,
    });
  }
  if (typeof info?.description === 'string' && info.description !== '') {
    specs.push({
      key: 'description',
      label: t('models.form.description'),
      value: info.description,
    });
  }

  // 能力：vision/thinking/tools 各一「开/关」文字徽标（非仅色）；未知键折叠原样 JSON。
  const capabilities: KeyValueItem[] = [];
  let unknownCapabilities: Record<string, unknown> | undefined;
  if (info?.capabilities !== undefined) {
    const capRecord = info.capabilities as Record<string, unknown>;
    for (const key of ['vision', 'thinking', 'tools'] as const) {
      const on = capRecord[key] === true;
      capabilities.push({
        key,
        label: t(CAPABILITY_LABEL_KEYS[key]),
        value: (
          <Badge tone={on ? 'success' : 'neutral'}>
            {t(on ? 'models.detail.on' : 'models.detail.off')}
          </Badge>
        ),
      });
    }
    const unknown: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(capRecord)) {
      if (!KNOWN_CAPABILITY_KEYS.has(key)) unknown[key] = value;
    }
    if (Object.keys(unknown).length > 0) unknownCapabilities = unknown;
  }

  // 价格：四元组沿既有列表列口径「每百万」；缺省不画行。
  const pricing: KeyValueItem[] = [];
  if (entry.pricing !== undefined) {
    const p = entry.pricing;
    pricing.push(
      {
        key: 'input',
        label: t('models.detail.inputPrice'),
        value: <span className="font-mono text-xs">{p.inputPerMillion}</span>,
      },
      {
        key: 'output',
        label: t('models.detail.outputPrice'),
        value: <span className="font-mono text-xs">{p.outputPerMillion}</span>,
      },
    );
    if (typeof p.cacheReadPerMillion === 'number') {
      pricing.push({
        key: 'cacheRead',
        label: t('models.detail.cacheReadPrice'),
        value: <span className="font-mono text-xs">{p.cacheReadPerMillion}</span>,
      });
    }
    if (typeof p.cacheWritePerMillion === 'number') {
      pricing.push({
        key: 'cacheWrite',
        label: t('models.detail.cacheWritePrice'),
        value: <span className="font-mono text-xs">{p.cacheWritePerMillion}</span>,
      });
    }
  }

  // 参数：temperature/maxTokens/topP/promptCache（开/关文字）＋extra 折叠原样 JSON。
  const parameters: KeyValueItem[] = [];
  const param = entry.param;
  if (param !== undefined) {
    if (typeof param.temperature === 'number') {
      parameters.push({
        key: 'temperature',
        label: 'temperature',
        value: <span className="font-mono text-xs">{param.temperature}</span>,
      });
    }
    if (typeof param.maxTokens === 'number') {
      parameters.push({
        key: 'maxTokens',
        label: 'maxTokens',
        value: <span className="font-mono text-xs">{param.maxTokens}</span>,
      });
    }
    if (typeof param.topP === 'number') {
      parameters.push({
        key: 'topP',
        label: 'topP',
        value: <span className="font-mono text-xs">{param.topP}</span>,
      });
    }
    if (param.promptCache !== undefined) {
      parameters.push({
        key: 'promptCache',
        label: 'promptCache',
        value: t(param.promptCache ? 'models.detail.on' : 'models.detail.off'),
      });
    }
  }

  // 未知 info 键（EntryInfoDto 容忍未知键）→ 折叠原样 JSON。
  let unknownInfo: Record<string, unknown> | undefined;
  if (info !== undefined) {
    const unknown: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(info)) {
      if (!KNOWN_INFO_KEYS.has(key)) unknown[key] = value;
    }
    if (Object.keys(unknown).length > 0) unknownInfo = unknown;
  }

  const fetchResult = fetchState?.status === 'result' ? fetchState.result : undefined;
  const listColumns: readonly DataTableColumn<string>[] = [
    {
      key: 'id',
      header: t('models.detail.modelId'),
      cell: (row) => <span className="font-mono text-xs wrap-anywhere">{row}</span>,
    },
    {
      key: 'actions',
      header: t('common.actions'),
      cell: (row) => (
        <Button size="small" onClick={() => onCopy(row)}>
          {copiedId === row ? t('models.detail.copied') : t('models.detail.copy')}
        </Button>
      ),
    },
  ];

  return (
    <Section
      title={t('models.detail.title')}
      actions={
        <Button size="small" onClick={onClose}>
          {t('models.detail.close')}
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        <div>
          <h3 className="text-sm font-semibold text-ink">{t('models.detail.group.identity')}</h3>
          <KeyValueList items={identity} />
        </div>
        {specs.length > 0 ? (
          <div>
            <h3 className="text-sm font-semibold text-ink">{t('models.detail.group.specs')}</h3>
            <KeyValueList items={specs} />
          </div>
        ) : null}
        {capabilities.length > 0 || unknownCapabilities !== undefined ? (
          <div>
            <h3 className="text-sm font-semibold text-ink">
              {t('models.detail.group.capabilities')}
            </h3>
            {capabilities.length > 0 ? <KeyValueList items={capabilities} /> : null}
            {unknownCapabilities !== undefined ? (
              <JsonDetails
                label={t('models.detail.unknownCapabilities')}
                value={unknownCapabilities}
              />
            ) : null}
          </div>
        ) : null}
        {pricing.length > 0 ? (
          <div>
            <h3 className="text-sm font-semibold text-ink">
              {t('models.detail.group.pricing')}{' '}
              <span className="text-xs font-normal text-muted">{t('models.detail.priceUnit')}</span>
            </h3>
            <KeyValueList items={pricing} />
          </div>
        ) : null}
        {parameters.length > 0 || param?.extra !== undefined ? (
          <div>
            <h3 className="text-sm font-semibold text-ink">
              {t('models.detail.group.parameters')}
            </h3>
            {parameters.length > 0 ? <KeyValueList items={parameters} /> : null}
            {param?.extra !== undefined ? (
              <JsonDetails label={t('models.detail.extraParams')} value={param.extra} />
            ) : null}
          </div>
        ) : null}
        {unknownInfo !== undefined ? (
          <JsonDetails label={t('models.detail.unknownInfo')} value={unknownInfo} />
        ) : null}

        <div className="flex flex-col gap-1.5 border-t border-line pt-3">
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <Button
              size="small"
              disabled={unsupported || fetchState?.status === 'loading'}
              title={unsupported ? t('models.detail.unsupported') : undefined}
              onClick={onFetch}
            >
              {fetchState?.status === 'loading'
                ? t('models.detail.fetchRunning')
                : t('models.detail.fetchList')}
            </Button>
          </span>
          <p className="text-xs text-muted">{t('models.detail.fetchHint')}</p>
          {unsupported ? (
            <p className="text-xs text-warn">{t('models.detail.unsupported')}</p>
          ) : null}
          {fetchState?.status === 'error' ? (
            <p role="alert" className="font-mono text-xs text-danger wrap-anywhere">
              {fetchState.message}
            </p>
          ) : null}
          {fetchResult !== undefined ? (
            fetchResult.error?.code === 'empty_models' ? (
              <p className="text-xs text-muted">{t('models.detail.empty')}</p>
            ) : fetchResult.error !== undefined && !unsupported ? (
              // http_error / timeout / network_error 等：错误行（mono）＋按钮保持可点（可重试）。
              // unsupported_* 的 hint 已由上方会话记忆行呈现，不重复。
              <p role="alert" className="font-mono text-xs text-danger wrap-anywhere">
                {fetchResult.error.code}: {fetchResult.error.message}
              </p>
            ) : fetchResult.error === undefined ? (
              <div className="flex flex-col gap-1.5">
                <div className="overflow-hidden rounded-md">
                  <DataTable
                    columns={listColumns}
                    rows={fetchResult.models}
                    rowKey={(row) => row}
                  />
                </div>
                <p className="text-xs text-muted">
                  {t('models.detail.count', { n: fetchResult.models.length })} ·{' '}
                  {t('models.latency', { ms: fetchResult.latencyMs })}
                  {fetchResult.cached ? ` · ${t('models.detail.cached')}` : ''}
                </p>
              </div>
            ) : null
          ) : null}
        </div>
      </div>
    </Section>
  );
}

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
  // 详情（phase 1）：只存条目键，数据 live 派生自当前 list；拉取态与「不支持」会话记忆。
  const [detailId, setDetailId] = useState<string | null>(null);
  const [listFetch, setListFetch] = useState<ModelsListFetch | null>(null);
  const [listUnsupported, setListUnsupported] = useState<readonly string[]>([]);
  // F3 复制反馈：按钮级「已复制」约 1.5s（本地 state＋setTimeout 复位；不新增 notice 变体）。
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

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
    // 与详情互斥：点「测试」清详情（同槽位只渲染一个）。
    setDetailId(null);
    setListFetch(null);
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

  /** 详情开关（再点一次关闭）；点「详情」清测试结果；切换条目时重置拉取态。 */
  function toggleDetail(id: string): void {
    setDetailId((prev) => (prev === id ? null : id));
    setTestResult(null);
    setListFetch(null);
  }

  /** models_list：用户点击才发（绝不自动调用）；只读 GET /models，绝不发 chat。 */
  async function fetchModelsList(id: string): Promise<void> {
    setListFetch({ id, status: 'loading' });
    try {
      const result = await client.call<ModelsListResult>('models_list', { entry: id });
      setListFetch({ id, status: 'result', result });
      const code = result.error?.code;
      if (code === 'unsupported_for_protocol' || code === 'unsupported_protocol') {
        // 本次会话内记住不支持的条目，禁用按钮避免重复无效点击（不硬编码后端白名单）。
        setListUnsupported((prev) => (prev.includes(id) ? prev : [...prev, id]));
      }
    } catch (error) {
      // no_credential / unknown_entry / unknown_method 等走 RPC reject：错误行＋可重试。
      setListFetch({ id, status: 'error', message: toError(error).message });
    }
  }

  /** 极小本地复制助手（web-src 现无复制助手）：成功＝按钮级「已复制」1.5s；失败走既有错误行，绝不抛未捕获。 */
  async function copyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(text);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
    } catch (error) {
      setNotice({ kind: 'error', text: toError(error).message });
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
  // 详情数据源 = 当前 list 的 live 派生（不存快照）：保存/删除后自动反映；条目消失则收起。
  const detailEntry =
    detailId === null ? undefined : entries.find((entry) => entry.id === detailId);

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
            <Button size="small" onClick={() => toggleDetail(row.id)}>
              {t('models.detail')}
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

      {/* 测试结果 / 模型详情共用同槽位（互斥：点「测试」清详情、点「详情」清测试结果）。 */}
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
      ) : detailEntry !== undefined ? (
        <ModelDetail
          entry={detailEntry}
          fetchState={listFetch !== null && listFetch.id === detailEntry.id ? listFetch : null}
          unsupported={listUnsupported.includes(detailEntry.id)}
          copiedId={copiedId}
          onFetch={() => void fetchModelsList(detailEntry.id)}
          onClose={() => toggleDetail(detailEntry.id)}
          onCopy={(text) => void copyText(text)}
          t={t}
        />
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
