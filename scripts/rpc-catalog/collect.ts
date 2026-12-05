/**
 * K1a：方法表收集——镜像 gateway.ts 的 rpcMethods 装配（单源，零手抄）。
 * 展开元素 ⇒ 经 import 映射解析工厂并以 stub deps 调用（handler 永不触发）；
 * 对象字面量元素 ⇒ 静态提取 name/permission/schemas。stub 策略：notify.ack 是
 * 唯一条件登记方法（ackNotify），gateway.ts 恒注入 ⇒ stub 补齐；其余工厂 {}。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { defineMethods, type RpcMethodDefinition, type RpcMethodTable } from '../../packages/serve/src/rpc';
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
