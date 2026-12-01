/**
 * Subscription 域方法：canonical `subscription.*`（node-local，q-subscription-control B4）。
 *
 * 控制面观察与代操作口（模型本地订阅仍走 subscribe 工具）；只走 HTTP rpc()，
 * 不依赖 WS 在线（teams 同口径）。旧 gateway 无 add/remove/catalog 时
 * RPC 报 method_not_found / not_supported，调用方按失败降级。
 */

import type {
  SubscriptionAddResult,
  SubscriptionCatalogResult,
  SubscriptionListResult,
  SubscriptionMuteResult,
  SubscriptionRemoveResult,
} from '../types';
import { TeamsClient } from './teams';

export abstract class SubscriptionsClient extends TeamsClient {
  listSubscriptions(agentId?: string): Promise<SubscriptionListResult> {
    return this.rpc<SubscriptionListResult>('subscription.list', {
      ...(agentId !== undefined ? { agent_id: agentId } : {}),
    });
  }

  muteSubscription(
    agentId: string,
    source: string,
    target?: string,
  ): Promise<SubscriptionMuteResult> {
    return this.rpc<SubscriptionMuteResult>('subscription.mute', {
      agent_id: agentId,
      source,
      ...(target !== undefined ? { target } : {}),
    });
  }

  unmuteSubscription(
    agentId: string,
    source: string,
    target?: string,
  ): Promise<SubscriptionMuteResult> {
    return this.rpc<SubscriptionMuteResult>('subscription.unmute', {
      agent_id: agentId,
      source,
      ...(target !== undefined ? { target } : {}),
    });
  }

  addSubscription(
    agentId: string,
    source: string,
    target: string,
  ): Promise<SubscriptionAddResult> {
    return this.rpc<SubscriptionAddResult>('subscription.add', {
      agent_id: agentId,
      source,
      target,
    });
  }

  removeSubscription(
    agentId: string,
    source: string,
    target: string,
  ): Promise<SubscriptionRemoveResult> {
    return this.rpc<SubscriptionRemoveResult>('subscription.remove', {
      agent_id: agentId,
      source,
      target,
    });
  }

  subscriptionCatalog(): Promise<SubscriptionCatalogResult> {
    return this.rpc<SubscriptionCatalogResult>('subscription.catalog', {});
  }
}