/**
 * 设置「身份与登录」只读面板（q-unified-auth-panel M1，设计稿 §1/§8 C1–C10）。
 *
 * 桌面 dialog 与移动 page 共用 SettingsContent 同一 IA（responsive，非独立移动布局）。
 * 分区：①登录总开关 ②会话持久 ③登录方式 ④用户白名单 ⑤两步验证 ⑥安全提示。
 *
 * **只读**：所有行无编辑控件；零 config 写、零写 RPC；数据复用既有 config.get 快照
 * （useConfigStoreApi），不新建通道。secret 只显示已设/未设（判据 clientSecretEnv
 * 非空），绝不回显值/掩码占位符、绝不写回（规避 q-config-secret-mask-roundtrip）。
 *
 * 复用第一：Section / Badge / KeyValueList / CardShell 既有组件与既有 token，
 * 零新组件/容器/色值。注册表未暴露 ⇒ 只渲染 config auth.backends[] 实际存在项
 * （见 state/auth-settings.ts 缺口注记）。
 *
 * @module @vessel-agent/web/domains/settings/dialog/AuthSection
 */
import { useMemo } from 'react';
import { ErrorState, LoadingState, NotEnabledState } from '../../../components/States';
import { Badge, CardShell, KeyValueList, Section } from '../../../components/ui';
import type { KeyValueItem } from '../../../components/ui/KeyValueList';
import { useConnection } from '../../../gateway/ConnectionProvider';
import { t, useLocale } from '../../../i18n';
import { type AuthBackendView, readAuthSettings } from '../../../state/auth-settings';
import { resourceData } from '../../../state/useResource';
import { useConfigStoreApi } from '../../../stores/useConfigStoreApi';

/** 空值统一显示「未设置」而非空白。 */
function orUnset(value: string): string {
  return value.trim() !== '' ? value : t('settings.auth.unset');
}

/** 人类名：已知 kind 用 i18n label；未知 kind 原样显示（不隐藏）。 */
function backendName(backend: AuthBackendView): string {
  return backend.kindKnown ? t(backend.labelKey) : backend.kind;
}

/**
 * env 名状态行：已设/未设 Badge ＋ env 名（mono）。复用 secret/口令 hash/TOTP 密钥三处。
 * **只读 env 名、绝不读值、绝不掩码、零写**（判据 = env 名非空）。
 */
function envStatusValue(envName: string, isSet: boolean) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Badge tone={isSet ? 'success' : 'warn'}>
        {isSet ? t('settings.auth.secret.set') : t('settings.auth.secret.unset')}
      </Badge>
      {envName.trim() !== '' && <span className="font-mono text-xs text-faint">{envName}</span>}
    </span>
  );
}

/** ① 登录总开关：auth.enabled 现值 + 解释（无开关）。 */
function EnabledSection({ enabled, configured }: { enabled: boolean; configured: boolean }) {
  return (
    <Section title={t('settings.auth.enabled.title')} titleAs="h3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={enabled ? 'success' : 'warn'}>
          {enabled ? t('settings.auth.enabled.on') : t('settings.auth.enabled.off')}
        </Badge>
        {!configured && <Badge tone="neutral">{t('settings.auth.default')}</Badge>}
      </div>
      <p className="mt-2 text-sm text-muted">{t('settings.auth.enabled.desc')}</p>
    </Section>
  );
}

/** ② 会话持久：auth.session.persist 现值 + 开启引导（本期不实现开关）。 */
function PersistSection({ persist, configured }: { persist: boolean; configured: boolean }) {
  return (
    <Section title={t('settings.auth.persist.title')} titleAs="h3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={persist ? 'success' : 'warn'}>
          {persist ? t('settings.auth.persist.on') : t('settings.auth.persist.off')}
        </Badge>
        {!configured && <Badge tone="neutral">{t('settings.auth.default')}</Badge>}
      </div>
      <p className="mt-2 text-sm text-muted">{t('settings.auth.persist.desc')}</p>
      <p className="mt-1 text-sm text-muted">{t('settings.auth.persist.guide')}</p>
    </Section>
  );
}

/** ③ 登录方式：每个 backend 一张只读卡。 */
function BackendCard({ backend }: { backend: AuthBackendView }) {
  const items: KeyValueItem[] = [
    {
      label: t('settings.auth.field.kind'),
      value: <span className="font-mono">{backend.kind}</span>,
    },
  ];
  if (backend.kind === 'password') {
    // password kind 字段集保真（R6，镜像 PasswordBackendConfig）：登录名/口令 hash/TOTP 密钥；
    // 不显示 Client ID/Secret/白名单（不适用字段）。仍只读 env 名、绝不读值/掩码/写回。
    items.push(
      { label: t('settings.auth.field.username'), value: orUnset(backend.username) },
      {
        label: t('settings.auth.field.passwordHash'),
        value: envStatusValue(backend.passwordHashEnv, backend.passwordHashSet),
      },
      {
        label: t('settings.auth.field.totpSecret'),
        value: envStatusValue(backend.totpSecretEnv, backend.totpSecretSet),
      },
    );
  } else {
    items.push(
      { label: t('settings.auth.field.clientId'), value: orUnset(backend.clientId) },
      {
        label: t('settings.auth.field.secret'),
        value: envStatusValue(backend.secretEnv, backend.secretSet),
      },
    );
    if (backend.allowUserIdsApplicable) {
      items.push({
        label: t('settings.auth.field.allowUserIds'),
        value:
          backend.allowUserIds.length > 0 ? (
            <span className="flex flex-col gap-0.5">
              {backend.allowUserIds.map((id, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 只读 config 白名单，顺序即配置序，无重排/增删
                <span key={`${index}:${id}`} className="font-mono text-xs">
                  {id}
                </span>
              ))}
              {!backend.shapeKnown && (
                <span className="text-xs text-warn">{t('settings.auth.shapeUnknown')}</span>
              )}
            </span>
          ) : (
            t('settings.auth.unset')
          ),
      });
    }
  }
  // R5：登录按钮文案走 KeyValueList（复用第一，去自造 <p> 与 ASCII 冒号拼接）。
  if (backend.customLabel.trim() !== '') {
    items.push({ label: t('settings.auth.field.label'), value: backend.customLabel });
  }
  return (
    <CardShell
      ariaLabel={backendName(backend)}
      header={
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-md">{backendName(backend)}</span>
          {!backend.kindKnown && <Badge tone="warn">{t('settings.auth.unknownKind')}</Badge>}
        </div>
      }
    >
      <KeyValueList items={items} />
    </CardShell>
  );
}

function BackendsSection({ backends }: { backends: AuthBackendView[] }) {
  return (
    <Section title={t('settings.auth.backends.title')} titleAs="h3">
      {backends.length === 0 ? (
        <p className="text-sm text-muted">{t('settings.auth.backends.empty')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {backends.map((backend, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 只读 config backends，顺序即配置序，无重排/增删
            <BackendCard key={`${index}:${backend.kind}`} backend={backend} />
          ))}
        </div>
      )}
      <p className="mt-2 text-sm text-muted">{t('settings.auth.backends.note')}</p>
    </Section>
  );
}

/** ④ 用户白名单：汇总视图，按策略分组（只列吃白名单的策略）。 */
function AllowlistSection({ backends }: { backends: AuthBackendView[] }) {
  const groups = backends.filter((backend) => backend.allowUserIdsApplicable);
  return (
    <Section title={t('settings.auth.allowlist.title')} titleAs="h3">
      {groups.length === 0 ? (
        <p className="text-sm text-muted">{t('settings.auth.allowlist.empty')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {groups.map((backend, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 只读 config 白名单分组，顺序即配置序，无重排/增删
            <div key={`${index}:${backend.kind}`} className="flex flex-col gap-1">
              <span className="text-sm font-medium">{backendName(backend)}</span>
              {backend.allowUserIds.length > 0 ? (
                <span className="flex flex-wrap gap-1.5">
                  {backend.allowUserIds.map((id, idIndex) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: 只读 config 白名单，顺序即配置序，无重排/增删
                    <Badge key={`${idIndex}:${id}`} tone="neutral" className="font-mono">
                      {id}
                    </Badge>
                  ))}
                </span>
              ) : (
                <span className="text-sm text-muted">{t('settings.auth.unset')}</span>
              )}
            </div>
          ))}
        </div>
      )}
      <p className="mt-2 text-sm text-muted">{t('settings.auth.allowlist.note')}</p>
    </Section>
  );
}

/** ⑤ 两步验证：占位卡（一期 TOTP；与 auth.enabled 正交、绑定 principal）。 */
function TwoFactorSection() {
  return (
    <Section title={t('settings.auth.twofa.title')} titleAs="h3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="info">{t('settings.auth.twofa.planned')}</Badge>
      </div>
      <p className="mt-2 text-sm text-muted">{t('settings.auth.twofa.desc')}</p>
    </Section>
  );
}

/** ⑥ 安全提示：secret 不回显 / 掩码占位符缺陷 / 开启 auth 风险。 */
function SecuritySection() {
  return (
    <Section title={t('settings.auth.security.title')} titleAs="h3">
      <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-muted">
        <li>{t('settings.auth.security.secret')}</li>
        <li>{t('settings.auth.security.mask')}</li>
        <li>{t('settings.auth.security.risk')}</li>
      </ul>
    </Section>
  );
}

export function AuthSection() {
  useLocale();
  const { hasToken, features } = useConnection();
  const { config, reloadConfig } = useConfigStoreApi();
  const data = resourceData(config);
  const view = useMemo(() => readAuthSettings(data), [data]);

  if (!hasToken) {
    return <NotEnabledState title={t('common.notConnected')} reason={t('config.noTokenReason')} />;
  }
  if (!features.includes('config')) {
    return (
      <NotEnabledState
        title={t('config.disabledTitle')}
        reason={t('config.disabledReason')}
        hint={t('config.disabledHint')}
      />
    );
  }
  if (!data) {
    return config.status === 'error' ? (
      <ErrorState message={config.error} onRetry={reloadConfig} />
    ) : (
      <LoadingState label={t('settings.dialog.loading')} />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <EnabledSection enabled={view.enabled} configured={view.enabledConfigured} />
      <PersistSection persist={view.persist} configured={view.persistConfigured} />
      <BackendsSection backends={view.backends} />
      <AllowlistSection backends={view.backends} />
      <TwoFactorSection />
      <SecuritySection />
    </div>
  );
}
