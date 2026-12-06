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
    if (el.startsWith('...')) {
      // `...X`（无调用括号）＝数组变量 spread：须在 gateway.ts 内静态 resolve 其声明。
      if (/^\.\.\.\s*[A-Za-z0-9_$]+\s*$/.test(el)) {
        defs.push(...(await spreadVariable(el, source, imports, gatewayFile)));
      } else {
        defs.push(...(await callFactory(el, imports, gatewayFile)));
      }
    } else if (el.startsWith('{')) defs.push(parseInline(el));
    else throw new Error(`collect: unsupported rpcMethods element: ${el.slice(0, 48)}`);
  }
  return defineMethods(defs);
}

/**
 * 数组变量 spread（`...engineMethods`）的静态 resolve。
 *
 * 只接受两种可静态判定形态，其余一律报错停手（**不得猜**）：
 * 1. `const X = <cond> ? createY({...}) : [];` —— 取 consequent 分支的工厂调用；
 *    alternate 必须是 `[]`（条件关闭时零暴露），静态目录按「代码确实实现」计入 implemented。
 * 2. `const X = createY({...});` —— 直接工厂调用。
 * `const X = [];` 亦可（真·空数组）。
 */
async function spreadVariable(
  el: string,
  source: string,
  imports: Map<string, string>,
  gatewayFile: string,
): Promise<RpcMethodDefinition[]> {
  const variable = /^\.\.\.\s*([A-Za-z0-9_$]+)\s*$/.exec(el)?.[1];
  if (variable === undefined) throw new Error(`collect: unsupported spread: ${el.slice(0, 48)}`);
  const decl = new RegExp(`(?:const|let)\\s+${variable}\\s*=`).exec(source);
  if (decl === null) {
    throw new Error(
      `collect: spread variable ${variable} has no const/let declaration in gateway.ts`,
    );
  }
  const from = decl.index + decl[0].length;
  const end = source.indexOf(';', from);
  if (end < 0) throw new Error(`collect: declaration of ${variable} is unterminated`);
  const expr = source.slice(from, end).trim();
  if (expr === '[]') return [];
  const call = ternaryConsequent(expr) ?? expr;
  if (!/^[A-Za-z0-9_$]+\s*\(/.test(call)) {
    throw new Error(
      `collect: spread variable ${variable} is not statically resolvable (refusing to guess): ${expr.slice(0, 80)}`,
    );
  }
  return callFactory(`...${call}`, imports, gatewayFile);
}

/** `<cond> ? <consequent> : <alternate>` ⇒ consequent；非三元返回 undefined。alternate 必须是 `[]`。 */
function ternaryConsequent(expr: string): string | undefined {
  const q = topLevelIndex(expr, '?');
  if (q < 0 || expr[q + 1] === '.' || expr[q + 1] === '?') return undefined;
  const c = topLevelIndex(expr, ':', q + 1);
  if (c < 0) return undefined;
  const alternate = expr.slice(c + 1).trim();
  if (alternate !== '[]') {
    throw new Error(
      `collect: ternary spread alternate must be [] (zero-exposure branch), got: ${alternate.slice(0, 48)}`,
    );
  }
  return expr.slice(q + 1, c).trim();
}

/** 在括号/引号之外找首个 ch（from 起）。 */
function topLevelIndex(text: string, ch: string, from = 0): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote !== undefined) {
      if (c === '\\') i++;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && c === ch) return i;
  }
  return -1;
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
  // 条件登记方法（gateway.ts 恒注入但需 deps 满足才返回方法表）：
  // - createInteractionMethods 需要 ackNotify；
  // - createAuthMethods 的 `enabled !== true` 时**零注册**（auth.enabled 闸）——
  //   静态目录按「代码确实实现」计入 implemented，条件性（含未启用时零暴露）入判件诚实界。
  const deps =
    name === 'createInteractionMethods'
      ? { ackNotify: () => {} }
      : name === 'createAuthMethods'
        ? { enabled: true, node: () => ({ id: 'catalog-stub', name: 'catalog-stub', state: 'up' }) }
        : {};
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
