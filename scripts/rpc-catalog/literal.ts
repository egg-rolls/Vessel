/**
 * K1a：最小 JS 字面量解析器（构建期专用，零依赖）。只接受自包含的对象/数组/
 * 字符串/数字/布尔/null 字面量（允许注释与尾逗号）；标识符、展开、模板串一律
 * throw（fail-loud）——内联 schema 若引用常量，生成器必须报错而非产出假目录。
 */
import { type Cursor, fail, parseKey, parseNumber, parseString } from './literal-scalar.js';

/** 解析一段 JS 字面量文本；任何不支持的构造都抛错。 */
export function parseLiteral(text: string): unknown {
  const cursor: Cursor = { text, pos: 0 };
  const value = parseValue(cursor);
  skipTrivia(cursor);
  if (cursor.pos < text.length) fail(cursor, 'trailing content');
  return value;
}
/** 跳过空白与行/块注释。 */
export function skipTrivia(cursor: Cursor): void {
  for (;;) {
    const ch = cursor.text[cursor.pos];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') cursor.pos += 1;
    else if (cursor.text.startsWith('//', cursor.pos)) {
      const end = cursor.text.indexOf('\n', cursor.pos);
      cursor.pos = end < 0 ? cursor.text.length : end + 1;
    } else if (cursor.text.startsWith('/*', cursor.pos)) {
      const end = cursor.text.indexOf('*/', cursor.pos + 2);
      if (end < 0) fail(cursor, 'unterminated block comment');
      cursor.pos = end + 2;
    } else return;
  }
}
function parseValue(cursor: Cursor): unknown {
  skipTrivia(cursor);
  const ch = cursor.text[cursor.pos];
  if (ch === '{') return parseObject(cursor);
  if (ch === '[') return parseArray(cursor);
  if (ch === "'" || ch === '"') return parseString(cursor);
  if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) return parseNumber(cursor);
  for (const [word, val] of [
    ['true', true],
    ['false', false],
    ['null', null],
  ] as const) {
    if (cursor.text.startsWith(word, cursor.pos)) {
      cursor.pos += word.length;
      return val;
    }
  }
  return fail(cursor, `unsupported token ${cursor.text.slice(cursor.pos, cursor.pos + 24)}`);
}
function parseObject(cursor: Cursor): Record<string, unknown> {
  cursor.pos += 1; // '{'
  const out: Record<string, unknown> = {};
  for (;;) {
    skipTrivia(cursor);
    if (cursor.text[cursor.pos] === '}') {
      cursor.pos += 1;
      return out;
    }
    const key = parseKey(cursor);
    skipTrivia(cursor);
    if (cursor.text[cursor.pos] !== ':') fail(cursor, "expected ':'");
    cursor.pos += 1;
    out[key] = parseValue(cursor);
    skipTrivia(cursor);
    if (cursor.text[cursor.pos] === ',') cursor.pos += 1;
    else if (cursor.text[cursor.pos] !== '}') fail(cursor, "expected ',' or '}'");
  }
}

function parseArray(cursor: Cursor): unknown[] {
  cursor.pos += 1; // '['
  const out: unknown[] = [];
  for (;;) {
    skipTrivia(cursor);
    if (cursor.text[cursor.pos] === ']') {
      cursor.pos += 1;
      return out;
    }
    out.push(parseValue(cursor));
    skipTrivia(cursor);
    if (cursor.text[cursor.pos] === ',') cursor.pos += 1;
    else if (cursor.text[cursor.pos] !== ']') fail(cursor, "expected ',' or ']'");
  }
}
