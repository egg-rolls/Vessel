/**
 * mcp.* 方法（list / reconnect / set-server）。
 *
 * @module @vessel-agent/serve
 */

import { type McpGatewayOptions, normalizeMcpServers } from '../../mcp.js';
import { RpcError, type RpcMethodDefinition } from '../../rpc.js';
import { stringParam } from './common.js';
import { stringListSchema } from './schemas.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
        if (!mcp?.listServers) throw new RpcError('not_supported', 'MCP is not enabled');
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
    {
      // q-mcp-config-write-surface：结构化写 mcpServers 单 server（stdio）。
      // permission:'write' ⇒ vessel 方法级闸 rpcMethodDecision 判 ask（人类审批），
      // 且 DEFAULT_NEVER_AUTO_APPROVE 'vessel.mcp.set-server' 保证不可 auto-approve。
      // 形状/存在性/env 占位符/绝对路径解析/锁+备份/provenance 全在装配层 setServer
      // 写逻辑（validateMcpServer + B 预检 validateConfig + mask-guard 检测单源）；
      // gateway 只持结构 dep，不重复校验。args items:string 由 params_schema 拒嵌套对象。
      name: 'mcp.set-server',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['name', 'command'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 64 },
          command: { type: 'string', minLength: 1 },
          args: { type: 'array', items: { type: 'string' } },
          env: { type: 'object' },
          enabled: { type: 'boolean' },
          session_id: { type: 'string' },
          // params.agent_id 保留仅为兼容旧调用方；不参与归属（归属只信 ctx.principal.agent_id）。
          agent_id: { type: 'string' },
        },
      },
      result_schema: {
        type: 'object',
        required: ['ok', 'name', 'command'],
        properties: {
          ok: { type: 'boolean' },
          name: { type: 'string' },
          command: { type: 'string' },
        },
      },
      handler: async (params, ctx) => {
        if (!mcp?.setServer) {
          throw new RpcError('not_supported', 'MCP set-server is not available');
        }
        // caller 归属（provenance journal，L-064）：**只信 `ctx.principal.agent_id`**
        // （loopback owner 传输携 agent 身份；human/gateway token 缺省 = undefined）。
        // params.agent_id 不参与归属（调用方可自报 ⇒ 伪造），仅保留为兼容入参。
        const agentId = ctx.principal.agent_id;
        return await mcp.setServer({
          name: stringParam(params, 'name'),
          command: stringParam(params, 'command'),
          ...(Array.isArray(params.args) ? { args: params.args as string[] } : {}),
          ...(isRecord(params.env) ? { env: params.env as Record<string, string> } : {}),
          ...(typeof params.enabled === 'boolean' ? { enabled: params.enabled } : {}),
          ...(typeof params.session_id === 'string' ? { session_id: params.session_id } : {}),
          ...(agentId !== undefined ? { agent_id: agentId } : {}),
        });
      },
    },
  ];
}
