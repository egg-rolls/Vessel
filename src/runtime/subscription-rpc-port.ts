/**
 * 订阅控制面端口实现（q-sub-unify-p2 M7，设计 §5.2 / §9.2）。
 *
 * vessel op=rpc subscription.list/mute/unmute 的装配侧实现：注册表唯一真相源是
 * doc-subscription 插件 store——经静音镜像桥 attach 的**同一实例**（per-session
 * 串行链单写者，无第二实例竞态）；agent_id → 当前 primary body session 经
 * agent-events-bridge sessionOf（P1 晚绑定范式）。
 *
 * 语义与 subscribe 工具同口径（§4.4 / D-4）：隐式源 mute=写 muted 条目（lazy D3），
 * unmute=删条目恢复无条目=on；agent 源 mute 保留 friend/显式条目，unmute 清 muted
 * （纯隐式无 friend 空条目删除）。模型本地订阅仍走 subscribe 工具（RPC 只控制面）。
 *
 * @module vessel/subscription-rpc-port
 */

import { RpcError } from '@vessel-agent/serve';
import type {
  SubscriptionEntrySnapshot,
  SubscriptionListResult,
  SubscriptionMuteResult,
  SubscriptionPort,
} from '../../packages/serve/src/gateway/methods/subscription';
import {
  agentSubscriptionKey,
  isValidAgentTarget,
} from '../../plugins/context/doc-subscription/src/agent';
import {
  BUS_SUBSCRIPTION_SCOPES,
  busSubscriptionKey,
  implicitSubscriptionKey,
  isValidBusScope,
  isValidImplicitTarget,
  SOURCE_LEVEL_IMPLICIT_SOURCES,
} from '../../plugins/context/doc-subscription/src/implicit';
import {
  type SessionSubscriptionState,
  type SubscriptionEntry,
  subscriptionId,
} from '../../plugins/context/doc-subscription/src/store';
import { agentEventsPort } from './agent-events-bridge';
import { attachedSubscriptionStore } from './subscription-mute-bridge';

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

/** 校验 source/target → 注册表键（与工具面同口径）。 */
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
  throw new RpcError('invalid_params', `unsupported source: ${source}`, { source });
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
}

/** 装配注入 serve 两面（gateway opts / feature collector）的端口实现。 */
export function createSubscriptionRpcPort(): SubscriptionPort {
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
      await store.mutate(sessionId, (state) => {
        const existing = state.subscriptions[key];
        if (existing?.muted === true) return undefined;
        state.subscriptions[key] =
          existing !== undefined
            ? { ...existing, muted: true }
            : implicitMutedEntry(
                key,
                source as SubscriptionEntry['source'],
                source === 'bus' || source === 'agent' ? (target ?? '') : '*',
              );
        return state;
      });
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
      await store.mutate(sessionId, (state) => {
        const existing = state.subscriptions[key];
        if (existing === undefined || existing.muted !== true) return undefined;
        if (source === 'agent') {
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
      });
      return { key, muted: false };
    },
  };
}
