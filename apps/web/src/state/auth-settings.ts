/**
 * 设置 → 身份与登录（q-unified-auth-panel M1）的**只读**快照解析。
 *
 * 纯数据 + 纯函数，不 import React / i18n（沿 state/display-settings.ts 惯例）。
 * 数据源 = 既有 `config.get` 快照（useConfigStoreApi），**零新增读 RPC、零写 RPC**。
 *
 * 读路径亲核（见 docs/dev/reports/unified-auth-panel-m1-readiness.md）：
 * - `auth` 是 VesselConfig 顶层键；config.get 经 redactConfig 只掩敏感值不删键，
 *   `auth.enabled` / `auth.backends[]` / `auth.session.persist` 均在 web 可见快照里。
 * - 快照键为 camelCase（loader snake→camel）；本文件沿 display-settings.readPath
 *   的 camel→snake 兜底惯例，双格式皆可读。
 * - **secret 绝不回显**：`clientSecretEnv` 是环境变量**名**（非值），只判「已设/未设」
 *   （非空即已设）；不读 env 值、不显示掩码占位符、绝不写回（规避
 *   q-config-secret-mask-roundtrip）。
 *
 * 注册表暴露面缺口（M1 处置）：服务端策略注册表（getAuthStrategy /
 * normalizeAllowUserIds / allowUserIdsShape / applicable，packages/config/src/
 * auth-strategies/）**未经任何 RPC 暴露**（serve gateway methods/auth.ts 仅
 * auth.whoami）。故本面板**只渲染 config `auth.backends[]` 实际存在的策略**，
 * kind→人类名用下方**显示用** label 映射；未知 kind 原样显示、不隐藏、不硬编
 * 「待启用」列表。`allow_user_ids` 形状前端不可得 ⇒ 按「该 kind 是否吃
 * allow_user_ids」显示（password 不吃），未知 kind 保守显示原值并标注形状未知。
 */

/** 缺省 kind（服务端 registry.ts DEFAULT_AUTH_BACKEND_KIND 的显示镜像；backend 未写 kind 时生效）。 */
const DEFAULT_BACKEND_KIND = 'github_oauth';

/**
 * 已知 kind 的**显示用**元数据（非服务端注册表副本，仅人类名 + 是否吃白名单）。
 * labelKey 指向宿主 i18n；consumesAllowUserIds 镜像策略 allowUserIdsShape.applicable。
 * 新增 provider 须后端 additive RPC（如 auth.policies）暴露注册表后自动出现，
 * 本映射不硬编「待启用」项（GitHub/Gitee 未在 config 中则不渲染）。
 */
const KIND_DISPLAY: Readonly<Record<string, { labelKey: string; consumesAllowUserIds: boolean }>> =
  {
    github_oauth: { labelKey: 'settings.auth.provider.github', consumesAllowUserIds: true },
    microsoft_oauth: { labelKey: 'settings.auth.provider.microsoft', consumesAllowUserIds: true },
    gitee_oauth: { labelKey: 'settings.auth.provider.gitee', consumesAllowUserIds: true },
    password: { labelKey: 'settings.auth.provider.password', consumesAllowUserIds: false },
  };

/** 一张只读登录后端卡的视图模型。 */
export interface AuthBackendView {
  /** 生效 kind（未写 kind 回落缺省 github_oauth）。 */
  kind: string;
  /** 人类名 i18n key；未知 kind 为空串（渲染侧原样显示 kind）。 */
  labelKey: string;
  kindKnown: boolean;
  /** OAuth App client id（非密钥）；未设为空串。 */
  clientId: string;
  /** client_secret 的环境变量**名**（非值）；未设为空串。 */
  secretEnv: string;
  /** secret 已设/未设判据 = secretEnv 非空（不读 env 值）。 */
  secretSet: boolean;
  /** 白名单原值（number|string 统一转字符串展示，保序不去重——只读）。 */
  allowUserIds: string[];
  /** 该 kind 是否吃 allow_user_ids（password=false ⇒ 不显示该项）。 */
  allowUserIdsApplicable: boolean;
  /** 形状是否已知（未知 kind=false ⇒ 保守显示原值并标注）。 */
  shapeKnown: boolean;
  /** backend.label 自定义登录按钮文案覆盖（无则空串）。 */
  customLabel: string;
  /**
   * password kind 专属字段（**镜像** PasswordBackendConfig，types/auth.ts:47-57；
   * M2 注册表 RPC 落地后由后端下发字段集，消前端镜像）。非 password kind 为空串/false。
   * 仍只读 env **名**、绝不读值、绝不掩码、零写（判据同 secretEnv 非空）。
   */
  username: string;
  passwordHashEnv: string;
  passwordHashSet: boolean;
  totpSecretEnv: string;
  totpSecretSet: boolean;
}

/** 身份与登录面板的只读视图模型。 */
export interface AuthSettingsView {
  /** auth.enabled 现值（缺省 false = 不启用）。 */
  enabled: boolean;
  /** 是否显式配置了 auth.enabled（区分「配了 false」与「缺省如此」）。 */
  enabledConfigured: boolean;
  /** auth.session.persist 现值（缺省 true）。 */
  persist: boolean;
  persistConfigured: boolean;
  /** config auth.backends[] 实际存在的策略（注册表未暴露 ⇒ 不补待启用项）。 */
  backends: AuthBackendView[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 读一层字段：camelCase 优先，snake_case 兜底（沿 display-settings.readPath 惯例）。 */
function field(record: Record<string, unknown>, camel: string): unknown {
  if (record[camel] !== undefined) return record[camel];
  const snake = camel.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
  return record[snake];
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 白名单条目（number|string）→ 展示字符串；其它类型忽略。 */
function allowIdText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function readBackend(entry: unknown): AuthBackendView | null {
  if (!isRecord(entry)) return null;
  const rawKind = asString(field(entry, 'kind'));
  const kind = rawKind !== '' ? rawKind : DEFAULT_BACKEND_KIND;
  const display = KIND_DISPLAY[kind];
  const kindKnown = display !== undefined;
  const secretEnv = asString(field(entry, 'clientSecretEnv'));
  const passwordHashEnv = asString(field(entry, 'passwordHashEnv'));
  const totpSecretEnv = asString(field(entry, 'totpSecretEnv'));
  const rawIds = field(entry, 'allowUserIds');
  const allowUserIds: string[] = [];
  if (Array.isArray(rawIds)) {
    for (const item of rawIds) {
      const text = allowIdText(item);
      if (text !== null) allowUserIds.push(text);
    }
  }
  return {
    kind,
    labelKey: display?.labelKey ?? '',
    kindKnown,
    clientId: asString(field(entry, 'clientId')),
    secretEnv,
    secretSet: secretEnv.trim() !== '',
    allowUserIds,
    // 已知 kind 按注册表 applicable；未知 kind 保守按「吃白名单」显示原值 + 标注。
    allowUserIdsApplicable: display?.consumesAllowUserIds ?? true,
    shapeKnown: kindKnown,
    customLabel: asString(field(entry, 'label')),
    username: asString(field(entry, 'username')),
    passwordHashEnv,
    passwordHashSet: passwordHashEnv.trim() !== '',
    totpSecretEnv,
    totpSecretSet: totpSecretEnv.trim() !== '',
  };
}

/**
 * 从 config.get 快照解析身份与登录只读视图。
 * source = ConfigResponse（含 .config）或 config 本体；缺失/形状不对回落安全缺省。
 */
export function readAuthSettings(source: unknown): AuthSettingsView {
  const root = isRecord(source) ? source : {};
  const config = isRecord(root.config) ? root.config : root;
  const auth = isRecord(field(config, 'auth'))
    ? (field(config, 'auth') as Record<string, unknown>)
    : {};
  const enabledRaw = field(auth, 'enabled');
  const session = isRecord(field(auth, 'session'))
    ? (field(auth, 'session') as Record<string, unknown>)
    : {};
  const persistRaw = field(session, 'persist');
  const backendsRaw = field(auth, 'backends');
  const backends: AuthBackendView[] = [];
  if (Array.isArray(backendsRaw)) {
    for (const entry of backendsRaw) {
      const view = readBackend(entry);
      if (view !== null) backends.push(view);
    }
  }
  return {
    enabled: enabledRaw === true,
    enabledConfigured: typeof enabledRaw === 'boolean',
    // AuthSessionConfig.persist 缺省 true（types/auth.ts）。
    persist: persistRaw !== false,
    persistConfigured: typeof persistRaw === 'boolean',
    backends,
  };
}
