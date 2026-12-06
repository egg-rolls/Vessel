/**
 * Onboarding B2：C1 五步引导（ModelForm 引导模式的实现体）＋ C2 本地模型简化引导。
 *
 * 设计源：docs/dev/design/onboarding-spec.md §4/§6 ＋ q-f1-first-chat-key-design.md §2/§3。
 * 复用第一：全部既有 plugin-ui 原语（Section/Field/Input/Select/Button/Badge/
 * CARD_SURFACE_CLASS）＋既有 RPC（credential_set / test / model_set / default_set /
 * credentials_list），零新组件实体、零新 RPC、零新凭据机制。
 * 步骤指示器＝plugin-local ol/li + 字形组合（F1 §4 arch 会签口径，非 design-system 新组件）。
 *
 * B3b（本批）：消费 list presets（B3a additive）——选协议自动填 baseUrl＋
 * defaultModels 存在则预填模型名（缺失留空＋必填校验不变，不假设全 provider 有默认）；
 * 步2 取 key 前缀提示（仅已知前缀）；key 字段 Show/Hide＋放开密码管理器（SecretInput）。
 * 边界（候后续批）：「保存并测试」合并＋清单导入＋显式获取模型列表（B4）。
 * 明文纪律：key 只在 credential_set 写入瞬间存在，提交时即清空本地态；
 * 保存后仅显示元数据来源（hasValue / apiKeyEnv），值永不回显；零日志/遥测。
 * 禁破图：仓内无 provider 品牌 logo 资产 ⇒ monogram 从人类名单源派生，零 <img>。
 */
import {
  Badge,
  Button,
  CARD_SURFACE_CLASS,
  Field,
  Input,
  Section,
  Select,
} from '@vessel-agent/plugin-ui';
import { useState } from 'react';
import type { MessageKey, Translator } from './i18n';
import { type Notice, NoticeLine, type RpcCaller, SecretInput, toError } from './shared';
import type { CANONICAL_PROVIDERS, CredentialDto, TestResult, VendorPresetsDto } from './types';

export type GuidedIntent = 'have-key' | 'apply' | 'local';

type CanonicalProvider = (typeof CANONICAL_PROVIDERS)[number];

/** 人类名卡片元数据：名称/说明走 i18n；申请页外链为静态官方控制台（不内嵌 iframe）。
 * keyPrefix＝已知 key 前缀（B3b；证据＝仓内 redact-secrets／pii 规则＋研究报告 R2）；
 * 未知一律省略，不臆造。 */
interface ProviderMeta {
  id: CanonicalProvider;
  consoleUrl?: string;
  keyPrefix?: string;
}

const PROVIDER_META: readonly ProviderMeta[] = [
  { id: 'openai', consoleUrl: 'https://platform.openai.com/api-keys', keyPrefix: 'sk-…' },
  {
    id: 'anthropic',
    consoleUrl: 'https://console.anthropic.com/settings/keys',
    keyPrefix: 'sk-ant-…',
  },
  { id: 'gemini', consoleUrl: 'https://aistudio.google.com/apikey', keyPrefix: 'AIza…' },
  { id: 'openai-compatible' },
];

/** openai-compatible 无单一控制台：给常见服务官方控制台例（诚实指引，非预设）。 */
const COMPAT_CONSOLES: readonly { name: string; url: string; keyPrefix?: string }[] = [
  { name: 'DeepSeek', url: 'https://platform.deepseek.com/api_keys', keyPrefix: 'sk-…' },
  { name: 'Qwen (Bailian)', url: 'https://bailian.console.aliyun.com/', keyPrefix: 'sk-…' },
  { name: 'Moonshot', url: 'https://platform.moonshot.cn/console/api-keys', keyPrefix: 'sk-…' },
];

const CRED_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/;
const ENTRY_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

function providerNameKey(id: CanonicalProvider): MessageKey {
  return `guide.provider.${id}`;
}

function providerDescKey(id: CanonicalProvider): MessageKey {
  return `guide.provider.${id}.desc`;
}

/** monogram：人类名首字符派生（单源）；零 <img> ⇒ 构造上零破图。 */
function monogram(name: string): string {
  const first = [...name.trim()][0] ?? '?';
  return first.toUpperCase();
}

function ProviderMark({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-accent-soft font-serif text-lg text-accent-ink"
    >
      {monogram(name)}
    </span>
  );
}

/** 步骤指示器（F1 §4：ol/li + 字形；当前 accent·已完成 ✓ ok·未到 faint）。 */
function StepIndicator({
  labels,
  current,
  visited,
  skipped,
  t,
}: {
  labels: readonly string[];
  current: number;
  visited: ReadonlySet<number>;
  skipped: ReadonlySet<number>;
  t: Translator;
}) {
  return (
    <ol className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      {labels.map((label, index) => {
        const n = index + 1;
        const isCurrent = n === current;
        const isDone = !isCurrent && visited.has(n) && n < current;
        const isSkipped = !isCurrent && !isDone && skipped.has(n);
        const glyph = isDone ? '✓' : isSkipped ? '–' : String(n);
        return (
          <li
            key={label}
            aria-current={isCurrent ? 'step' : undefined}
            className={`inline-flex items-center gap-1.5 text-xs ${
              isCurrent ? 'font-medium text-accent-ink' : isDone ? 'text-success' : 'text-muted'
            }`}
          >
            <span
              aria-hidden="true"
              className={`flex h-5 w-5 items-center justify-center rounded-full font-mono text-2xs ${
                isCurrent ? 'bg-accent-soft' : isDone ? 'bg-success-soft' : 'bg-sunken'
              }`}
            >
              {glyph}
            </span>
            {label}
            {isSkipped ? <span className="sr-only">({t('guide.wizard.skipped')})</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

/** 错误三段式（发生了什么/为什么/怎么修＋GUI 动作）；raw code/message 归诊断折叠。 */
interface FailureInfo {
  what: string;
  why: string;
  fix: string;
  action: 'edit-key' | 'retry' | 'none';
  raw?: string;
}

function classifyFailure(result: TestResult, t: Translator): FailureInfo {
  const code = result.error?.code ?? '';
  const message = result.error?.message ?? '';
  const raw = `${code}: ${message}`;
  const http = /^HTTP (\d{3})/.exec(message);
  const status = http?.[1] ?? '';
  if (code === 'http_error' && (status === '401' || status === '403')) {
    return {
      what: t('guide.error.auth.what', { status }),
      why: t('guide.error.auth.why'),
      fix: t('guide.error.auth.fix'),
      action: 'edit-key',
      raw,
    };
  }
  if (code === 'http_error' && status === '404') {
    return {
      what: t('guide.error.endpoint.what', { status }),
      why: t('guide.error.endpoint.why'),
      fix: t('guide.error.endpoint.fix'),
      action: 'edit-key',
      raw,
    };
  }
  if (code === 'http_error') {
    return {
      what: t('guide.error.http.what', { status }),
      why: t('guide.error.http.why'),
      fix: t('guide.error.http.fix'),
      action: 'retry',
      raw,
    };
  }
  if (code === 'timeout') {
    return {
      what: t('guide.error.timeout.what'),
      why: t('guide.error.timeout.why'),
      fix: t('guide.error.timeout.fix'),
      action: 'retry',
      raw,
    };
  }
  if (code === 'network_error') {
    return {
      what: t('guide.error.network.what'),
      why: t('guide.error.network.why'),
      fix: t('guide.error.network.fix'),
      action: 'retry',
      raw,
    };
  }
  if (code === 'no_model') {
    return {
      what: t('guide.error.noModel.what'),
      why: t('guide.error.noModel.why'),
      fix: t('guide.error.noModel.fix'),
      action: 'edit-key',
      raw,
    };
  }
  return {
    what: t('guide.error.generic.what'),
    why: t('guide.error.generic.why'),
    fix: t('guide.error.generic.fix'),
    action: 'retry',
    raw,
  };
}

/** RPC 级错误（throw，非 TestResult）：no_credential / no_model 特判，余走通用三段式。 */
function classifyRpcError(error: Error, t: Translator): FailureInfo {
  const message = error.message;
  if (message.startsWith('no_credential')) {
    return {
      what: t('guide.error.noValue.what'),
      why: t('guide.error.noValue.why'),
      fix: t('guide.error.noValue.fix'),
      action: 'edit-key',
      raw: message,
    };
  }
  if (message.startsWith('no_model')) {
    return {
      what: t('guide.error.noModel.what'),
      why: t('guide.error.noModel.why'),
      fix: t('guide.error.noModel.fix'),
      action: 'edit-key',
      raw: message,
    };
  }
  return {
    what: t('guide.error.generic.what'),
    why: t('guide.error.generic.why'),
    fix: t('guide.error.generic.fix'),
    action: 'retry',
    raw: message,
  };
}

function FailureBlock({
  failure,
  onEditKey,
  onRetry,
  retryLabel,
  busy,
  t,
}: {
  failure: FailureInfo;
  onEditKey: () => void;
  onRetry: () => void;
  retryLabel: string;
  busy: boolean;
  t: Translator;
}) {
  return (
    <div role="alert" className="flex flex-col gap-1.5 rounded-md bg-danger-soft p-3 text-sm">
      <p className="font-medium text-danger">{failure.what}</p>
      <p className="text-muted">{failure.why}</p>
      <p className="text-ink">{failure.fix}</p>
      <span className="mt-1 inline-flex flex-wrap items-center gap-2">
        {failure.action === 'edit-key' ? (
          <Button size="small" disabled={busy} onClick={onEditKey}>
            {t('guide.error.editKey')}
          </Button>
        ) : null}
        {failure.action === 'retry' ? (
          <Button size="small" disabled={busy} onClick={onRetry}>
            {retryLabel}
          </Button>
        ) : null}
      </span>
      {failure.raw !== undefined ? (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-muted">
            {t('guide.step4.diagnostics')}
          </summary>
          <p className="mt-1 font-mono text-xs text-muted wrap-anywhere">{failure.raw}</p>
        </details>
      ) : null}
    </div>
  );
}

/** 来源显示（仅元数据）：库值｜env 变量名｜未录值（credentials_list DTO，值不回显）。 */
function sourceLabel(cred: CredentialDto, t: Translator): string {
  if (cred.hasValue) return t('guide.step3.sourceStore');
  if (cred.apiKeyEnv !== undefined && cred.apiKeyEnv !== '') {
    return t('guide.step3.sourceEnv', { name: cred.apiKeyEnv });
  }
  return t('guide.step3.sourceNone');
}

export interface GuidedSetupProps {
  intent: GuidedIntent;
  client: RpcCaller;
  credentials: CredentialDto[];
  /** B3a presets（list additive）；旧服务端缺省 ⇒ 不自动填、不预填（留空＋必填）。 */
  presets?: VendorPresetsDto;
  t: Translator;
  /** 切换高级模式（现 ModelForm 全字段，工程师面保留）。 */
  onAdvanced: () => void;
  onCancel: () => void;
  /** 完成态「完成」→ 关闭引导（回模型面）。 */
  onFinished: () => void;
  /** 写后通知 ModelsView revalidate（SWR 条款 2）。 */
  onChanged: () => void;
}

/**
 * 引导模式主体。C1（have-key/apply）＝五步；C2（local）＝三步简化引导。
 * 所有写路径复用既有 RPC；test 单步入口（用户触发，15s 上限由后端保证）。
 */
export function GuidedSetup({
  intent,
  client,
  credentials,
  presets,
  t,
  onAdvanced,
  onCancel,
  onFinished,
  onChanged,
}: GuidedSetupProps) {
  const isLocal = intent === 'local';
  const totalSteps = isLocal ? 3 : 5;
  const [step, setStep] = useState(1);
  const [visited, setVisited] = useState<ReadonlySet<number>>(() => new Set([1]));
  const [provider, setProvider] = useState<CanonicalProvider>(
    intent === 'local' ? 'openai-compatible' : 'openai',
  );
  // 步3：凭证来源（既有凭证 or 新建）＋字段。
  const [existingId, setExistingId] = useState('');
  const [credName, setCredName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [keyValue, setKeyValue] = useState('');
  const [modelName, setModelName] = useState('');
  const [credSaved, setCredSaved] = useState(false);
  const [savedCredId, setSavedCredId] = useState('');
  // 步4：连通验证（单步入口）。
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [failure, setFailure] = useState<FailureInfo | null>(null);
  // 步5：设默认。
  const [savingDefault, setSavingDefault] = useState(false);
  const [done, setDone] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);

  const busy = testing || savingDefault;
  const activeCredId = existingId !== '' ? existingId : savedCredId;
  const activeCred = credentials.find((cred) => cred.id === activeCredId);
  const canTest =
    activeCred !== undefined && (activeCred.hasValue || (activeCred.apiKeyEnv ?? '') !== '');

  function goto(next: number): void {
    setVisited((prev) => {
      const merged = new Set(prev);
      merged.add(step);
      merged.add(next);
      return merged;
    });
    setStep(next);
    setFieldError(null);
  }

  function pickProvider(id: CanonicalProvider): void {
    setProvider(id);
    // B3b：presets 自动填（协议键匹配；可改）。baseUrl 缺失留空＋必填不变；
    // 凭证已保存时字段 disabled 且值已入库，不覆盖显示。defaultModels 缺失留空
    // （不假设全 provider 有默认模型）；必填校验与 B2 一致。
    if (!credSaved) setBaseUrl(presets?.baseUrls[id] ?? '');
    setModelName(presets?.defaultModels[id] ?? '');
    // 「我有 key」直达粘贴步（步2 可回看；指示器标跳过）。
    goto(intent === 'have-key' ? 3 : 2);
  }

  /** credential_set：值只在写入瞬间存在——提交时即清空本地明文（无论 RPC 成败）。 */
  async function saveCredential(id: string, url: string, secret: string): Promise<boolean> {
    setNotice(null);
    try {
      await client.call('credential_set', {
        id,
        baseUrl: url,
        ...(secret !== '' ? { apiKey: secret } : {}),
      });
      // 值只在写入瞬间存在：成功后立即清空本地明文；失败保留已填（规格 §4「失败保留已填＋可编辑重试」），
      // 字段仍为 type=password，不回显到任何非输入面。
      setKeyValue('');
      setSavedCredId(id);
      setCredSaved(true);
      onChanged();
      return true;
    } catch (error) {
      setNotice({ kind: 'error', text: toError(error).message });
      return false;
    }
  }

  /** 步4：test {credential, provider, model?}（既有 RPC；无 model → GET /models 探测）。 */
  async function runTest(): Promise<void> {
    if (activeCredId === '') return;
    setTesting(true);
    setTestResult(null);
    setFailure(null);
    setNotice(null);
    try {
      const result = await client.call<TestResult>('test', {
        credential: activeCredId,
        provider,
        ...(modelName.trim() !== '' ? { model: modelName.trim() } : {}),
      });
      setTestResult(result);
      if (!result.ok) setFailure(classifyFailure(result, t));
    } catch (error) {
      setFailure(classifyRpcError(toError(error), t));
    } finally {
      setTesting(false);
    }
  }

  /** 步5：model_set ＋ default_set（两次既有写 RPC，一次用户点击；失败可重试不冻结）。 */
  async function saveDefault(): Promise<void> {
    const wire = modelName.trim();
    if (!ENTRY_KEY_RE.test(wire)) {
      setFieldError(t('guide.step3.badModel'));
      return;
    }
    if (activeCredId === '') {
      setFieldError(t('guide.step3.needCredName'));
      return;
    }
    setSavingDefault(true);
    setFieldError(null);
    setNotice(null);
    try {
      await client.call('model_set', {
        id: wire,
        entry: {
          credential: activeCredId,
          ...(provider !== 'openai' ? { provider } : {}),
        },
      });
      await client.call('default_set', { ref: wire });
      onChanged();
      setDone(true);
    } catch (error) {
      setNotice({ kind: 'error', text: toError(error).message });
    } finally {
      setSavingDefault(false);
    }
  } /** 步1：人类名卡片（monogram 单源派生；选型参考＝地区/能力/隐私）。 */
  function renderProviderStep() {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">{t('guide.step1.description')}</p>
        <div className="grid gap-3 compact:grid-cols-2">
          {PROVIDER_META.map((meta) => {
            const name = t(providerNameKey(meta.id));
            return (
              <button
                key={meta.id}
                type="button"
                className={CARD_SURFACE_CLASS}
                onClick={() => pickProvider(meta.id)}
              >
                <span className="flex items-center gap-2.5">
                  <ProviderMark name={name} />
                  <span className="text-sm font-medium text-ink">{name}</span>
                </span>
                <span className="text-xs text-muted">{t(providerDescKey(meta.id))}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  /** 步2：申请页外链直达（不内嵌 iframe）＋1-2-3 指引；URL 文本兜底（sandbox 禁弹窗时可复制）。 */
  function renderApplyStep() {
    const meta = PROVIDER_META.find((entry) => entry.id === provider);
    const name = t(providerNameKey(provider));
    const consoles =
      meta?.consoleUrl !== undefined
        ? [
            {
              name: t('guide.step2.open', { provider: name }),
              url: meta.consoleUrl,
              keyPrefix: meta.keyPrefix,
            },
          ]
        : COMPAT_CONSOLES;
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">{t('guide.step2.description')}</p>
        {meta?.consoleUrl === undefined ? (
          <p className="text-sm text-muted">{t('guide.step2.compatHint')}</p>
        ) : null}
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          {consoles.map((console) => (
            <span key={console.url} className="flex min-w-0 flex-col gap-0.5">
              <a
                href={console.url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm text-accent underline underline-offset-2 hover:text-accent-ink"
              >
                {console.name} <span aria-hidden="true">↗</span>
              </a>
              <code className="font-mono text-2xs text-muted wrap-anywhere">{console.url}</code>
              {console.keyPrefix !== undefined ? (
                <span className="text-2xs text-muted">
                  {t('guide.step2.keyPrefix', { prefix: console.keyPrefix })}
                </span>
              ) : null}
            </span>
          ))}
        </div>
        <p className="text-xs text-muted">{t('guide.step2.urlHint')}</p>
        <ol className="flex flex-col gap-1 text-sm text-ink">
          <li>{t('guide.step2.guide1')}</li>
          <li>{t('guide.step2.guide2')}</li>
          <li>{t('guide.step2.guide3')}</li>
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} onClick={() => goto(1)}>
            {t('guide.wizard.back')}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => goto(3)}>
            {t('guide.step3.title')}
          </Button>
        </div>
      </div>
    );
  }
  /** 步3 校验＋credential_set（新建）；既有凭证直接选用。 */
  async function submitNewCredential(): Promise<void> {
    const id = credName.trim() !== '' ? credName.trim() : `${provider}-key`;
    if (!CRED_NAME_RE.test(id)) {
      setFieldError(t('guide.step3.badCredName'));
      return;
    }
    const url = baseUrl.trim();
    if (url === '') {
      setFieldError(t('guide.step3.needBaseUrl'));
      return;
    }
    if (keyValue === '') {
      setFieldError(t('guide.step3.needKey'));
      return;
    }
    if (provider === 'anthropic' && modelName.trim() === '') {
      setFieldError(t('guide.step3.needModel'));
      return;
    }
    setFieldError(null);
    await saveCredential(id, url, keyValue);
  }

  function continueFromKey(): void {
    if (modelName.trim() === '') {
      setFieldError(t('guide.step3.needModel'));
      return;
    }
    if (!ENTRY_KEY_RE.test(modelName.trim())) {
      setFieldError(t('guide.step3.badModel'));
      return;
    }
    goto(4);
  }

  /** 步3：粘贴 key（SecretInput：password＋Show/Hide；不加再输一遍）＋模型名。 */
  function renderKeyStep() {
    const usingExisting = existingId !== '';
    const saved = credSaved || usingExisting;
    // 模型 hint：anthropic 无清单恒提示手填；值仍等于 presets 默认 ⇒ 明示「预填可改」
    // （不暗示每个 provider 都有推荐模型）；其余走通用 hint。
    const modelHint =
      provider === 'anthropic'
        ? t('guide.step3.modelRequired')
        : modelName !== '' && modelName === presets?.defaultModels[provider]
          ? t('guide.step3.modelPrefill')
          : t('guide.step3.modelHint');
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted">{t('guide.step3.description')}</p>
        {credentials.length > 0 ? (
          <Field label={t('guide.step3.existing')}>
            <Select
              value={existingId}
              onChange={(event) => {
                setExistingId(event.target.value);
                setCredSaved(false);
                setSavedCredId('');
              }}
              disabled={busy}
            >
              <option value="">{t('guide.step3.new')}</option>
              {credentials.map((cred) => (
                <option key={cred.id} value={cred.id}>
                  {cred.id} · {sourceLabel(cred, t)}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {usingExisting ? (
          <p className="inline-flex items-center gap-1.5 text-sm text-muted">
            {t('guide.step3.source')}:
            <Badge tone={activeCred?.hasValue === true ? 'success' : 'warn'}>
              {activeCred !== undefined ? sourceLabel(activeCred, t) : '—'}
            </Badge>
          </p>
        ) : (
          <div className="grid gap-4 compact:grid-cols-2">
            <Field label={t('guide.step3.credName')} hint={t('guide.step3.credNameHint')}>
              <Input
                value={credName}
                onChange={(event) => setCredName(event.target.value)}
                disabled={busy || credSaved}
                placeholder={`${provider}-key`}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field label={t('guide.step3.baseUrl')} hint={t('guide.step3.baseUrlHint')} required>
              <Input
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                disabled={busy || credSaved}
                placeholder="https://api.example.com/v1"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field label={t('guide.step3.key')} hint={t('guide.step3.keyHint')} required>
              <SecretInput
                value={keyValue}
                onChange={(event) => setKeyValue(event.target.value)}
                disabled={busy || credSaved}
                t={t}
              />
            </Field>
          </div>
        )}
        <Field label={t('guide.step3.model')} hint={modelHint} required>
          <Input
            value={modelName}
            onChange={(event) => setModelName(event.target.value)}
            disabled={busy}
            placeholder={provider === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o'}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        {credSaved && !usingExisting ? (
          <p role="status" className="text-sm text-success">
            {t('guide.step3.saved')}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} onClick={() => goto(intent === 'have-key' ? 1 : 2)}>
            {t('guide.wizard.back')}
          </Button>
          {saved ? (
            <Button variant="primary" disabled={busy} onClick={continueFromKey}>
              {t('guide.step4.title')}
            </Button>
          ) : (
            <Button variant="primary" disabled={busy} onClick={() => void submitNewCredential()}>
              {t('guide.step3.save')}
            </Button>
          )}
        </div>
      </div>
    );
  }

  /** 步4：连通验证（单步入口；进行中态；失败就近三段式；不冻结 UI）。 */
  function renderTestStep() {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">{t('guide.step4.description')}</p>
        {!canTest ? <p className="text-sm text-warn">{t('guide.step4.noValue')}</p> : null}
        {testing ? (
          <p role="status" aria-live="polite" className="text-sm text-muted">
            {t('guide.step4.running')}
          </p>
        ) : null}
        {testResult?.ok ? (
          <p className="inline-flex flex-wrap items-center gap-2 text-sm">
            <Badge tone="success">{t('guide.step4.ok')}</Badge>
            <span className="text-xs text-muted">
              {t('models.latency', { ms: testResult.latencyMs })}
            </span>
            {testResult.models !== undefined ? (
              <span className="text-xs text-muted">
                {t('guide.step4.models', { n: testResult.models.length })}
              </span>
            ) : null}
          </p>
        ) : null}
        {failure !== null ? (
          <>
            <Badge tone="danger">{t('guide.step4.failed')}</Badge>
            <FailureBlock
              failure={failure}
              onEditKey={() => goto(3)}
              onRetry={() => void runTest()}
              retryLabel={t('guide.step4.retry')}
              busy={busy}
              t={t}
            />
          </>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} onClick={() => goto(3)}>
            {t('guide.wizard.back')}
          </Button>
          <Button disabled={busy || !canTest} onClick={() => void runTest()}>
            {testing ? t('guide.step4.running') : t('guide.step4.run')}
          </Button>
          <Button
            variant="primary"
            disabled={busy || testResult === null || !testResult.ok}
            onClick={() => goto(5)}
          >
            {t('guide.step5.title')}
          </Button>
        </div>
      </div>
    );
  }
  /** 完成态：默认已设＋回对话页指引（宿主无导航 API，不造假导航按钮）。 */
  function renderDone() {
    return (
      <div className="flex flex-col gap-3">
        <p className="inline-flex items-center gap-2 text-sm">
          <Badge tone="success">{t('guide.step5.done')}</Badge>
        </p>
        <p className="text-sm text-muted">{t('guide.step5.doneDescription')}</p>
        <span className="inline-flex">
          <Button variant="primary" onClick={onFinished}>
            {t('guide.step5.finish')}
          </Button>
        </span>
      </div>
    );
  }

  /** 步5：设默认并进首聊（model_set＋default_set；完成态给回对话页 GUI 指引）。 */
  function renderDefaultStep() {
    if (done) return renderDone();
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">{t('guide.step5.description')}</p>
        <p className="text-sm text-muted">
          <span className="font-mono text-xs text-ink">{modelName.trim()}</span>
          {' · '}
          <span className="font-mono text-xs">{activeCredId}</span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} onClick={() => goto(4)}>
            {t('guide.wizard.back')}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void saveDefault()}>
            {savingDefault ? t('guide.step5.saving') : t('guide.step5.save')}
          </Button>
        </div>
      </div>
    );
  }

  /** C2 步1：端点建议＋安装外链＋A13 诚实清单（sunken 低对比块，非警告墙）。 */
  function renderLocalInfo() {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm text-muted">{t('guide.local.description')}</p>
        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-2xs uppercase tracking-widest text-muted">
            {t('guide.local.endpoints')}
          </span>
          <code className="font-mono text-xs text-ink">{t('guide.local.ollama')}</code>
          <code className="font-mono text-xs text-ink">{t('guide.local.lmstudio')}</code>
          <span className="mt-1 inline-flex flex-wrap gap-x-4 gap-y-1">
            <a
              href="https://ollama.com/download"
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-accent underline underline-offset-2 hover:text-accent-ink"
            >
              {t('guide.local.installOllama')} <span aria-hidden="true">↗</span>
            </a>
            <a
              href="https://lmstudio.ai/download"
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-accent underline underline-offset-2 hover:text-accent-ink"
            >
              {t('guide.local.installLmStudio')} <span aria-hidden="true">↗</span>
            </a>
          </span>
        </div>
        <div className="flex flex-col gap-1.5 rounded-md bg-sunken p-3">
          <span className="text-sm font-medium text-ink">{t('guide.local.honestTitle')}</span>
          <ul className="flex flex-col gap-1 text-xs text-muted">
            <li>{t('guide.local.honest1')}</li>
            <li>{t('guide.local.honest2')}</li>
            <li>{t('guide.local.honest3')}</li>
            <li>{t('guide.local.honest4')}</li>
          </ul>
        </div>
        <span className="inline-flex">
          <Button variant="primary" disabled={busy} onClick={() => goto(2)}>
            {t('guide.local.configure')}
          </Button>
        </span>
      </div>
    );
  }
  /** C2 步2：配端点（baseUrl＋模型名＋凭证名＋可选 token；免 key 服务可不填 token）。 */
  async function submitLocalCredential(): Promise<void> {
    const id = credName.trim() !== '' ? credName.trim() : 'local-model';
    if (!CRED_NAME_RE.test(id)) {
      setFieldError(t('guide.step3.badCredName'));
      return;
    }
    if (baseUrl.trim() === '') {
      setFieldError(t('guide.local.needBaseUrl'));
      return;
    }
    if (modelName.trim() === '' || !ENTRY_KEY_RE.test(modelName.trim())) {
      setFieldError(t('guide.local.needModel'));
      return;
    }
    setFieldError(null);
    await saveCredential(id, baseUrl.trim(), keyValue);
  }

  function renderLocalConfigure() {
    return (
      <div className="flex flex-col gap-4">
        <div className="grid gap-4 compact:grid-cols-2">
          <Field label={t('guide.local.baseUrl')} required>
            <Input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              disabled={busy || credSaved}
              placeholder="http://localhost:11434/v1"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label={t('guide.local.model')} required>
            <Input
              value={modelName}
              onChange={(event) => setModelName(event.target.value)}
              disabled={busy}
              placeholder="llama3"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label={t('guide.local.credName')} hint={t('guide.step3.credNameHint')}>
            <Input
              value={credName}
              onChange={(event) => setCredName(event.target.value)}
              disabled={busy || credSaved}
              placeholder="local-ollama"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label={t('guide.local.key')} hint={t('guide.local.keyHint')}>
            <SecretInput
              value={keyValue}
              onChange={(event) => setKeyValue(event.target.value)}
              disabled={busy || credSaved}
              t={t}
            />
          </Field>
        </div>
        {credSaved ? (
          <p role="status" className="text-sm text-success">
            {t('guide.local.saved')}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} onClick={() => goto(1)}>
            {t('guide.wizard.back')}
          </Button>
          {credSaved ? (
            <Button variant="primary" disabled={busy} onClick={() => goto(3)}>
              {t('guide.step4.title')}
            </Button>
          ) : (
            <Button variant="primary" disabled={busy} onClick={() => void submitLocalCredential()}>
              {t('guide.local.save')}
            </Button>
          )}
        </div>
      </div>
    );
  }
  /** C2 步3：验证（有 token 才可测；免 key 诚实跳过）＋设默认＋完成态。 */
  function renderLocalVerify() {
    if (done) return renderDone();
    return (
      <div className="flex flex-col gap-3">
        {canTest ? (
          <>
            <p className="text-sm text-muted">{t('guide.step4.description')}</p>
            {testing ? (
              <p role="status" aria-live="polite" className="text-sm text-muted">
                {t('guide.step4.running')}
              </p>
            ) : null}
            {testResult?.ok ? (
              <p className="inline-flex flex-wrap items-center gap-2 text-sm">
                <Badge tone="success">{t('guide.step4.ok')}</Badge>
                <span className="text-xs text-muted">
                  {t('models.latency', { ms: testResult.latencyMs })}
                </span>
              </p>
            ) : null}
            {failure !== null ? (
              <>
                <Badge tone="danger">{t('guide.step4.failed')}</Badge>
                <FailureBlock
                  failure={failure}
                  onEditKey={() => goto(2)}
                  onRetry={() => void runTest()}
                  retryLabel={t('guide.step4.retry')}
                  busy={busy}
                  t={t}
                />
              </>
            ) : null}
          </>
        ) : (
          <p className="text-sm text-warn">{t('guide.local.verifyNote')}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy} onClick={() => goto(2)}>
            {t('guide.wizard.back')}
          </Button>
          {canTest ? (
            <Button disabled={busy} onClick={() => void runTest()}>
              {testing ? t('guide.step4.running') : t('guide.step4.run')}
            </Button>
          ) : null}
          <Button
            variant="primary"
            disabled={busy || (canTest && (testResult === null || !testResult.ok))}
            onClick={() => void saveDefault()}
          >
            {savingDefault ? t('guide.step5.saving') : t('guide.step5.save')}
          </Button>
        </div>
      </div>
    );
  }

  function renderStep() {
    if (isLocal) {
      if (step === 1) return renderLocalInfo();
      if (step === 2) return renderLocalConfigure();
      return renderLocalVerify();
    }
    if (step === 1) return renderProviderStep();
    if (step === 2) return renderApplyStep();
    if (step === 3) return renderKeyStep();
    if (step === 4) return renderTestStep();
    return renderDefaultStep();
  }

  const stepLabels: readonly string[] = isLocal
    ? [t('guide.local.endpoints'), t('guide.local.configure'), t('guide.step4.title')]
    : [
        t('guide.step1.title'),
        t('guide.step2.title'),
        t('guide.step3.title'),
        t('guide.step4.title'),
        t('guide.step5.title'),
      ];
  const skipped: ReadonlySet<number> =
    intent === 'have-key' && step > 2 && !visited.has(2) ? new Set([2]) : new Set();

  return (
    <Section
      title={isLocal ? t('guide.local.title') : t('guide.wizard.title')}
      description={isLocal ? t('guide.local.description') : t('guide.description')}
      actions={
        <span className="ml-auto inline-flex items-center gap-2">
          <Button size="small" variant="link" onClick={onAdvanced}>
            {t('guide.wizard.advanced')}
          </Button>
          <Button size="small" disabled={busy} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        </span>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-2xs uppercase tracking-widest text-muted">
            {t('guide.wizard.step', { n: step, total: totalSteps })}
          </span>
          <StepIndicator
            labels={stepLabels}
            current={step}
            visited={visited}
            skipped={skipped}
            t={t}
          />
        </div>
        <NoticeLine notice={notice} t={t} />
        {fieldError !== null ? (
          <p role="alert" className="text-sm text-danger">
            {fieldError}
          </p>
        ) : null}
        <div key={step} className="guide-step-enter flex flex-col gap-4">
          {renderStep()}
        </div>
      </div>
    </Section>
  );
}
