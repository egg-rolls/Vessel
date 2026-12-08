/**
 * 订阅控制面端口实现（q-sub-unify-p2 M7；q-subscription-control B3 additive；
 * q-subscription-lifecycle B1 additive：S3 死目标真删 + §14 bulkRemove 单源路径）。
 *
 * ⚠ AP-1/Q4（b2.3·2026-12-08）：`subscription.*` 已加**归属闸**——仅 human/owner 传输与
 * agent 自身（`agent_id===principal.agent_id`）可用；**in-process 桥面（`connection==='local'`
 * 且无 owner 身份）一律 forbidden**。因此 **`vessel op=rpc subscription.*` 这类桥面调用不再
 * 可用**（含 main 与所有 agent）；agent 侧请走 `subscribe` 工具（进程内 per-session store 直改，
 * 不经该 RPC）。本端口仍服务于 human/owner 传输（WebUI/CLI 经 http/ws）与 agent 自指调用。
 *
 * vessel op=rpc subscription.list/mute/unmute/add/remove/catalog 的装配侧实现：
 * 注册表唯一真相源是 doc-subscription 插件 store——经静音镜像桥 attach 的**同一实例**
 * （per-session 串行链单写者，无第二实例竞态）；agent_id → 当前 primary body session 经
 * agent-events-bridge sessionOf（P1 晚绑定范式）。
 *
 * 语义与 subscribe 工具同口径（§4.4 / D-4）：隐式源 mute=写 muted 条目（lazy D3），
 * unmute=删条目恢复无条目=on；agent 源 mute 保留 friend/显式条目，unmute 清 muted
 * （纯隐式无 friend 空条目删除）。模型本地订阅仍走 subscribe 工具（RPC 只控制面）。
 *
 * q-subscription-control（设计 q-member-depth-subscription §3.1/§3.2）：
 * - add/remove：显式源（file/health/script/agent/team-log）增删；校验单源——
 *   resolveTarget 复用源 facade（sources.ts）/工具面 prepare* 纯函数，不造第二套。
 * - 指针一致性（D-4）：RPC 写经 store.mutate 第三参 memberId 同步维护成员指针
 *   （现态 hook 路径同款 best-effort 语义）——修「成员从未跑 run 时 RPC add 的订阅
 *   首次 rotate 丢失」。复用既有 memberId 参数，不新增 store API（reuse-first）。
 * - catalog：可订目标目录（发现面，全局投影）；L-073 表层只读元数据有界；
 *   script 池只投影名+调度摘要，不暴露命令全文（D-10 fail-closed）；
 *   与 P4 introspect（已注册 notice 源管理）正交不预支（D-11）。
 * - 订阅不沿 ownership 传播（D-9）：本端口只按 agent_id 定位该成员自己的注册表，
 *   无任何 parent/owner 链聚合逻辑（现态即如此，零改动确认）。
 *
 * @module vessel/subscription-rpc-port
 */

import {
  type AddOutcome,
  agentSource,
  agentSubscriptionKey,
  BUS_SUBSCRIPTION_SCOPES,
  busSubscriptionKey,
  directorySource,
  directorySubscriptionKey,
  disarmRemovedScripts,
  evaluateTargetDeath,
  fileSource,
  healthSource,
  implicitSubscriptionKey,
  isValidAgentTarget,
  isValidBusScope,
  isValidDirectoryTarget,
  isValidImplicitTarget,
  isValidScriptName,
  isValidTeamLogTarget,
  liveConfigOf,
  parseBulkFilter,
  prepareAgentEntry,
  prepareDirectoryEntry,
  prepareEntry,
  prepareHealthEntry,
  prepareScriptEntry,
  prepareTeamLogEntry,
  removeSubscriptionEntry,
  runBulkRemove,
  type SessionSubscriptionState,
  SOURCE_LEVEL_IMPLICIT_SOURCES,
  type SubscribeToolDeps,
  type SubscriptionBulkOutcome,
  type SubscriptionEntry,
  scriptFlightKey,
  scriptSubscriptionKey,
  subscriptionId,
  teamLogSubscriptionKey,
  tierOf,
} from '@vessel-agent/doc-subscription';
import { RpcError } from '@vessel-agent/serve';
import type { VesselConfig } from '../../packages/config/src/index';
import type { AgentControlLike } from '../../packages/serve/src/agent-control';
import type {
  SubscriptionAddResult,
  SubscriptionBulkFilterParams,
  SubscriptionBulkResult,
  SubscriptionCatalogResult,
  SubscriptionEntrySnapshot,
  SubscriptionListResult,
  SubscriptionMuteResult,
  SubscriptionPort,
  SubscriptionRemoveResult,
} from '../../packages/serve/src/gateway/methods/subscription';
import type { TeamControlLike } from '../../packages/serve/src/team-control';
import { loadNodeRegistry, synthesizeImplicitNode } from '../gateway/node-registry';
import { agentEventsPort } from './agent-events-bridge';
import { attachedSubscriptionControl, attachedSubscriptionStore } from './subscription-mute-bridge';

/** catalog 有界上限（L-073 表层；roster 分页先例） */
const CATALOG_MAX_AGENTS = 200;
const CATALOG_MAX_TEAMS = 100;

/** catalog 宿主知识（装配 feature 注入；惰性 getter，ADR-107 决策 4） */
export interface SubscriptionCatalogContext {
  /** 应用数据目录（nodes.json 注册表所在） */
  dataDir: string;
  /** 活配置（隐式单节点合成用） */
  liveConfig: () => VesselConfig;
  /** 成员控制面（晚绑定；viewer 过滤 private） */
  agent: () => AgentControlLike | undefined;
  /** team 控制面（晚绑定；可见 team 清单） */
  teams: () => TeamControlLike | undefined;
}

/** 解析 agent 当前 primary session（未绑定 / 未知成员 ⇒ not_found）。 */
async function resolveSession(agentId: string): Promise<string> {
  const sessionId = await agentEventsPort.sessionOf(agentId);
  if (sessionId === undefined) {
    throw new RpcError('not_found', `unknown agent or no primary body: ${agentId}`);
  }
  return sessionId;
}

/** 取 attach 的 store（插件未装 ⇒ not_supported）。 */
function requireStore() {
  const store = attachedSubscriptionStore();
  if (store === undefined) {
    throw new RpcError('not_supported', 'doc-subscription store is not attached');
  }
  return store;
}

/** 取 attach 的控制面工具 deps（旧装配未带 ⇒ not_supported）。 */
function requireControl(): SubscribeToolDeps {
  const deps = attachedSubscriptionControl();
  if (deps === undefined) {
    throw new RpcError('not_supported', 'doc-subscription control deps are not attached');
  }
  return deps;
}

/** 校验 source/target → 注册表键（与工具面同口径；mute/unmute 用，含隐式源）。 */
function resolveKey(source: string, target: string | undefined): string {
  if (source === 'inbox' || source === 'bash-job') {
    const resolved = target ?? '*';
    if (!isValidImplicitTarget(resolved)) {
      throw new RpcError('invalid_params', `source:${source} target must be "*"`, { target });
    }
    return implicitSubscriptionKey(source);
  }
  if (source === 'bus') {
    if (target === undefined || !isValidBusScope(target)) {
      throw new RpcError('invalid_params', 'source:bus requires a scope target', { target });
    }
    return busSubscriptionKey(target);
  }
  if (source === 'agent') {
    if (target === undefined || !isValidAgentTarget(target)) {
      throw new RpcError('invalid_params', 'source:agent requires an agent target', { target });
    }
    return agentSubscriptionKey(target);
  }
  if (source === 'team-log') {
    if (target === undefined || !isValidTeamLogTarget(target)) {
      throw new RpcError('invalid_params', 'source:team-log requires a team target', { target });
    }
    return teamLogSubscriptionKey(target);
  }
  if (source === 'directory') {
    // F3 D1：单目标 '*'（缺省即 '*'，与工具面 add 同口径）。
    const resolved = target ?? '*';
    if (!isValidDirectoryTarget(resolved)) {
      throw new RpcError('invalid_params', 'source:directory target must be "*"', { target });
    }
    return directorySubscriptionKey();
  }
  throw new RpcError('invalid_params', `unsupported source: ${source}`, { source });
}

/** 显式源集合（add/remove 只收这些；隐式源增删走 mute/unmute）。 */
const EXPLICIT_SOURCES = ['file', 'health', 'script', 'agent', 'team-log', 'directory'] as const;
type ExplicitSource = (typeof EXPLICIT_SOURCES)[number];

function isExplicitSource(source: string): source is ExplicitSource {
  return (EXPLICIT_SOURCES as readonly string[]).includes(source);
}

/**
 * 显式源校验单源（q-subscription-control）：resolveTarget 复用源 facade
 * （sources.ts 纯委托现态校验）；script 源 facade ctx 是 detect 参数族
 * （与校验无关），直接用其委托的同一份纯函数（isValidScriptName +
 * scriptSubscriptionKey）；team-log 无 facade，用工具面同款纯函数。不造第二套校验。
 */
async function resolveExplicitKey(
  source: ExplicitSource,
  target: string,
  deps: SubscribeToolDeps,
): Promise<string> {
  if (source === 'team-log') {
    const trimmed = target.trim();
    if (!isValidTeamLogTarget(trimmed)) {
      throw new RpcError('invalid_params', 'source:team-log requires a team target', { target });
    }
    return teamLogSubscriptionKey(trimmed);
  }
  if (source === 'script') {
    const trimmed = target.trim();
    if (!isValidScriptName(trimmed)) {
      throw new RpcError('invalid_params', 'source:script invalid_name', { target });
    }
    return scriptSubscriptionKey(trimmed);
  }
  if (source === 'directory') {
    // F3 D1：facade resolveTarget 单源（空 target 归一 '*'，与工具面同口径；
    // ctx 与校验无关——resolveTarget 不消费 detect 上下文，占位 sessionId 即可）。
    const trimmed = target.trim();
    const resolution = await directorySource.resolveTarget(trimmed === '' ? '*' : trimmed, {
      sessionId: '',
    });
    if (!resolution.ok) {
      throw new RpcError('invalid_params', `source:directory ${resolution.error}`, { target });
    }
    return resolution.key;
  }
  // file/health/agent facade 的 TContext = BeforeLlmHookDeps（与 SubscribeToolDeps 同形）；
  // file 校验段读活 config（与工具面 liveConfigOf 同口径）。
  const resolution = await (source === 'file'
    ? fileSource.resolveTarget(target, { ...deps, config: liveConfigOf(deps) })
    : source === 'health'
      ? healthSource.resolveTarget(target, deps)
      : agentSource.resolveTarget(target, deps));
  if (!resolution.ok) {
    throw new RpcError('invalid_params', `source:${source} ${resolution.error}`, { target });
  }
  return resolution.key;
}

/** prepare* 拒绝 reason → 稳定 RPC 码（与工具面文案同源，不另立语义）。 */
function rejectAdd(source: string, target: string, outcome: AddOutcome): never {
  const reason = outcome.reason ?? 'invalid';
  if (reason === 'not_found') {
    throw new RpcError('not_found', `source:${source} target not found: ${target}`, { reason });
  }
  if (reason === 'not_your_team') {
    throw new RpcError('forbidden', `source:${source} not your team: ${target}`, { reason });
  }
  if (reason === 'team_log_unavailable') {
    throw new RpcError('not_supported', `source:${source} team log unavailable: ${target}`, {
      reason,
    });
  }
  throw new RpcError('invalid_params', `source:${source} ${reason}`, { reason, target });
}

/** 新建隐式 muted 条目（lazy D3：静音才物化）。 */
function implicitMutedEntry(
  key: string,
  source: SubscriptionEntry['source'],
  target: string,
): SubscriptionEntry {
  return {
    id: subscriptionId(key),
    path: target,
    input: target,
    source,
    rev: '',
    notified_rev: '',
    seen_rev: '',
    size: 0,
    mtime_ms: 0,
    notified_at: 0,
    seen_at: 0,
    origin: 'implicit',
    reads: [],
    muted: true,
  };
}

/** 状态投影（entries + 隐式默认态；纯读不物化）。 */
function project(state: SessionSubscriptionState): SubscriptionListResult {
  const entries: SubscriptionEntrySnapshot[] = Object.entries(state.subscriptions).map(
    ([key, entry]) => ({
      key,
      source: entry.source ?? 'file',
      target: entry.path,
      muted: entry.muted === true,
      origin: entry.origin ?? 'manual',
      rev: entry.rev,
      // tier 分账投影（B2 additive）：tierOf 单源派生，与工具面 list / 面板同值。
      tier: tierOf(entry),
      ...(entry.friend !== undefined ? { friend: entry.friend } : {}),
    }),
  );
  const implicit = [
    ...SOURCE_LEVEL_IMPLICIT_SOURCES.map((source) => ({
      source,
      target: '*',
      muted: state.subscriptions[implicitSubscriptionKey(source)]?.muted === true,
    })),
    ...BUS_SUBSCRIPTION_SCOPES.map((scope) => ({
      source: 'bus',
      target: scope,
      muted: state.subscriptions[busSubscriptionKey(scope)]?.muted === true,
    })),
  ];
  return { session_id: state.session_id, entries, implicit };
} /** 装配注入 serve 两面（gateway opts / feature collector）的端口实现。 */
export function createSubscriptionRpcPort(
  catalogContext?: SubscriptionCatalogContext,
): SubscriptionPort {
  return {
    async list(agentId?: string): Promise<SubscriptionListResult> {
      const store = requireStore();
      if (agentId === undefined) {
        // 无 agent 入参：只投影隐式默认态（无 session 上下文）。
        return {
          entries: [],
          implicit: [
            ...SOURCE_LEVEL_IMPLICIT_SOURCES.map((source) => ({
              source,
              target: '*',
              muted: false,
            })),
            ...BUS_SUBSCRIPTION_SCOPES.map((scope) => ({
              source: 'bus',
              target: scope,
              muted: false,
            })),
          ],
        };
      }
      const sessionId = await resolveSession(agentId);
      return project(await store.load(sessionId));
    },

    async mute(agentId: string, source: string, target?: string): Promise<SubscriptionMuteResult> {
      const store = requireStore();
      const key = resolveKey(source, target);
      const sessionId = await resolveSession(agentId);
      // 指针一致性（D-4）：第三参 memberId ⇒ 落盘同链同步成员指针（best-effort）。
      await store.mutate(
        sessionId,
        (state) => {
          const existing = state.subscriptions[key];
          if (existing?.muted === true) return undefined;
          state.subscriptions[key] =
            existing !== undefined
              ? { ...existing, muted: true }
              : implicitMutedEntry(
                  key,
                  source as SubscriptionEntry['source'],
                  source === 'bus' || source === 'agent' || source === 'team-log'
                    ? (target ?? '')
                    : source === 'directory'
                      ? (target ?? '*')
                      : '*',
                );
          return state;
        },
        agentId,
      );
      return { key, muted: true };
    },

    async unmute(
      agentId: string,
      source: string,
      target?: string,
    ): Promise<SubscriptionMuteResult> {
      const store = requireStore();
      const key = resolveKey(source, target);
      const sessionId = await resolveSession(agentId);
      await store.mutate(
        sessionId,
        (state) => {
          const existing = state.subscriptions[key];
          if (existing === undefined || existing.muted !== true) return undefined;
          if (source === 'agent' || source === 'team-log' || source === 'directory') {
            // 纯隐式空条目（无 friend / 无观察游标）⇒ 删除恢复静息态；否则清 muted 保留。
            if (
              existing.origin === 'implicit' &&
              existing.friend === undefined &&
              existing.rev === ''
            ) {
              delete state.subscriptions[key];
            } else {
              const { muted: _muted, ...rest } = existing;
              state.subscriptions[key] = rest;
            }
          } else {
            // 隐式源：删条目恢复无条目=on（lazy D3 零物化）。
            delete state.subscriptions[key];
          }
          return state;
        },
        agentId,
      );
      return { key, muted: false };
    },

    async add(agentId: string, source: string, target: string): Promise<SubscriptionAddResult> {
      const store = requireStore();
      const deps = requireControl();
      if (!isExplicitSource(source)) {
        throw new RpcError(
          'invalid_params',
          `source:${source} is implicit; use subscription.mute/unmute`,
          { source },
        );
      }
      const key = await resolveExplicitKey(source, target, deps);
      const sessionId = await resolveSession(agentId);
      // live 配置（与工具面同口径）：热改 cwd / allowlist / stateDir 即时生效。
      const liveConfig = liveConfigOf(deps);
      const effectiveDeps: SubscribeToolDeps = { ...deps, config: liveConfig };
      const teamLogPort = deps.teamLog;
      if (source === 'team-log' && teamLogPort === undefined) {
        throw new RpcError('not_supported', 'team-log port is not wired');
      }
      const directoryPort = deps.directory;
      if (source === 'directory' && directoryPort === undefined) {
        throw new RpcError('not_supported', 'directory port is not wired');
      }
      const updated = await store.mutate(
        sessionId,
        async (state) => {
          const existing = state.subscriptions[key];
          let outcome: AddOutcome;
          if (source === 'file') {
            outcome = await prepareEntry(target, effectiveDeps, existing);
          } else if (source === 'health') {
            outcome = await prepareHealthEntry(target, effectiveDeps, existing);
          } else if (source === 'script') {
            outcome = prepareScriptEntry(target, liveConfig, existing);
          } else if (source === 'agent') {
            outcome = await prepareAgentEntry(target, effectiveDeps, existing);
          } else if (source === 'directory') {
            // 上方已守卫 directory 端口在位（闭包内再核一次，免非空断言）。
            if (directoryPort === undefined) {
              throw new RpcError('not_supported', 'directory port is not wired');
            }
            outcome = await prepareDirectoryEntry(target, directoryPort, sessionId, existing);
          } else {
            // 上方已守卫 team-log 端口在位（闭包内再核一次，免非空断言）。
            if (teamLogPort === undefined) {
              throw new RpcError('not_supported', 'team-log port is not wired');
            }
            outcome = await prepareTeamLogEntry(target, teamLogPort, sessionId, existing);
          }
          if (outcome.entry === undefined) rejectAdd(source, target, outcome);
          const entry = outcome.entry;
          // manual add 恒置 'manual'（升级梯顶端，与工具面 file add 同口径）。
          if (source === 'file') entry.origin = 'manual';
          state.subscriptions[key] = entry;
          return state;
        },
        agentId,
      );
      // target 回投影落盘归一值（file=canonical path；其余=trim 后目标）。
      return { key, source, target: updated.subscriptions[key]?.path ?? target.trim() };
    },

    async remove(
      agentId: string,
      source: string,
      target: string,
    ): Promise<SubscriptionRemoveResult> {
      const store = requireStore();
      const deps = requireControl();
      if (!isExplicitSource(source)) {
        throw new RpcError(
          'invalid_params',
          `source:${source} is implicit; use subscription.mute/unmute`,
          { source },
        );
      }
      const key = await resolveExplicitKey(source, target, deps);
      const sessionId = await resolveSession(agentId);
      // S3 死亡事实单源求值（与工具面 formatRemove 同口径）：死目标真删含 friend 块；
      // 活目标 D-4 逐字不动。live config 同口径（stateDir 热改即时生效）。
      const effectiveDeps: SubscribeToolDeps = { ...deps, config: liveConfigOf(deps) };
      let outcome: 'removed' | 'muted' | 'already_muted' | 'not_found' = 'not_found';
      await store.mutate(
        sessionId,
        async (state) => {
          const entry = state.subscriptions[key];
          const death =
            entry !== undefined ? await evaluateTargetDeath(entry, effectiveDeps) : undefined;
          outcome = removeSubscriptionEntry(state, key, death);
          // not_found / already_muted ⇒ 无变化不写盘（幂等，与工具面同口径）。
          return outcome === 'removed' || outcome === 'muted' ? state : undefined;
        },
        agentId,
      );
      if (outcome === 'not_found') {
        throw new RpcError('not_found', `subscription not found: ${key}`, { key });
      }
      // script 源删订 ⇒ disarm interval 真 timer（与工具面 remove 同口径；
      // 在飞进程不杀，受各自超时闸约束）。
      if (source === 'script' && outcome === 'removed') {
        deps.runner?.disarmInterval(scriptFlightKey(sessionId, target.trim()));
      }
      return { key, outcome: outcome === 'removed' ? 'removed' : 'muted' };
    },

    /**
     * §14 bulk 单源路径（q-subscription-lifecycle B1）：subscription.prune（dead-only）与
     * subscription.remove 无单目标（过滤 / 裸全清 confirm 闸）共用。逐条复用
     * removeSubscriptionEntry（死目标真删 S3 / 活 friend mute D-4 / 隐式账本 mute 幂等）；
     * 一次 store.mutate per-session 串行链内循环原子落盘；预览跑 state 副本零副作用。
     */
    async bulkRemove(
      agentId: string,
      filter: SubscriptionBulkFilterParams,
    ): Promise<SubscriptionBulkResult> {
      const store = requireStore();
      const deps = requireControl();
      const sessionId = await resolveSession(agentId);
      const effectiveDeps: SubscribeToolDeps = { ...deps, config: liveConfigOf(deps) };
      const parsed = parseBulkFilter({
        source: filter.source,
        tier: filter.tier,
        prefix: filter.prefix,
        dead_only: filter.dead_only,
      });
      if (typeof parsed === 'string') {
        throw new RpcError('invalid_params', parsed);
      }
      const bareFullClear =
        parsed.source === undefined &&
        parsed.tier === undefined &&
        parsed.prefix === undefined &&
        parsed.deadOnly !== true;
      if (bareFullClear && filter.confirm !== true) {
        // 预览不执行（与工具面同口径）：同一决策函数跑 state 副本。
        const state = await store.load(sessionId);
        const preview = await runBulkRemove(structuredClone(state), parsed, effectiveDeps);
        return { preview: true, ...preview };
      }
      let outcome: SubscriptionBulkOutcome = {
        removed: 0,
        muted: 0,
        preserved: 0,
        entries: [],
        truncated: false,
      };
      await store.mutate(
        sessionId,
        async (state) => {
          outcome = await runBulkRemove(state, parsed, effectiveDeps);
          return outcome.removed > 0 || outcome.muted > 0 ? state : undefined;
        },
        agentId,
      );
      disarmRemovedScripts(outcome, deps, sessionId);
      return { preview: false, ...outcome };
    },

    async catalog(viewer?: string): Promise<SubscriptionCatalogResult> {
      requireStore();
      const deps = requireControl();
      if (catalogContext === undefined) {
        throw new RpcError('not_supported', 'subscription catalog context is not wired');
      }
      const live = liveConfigOf(deps);
      // 隐式源常量投影（default-on；管理走 mute/unmute）。
      const implicit = [
        ...SOURCE_LEVEL_IMPLICIT_SOURCES.map((source) => ({
          source,
          target: '*',
          default_on: true,
        })),
        ...BUS_SUBSCRIPTION_SCOPES.map((scope) => ({
          source: 'bus',
          target: scope,
          default_on: true,
        })),
      ];
      // script 池（D-10 fail-closed）：只名+调度/输出摘要，不暴露命令全文/cwd。
      const scripts = live.scripts.map((spec) => {
        const schedule =
          typeof spec.schedule === 'object'
            ? { schedule: 'interval' as const, interval_seconds: spec.schedule.intervalSeconds }
            : { schedule: spec.schedule };
        return { name: spec.name, scope: spec.scope, output: spec.output, ...schedule };
      });
      // health 节点清单（node registry 现态读面；缺失=隐式单节点，G1 同口径）。
      let nodes: SubscriptionCatalogResult['nodes'] = [];
      try {
        const load = await loadNodeRegistry(catalogContext.dataDir);
        const entries =
          load.kind === 'ready'
            ? load.registry.nodes
            : [
                await synthesizeImplicitNode({
                  config: catalogContext.liveConfig(),
                  dataDir: catalogContext.dataDir,
                }),
              ];
        nodes = entries.map((entry) => ({ node_id: entry.node_id, name: entry.name }));
      } catch {
        // benign: registry 损坏/身份不可读 ⇒ 空清单（fail-closed 不泄漏路径；
        // 与 gateway nodes list 探针同口径，不删除不修复原文件）。
      }
      // agent 候选（canView 过滤；private 不泄漏）+ team 清单（可见 team）。
      const agentControl = catalogContext.agent();
      const teamControl = catalogContext.teams();
      const members = agentControl !== undefined ? await agentControl.list({ viewer }) : [];
      const teamList = teamControl !== undefined ? await teamControl.list({ viewer }) : [];
      const truncated = members.length > CATALOG_MAX_AGENTS || teamList.length > CATALOG_MAX_TEAMS;
      const agents = members.slice(0, CATALOG_MAX_AGENTS).map((member) => ({
        id: member.id,
        ...(member.name !== undefined ? { name: member.name } : {}),
        ...(member.role !== undefined ? { role: member.role } : {}),
        ...(member.team_id !== undefined ? { team_id: member.team_id } : {}),
        visibility: member.visibility,
      }));
      const teams = teamList.slice(0, CATALOG_MAX_TEAMS).map((team) => ({
        team_id: team.team_id,
        name: team.name,
      }));
      // file 边界提示（不枚举文件系统，L-073）。
      // directory 发现行（F3 D1，additive）：单目标 '*' + counts（成员面=present 过滤，
      // 与源快照同口径；peers=config 公开面计数，无凭据）。
      const presentAgents = members.filter((member) => member.membership === 'present').length;
      const peerCount = (catalogContext.liveConfig().federation?.peers ?? []).length;
      return {
        implicit,
        scripts,
        nodes,
        agents,
        teams,
        directory: { target: '*', nodes: nodes.length, agents: presentAgents, peers: peerCount },
        file: { allowed_roots: live.allowedRoots },
        truncated,
      };
    },
  };
}
