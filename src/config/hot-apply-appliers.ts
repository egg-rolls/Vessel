/**
 * `gateway.reload` 的 permission / tools / mcp applier（CONTRACT-hot-apply §4）。
 *
 * 每个 applier 是 `() => Promise<string[]>`：返回**要广播的差异摘要行**，
 * 由 `src/cli.ts` 注入到 `createGatewayReloadRunner({ appliers })`。
 * applier 之间互不依赖，可脱离 CLI 单独测试（见 `src/__tests__/hot-apply-appliers.test.ts`）。
 *
 * ## 语义边界
 *
 * - `permission`：对**所有存活 runtime** 调 `applyPermissionRules`（owner + 成员 ExecutionUnit）；
 *   下一轮工具调用即按新规则判定。已记住的 "always" 不受影响（core 语义）。
 * - `tools`：先在**旁路**注册到临时 host 求出目标工具集，再一次性替换真实宿主；
 *   注册失败只回滚已发生的差异，绝不留下半更新状态。
 * - `mcp`：engine 模式走既有全量对账 seam（`McpEngineShell.configure`）——live 配置全量
 *   servers 喂入，command/args/url/env/enabled 变更、新增、移除都热生效（worker 侧
 *   canonicalJSON diff：不变保留连接 / 变化重建 / 新增建连 / 移除关连接）；配置无变化
 *   零 RPC 零差异行。library 模式（无 shell）保留 enabled-only 旧路径（reconnect +
 *   enable/disable；新增仍 requires restart）。没有 MCP 控制面时不注册该 applier
 *   （请求即 `unknown reload scope`）。
 *
 * @module vessel/hot-apply-appliers
 */

import { canonicalJSON } from '@vessel-agent/engine-client';
import type { McpServerConfig } from '@vessel-agent/mcp-client';
import type {
  Guardrail,
  Hook,
  Plugin,
  PluginHost,
  ReadSideMasker,
  RuntimePermissionConfig,
  ToolDefinition,
} from '../../packages/core/src/index';
import type { McpControl, McpServerSummary } from '../plugin/mcp-wiring';
import { VESSEL_BRIDGE_GUARDRAIL_NAME, VESSEL_TOOL_NAME } from '../runtime/vessel-meta';
import type { AssembledPluginRegistrations } from './hot-apply-assembly';

/** 一条差异摘要（`scope: <detail>` 的一行文本） */
export type ApplierSummaryLine = string;

/** `permission` applier 的注入面 */
export interface PermissionApplierOptions {
  /** 重新读取配置（已通过校验）；失败抛错 */
  loadPermission: () => Promise<RuntimePermissionConfig>;
  /** 把规则应用到所有存活 runtime；返回实际生效的 runtime 数量 */
  apply: (rules: RuntimePermissionConfig) => Promise<number>;
}

/**
 * 规则 → 人类可读差异行。
 *
 * 只描述「配置里显式出现了什么」，不猜工具的实际判定：`default` 变化用单独一行，
 * 两个数组按加入 / 移除逐条列出（`+` / `-`）。
 */
export function describePermissionRules(
  before: RuntimePermissionConfig | undefined,
  after: RuntimePermissionConfig,
): ApplierSummaryLine[] {
  const lines: ApplierSummaryLine[] = [];
  const beforeDefault = before?.default;
  if (after.default !== undefined && after.default !== beforeDefault) {
    lines.push(`permission: default ${after.default}`);
  }
  const beforeAuto = new Set(before?.autoApprove ?? []);
  const afterAuto = new Set(after.autoApprove ?? []);
  for (const name of afterAuto) {
    if (!beforeAuto.has(name)) lines.push(`permission: ${name} auto allow`);
  }
  for (const name of beforeAuto) {
    if (!afterAuto.has(name)) lines.push(`permission: ${name} no longer auto allow`);
  }
  const beforeNever = new Set(before?.neverAutoApprove ?? []);
  const afterNever = new Set(after.neverAutoApprove ?? []);
  for (const name of afterNever) {
    if (!beforeNever.has(name)) lines.push(`permission: ${name} always ask`);
  }
  for (const name of beforeNever) {
    if (!afterNever.has(name)) lines.push(`permission: ${name} no longer always ask`);
  }
  return lines;
}

export interface PermissionApplierState {
  /** 上一次应用（或启动时）的规则；用于算差异。可变。 */
  current?: RuntimePermissionConfig;
}

/**
 * 构造 `permission` applier。
 *
 * 先算差异再应用：没有任何变化时仍然应用（幂等，成本低），但摘要为空，
 * 不会给用户/模型发无意义通知。
 */
export function createPermissionApplier(
  options: PermissionApplierOptions,
  state: PermissionApplierState = {},
): () => Promise<ApplierSummaryLine[]> {
  return async () => {
    const next = await options.loadPermission();
    const lines = describePermissionRules(state.current, next);
    const applied = await options.apply(next);
    // 应用成功才更新基线：失败时保留旧值，下一次仍能报出差异。
    state.current = next;
    if (applied === 0) {
      lines.push('permission: no live runtime (applies at next start)');
    }
    return lines;
  };
}

// ── tools ────────────────────────────────────────

/**
 * 本 applier 实际管辖的插件工具名（启动装配产出）。
 *
 * 宿主上还有非插件来源的工具，必须排除：
 * - `agent` / `ask` 由入口按能力注册，不属于插件配置；
 * - `vessel` 由装配层注册（控制面桥，P1 单工具面），同属入口注册；
 * - MCP 工具由 `mcp` applier 管理（`toolSource` 非 null）。
 *
 * 用它们初始化管辖域，之后的 tools reload 才不会把自己的工具判成 `removed`。
 */
export function pluginManagedToolNames(
  host: PluginHost,
  mcp?: { toolSource(name: string): unknown },
): string[] {
  return host
    .listTools()
    .map((tool) => tool.name)
    .filter(
      (name) =>
        name !== 'agent' &&
        // `ask` 是入口注册的内置工具；`ask_user` 是它的历史名（0.52 前），
        // 外部插件或旧装配仍可能带着旧名，一并排除，免得被当成插件工具管理。
        name !== 'ask' &&
        name !== 'ask_user' &&
        // `notify` 是 q-human-notify P1 镜像 ask 的入口条件工具
        // （tenant-runtime-factory.ts:1024 registerAskUser && ui.notify!==false），
        // 非 config 插件来源，热应用目标集（assemblePluginRegistrations）不含它，
        // D1 同口径豁免——不豁免则每次 tools reload 把它误判 `removed` 移除。
        name !== 'notify' &&
        name !== VESSEL_TOOL_NAME &&
        (mcp?.toolSource(name) ?? null) === null,
    );
}

/**
 * 本 applier 实际管辖的插件 guardrail 名（启动装配产出）。
 *
 * 宿主上还有非插件来源的 core guardrail，必须排除：
 * - `vessel-bridge` 由装配层注册（bootstrap，vessel call_tool fail-closed 翻译桥，
 *   C-05 配对），不属于插件配置。旁路目标集只由插件 install 组装、永不含它，
 *   不排除则每次热应用都把它判成 `removed` 注销（ISSUE-PL5-1，与 tools 面 D1 同构）。
 *
 * 与 `pluginManagedToolNames` 排除入口注册工具同口径：只增删插件来源的面。
 */
export function pluginManagedGuardrailNames(host: PluginHost): string[] {
  return host
    .getGuardrails()
    .map((guardrail) => guardrail.name)
    .filter((name) => name !== VESSEL_BRIDGE_GUARDRAIL_NAME);
}

/**
 * 工具定义的稳定签名：旁路重新装配出来的定义对象总是新的引用，
 * 只有内容真的不同才算「刷新」，否则每次配置写入都会重注册全部插件工具。
 */
function toolSignature(definition: ToolDefinition): string {
  return JSON.stringify([
    definition.name,
    definition.description,
    definition.inputSchema,
    typeof definition.checkPermission === 'function',
  ]);
}

// ── registrations（tool / hook / guardrail / readSideMasker 全注册面差量） ──────────

/**
 * 一个注册面的差量 / 应用适配器（q-plugin-lifecycle §6.3）。把四面统一成
 * 「按名增删改 + 回滚」，避免每个面各写一份差量逻辑。`unregister` 返回 undefined
 * 表示宿主不支持注销该面 → 该面降级「只增不删」。
 */
interface RegistrationFace<T> {
  label: string;
  target: T[];
  current: () => T[];
  name: (item: T) => string;
  register: (item: T) => void;
  unregister?: (name: string) => boolean;
  managed: Set<string>;
  /** 内容签名（可选）：同名且签名变了也算刷新；缺省只按 keyChanged 刷新。 */
  signature?: (item: T) => string;
}

/** 管辖域（插件来源的注册面名；非插件来源如 notice hook / agent / MCP 不在内）。 */
export interface ManagedRegistrationNames {
  tools: Set<string>;
  hooks: Set<string>;
  guardrails: Set<string>;
  maskers: Set<string>;
}

export interface RegistrationsApplierOptions {
  host: PluginHost;
  /** 旁路装配目标集（fresh 新实例 + per-plugin 注册面名）。抛错时不做任何变更。 */
  computeTarget: () => Promise<AssembledPluginRegistrations>;
  managed: ManagedRegistrationNames;
  /**
   * 当前生效的插件实例（插件名 → 实例）。启动用 bundle.plugins 初始化；热应用采纳
   * 新实例 / dispose 旧实例都在这里记账。只含本 applier 管辖的插件（provider / 工厂
   * 不经此路径），故 dispose 不会误伤结构性插件。
   */
  liveInstances: Map<string, Plugin>;
  /** 插件安装配置摘要（变了 → 管辖注册面整体刷新）。 */
  targetKey?: () => Promise<string> | string;
  previousKey?: { value?: string };
}

export interface RegistrationsApplyResult {
  summaries: ApplierSummaryLine[];
  /** 采纳为新 live 实例的插件名（新增 / 配置刷新）。 */
  adopted: string[];
  /** dispose 掉的旧实例插件名（移除 / 被刷新替换 / 未采纳的旁路新实例）。 */
  disposed: string[];
}

/** 安全 dispose（best-effort，不掩盖原始错误）。 */
async function disposePlugin(plugin: Plugin | undefined): Promise<void> {
  if (plugin === undefined || typeof plugin.dispose !== 'function') return;
  try {
    await plugin.dispose();
  } catch {
    // dispose 失败不阻断热应用；实例已被摘除注册面，残留由重启清理。
  }
}

/**
 * 全注册面差量热应用（q-plugin-lifecycle §6.3）。
 *
 * 一个插件的 tool / hook / guardrail / readSideMasker **整体**增删改 —— 消除
 * 「pii_reveal 工具进了但脱敏 guardrail / masker 没进」的危险半态。顺序保证
 * 「要么全成、要么回到原状」：旁路求目标集 → 先注销 removed/updated 再注册 added/updated
 * → 任一步失败按记录逆序回滚。注册成功后才做实例采纳 / dispose（回滚不 dispose）。
 *
 * 实例生命周期（R-C）：新增 / 配置刷新的插件采纳旁路 fresh 实例并 dispose 旧实例；
 * 被移除的插件 dispose 旧实例；未变化的插件保留旧实例、dispose 旁路那份未采纳的新实例
 * （旁路 install 起的 watcher 等副作用随之清理，不泄漏）。
 */
export async function applyRegistrations(
  options: RegistrationsApplierOptions,
): Promise<RegistrationsApplyResult> {
  const host = options.host;
  const target = await options.computeTarget();

  const key = await options.targetKey?.();
  const keyChanged =
    key !== undefined && options.previousKey !== undefined && options.previousKey.value !== key;
  if (options.previousKey !== undefined && key !== undefined) options.previousKey.value = key;

  const faces: RegistrationFace<unknown>[] = [
    {
      label: 'tools',
      target: target.tools,
      current: () => host.listTools(),
      name: (item) => (item as ToolDefinition).name,
      register: (item) => host.registerTool(item as ToolDefinition),
      unregister: host.unregisterTool?.bind(host),
      managed: options.managed.tools,
      signature: (item) => toolSignature(item as ToolDefinition),
    },
    {
      label: 'hooks',
      target: target.hooks,
      current: () => host.getHooks(),
      name: (item) => (item as Hook).name,
      register: (item) => host.registerHook(item as Hook),
      unregister: host.unregisterHook?.bind(host),
      managed: options.managed.hooks,
    },
    {
      label: 'guardrails',
      target: target.guardrails,
      current: () => host.getGuardrails(),
      name: (item) => (item as Guardrail).name,
      register: (item) => host.registerGuardrail(item as Guardrail),
      unregister: host.unregisterGuardrail?.bind(host),
      managed: options.managed.guardrails,
    },
    {
      label: 'maskers',
      target: target.readSideMaskers,
      current: () => [...(host.getReadSideMaskers?.() ?? [])],
      name: (item) => (item as ReadSideMasker).name,
      register: (item) => host.registerReadSideMasker?.(item as ReadSideMasker),
      unregister: host.unregisterReadSideMasker?.bind(host),
      managed: options.managed.maskers,
    },
  ];

  // 每面的增删改 + 回滚记录。
  const plan = faces.map((face) => {
    const targetByName = new Map(face.target.map((item) => [face.name(item), item]));
    const currentByName = new Map(face.current().map((item) => [face.name(item), item]));
    const added = [...targetByName.keys()].filter((name) => !currentByName.has(name));
    const removed = [...currentByName.keys()].filter(
      (name) => !targetByName.has(name) && face.managed.has(name),
    );
    const updated = [...targetByName.keys()].filter((name) => {
      const existing = currentByName.get(name);
      const next = targetByName.get(name);
      if (existing === undefined || next === undefined) return false;
      if (!face.managed.has(name)) return false;
      if (existing === next) return false;
      if (keyChanged) return true;
      return face.signature !== undefined && face.signature(existing) !== face.signature(next);
    });
    return { face, targetByName, currentByName, added, removed, updated };
  });

  const anyChange = plan.some((p) => p.added.length + p.removed.length + p.updated.length > 0);

  // 实例采纳 / dispose 计划（与注册面差量独立记账，注册成功后才执行）。
  const targetPluginNames = new Set(target.names);
  const adopted: string[] = [];
  const disposed: string[] = [];
  const instanceOps: Array<() => Promise<void>> = [];
  for (const assembled of target.plugins) {
    const old = options.liveInstances.get(assembled.name);
    const isNew = old === undefined;
    if (isNew || keyChanged) {
      // 新增 / 配置刷新：采纳 fresh 实例，dispose 旧实例。
      instanceOps.push(async () => {
        options.liveInstances.set(assembled.name, assembled.instance);
        if (old !== undefined && old !== assembled.instance) {
          await disposePlugin(old);
          disposed.push(assembled.name);
        }
        adopted.push(assembled.name);
      });
    } else {
      // 未变化：保留旧实例，dispose 旁路那份未采纳的新实例（清理其 install 副作用）。
      instanceOps.push(async () => {
        if (assembled.instance !== old) {
          await disposePlugin(assembled.instance);
          disposed.push(assembled.name);
        }
      });
    }
  }
  for (const [name, old] of options.liveInstances) {
    if (targetPluginNames.has(name)) continue;
    // 被移除的插件：dispose 旧实例（注册面已在差量里摘掉）。
    instanceOps.push(async () => {
      options.liveInstances.delete(name);
      await disposePlugin(old);
      disposed.push(name);
    });
  }

  if (!anyChange && instanceOps.length === 0) {
    return { summaries: [], adopted, disposed };
  }

  // 回滚记录：每面注销了什么（恢复）+ 注册了什么（撤销）。
  const unregistered: Array<{ face: RegistrationFace<unknown>; item: unknown }> = [];
  const registered: Array<{ face: RegistrationFace<unknown>; name: string }> = [];
  const rollback = (): void => {
    for (const { face, name } of registered.splice(0).reverse()) {
      try {
        face.unregister?.(name);
      } catch {
        // best-effort
      }
    }
    for (const { face, item } of unregistered.splice(0).reverse()) {
      try {
        face.register(item);
      } catch {
        // best-effort
      }
    }
  };

  const summaries: ApplierSummaryLine[] = [];
  try {
    for (const { face, targetByName, currentByName, added, removed, updated } of plan) {
      const toUnregister = [...new Set([...removed, ...updated])];
      const degraded = face.unregister === undefined;
      const toRegister = degraded ? added : [...added, ...updated];
      if (!degraded) {
        for (const name of toUnregister) {
          const existing = currentByName.get(name);
          const removable = face.unregister?.(name) ?? false;
          if (removable && existing !== undefined) unregistered.push({ face, item: existing });
        }
      }
      for (const name of toRegister) {
        const item = targetByName.get(name);
        if (item === undefined) continue;
        face.register(item);
        registered.push({ face, name });
      }
      // 管辖域并入本次目标名（后续 reload 才能把消失的名判成 removed）。
      for (const name of targetByName.keys()) face.managed.add(name);
      if (added.length + removed.length + updated.length > 0) {
        // 注册面摘要冠 `config:`（q-env-notice-dedup P3，B-3 保审计不抑制）：这是「配置
        // 已热应用」的审计事实，归 config 语义（EU appendToolSurfaceNotice 注释声称的分界）。
        // 工具面变更本身（名字 + description）由 EU tools 卡专职回答，不在这里重复。
        summaries.push(`config: ${face.label} +${added.length} -${removed.length}`);
        if (removed.length > 0)
          summaries.push(`config: ${face.label} removed ${removed.join(', ')}`);
        if (added.length > 0) summaries.push(`config: ${face.label} added ${added.join(', ')}`);
        if (updated.length > 0)
          summaries.push(`config: ${face.label} refreshed ${updated.join(', ')}`);
        if (degraded && toUnregister.length > 0) {
          summaries.push(
            `config: ${face.label} kept ${toUnregister.join(', ')} (restart to remove)`,
          );
        }
      }
    }
  } catch (error) {
    rollback();
    throw new Error(
      `tools_hot_apply_failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 注册面全部成功 → 执行实例采纳 / dispose（回滚路径不会到这里）。
  for (const op of instanceOps) await op();

  return { summaries, adopted, disposed };
}

// ── mcp ──────────────────────────────────────────

/** MCP enable/disable 的最小控制面（现有插件未提供时由装配层补齐） */
export interface McpServerToggle {
  enable(name: string): Promise<void>;
  disable(name: string): Promise<void>;
}

/**
 * enable / disable 的最小实现（契约 §4：现有插件没有该能力时）。
 *
 * disable = 断开该 server 的连接 + 注销它注册的工具；enable = 重新连接（复用
 * `reconnect`，它会在连接成功后重新注册工具）。`tools` 取连接前的状态快照。
 */
export function createMcpServerToggle(options: {
  control: McpControl;
  plugin: {
    reconnect?(name: string): Promise<unknown>;
    getServer?(name: string): McpServerSummary | undefined;
    listServers?(): McpServerSummary[];
  };
  host: PluginHost;
  /** 关闭连接（插件扩展点；缺省只有 reconnect 时 disable 仅注销工具） */
  closeServer?: (name: string) => Promise<void>;
}): McpServerToggle {
  const toolNamesFor = (name: string): string[] => {
    const summary =
      options.plugin.getServer?.(name) ??
      options.plugin.listServers?.().find((server) => server.name === name);
    return summary?.tools ?? [];
  };

  return {
    async disable(name) {
      const tools = toolNamesFor(name);
      await options.closeServer?.(name);
      for (const tool of tools) options.host.unregisterTool?.(tool);
    },
    async enable(name) {
      // reconnect 成功后会重新注册工具；已连接时是幂等重连。
      await options.control.reconnect(name);
    },
  };
}

export interface McpApplierOptions {
  control: McpControl;
  /** enable / disable 实现；缺省时只支持 reconnect 语义（配置启用项重连） */
  toggle?: McpServerToggle;
  /** 重新读取配置里各 server 的 `enabled`（server 名 → enabled） */
  desiredEnabled: () => Promise<Record<string, boolean>>;
  /**
   * 全量对账 seam（engine 模式 `McpEngineShell.configure`，q-mcp-hot-apply-stale-config A）。
   * 与 `desiredServers` 同时在位 → 走 configure 路径（变更/新增/移除全热生效）；
   * 缺任一 → legacy enabled-only 路径（library 模式）。
   */
  configure?: (servers: McpServerConfig[]) => Promise<void>;
  /** 重新读取全量 mcp_servers（resolveMcpServers 口径：排序、enabled:false 也含） */
  desiredServers?: () => Promise<McpServerConfig[]>;
  /** 装配期 servers 快照（configure 路径初始指纹；缺省则首次热应用会把既有 server 全报新增） */
  initialServers?: McpServerConfig[];
}

/**
 * legacy enabled-only 路径（library 模式；engine 模式走 createMcpApplier 的 configure 对账）：
 * connected 且应启用 → 不动；disabled 且应启用 → enable；应禁用 → disable；failed 且应启用 → 重连一次。
 */
export async function applyMcp(options: McpApplierOptions): Promise<ApplierSummaryLine[]> {
  const desired = await options.desiredEnabled();
  const servers = await options.control.list();
  const lines: ApplierSummaryLine[] = [];

  for (const server of servers) {
    const want = desired[server.name] !== false;
    if (want && server.status === 'disabled') {
      if (options.toggle === undefined) {
        lines.push(`mcp: ${server.name} enable unsupported`);
        continue;
      }
      await options.toggle.enable(server.name);
      lines.push(`mcp: ${server.name} enabled`);
      continue;
    }
    if (!want && server.status !== 'disabled') {
      if (options.toggle === undefined) {
        lines.push(`mcp: ${server.name} disable unsupported`);
        continue;
      }
      await options.toggle.disable(server.name);
      lines.push(`mcp: ${server.name} disabled`);
      continue;
    }
    if (want && server.status === 'failed') {
      // 失败项重连一次（transient 失败恢复）。注意：reconnect 用装配期捕获的 config，
      // command/url 变更在本路径不生效——engine 模式走 configure 全量对账（见 createMcpApplier）。
      await options.control.reconnect(server.name);
      lines.push(`mcp: ${server.name} reconnected`);
    }
  }

  // legacy 路径（library 模式）：配置新增但插件里还没建的 server 只能重启生效，明确报出来。
  // engine 模式 configure 对账覆盖新增（worker 建连 + host 注册），不走本行。
  const known = new Set(servers.map((server) => server.name));
  for (const name of Object.keys(desired)) {
    if (!known.has(name)) lines.push(`mcp: ${name} requires restart (not loaded)`);
  }
  return lines;
}

/**
 * configure 路径差异行：比较上次成功应用的 servers 快照与本次 live 配置。
 * 只描述配置事实（added / removed / enabled / disabled / reconfigured + 变更键）；
 * 建连结果由 worker warn 日志 + mcp.server.failed 事件承载，不在摘要行重复。
 */
function describeMcpConfigChanges(
  before: McpServerConfig[],
  after: McpServerConfig[],
): ApplierSummaryLine[] {
  const lines: ApplierSummaryLine[] = [];
  const beforeByName = new Map(before.map((server) => [server.name, server]));
  const afterNames = new Set(after.map((server) => server.name));
  for (const server of after) {
    const old = beforeByName.get(server.name);
    if (old === undefined) {
      lines.push(`mcp: ${server.name} added (hot-applied)`);
      continue;
    }
    if (canonicalJSON(old) === canonicalJSON(server)) continue;
    const keys = new Set([...Object.keys(old), ...Object.keys(server)]);
    const changed = [...keys].filter(
      (key) =>
        canonicalJSON((old as unknown as Record<string, unknown>)[key]) !==
        canonicalJSON((server as unknown as Record<string, unknown>)[key]),
    );
    if (changed.length === 1 && changed[0] === 'enabled') {
      lines.push(`mcp: ${server.name} ${server.enabled === false ? 'disabled' : 'enabled'}`);
      continue;
    }
    lines.push(`mcp: ${server.name} reconfigured (${changed.sort().join(', ')})`);
  }
  for (const name of beforeByName.keys()) {
    if (!afterNames.has(name)) lines.push(`mcp: ${name} removed`);
  }
  return lines;
}

export function createMcpApplier(options: McpApplierOptions): () => Promise<ApplierSummaryLine[]> {
  // configure 路径快照：上次成功应用的 servers（指纹与 worker configure diff 同一
  // canonicalJSON 口径）。无关 config 编辑 → mcpServers 无变化 → 零 RPC 零差异行
  // （消灭旧路径「任何编辑都重连 failed 项」的 ENOENT 噪声）。
  let lastApplied: McpServerConfig[] | undefined = options.initialServers;
  return async () => {
    const { configure, desiredServers } = options;
    if (configure === undefined || desiredServers === undefined) return applyMcp(options);
    const desired = await desiredServers();
    if (lastApplied !== undefined && canonicalJSON(desired) === canonicalJSON(lastApplied)) {
      return [];
    }
    const before = lastApplied ?? [];
    // configure 抛错（engine 不可用/超时）→ 不吞：reload runner 折进本 scope 失败行；
    // 快照不前进，下次热应用重试同一份 desired。
    await configure(desired);
    lastApplied = desired;
    return describeMcpConfigChanges(before, desired);
  };
}
