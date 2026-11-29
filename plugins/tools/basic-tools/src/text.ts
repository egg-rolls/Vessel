/**
 * basic-tools 纯文本工具（W1-3 纯移动自 index.ts，零行为变更）：
 * 行切分 / 换行归一 / 行闸截断 / 逐字符替换。
 */

import { KEEP_HEAD_LINES, KEEP_TAIL_LINES, MAX_OUTPUT_LINES } from './shared.js';

/**
 * 按 `\n` 切分文本，去掉每行尾部的 `\r`（CRLF 显示归一），
 * 并丢掉末尾换行产生的空元素。「a\nb\nc\n」= 3 行、「」= 0 行。
 * 导出供 doc-subscription line-level 订阅：行号必须与 read 工具逐字同源。
 */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** 把 CRLF 归一为 LF（显示用；edit 仍按原始字节匹配） */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** 单方向输出超限时保留头尾，中间标注省略行数 */
export function truncateLines(text: string): string {
  const lines = splitLines(text);
  if (lines.length <= MAX_OUTPUT_LINES) return text;
  const head = lines.slice(0, KEEP_HEAD_LINES);
  const tail = lines.slice(lines.length - KEEP_TAIL_LINES);
  const omitted = lines.length - KEEP_HEAD_LINES - KEEP_TAIL_LINES;
  return [...head, `...（已省略 ${omitted} 行）...`, ...tail].join('\n');
}

/**
 * 替换首个匹配。
 * 刻意不用 `String.prototype.replace`——它的字符串替换会把 `$&`、`$1` 当特殊模式解释，
 * 而 old_string/new_string 是代码文本，必须逐字符原样写入。
 */
export function replaceFirst(text: string, search: string, replacement: string): string {
  const index = text.indexOf(search);
  if (index < 0) return text;
  return text.slice(0, index) + replacement + text.slice(index + search.length);
}

/** 统计 search 在 text 中的出现次数（非重叠） */
export function countOccurrences(text: string, search: string): number {
  return text.split(search).length - 1;
}
