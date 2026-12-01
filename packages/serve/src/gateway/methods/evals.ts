/**
 * evals.* 方法（latest / run）。
 *
 * @module @vessel-agent/serve
 */

import { type EvalsGatewayOptions, normalizeEvalReport } from '../../evals.js';
import { RpcError, type RpcMethodDefinition } from '../../rpc.js';
import { stringParam } from './common.js';
import { evalReportSchema } from './schemas.js';

export interface EvalMethodsDeps {
  evals?: EvalsGatewayOptions;
}

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createEvalMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const EVALS_RPC_NAMESPACES = ['evals'] as const;

export function createEvalMethods(deps: EvalMethodsDeps): RpcMethodDefinition[] {
  const { evals } = deps;
  return [
    {
      name: 'evals.latest',
      permission: 'read',
      params_schema: {
        type: 'object',
        required: ['suite'],
        properties: { suite: { type: 'string', minLength: 1 } },
      },
      result_schema: {
        type: 'object',
        required: ['report'],
        properties: { report: evalReportSchema },
      },
      handler: async (params) => {
        const suite = stringParam(params, 'suite').trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(suite) || suite.includes('..')) {
          throw new RpcError('invalid_params', 'Invalid suite name');
        }
        // q-error-e1（D4）：evals 端口未注入 = 能力缺失（not_supported），不是报告不存在。
        if (!evals) throw new RpcError('not_supported', 'Eval report not found');
        try {
          const report = await evals.latest(suite);
          const normalized = report ? normalizeEvalReport(report) : null;
          if (!normalized) {
            throw new RpcError('not_found', `Eval report not found: ${suite}`, {
              resource: 'eval_report',
              id: suite,
            });
          }
          return { report: normalized };
        } catch (error) {
          if (error instanceof RpcError) throw error;
          const code = (error as { code?: unknown }).code;
          if (code === 'eval_not_found') {
            throw new RpcError('not_found', String(error), { resource: 'eval_report', id: suite });
          }
          if (code === 'eval_invalid') throw new RpcError('invalid_params', String(error));
          throw new RpcError('internal', 'Failed to read eval report');
        }
      },
    },
    {
      name: 'evals.run',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['suite'],
        properties: { suite: { type: 'string', minLength: 1 } },
      },
      result_schema: {
        type: 'object',
        required: ['report'],
        properties: { report: evalReportSchema },
      },
      handler: async (params) => {
        if (!evals?.run) throw new RpcError('not_supported', 'Evals runner is not available');
        const suite = stringParam(params, 'suite');
        return { report: normalizeEvalReport(await evals.run(suite)) };
      },
    },
  ];
}
