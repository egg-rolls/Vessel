#!/usr/bin/env node
// pagination-audit.mjs — O1 S-A 静态分页审计（过渡启发式·候选清单供人复核非判定）
// 用法：bun scripts/obs/pagination-audit.mjs [--out <file>]
// 注：inline 参数校验非声明式⇒token 命中≠真分页（可能假阳）；未命中≠无分页（可能假阴）。
//     catalog 基础片 K1-K4（声明式 schema+payload_hint）落地后本审计可转精确查表——S-A 非终态。
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = 'packages/serve/src/gateway/methods';
const PAGING = [
  'limit',
  'cursor',
  'offset',
  'since',
  'maxSeq',
  'before',
  'after',
  'page',
  'pageSize',
  'page_size',
  'maxBytes',
  'window',
];
const LIST_HINT = [
  'list',
  'search',
  'query',
  'history',
  'timeline',
  'logs',
  'events',
  'inbox',
  'recall',
  'tree',
  'sessions',
  'messages',
  'items',
  'entries',
  'records',
];

const out = [];
const files = readdirSync(DIR)
  .filter((f) => f.endsWith('.ts'))
  .sort();
for (const f of files) {
  const lines = readFileSync(join(DIR, f), 'utf8').split('\n');
  // 方法定义行索引（name: 'x.y'）
  const defs = [];
  lines.forEach((l, i) => {
    const m = l.match(/name:\s*['"]([a-zA-Z0-9_.]+)['"]/);
    if (m) defs.push({ i, name: m[1] });
  });
  defs.forEach((d, k) => {
    const end = k + 1 < defs.length ? defs[k + 1].i : Math.min(d.i + 80, lines.length);
    const block = lines.slice(d.i, end).join('\n');
    const tokens = PAGING.filter((t) => new RegExp(`\\b${t}\\b`).test(block));
    if (tokens.length === 0) return; // 仅报含分页 token 的候选
    const hints = LIST_HINT.filter(
      (h) =>
        d.name.toLowerCase().includes(h) || new RegExp(`\\b${h}\\b`, 'i').test(block.slice(0, 400)),
    );
    const conf =
      tokens.length >= 2 && hints.length
        ? 'high'
        : hints.length || tokens.length >= 2
          ? 'medium'
          : 'low';
    const note =
      conf === 'high'
        ? '多 token+list 语义，优先复核'
        : conf === 'medium'
          ? '单维度命中，inline 校验需人工确认是否真分页'
          : '仅单 token 命中，假阳概率高';
    out.push({
      file: f,
      line: d.i + 1,
      method: d.name,
      tokens: tokens.join(','),
      hints: hints.join(',') || '-',
      conf,
      note,
    });
  });
}
out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

const L = [];
L.push('# O1 S-A 静态分页审计候选清单（启发式·供人复核非判定）');
L.push(
  `# 扫描 ${files.length} 文件 / ${out.length} 候选方法；catalog K1-K4 声明式 schema 落地后转精确查表（S-A 非终态）`,
);
L.push('# file:line\tmethod\ttokens\tlistHint\tconfidence\tnote');
for (const r of out)
  L.push(`${r.file}:${r.line}\t${r.method}\t${r.tokens}\t${r.hints}\t${r.conf}\t${r.note}`);
const text = `${L.join('\n')}\n`;

const oi = process.argv.indexOf('--out');
if (oi > 0 && process.argv[oi + 1]) {
  writeFileSync(process.argv[oi + 1], text);
  console.error(`wrote ${process.argv[oi + 1]} (${out.length} candidates)`);
} else process.stdout.write(text);
