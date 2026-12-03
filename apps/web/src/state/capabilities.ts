/** Settings → Capabilities 的纯选择器：三个 tab、搜索与计数。 */
import type {
  CapabilityManifest,
  PluginCatalogItem,
  PluginCatalogKind,
  PluginCatalogScope,
  PluginLifecycleProfile,
  PluginRuntimeMode,
  PluginRuntimeStatus,
} from '../gateway/types';
import { t } from '../i18n';
import type { ResourceState } from './useResource';

export type CapabilityTab = 'methods' | 'tools' | 'plugins';

/**
 * CONTRACT-0.47 §5：catalog 与 `manifest.plugins` 回退的统一渲染行。
 * catalog 行带 scope/mode/restartRequired；旧 gateway 回退行只有 name/enabled。
 */
export interface CatalogPluginRow {
  id: string;
  name: string;
  enabled: boolean;
  version?: string;
  scope?: PluginCatalogScope;
  kind?: PluginCatalogKind;
  mode?: PluginRuntimeMode;
  restartRequired?: boolean;
  /** q-plugin-lifecycle §6.2 R2：真阳性「重启后生效」badge 判据。 */
  pendingRestart?: boolean;
  lifecycle?: PluginLifecycleProfile;
  status?: PluginRuntimeStatus;
}

/** catalog 主路径：字段原样透传，不在前端推导 kind / pendingRestart。 */
export function catalogRowsFromItems(items: readonly PluginCatalogItem[]): CatalogPluginRow[] {
  return items.map((item) => ({
    id: item.id,
    name: item.name,
    enabled: item.enabled,
    version: item.version,
    scope: item.scope,
    kind: item.kind,
    mode: item.mode,
    restartRequired: item.restartRequired,
    // pendingRestart 缺省（旧 gateway）时回落兼容别名 restartRequired。
    pendingRestart: item.pendingRestart ?? item.restartRequired,
    ...(item.lifecycle !== undefined ? { lifecycle: item.lifecycle } : {}),
    ...(item.status !== undefined ? { status: item.status } : {}),
  }));
}

/** catalog 不可用时的回退：同一运行时源的 name/enabled，不扫描磁盘。 */
export function catalogRowsFromManifest(
  plugins: readonly CapabilityManifest['plugins'][number][],
): CatalogPluginRow[] {
  return plugins.map((plugin) => ({
    id: plugin.name,
    name: plugin.name,
    enabled: plugin.enabled,
  }));
}

export const CAPABILITY_TABS: readonly { id: CapabilityTab; labelKey: string }[] = [
  { id: 'methods', labelKey: 'capabilities.tab.methods' },
  { id: 'tools', labelKey: 'capabilities.tab.tools' },
  { id: 'plugins', labelKey: 'capabilities.tab.plugins' },
];

export interface CapabilityCounts {
  methods: number;
  tools: number;
  plugins: number;
  enabledPlugins: number;
  read: number;
  write: number;
  admin: number;
}

export function capabilityCounts(
  manifest: CapabilityManifest,
  plugins: readonly CatalogPluginRow[],
): CapabilityCounts {
  const counts: CapabilityCounts = {
    methods: manifest.methods.length,
    tools: manifest.tools.length,
    plugins: plugins.length,
    enabledPlugins: plugins.filter((plugin) => plugin.enabled).length,
    read: 0,
    write: 0,
    admin: 0,
  };
  for (const method of manifest.methods) {
    counts[method.permission] += 1;
  }
  return counts;
}

export interface CapabilityFilter {
  tab: CapabilityTab;
  query?: string;
}

export interface CapabilityResult {
  tab: CapabilityTab;
  methods: CapabilityManifest['methods'];
  tools: CapabilityManifest['tools'];
  plugins: CatalogPluginRow[];
}

function needleOf(query: string | undefined): string {
  return (query ?? '').trim().toLowerCase();
}

/** 只过滤当前 tab，返回全部 tab 的空数组，便于 UI 共用渲染。 */
export function filterCapabilities(
  manifest: CapabilityManifest,
  pluginRows: readonly CatalogPluginRow[],
  { tab, query }: CapabilityFilter,
): CapabilityResult {
  const needle = needleOf(query);
  const methods =
    tab === 'methods'
      ? manifest.methods.filter((method) => !needle || method.name.toLowerCase().includes(needle))
      : [];
  const tools =
    tab === 'tools'
      ? manifest.tools.filter(
          (tool) =>
            !needle ||
            tool.name.toLowerCase().includes(needle) ||
            (tool.description ?? '').toLowerCase().includes(needle),
        )
      : [];
  const plugins =
    tab === 'plugins'
      ? pluginRows.filter(
          (plugin) =>
            !needle ||
            plugin.name.toLowerCase().includes(needle) ||
            plugin.id.toLowerCase().includes(needle),
        )
      : [];
  return { tab, methods, tools, plugins };
}

/** 方法按权限分组（read → write → admin），组内按名称排序。 */
export function groupMethodsByPermission(
  methods: readonly CapabilityManifest['methods'][number][],
): { permission: 'read' | 'write' | 'admin'; methods: CapabilityManifest['methods'] }[] {
  const order = ['read', 'write', 'admin'] as const;
  return order
    .map((permission) => ({
      permission,
      methods: methods
        .filter((method) => method.permission === permission)
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .filter((group) => group.methods.length > 0);
}

/** tab 上的计数文本（例如 `方法 · 42`）。 */
export function capabilityTabLabel(tab: CapabilityTab, counts: CapabilityCounts): string {
  if (tab === 'methods') return t('capabilities.tab.methodsCount', { count: counts.methods });
  if (tab === 'tools') return t('capabilities.tab.toolsCount', { count: counts.tools });
  return t('capabilities.tab.pluginsCount', {
    enabled: counts.enabledPlugins,
    total: counts.plugins,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * q-create-form-defaults B2：读 manifest 中某方法 params_schema 沿 path 的 `default` 注解。
 * 注解是后端运行时单源常量的投影（15.5）；旧 gateway 无注解 / manifest 未加载 ⇒
 * undefined ⇒ 调用方回落现态（空白 / 格式提示），不阻塞表单渲染。
 * 只读 configStore.capabilities 同一 resource，不造第二份 manifest 缓存（L-030）。
 */
export function schemaDefaultOf(
  manifest: CapabilityManifest | undefined,
  method: string,
  path: readonly string[],
): unknown {
  if (manifest === undefined) return undefined;
  const entry = manifest.methods.find((item) => item.name === method);
  let node: unknown = entry?.params_schema;
  for (const key of path) {
    if (!isRecord(node) || !isRecord(node.properties)) return undefined;
    node = node.properties[key];
  }
  return isRecord(node) && 'default' in node ? node.default : undefined;
}

/**
 * q-manifest-wave2 P1-2：manifest 可得 = 当前连接 `capabilities.list` 成功落地。
 * ToolPolicyControl 先例（status==='success' 才信）：loading/error 携带的旧 data
 * 不算可得——连接切换窗内旧节点清单不得用于预检（configStore 无跨连接 reset，
 * 成功闸是唯一防串台口径）。不可得 ⇒ undefined ⇒ 消费方回退方法级错误码判定。
 */
export function loadedManifest(
  state: ResourceState<CapabilityManifest> | undefined,
): CapabilityManifest | undefined {
  return state?.status === 'success' ? state.data : undefined;
}

/**
 * q-manifest-wave2 P1-2：方法级存在性预检（supportsToolPolicy 模式推广，
 * tool-policy.ts 先例）。manifest 不可得（null/undefined）→ false（不预判，
 * 交回 P0 收窄后的方法级错误码回退）；可得 → 方法不在清单 = true，消费方据此
 * 走禁用/解释态，免无效 RPC。只读 configStore 同一 resource（L-030 不造第二份缓存）。
 */
export function manifestMissingMethod(
  manifest: Pick<CapabilityManifest, 'methods'> | null | undefined,
  method: string,
): boolean {
  if (!manifest) return false;
  return !manifest.methods.some((entry) => entry.name === method);
}
