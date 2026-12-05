/**
 * K1a：源码扫描工具（构建期专用，零依赖）。定界符配对/顶层元素切分/import 映射。
 * 只服务生成器读单源（gateway.ts / proxy-config.ts / gateway-rpc.md），全部 fail-loud。
 * 已知限制：模板串按普通引号串跳过（${} 内嵌套模板不在支持面；命中即配对报错）。
 */

/** 跳过 i 处开始的字符串/注释；不是字符串/注释起点则原样返回 i。 */
function skipQuoted(text: string, i: number): number {
  const ch = text[i];
  if (ch === "'" || ch === '"' || ch === '`') {
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text[j] === ch) return j + 1;
      j += 1;
    }
    throw new Error(`scan: unterminated string at ${i}`);
  }
  if (text.startsWith('//', i)) {
    const end = text.indexOf('\n', i);
    return end < 0 ? text.length : end + 1;
  }
  if (text.startsWith('/*', i)) {
    const end = text.indexOf('*/', i + 2);
    if (end < 0) throw new Error(`scan: unterminated comment at ${i}`);
    return end + 2;
  }
  return i;
}

/** 返回 open 处定界符（{[ (）的配对闭合下标；失配即 throw。 */
export function matchDelim(text: string, open: number): number {
  const opener = text[open];
  const close = opener === '{' ? '}' : opener === '[' ? ']' : opener === '(' ? ')' : undefined;
  if (close === undefined) throw new Error(`scan: not a delimiter at ${open}`);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const next = skipQuoted(text, i);
    if (next !== i) {
      i = next - 1;
      continue;
    }
    if (text[i] === opener) depth += 1;
    else if (text[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error(`scan: unmatched delimiter at ${open}`);
}

/** 按深度 0 的逗号切分数组字面量内部文本（保留元素原文，含前导注释）。 */
export function splitTopLevel(region: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < region.length; i += 1) {
    const next = skipQuoted(region, i);
    if (next !== i) {
      i = next - 1;
      continue;
    }
    const ch = region[i];
    if (ch === '{' || ch === '[' || ch === '(') depth += 1;
    else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      out.push(region.slice(start, i));
      start = i + 1;
    }
  }
  out.push(region.slice(start));
  return out;
}

/** 具名 import 映射：绑定名 → 模块说明符（type 前缀/别名归一）。 */
export function importMap(source: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g;
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    for (const raw of (m[1] ?? '').split(',')) {
      const name = raw
        .replace(/\btype\s+/, '')
        .trim()
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name !== undefined && name.length > 0) out.set(name, m[2] ?? '');
    }
  }
  return out;
}

/** 从 proxy-config.ts 源码提取 DENIED_RPC_METHODS（未导出，构建期读单源）。 */
export function extractDenied(source: string): string[] {
  const anchor = source.indexOf('const DENIED_RPC_METHODS');
  if (anchor < 0) throw new Error('scan: DENIED_RPC_METHODS anchor missing');
  const open = source.indexOf('[', anchor);
  if (open < 0) throw new Error('scan: DENIED set literal missing');
  const body = source.slice(open + 1, matchDelim(source, open));
  const names = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
  if (names.length === 0) throw new Error('scan: DENIED set empty');
  return names;
}

/** 从 gateway-rpc.md 标记段提取声明方法表（手写段现状＝声明集合）。 */
export function extractDeclared(md: string): string[] {
  const begin = md.indexOf('<!-- rpc-methods:begin -->');
  const end = md.indexOf('<!-- rpc-methods:end -->');
  if (begin < 0 || end < 0 || end <= begin) throw new Error('scan: rpc-methods markers missing');
  const rows = [
    ...md.slice(begin, end).matchAll(/^\|\s*`([^`]+)`\s*\|\s*(read|write|admin)\s*\|/gm),
  ];
  if (rows.length === 0) throw new Error('scan: declared table empty');
  return rows.map((m) => m[1] ?? '');
}
