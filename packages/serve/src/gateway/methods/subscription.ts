/**
 * subscription.* 方法（list / mute / unmute）—— 订阅注册表控制面（q-sub-unify-p2 M7）。
 *
 * 设计 §5.2 / §9.2：模型本地订阅走 subscribe 工具（单一心智）；本组是 **UI / 控制面**
 * 观察与代操作口（vessel op=rpc 亦可达，方法级 permission 单源：list=read→allow，
 * mute/unmute=write→ask）。注册表唯一真相源是 doc-subscription 插件 store（装配经
 * 静音镜像桥 attach 的同一实例，per-session 串行链单写者）；serve 只出形状与稳定码。
 * 缺省（装配未注入 subscription 端口）= handler 返回 not_supported（jobs 同先例）。
 *
 * @module @vessel-agent/serve
 */

import { RpcError, type RpcMethodDefinition } from '../../rpc.js';
import { stringParam } from './common.js';

/** 好友边快照（wire 形状；store FriendEdge 同口径） */
export interface FriendEdgeSnapshot {
  since: number;
  origin: string;
  nick?: string;
}

/** 一条订阅快照（wire 形状 snake_case） */
export interface SubscriptionEntrySnapshot {
  key: string;
  source: string;
  target: string;
  muted: boolean;
  origin: string;
  rev: string;
  friend?: FriendEdgeSnapshot;
}

/** 隐式源默认态投影（lazy default-on：无条目=on） */
export interface ImplicitSourceSnapshot {
  source: string;
  target: string;
  muted: boolean;
}

/** list 结果形状 */
export interface SubscriptionListResult {
  session_id?: string;
  entries: SubscriptionEntrySnapshot[];
  implicit: ImplicitSourceSnapshot[];
}

/** mute/unmute 结果形状 */
export interface SubscriptionMuteResult {
  key: string;
  muted: boolean;
}

/** 装配注入的订阅控制面端口（缺省 = subscription.* 返回 not_supported）。 */
export interface SubscriptionPort {
  list(agentId?: string): Promise<SubscriptionListResult>;
  mute(agentId: string, source: string, target?: string): Promise<SubscriptionMuteResult>;
  unmute(agentId: string, source: string, target?: string): Promise<SubscriptionMuteResult>;
}

export interface SubscriptionMethodsDeps {
  subscription?: SubscriptionPort;
}

const entrySchema = {
  type: 'object',
  required: ['key', 'source', 'target', 'muted', 'origin', 'rev'],
  properties: {
    key: { type: 'string' },
    source: { type: 'string' },
    target: { type: 'string' },
    muted: { type: 'boolean' },
    origin: { type: 'string' },
    rev: { type: 'string' },
    friend: {
      type: 'object',
      required: ['since', 'origin'],
      properties: {
        since: { type: 'number' },
        origin: { type: 'string' },
        nick: { type: 'string' },
      },
    },
  },
} as const;

const implicitSchema = {
  type: 'object',
  required: ['source', 'target', 'muted'],
  properties: {
    source: { type: 'string' },
    target: { type: 'string' },
    muted: { type: 'boolean' },
  },
} as const;

const muteParamsSchema = {
  type: 'object',
  required: ['agent_id', 'source'],
  properties: {
    agent_id: { type: 'string', minLength: 1 },
    source: { type: 'string', enum: ['inbox', 'bash-job', 'bus', 'agent'] },
    target: { type: 'string' },
  },
} as const;

const muteResultSchema = {
  type: 'object',
  required: ['key', 'muted'],
  properties: { key: { type: 'string' }, muted: { type: 'boolean' } },
} as const;

export function createSubscriptionMethods(deps: SubscriptionMethodsDeps): RpcMethodDefinition[] {
  const requirePort = (): SubscriptionPort => {
    if (deps.subscription === undefined) {
      throw new RpcError('not_supported', 'subscription port is not wired');
    }
    return deps.subscription;
  };

  return [
    {
      name: 'subscription.list',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: { agent_id: { type: 'string' } },
      },
      result_schema: {
        type: 'object',
        required: ['entries', 'implicit'],
        properties: {
          session_id: { type: 'string' },
          entries: { type: 'array', items: entrySchema },
          implicit: { type: 'array', items: implicitSchema },
        },
      },
      handler: async (params) => {
        const port = requirePort();
        const agentId = typeof params.agent_id === 'string' ? params.agent_id : undefined;
        return await port.list(agentId);
      },
    },
    {
      name: 'subscription.mute',
      permission: 'write',
      params_schema: muteParamsSchema,
      result_schema: muteResultSchema,
      handler: async (params) => {
        const port = requirePort();
        const agentId = stringParam(params, 'agent_id');
        const source = stringParam(params, 'source');
        const target = typeof params.target === 'string' ? params.target : undefined;
        return await port.mute(agentId, source, target);
      },
    },
    {
      name: 'subscription.unmute',
      permission: 'write',
      params_schema: muteParamsSchema,
      result_schema: muteResultSchema,
      handler: async (params) => {
        const port = requirePort();
        const agentId = stringParam(params, 'agent_id');
        const source = stringParam(params, 'source');
        const target = typeof params.target === 'string' ? params.target : undefined;
        return await port.unmute(agentId, source, target);
      },
    },
  ];
}
