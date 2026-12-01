/**
 * mcp.* 方法（list / reconnect）。
 *
 * @module @vessel-agent/serve
 */

import { type McpGatewayOptions, normalizeMcpServers } from '../../mcp.js';
import { RpcError, type RpcMethodDefinition } from '../../rpc.js';
import { stringParam } from './common.js';
import { stringListSchema } from './schemas.js';

export interface McpMethodsDeps {
  mcp?: McpGatewayOptions;
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createMcpMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const MCP_RPC_NAMESPACES = ['mcp'] as const;

export function createMcpMethods(deps: McpMethodsDeps): RpcMethodDefinition[] {
  const { mcp } = deps;
  return [
    {
      name: 'mcp.list',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['servers'],
        properties: {
          servers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'status', 'tools'],
              properties: {
                name: { type: 'string' },
                status: { type: 'string', enum: ['connected', 'failed', 'disabled'] },
                tools: stringListSchema,
                error: { type: 'string' },
              },
            },
          },
        },
      },
      handler: async () => {
        if (!mcp) throw new RpcError('not_supported', 'MCP is not enabled');
        try {
          return { servers: normalizeMcpServers(await mcp.listServers()) };
        } catch {
          throw new RpcError('internal', 'Failed to read MCP server status');
        }
      },
    },
    {
      name: 'mcp.reconnect',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', minLength: 1 } },
      },
      result_schema: {
        type: 'object',
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
        },
      },
      handler: async (params) => {
        if (!mcp?.reconnect) {
          throw new RpcError('not_supported', 'MCP reconnect is not available');
        }
        await mcp.reconnect(stringParam(params, 'name'));
        return { ok: true };
      },
    },
  ];
}
