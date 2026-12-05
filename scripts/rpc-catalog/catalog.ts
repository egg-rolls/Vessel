/**
 * K1a：目录纯函数（无 IO/无副作用）。manifest＋DENIED＋声明集合 → 目录产物；
 * ghost/unregistered 双向显式标注；schema_hash＝规范化输入 sha256（陈旧检测依据）。
 */
import { createHash } from 'node:crypto';
import type { CapabilityManifest } from '../../packages/serve/src/rpc';

export interface CatalogInput {
  manifest: CapabilityManifest;
  denied: readonly string[];
  declared: readonly string[];
}

export interface RpcCatalog {
  generator: string;
  schema_hash: string;
  manifest_version: string;
  config_schema_version: number;
  counts: {
    implemented: number;
    declared: number;
    denied: number;
    ghosts: number;
    unregistered: number;
  };
  implemented: string[];
  declared: string[];
  denied: string[];
  ghosts: Array<{ name: string; sources: string[] }>;
  unregistered: string[];
  methods: Array<Record<string, unknown>>;
}

/** 规范化 JSON（对象键递归排序、丢 undefined）——hash 与幂等比较的稳定输入。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 单源输入指纹：manifest＋DENIED＋声明表任一漂移 ⇒ hash 变 ⇒ --check 报陈旧。 */
export function schemaHash(input: CatalogInput): string {
  const payload = canonicalJson({
    manifest: input.manifest,
    denied: [...input.denied].sort(),
    declared: [...input.declared].sort(),
  });
  return `sha256:${createHash('sha256').update(payload).digest('hex')}`;
}

/** 纯函数：目录产物形状。methods 逐字透出 manifest 字段（含未来 additive 字段）。 */
export function buildCatalog(input: CatalogInput): RpcCatalog {
  const implemented = input.manifest.methods.map((m) => m.name);
  const implSet = new Set(implemented);
  const declaredSet = new Set(input.declared);
  const deniedSet = new Set(input.denied);
  const ghostNames = [...new Set([...input.denied, ...input.declared])]
    .filter((name) => !implSet.has(name))
    .sort();
  const ghosts = ghostNames.map((name) => ({
    name,
    sources: [
      ...(deniedSet.has(name) ? ['denied'] : []),
      ...(declaredSet.has(name) ? ['declared'] : []),
    ],
  }));
  const unregistered = implemented.filter((name) => !declaredSet.has(name)).sort();
  const methods = input.manifest.methods.map((m) => {
    const extra = m as Record<string, unknown>;
    return {
      name: m.name,
      permission: m.permission,
      ...(m.params_schema !== undefined ? { params_schema: m.params_schema } : {}),
      ...(m.result_schema !== undefined ? { result_schema: m.result_schema } : {}),
      ...(extra.errors_schema !== undefined ? { errors_schema: extra.errors_schema } : {}),
      ...(extra.policy !== undefined ? { policy: extra.policy } : {}),
      declared: declaredSet.has(m.name),
      denied: deniedSet.has(m.name),
    };
  });
  return {
    generator: 'scripts/gen-rpc-catalog.ts',
    schema_hash: schemaHash(input),
    manifest_version: input.manifest.version,
    config_schema_version: input.manifest.config_schema_version,
    counts: {
      implemented: implemented.length,
      declared: input.declared.length,
      denied: input.denied.length,
      ghosts: ghosts.length,
      unregistered: unregistered.length,
    },
    implemented: [...implemented].sort(),
    declared: [...input.declared].sort(),
    denied: [...input.denied].sort(),
    ghosts,
    unregistered,
    methods,
  };
}
