/**
 * K1a：OpenRPC 文档纯函数（rpc.discover 风格，OpenRPC 1.3.2，无 IO）。
 * 信封是单 params 对象 ⇒ 每方法一个 ContentDescriptor；params_schema 缺失回落
 * {type:'object'}（validateParams 语义），result_schema 缺失回落 {}（任意值，
 * validateResult 语义）。errors/policy 不臆造：manifest 有才透出（x- 扩展）。
 * 幽灵条目不可调用 ⇒ 不进 methods[]，在 x-ghosts 显式列出（不静默）。
 */
import type { CapabilityManifest } from '../../packages/serve/src/rpc';
import type { RpcCatalog } from './catalog';

/** 纯函数：manifest＋目录标注 → OpenRPC 文档形状。 */
export function buildOpenRpc(
  manifest: CapabilityManifest,
  catalog: RpcCatalog,
): Record<string, unknown> {
  const flags = new Map(catalog.methods.map((m) => [m.name as string, m]));
  const methods = manifest.methods.map((m) => {
    const entry = flags.get(m.name) ?? {};
    const extra = m as Record<string, unknown>;
    return {
      name: m.name,
      params: [{ name: 'params', required: true, schema: m.params_schema ?? { type: 'object' } }],
      result: { name: 'result', schema: m.result_schema ?? {} },
      'x-permission': m.permission,
      'x-declared': entry.declared ?? false,
      'x-denied': entry.denied ?? false,
      ...(extra.errors_schema !== undefined ? { 'x-errors-schema': extra.errors_schema } : {}),
      ...(extra.policy !== undefined ? { 'x-policy': extra.policy } : {}),
    };
  });
  return {
    openrpc: '1.3.2',
    info: {
      title: 'Vessel Node RPC',
      version: manifest.version,
      description:
        'Generated from packages/serve/src/rpc.ts buildCapabilityManifest (single source). ' +
        'Envelope: POST /v1/rpc { v:1, id, method, params? }; method-level failures are ok:false. ' +
        'x-ghosts = declared/denied but not implemented; x-unregistered = implemented but absent ' +
        'from the docs declaration table.',
    },
    methods,
    'x-generator': catalog.generator,
    'x-schema-hash': catalog.schema_hash,
    'x-config-schema-version': manifest.config_schema_version,
    'x-ghosts': catalog.ghosts,
    'x-unregistered': catalog.unregistered,
  };
}
