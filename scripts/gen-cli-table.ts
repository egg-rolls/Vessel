#!/usr/bin/env bun
/**
 * gen-cli-table —— K1c C-a：CLI 命令表生成器（command-spec 运行时单源，零 codegen 依赖）。
 *
 * 单源＝src/cli/command-spec.ts COMMAND_SCHEMA（各域 *_SCHEMA 展开，runtime import）；
 * flag 语义复用 src/cli/project.ts 投射助手（specFlagPlaceholder/specFlagHelp/flagDef），
 * i18n 复用 tIn（zh-CN/en；解析失败标原文 key＋summary_unresolved，不静默丢）。
 * 产物＝docs/architecture/cli-catalog.json＋cli-catalog.md（additive，AUTO-GENERATED 边界）。
 * C-b（lifecycle 标注）/C-c（幽灵检测）不在本批；不改任何 command-spec/CLI 行为。
 *
 * 用法：bun run scripts/gen-cli-table.ts [--check]
 * 退出码：0 成功/新鲜；1 陈旧（--check）；2 参数/产物缺失/IO 错误。
 * 幂等：同 HEAD 重跑逐字节一致（除 generated_at）；schema_hash＝FLAG_DEFS＋
 * PURE_GROUP_SUMMARIES＋COMMAND_SCHEMA 规范化 JSON（函数取 toString）的 sha256。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  COMMAND_SCHEMA,
  type CommandSpec,
  FLAG_DEFS,
  type FlagLiteral,
  flagDef,
  PURE_GROUP_SUMMARIES,
} from '../src/cli/command-spec';
import { flagPlaceholder, specFlagHelp, specFlagPlaceholder } from '../src/cli/project';
import { type Locale, tIn } from '../src/i18n';

const ROOT = join(import.meta.dir, '..');
const JSON_PATH = join(ROOT, 'docs', 'architecture', 'cli-catalog.json');
const MD_PATH = join(ROOT, 'docs', 'architecture', 'cli-catalog.md');
const LOCALES: readonly Locale[] = ['zh-CN', 'en'];

/** 机器可读 flag 条目（设计 §2 flags[]；单源无 default 值声明 ⇒ 不臆造该字段）。 */
interface CatalogFlag {
  readonly name: string;
  readonly type: string;
  readonly aliases?: readonly string[];
  readonly hidden: boolean;
  readonly deprecated?: string;
  readonly global?: boolean;
  readonly required: boolean;
  readonly repeatable?: boolean;
  readonly placeholder: string | null;
  readonly help_key: string;
  readonly candidates?: readonly string[];
}

/** 机器可读命令条目（设计 §2 commands[]；lifecycle/ghost_target 属 C-b/C-c，本批不产出）。 */
interface CatalogCommand {
  readonly path: readonly string[];
  readonly surface: string;
  readonly summary_key: string;
  readonly summary: Record<Locale, string>;
  readonly summary_unresolved?: readonly Locale[];
  readonly hidden?: boolean;
  readonly removed?: string;
  readonly group_summary_key?: string;
  readonly positionals: string | null;
  readonly help_args?: string;
  readonly positional_candidates?: readonly string[];
  readonly flags: readonly CatalogFlag[];
  readonly required_flags?: readonly string[];
  readonly usage?: string;
  readonly exclusive?: readonly (readonly string[])[];
  readonly exit_codes?: readonly { readonly code: number; readonly summary: string }[];
  readonly has_validate: boolean;
  readonly has_load: boolean;
}

/** catalog 顶层（设计 §2：source_head/generated_at/commands/schema_hash）。 */
interface Catalog {
  readonly source_head: string;
  readonly generated_at: string;
  readonly schema_hash: string;
  readonly command_count: number;
  readonly commands: readonly CatalogCommand[];
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function gitHead(): string {
  // 经 bash 调 git：worktree 的 gitdir 指针为 MSYS 风格（/mnt/d），统一 MSYS/原生 git 路径口径。
  const result = spawnSync('bash', ['-c', 'git rev-parse HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) fail(`git rev-parse HEAD 失败: ${result.stderr ?? ''}`);
  return (result.stdout ?? '').trim();
}

/** 规范化 JSON：函数取 toString（validate/load 源码入哈希），键序＝声明序（确定性）。 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'function' ? String(v) : v));
}

/** schema_hash＝全部 *_SCHEMA 展开＋flag 规范表＋纯分组摘要的内容哈希（陈旧检测）。 */
function schemaHash(): string {
  const payload = canonical({
    flagDefs: FLAG_DEFS,
    pureGroupSummaries: PURE_GROUP_SUMMARIES,
    commands: COMMAND_SCHEMA,
  });
  return createHash('sha256').update(payload).digest('hex');
}

/** 双 locale 解析；text===key ⇒ 两 catalog 均缺 ⇒ 标原文 key＋unresolved（不静默丢）。 */
function resolveSummary(key: string): {
  texts: Record<Locale, string>;
  unresolved: Locale[];
} {
  const texts = {} as Record<Locale, string>;
  const unresolved: Locale[] = [];
  for (const locale of LOCALES) {
    const text = tIn(locale, key);
    texts[locale] = text;
    if (text === key) unresolved.push(locale);
  }
  return { texts, unresolved };
}

/** flag 条目：语义全走 project.ts 投射助手（reuse-first，不另造第二套）。 */
function flagEntry(
  spec: CommandSpec,
  name: FlagLiteral,
  requiredFlags: readonly string[],
): CatalogFlag {
  const def = flagDef(name);
  if (def === undefined) fail(`${spec.path.join(' ')}: flag ${name} 不在 FLAG_DEFS`);
  const override = spec.flagOverrides?.[name];
  const value = override?.value ?? def.value;
  return {
    name,
    type: value.kind,
    ...(def.aliases !== undefined && def.aliases.length > 0 ? { aliases: def.aliases } : {}),
    hidden: def.hidden === true || override?.hidden === true,
    ...(def.deprecated !== undefined ? { deprecated: def.deprecated } : {}),
    ...(def.global === true ? { global: true } : {}),
    required: requiredFlags.includes(name),
    ...(def.repeatable === true ? { repeatable: true } : {}),
    placeholder: specFlagPlaceholder(spec, name),
    help_key: specFlagHelp(spec, name),
    ...(value.kind === 'enum' ? { candidates: value.candidates } : {}),
  };
}

/** 命令条目：spec 全量声明（含 hidden/removed；判据②零遗漏零臆造）。 */
function commandEntry(spec: CommandSpec): CatalogCommand {
  const flags = spec.flags ?? [];
  // required 口径同 project.ts projectHelp：spec.required ?? def.required（hidden+required 现 0 实例）。
  const requiredFlags = spec.required ?? flags.filter((f) => flagDef(f)?.required === true);
  const { texts, unresolved } = resolveSummary(spec.summary);
  return {
    path: spec.path,
    surface: spec.surface,
    summary_key: spec.summary,
    summary: texts,
    ...(unresolved.length > 0 ? { summary_unresolved: unresolved } : {}),
    ...(spec.hidden === true ? { hidden: true } : {}),
    ...(spec.removed !== undefined ? { removed: spec.removed } : {}),
    ...(spec.groupSummary !== undefined ? { group_summary_key: spec.groupSummary } : {}),
    positionals: spec.positional ?? null,
    ...(spec.helpArgs !== undefined ? { help_args: spec.helpArgs } : {}),
    ...(spec.positionalCandidates !== undefined
      ? { positional_candidates: spec.positionalCandidates }
      : {}),
    flags: flags.map((name) => flagEntry(spec, name, requiredFlags)),
    ...(requiredFlags.length > 0 ? { required_flags: requiredFlags } : {}),
    ...(spec.usage !== undefined ? { usage: spec.usage } : {}),
    ...(spec.exclusive !== undefined ? { exclusive: spec.exclusive } : {}),
    ...(spec.exitCodes !== undefined
      ? { exit_codes: spec.exitCodes.map((e) => ({ code: e.code, summary: e.summary })) }
      : {}),
    has_validate: typeof spec.validate === 'function',
    has_load: typeof spec.load === 'function',
  };
}

function buildCatalog(): Catalog {
  return {
    source_head: gitHead(),
    generated_at: new Date().toISOString(),
    schema_hash: schemaHash(),
    command_count: COMMAND_SCHEMA.length,
    commands: COMMAND_SCHEMA.map(commandEntry),
  };
}

// ── Markdown 渲染（由 catalog 数据渲染；命令树＋flag 表；生命周期语义表属 C-b 不在本批） ──

function mdEscape(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** zh-CN 摘要；未解析 ⇒ 显式标原文 key（不静默丢）。 */
function summaryText(command: CatalogCommand): string {
  if ((command.summary_unresolved ?? []).includes('zh-CN')) {
    return `\`${command.summary_key}\`（未解析）`;
  }
  return command.summary['zh-CN'];
}

interface TreeNode {
  segment: string;
  command?: CatalogCommand;
  children: Map<string, TreeNode>;
}

function buildTree(commands: readonly CatalogCommand[]): Map<string, TreeNode> {
  const roots = new Map<string, TreeNode>();
  for (const command of commands) {
    let children = roots;
    let node: TreeNode | undefined;
    for (const segment of command.path) {
      node = children.get(segment);
      if (node === undefined) {
        node = { segment, children: new Map() };
        children.set(segment, node);
      }
      children = node.children;
    }
    if (node !== undefined) node.command = command;
  }
  return roots;
}

function renderTreeNodes(
  nodes: Map<string, TreeNode>,
  depth: number,
  prefix: string,
  lines: string[],
): void {
  for (const node of nodes.values()) {
    const fullPath = prefix === '' ? node.segment : `${prefix} ${node.segment}`;
    const indent = '  '.repeat(depth);
    const command = node.command;
    if (command !== undefined) {
      const marks = [
        command.hidden === true ? 'hidden' : null,
        command.removed !== undefined ? 'removed' : null,
        command.surface === 'entry' ? 'entry' : null,
      ].filter((m): m is string => m !== null);
      const markText = marks.length > 0 ? `〔${marks.join('/')}〕` : '';
      lines.push(`${indent}- \`${fullPath}\`${markText} — ${mdEscape(summaryText(command))}`);
    } else {
      const groupKey = PURE_GROUP_SUMMARIES[fullPath];
      const groupText = groupKey !== undefined ? tIn('zh-CN', groupKey) : '';
      lines.push(
        `${indent}- \`${fullPath}\`（分组）${groupText === '' ? '' : ` — ${mdEscape(groupText)}`}`,
      );
    }
    renderTreeNodes(node.children, depth + 1, fullPath, lines);
  }
}

function renderMarkdown(catalog: Catalog): string {
  const lines: string[] = [];
  const date = catalog.generated_at.slice(0, 10);
  lines.push('---');
  lines.push('title: CLI 命令目录（自动生成）');
  lines.push('kind: current');
  lines.push(
    'triggers: [cli, catalog, 命令表, command-spec, 自动生成, cli-catalog, flags, positionals, schema_hash]',
  );
  lines.push(`keywords: [cli-catalog, command-spec, K1c, C-a, schema_hash, 自动生成, ${date}]`);
  lines.push(`date: ${date}`);
  lines.push('paths: [src/cli/command-spec.ts, src/cli/command-spec/**, scripts/gen-cli-table.ts]');
  lines.push('---');
  lines.push('');
  lines.push(
    '<!-- AUTO-GENERATED: cli-catalog（scripts/gen-cli-table.ts）；勿手改；重生成：bun run scripts/gen-cli-table.ts -->',
  );
  lines.push('');
  lines.push('# CLI 命令目录（command-spec 单源自动生成）');
  lines.push('');
  lines.push(
    `> source_head: \`${catalog.source_head}\` ｜ schema_hash: \`${catalog.schema_hash}\` ｜ 命令数: ${catalog.command_count}`,
  );
  lines.push(
    '> 单源＝`src/cli/command-spec/` 各域 `*_SCHEMA`（runtime import，零 codegen 依赖）；flag 语义复用 `src/cli/project.ts` 投射。',
  );
  lines.push(
    '> 本批＝C-a（纯读命令面）；lifecycle 标注（C-b）与幽灵检测（C-c）未含。陈旧检测：`bun run scripts/gen-cli-table.ts --check`。',
  );
  lines.push('');
  lines.push('## 命令树');
  lines.push('');
  renderTreeNodes(buildTree(catalog.commands), 0, '', lines);
  lines.push('');
  lines.push('## 命令明细（按 schema 声明序；*＝必填 flag）');
  lines.push('');
  lines.push('| 路径 | 摘要（zh-CN） | positionals | flags | validate |');
  lines.push('|---|---|---|---|---|');
  for (const command of catalog.commands) {
    const flags = command.flags
      .map((f) => `${f.name}${f.required ? '*' : ''}${f.hidden ? '(hidden)' : ''}`)
      .join(', ');
    const positionals = command.help_args ?? command.positionals ?? '—';
    lines.push(
      `| \`${command.path.join(' ')}\` | ${mdEscape(summaryText(command))} | ${mdEscape(positionals)} | ${mdEscape(flags === '' ? '—' : flags)} | ${command.has_validate ? '✓' : '—'} |`,
    );
  }
  lines.push('');
  lines.push('## flag 规范表（FLAG_DEFS 单源；占位/说明复用 project.ts 投射）');
  lines.push('');
  lines.push('| flag | 别名 | 类型 | 占位 | 说明（zh-CN） | 全局 | hidden | 弃用键 |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const name of Object.keys(FLAG_DEFS)) {
    const def = flagDef(name);
    if (def === undefined) continue;
    const helpText =
      def.help === undefined
        ? '—'
        : tIn('zh-CN', def.help) === def.help
          ? `\`${def.help}\`（未解析）`
          : tIn('zh-CN', def.help);
    lines.push(
      `| ${def.flag} | ${mdEscape((def.aliases ?? []).join(', ') || '—')} | ${def.value.kind} | ${mdEscape(flagPlaceholder(def.value) ?? '—')} | ${mdEscape(helpText)} | ${def.global === true ? '✓' : '—'} | ${def.hidden === true ? '✓' : '—'} | ${def.deprecated ?? '—'} |`,
    );
  }
  lines.push('');
  lines.push('## i18n 解析失败清单（标原文 key，不静默丢）');
  lines.push('');
  const unresolved = catalog.commands.filter((c) => (c.summary_unresolved ?? []).length > 0);
  if (unresolved.length === 0) {
    lines.push('（无：全部命令 summary 在 zh-CN/en 双 catalog 解析成功。）');
  } else {
    for (const command of unresolved) {
      lines.push(
        `- \`${command.path.join(' ')}\`: \`${command.summary_key}\` × ${(command.summary_unresolved ?? []).join(', ')}`,
      );
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

// ── 产物写入 / 陈旧检测 ──

/** biome 兼容 JSON 序列化：对象恒展开；数组无对象且含尾逗号 ≤100 列则内联（实测不动点）。 */
function jsonSerialize(value: unknown, indent: string, prefix: string): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const items = value.map((item) => jsonSerialize(item, `${indent}  `, ''));
    const inline = `[${items.join(', ')}]`;
    const flat = items.every((item) => !item.includes('\n'));
    if (flat && indent.length + prefix.length + inline.length + 1 <= 100) return inline;
    const body = value.map((item) => `${indent}  ${jsonSerialize(item, `${indent}  `, '')}`);
    return `[\n${body.join(',\n')}\n${indent}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    const body = entries.map(([key, v]) => {
      const keyText = JSON.stringify(key);
      return `${indent}  ${keyText}: ${jsonSerialize(v, `${indent}  `, `${keyText}: `)}`;
    });
    return `{\n${body.join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function writeArtifacts(catalog: Catalog): void {
  writeFileSync(JSON_PATH, `${jsonSerialize(catalog, '', '')}\n`, 'utf8');
  writeFileSync(MD_PATH, renderMarkdown(catalog), 'utf8');
}

/** --check：schema_hash 比对（陈旧即报，勿静默用旧产物）；产物缺失/不可读 ⇒ 2。 */
function checkStaleness(): number {
  if (!existsSync(JSON_PATH)) {
    process.stderr.write('cli-catalog.json 缺失：先运行 bun run scripts/gen-cli-table.ts\n');
    return 2;
  }
  let stored: Catalog;
  try {
    stored = JSON.parse(readFileSync(JSON_PATH, 'utf8')) as Catalog;
  } catch (error) {
    process.stderr.write(`cli-catalog.json 不可读: ${String(error)}\n`);
    return 2;
  }
  const current = schemaHash();
  if (stored.schema_hash !== current) {
    process.stderr.write(
      `cli-catalog 陈旧: 产物 schema_hash=${stored.schema_hash} ≠ 当前=${current}；重跑 bun run scripts/gen-cli-table.ts\n`,
    );
    return 1;
  }
  process.stdout.write(`cli-catalog 新鲜: schema_hash=${current}\n`);
  return 0;
}

function main(): number {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== '--check')) {
    process.stderr.write('用法: bun run scripts/gen-cli-table.ts [--check]\n');
    return 2;
  }
  if (args.includes('--check')) return checkStaleness();
  const catalog = buildCatalog();
  writeArtifacts(catalog);
  process.stdout.write(
    `cli-catalog 生成: ${catalog.command_count} 命令 → docs/architecture/cli-catalog.{json,md}（schema_hash=${catalog.schema_hash}）\n`,
  );
  return 0;
}

process.exit(main());
