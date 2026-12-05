/**
 * K1a：字面量解析器的标量部分（键/字符串/数字）——与 literal.ts 共享游标。
 * 构建期专用，零依赖；不支持的构造一律 throw（fail-loud）。
 */

/** 共享解析游标（text 不变，pos 前进）。 */
export interface Cursor {
  text: string;
  pos: number;
}

/** 统一报错口：带偏移，绝不静默。 */
export function fail(cursor: Cursor, message: string): never {
  throw new Error(`literal: ${message} at offset ${cursor.pos}`);
}

/** 对象键：引号串或裸标识符。 */
export function parseKey(cursor: Cursor): string {
  const ch = cursor.text[cursor.pos];
  if (ch === "'" || ch === '"') return parseString(cursor);
  const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(cursor.text.slice(cursor.pos));
  if (match === null) fail(cursor, 'unsupported object key');
  cursor.pos += match[0].length;
  return match[0];
}

/** 单/双引号字符串；只支持常见转义，其余 throw。 */
export function parseString(cursor: Cursor): string {
  const quote = cursor.text[cursor.pos];
  cursor.pos += 1;
  let out = '';
  for (;;) {
    const ch = cursor.text[cursor.pos];
    if (ch === undefined) fail(cursor, 'unterminated string');
    if (ch === quote) {
      cursor.pos += 1;
      return out;
    }
    if (ch !== '\\') {
      out += ch;
      cursor.pos += 1;
      continue;
    }
    const esc = cursor.text[cursor.pos + 1];
    if (esc === 'n') out += '\n';
    else if (esc === 't') out += '\t';
    else if (esc === 'r') out += '\r';
    else if (esc === '\\' || esc === "'" || esc === '"') out += esc;
    else if (esc === 'u') {
      const hex = cursor.text.slice(cursor.pos + 2, cursor.pos + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail(cursor, 'bad \\u escape');
      out += String.fromCharCode(Number.parseInt(hex, 16));
      cursor.pos += 4;
    } else fail(cursor, `unsupported escape \\${esc}`);
    cursor.pos += 2;
  }
}

/** 十进制数字（可负/小数/指数）；数字分隔符等不支持 ⇒ throw。 */
export function parseNumber(cursor: Cursor): number {
  const match = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(cursor.text.slice(cursor.pos));
  if (match === null) fail(cursor, 'bad number');
  cursor.pos += match[0].length;
  return Number(match[0]);
}
