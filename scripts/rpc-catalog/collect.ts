/**
 * K1a：方法表收集——镜像 gateway.ts 的 rpcMethods 装配（单源，零手抄）。
 * 展开元素 ⇒ 经 import 映射解析工厂并以 stub deps 调用（handler 永不触发）；
 * 对象字面量元素 ⇒ 静态提取 name/permission/schemas。stub 策略：notify.ack 是
 * 唯一条件登记方法（ackNotify），gateway.ts 恒注入 ⇒ stub 补齐；其余工厂 {}。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  defineMethods,
  type RpcMethodDefinition,
  type RpcMethodTable,
} from '../../packages/serve/src/rpc';
import { parseLiteral, skipTrivia } from './literal';
import { importMap, matchDelim, splitTopLevel } from './source-scan';

const ANCHOR = 'const rpcMethods: RpcMethodDefinition[] = [';
const stubHandler = () => {
  throw new Error('catalog stub handler must never be invoked');
};

/** 收集 gateway.ts 装配的全部方法定义并冻结成表（重名即抛错，与运行时同闸）。 */
export async function collectMethodTable(repoRoot: string): Promise<RpcMethodTable> {
  const gatewayFile = path.join(repoRoot, 'packages/serve/src/gateway.ts');
  const source = await readFile(gatewayFile, 'utf8');
  const start = source.indexOf(ANCHOR);
  if (start < 0) throw new Error('collect: rpcMethods anchor missing in gateway.ts');
  const open = start + ANCHOR.length - 1;
  const region = source.slice(open + 1, matchDelim(source, open));
  const imports = importMap(source);
  const defs: RpcMethodDefinition[] = [];
  for (const raw of splitTopLevel(region)) {
    const cursor = { text: raw, pos: 0 };
    skipTrivia(cursor);
    const el = raw.slice(cursor.pos).trim();
    if (el.length === 0) continue;
    if (el.startsWith('...')) defs.push(...(await callFactory(el, imports, gatewayFile)));
    else if (el.startsWith('{')) defs.push(parseInline(el));
    else throw new Error(`collect: unsupported rpcMethods element: ${el.slice(0, 48)}`);
  }
  return defineMethods(defs);
}

async function callFactory(
  el: string,
  imports: Map<string, string>,
  gatewayFile: string,
): Promise<RpcMethodDefinition[]> {
  const name = /^\.\.\.\s*([A-Za-z0-9_$]+)\s*\(/.exec(el)?.[1];
  if (name === undefined) throw new Error(`collect: unsupported spread: ${el.slice(0, 48)}`);
  const spec = imports.get(name);
  if (spec === undefined) throw new Error(`collect: factory ${name} has no import binding`);
  const file = path.resolve(path.dirname(gatewayFile), spec.replace(/\.js$/, '.ts'));
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  const fn = mod[name];
  if (typeof fn !== 'function') throw new Error(`collect: ${name} is not a function`);
  const deps = name === 'createInteractionMethods' ? { ackNotify: () => {} } : {};
  const out = fn(deps) as RpcMethodDefinition[];
  if (!Array.isArray(out)) throw new Error(`collect: ${name} did not return an array`);
  return out;
}

function parseInline(el: string): RpcMethodDefinition {
  const name = /name:\s*'([^']+)'/.exec(el)?.[1];
  const permission = /permission:\s*'(read|write|admin)'/.exec(el)?.[1];
  if (name === undefined || permission === undefined) {
    throw new Error('collect: inline method missing name/permission');
  }
  const def: RpcMethodDefinition = {
    name,
    permission: permission as RpcMethodDefinition['permission'],
    handler: stubHandler,
  };
  const params = schemaBlock(el, 'params_schema');
  if (params !== undefined) def.params_schema = params;
  const result = schemaBlock(el, 'result_schema');
  if (result !== undefined) def.result_schema = result;
  return def;
}

function schemaBlock(el: string, key: string): Record<string, unknown> | undefined {
  const at = el.indexOf(`${key}:`);
  if (at < 0) return undefined;
  const open = el.indexOf('{', at);
  if (open < 0) throw new Error(`collect: ${key} is not an object literal`);
  const value = parseLiteral(el.slice(open, matchDelim(el, open) + 1));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`collect: ${key} did not parse to an object`);
  }
  return value as Record<string, unknown>;
}
