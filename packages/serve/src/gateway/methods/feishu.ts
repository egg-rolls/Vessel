/**
 * feishu.* 方法（当前仅 status）。
 *
 * @module @vessel-agent/serve
 */

import { type FeishuGatewayOptions, normalizeFeishuStatus } from '../../feishu.js';
import type { RpcMethodDefinition } from '../../rpc.js';

export interface FeishuMethodsDeps {
  /** 未配置 → 0.4 not_found。 */
  requireFeishu(): FeishuGatewayOptions;
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createFeishuMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const FEISHU_RPC_NAMESPACES = ['feishu'] as const;

export function createFeishuMethods(deps: FeishuMethodsDeps): RpcMethodDefinition[] {
  const { requireFeishu } = deps;
  return [
    {
      name: 'feishu.status',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['channel'],
        properties: {
          channel: {
            type: 'object',
            required: ['connected', 'appIdMasked', 'active_chats', 'queued_messages'],
            properties: {
              connected: { type: 'boolean' },
              appIdMasked: { type: 'string' },
              active_chats: { type: 'integer' },
              queued_messages: { type: 'integer' },
              last_error: { type: 'string' },
            },
          },
        },
      },
      handler: () => {
        const feishu = requireFeishu();
        return { channel: normalizeFeishuStatus(feishu.status()) };
      },
    },
  ];
}
