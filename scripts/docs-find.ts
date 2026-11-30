#!/usr/bin/env bun

/**
 * 按目标检索静态文档。
 *
 * 扫描范围（两级）：
 * - 共享侧：`docs/architecture`、`docs/agents`、`docs/specs`（相对**脚本自身所在仓**，
 *   始终参与）。脚本随共享仓发布：从外层个人仓 cwd 跑 `bun Vessel/scripts/docs-find.ts`
 *   时共享侧仍指向内层代码仓 docs/，输出路径带 `Vessel/` 前缀（可直接从 cwd 打开）；
 *   `--root` 显式给出时共享侧改随该 root（测试语义）。
 * - 个人侧：`docs/constitution`、`docs/lessons`、`docs/roles`、`docs/dev/handoff`、
 *   `docs/state`；从 root 起向上查找（含 root 自身，最多 3 层祖先），取第一个其 `docs/`
 *   下含上述任一目录的祖先作为 personal base，只扫该 base 下实际存在的目录。
 *   CI 只 clone 共享仓库，找不到时静默跳过。
 *
 * 发现：排除 INDEX.md 与 kind: guide（导航页只做导航，不参与检索）。
 * 打分：paths glob 命中 +5（每模块一次）、trigger 每命中 +1、title 命中 +2（每模块一次）。
 * 排序：分数 → paths 命中 → trigger 命中数 → title → glob 具体度 → 文档类型权重 → 路径字典序。
 * 类型权重由「目录类别 + frontmatter 的 kind / status」推出（见 docTypeWeight），同分时
 * 不再按文件体积排序 —— 体积不是相关性，长的现态总览不该被短的历史文档永久压后。
 * 退出码：0 有命中；1 无命中（调用方必须回落 AGENTS.md 硬规则）；2 参数 / 目录错误。
 *
 * 输出 `path` 可直接从 cwd 打开：个人侧文档按 personal base 距 root 的层数加 `../` 前缀。
 *
 * 用法：bun run scripts/docs-find.ts --goal "add RPC method" [--paths <p>] [--trigger <t>] [--json] [--limit 5]
 * `--root` 仅用于测试（默认 process.cwd()）。
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

/**
 * 共享侧 base = 脚本自身所在仓的根（脚本随共享仓发布，docs/ 是它的兄弟目录）。
 * 成文用法是从外层个人仓 cwd 跑 `bun Vessel/scripts/docs-find.ts`（ops guide §3）：
 * 共享文档在内层代码仓 `Vessel/docs/`，不在 cwd 下——共享侧若按 cwd 解析，整个
 * 共享侧静默消失（q-docs-find-broken-link：五触发词全零命中的根因）。cwd 只决定
 * 个人侧 base 与输出路径前缀；`--root` 显式给出时共享侧改随该 root（测试语义不变）。
 */
const SCRIPT_REPO_ROOT = resolve(import.meta.dir, '..');

/** 最小 frontmatter 解析（原来在 `check-docs` 里；按新政策门禁已删，这里保留检索需要的那一点）。 */
export function parseFrontmatter(text: string): Record<string, string> {
  if (!text.startsWith('---\n')) return {};
  const end = text.indexOf('\n---', 4);
  if (end < 0) return {};
  const block = text.slice(4, end);
  const out: Record<string, string> = {};
  for (const line of block.split('\n')) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (match) out[match[1] as string] = (match[2] as string).replace(/^["']|["']$/g, '');
  }
  return out;
}

/** `[a, b]` 或 `- a` 列表 → string[]；解析不出来就给空数组（检索兜底，不是门禁）。 */
export function parseStringArray(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    return trimmed
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map((item) => item.trim().replace(/^["']|["']$/g, ''))
      .filter((item) => item.length > 0);
  }
  return trimmed.length > 0 ? [trimmed] : [];
}

/** 共享侧：相对 root，始终参与扫描。 */
const SHARED_DOC_DIRS = ['docs/architecture', 'docs/agents', 'docs/specs'] as const;
/**
 * 没有 frontmatter 的共享侧目录：用标题 / 文件名 / tags 合成最小模块参与检索。
 * 不要求给历史 ADR、版本记录和根文档补 frontmatter；这是检索兜底，不是结构门禁。
 */
const FALLBACK_SHARED_DIRS = ['docs/operations', 'docs/adr', 'docs/versions', '.'] as const;
/**
 * 个人侧：只在找到 personal base 时扫描。
 * `docs/dev/handoff` 是真交接与存量计划/报告的落点（共享侧同名目录已改名 `docs/specs`），
 * `docs/state` 是当前态（HANDOFF 之外的现态页）的落点；两者都必须在检索里，否则
 * 搜「交接」「状态」永远命中不到人写的那些文件。
 */
const PERSONAL_DOC_DIRS = [
  'docs/constitution',
  'docs/lessons',
  'docs/roles',
  'docs/dev/handoff',
  'docs/state',
] as const;
/**
 * 没有 frontmatter 的**个人侧**目录：人写的交接 / 现态页不要求补 frontmatter，
 * 但必须能被检索命中（否则搜「交接」永远搜不到 `HANDOFF-*.md`，这是检索的 bug 不是纪律）。
 */
const FALLBACK_PERSONAL_DIRS = ['docs/dev/handoff', 'docs/state'] as const;
const MAX_PERSONAL_DEPTH = 3;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const MAX_TOKENS = 256;
const ANCHOR_LIMIT = 20;

export interface DocsFindOptions {
  goals: string[];
  paths: string[];
  triggers: string[];
  limit: number;
  root: string;
  json: boolean;
}

export interface DocsFindAnchor {
  id?: string;
  text?: string;
  line: number;
}

export interface DocsFindResult {
  title: string;
  path: string;
  kind: string;
  score: number;
  why: string[];
  estTokens: number;
  anchors: DocsFindAnchor[];
}

interface ModuleDoc {
  path: string;
  title: string;
  /** 展示用的 kind：兜底模块一律合成 `current`，保持输出稳定。 */
  kind: string;
  /**
   * frontmatter 里**显式**写出的 kind；ADR 没有 kind 字段，根文档 / versions 没有
   * frontmatter，落在这里都是 undefined。类型权重只信显式声明，不信合成值。
   */
  declaredKind?: string;
  /** frontmatter 的 `status`（ADR 用 accepted / proposed / superseded）。 */
  status?: string;
  /** 文档类别：只由「哪一侧的哪个目录」决定，供同分排序用。 */
  category: DocCategory;
  triggers: string[];
  paths: string[];
  text: string;
}

interface LoadResult {
  modules: ModuleDoc[];
  warnings: string[];
}

/**
 * 一个扫描 base：base 是磁盘绝对路径，displayBase 是输出用的可直接打开的前缀
 * （共享侧为空，个人侧为若干 `../`），dirs 是要扫的 root 相对目录。
 */
interface DocDir {
  base: string;
  displayBase: string;
  dirs: readonly string[];
}

interface RunResult {
  exitCode: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

const USAGE = `用法: bun run scripts/docs-find.ts --goal "<目标>" [--paths <路径>] [--trigger <词>] [--json] [--limit 5]

  --goal <text>     目标文本；可重复；与 --paths / --trigger 至少给一个
  --paths <p>       仓库相对路径；可重复或逗号分隔
  --trigger <t>     精确 trigger；可重复
  --json            只输出 JSON
  --limit <n>       返回条数，默认 5，上限 20
  --root <dir>      仅用于测试（默认 process.cwd()）
  --help            显示本说明

扫描范围：脚本自身所在仓的 docs/architecture、docs/agents、docs/specs；docs/operations、
docs/adr、docs/versions 与根目录文档用标题/文件名做无 frontmatter 兜底（外层个人仓 cwd
跑时输出带 Vessel/ 前缀；--root 显式时共享侧改随该 root）；若 root 或其 3 层内
祖先存在 docs/constitution、docs/lessons、docs/roles、docs/dev/handoff、docs/state，
则同时扫描最近的那个 base（个人侧，输出路径带 ../ 前缀，可直接从 cwd 打开；
找不到时静默跳过）。
`;

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const ascii = lower.match(/[a-z0-9][a-z0-9_./-]*/g) ?? [];
  const han = text.match(/\p{Script=Han}+/gu) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (token: string): void => {
    if (!token || seen.has(token) || out.length >= MAX_TOKENS) return;
    seen.add(token);
    out.push(token);
  };
  for (const token of ascii) add(token);
  for (const run of han) {
    if (run.length >= 2) {
      add(run);
      for (let index = 0; index < run.length - 1; index += 1) add(run.slice(index, index + 2));
    } else {
      add(run);
    }
  }
  return out;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

function matchTrigger(trigger: string, goalLower: string, tokens: Set<string>): boolean {
  const value = trigger.toLowerCase();
  if (!value) return false;
  if (value.includes(' ')) return goalLower.includes(value);
  if (/[_./-]/.test(value)) return goalLower.includes(value) || tokens.has(value);
  return tokens.has(value);
}

function titleMatches(title: string, tokens: Set<string>): boolean {
  const lower = title.toLowerCase();
  for (const token of tokens) {
    if (token.length >= 2 && lower.includes(token)) return true;
  }
  return false;
}

function estimateTokens(text: string): number {
  const cjk = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const other = [...text].length - cjk;
  return Math.ceil(cjk + other / 4);
}

function extractAnchors(text: string): DocsFindAnchor[] {
  const lines = text.split('\n');
  const anchors: DocsFindAnchor[] = [];
  const seen = new Set<string>();
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const idMatch = /id="([^"]+)"/.exec(line);
    if (idMatch?.[1]) {
      const key = `id:${idMatch[1]}`;
      if (!seen.has(key)) {
        seen.add(key);
        anchors.push({ id: idMatch[1], line: index + 1 });
      }
    }
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (heading?.[1]) {
      const key = `text:${heading[1]}:${index + 1}`;
      if (!seen.has(key)) {
        seen.add(key);
        anchors.push({ text: heading[1], line: index + 1 });
      }
    }
    if (anchors.length >= ANCHOR_LIMIT) break;
  }
  return anchors;
}

/**
 * 解析参与扫描的文档目录。
 *
 * 共享侧相对 sharedBase（默认=脚本自身所在仓根；--root 显式时=root），displayBase
 * 是 root 到 sharedBase 的相对前缀（同仓为空，外层 cwd 跑为 `Vessel/`），输出可直接
 * 从 cwd 打开。个人侧从 root 向上最多 3 层祖先里找第一个
 * `docs/{constitution,lessons,roles,dev/handoff,state}` 存在的祖先作为 personal base；
 * 只加入该 base 下实际存在的目录，找不到时静默跳过。
 */
function resolveDocDirs(root: string, sharedBase: string): DocDir[] {
  const sharedRel = relative(root, sharedBase).replace(/\\/g, '/');
  const sharedDisplayBase = sharedRel === '' ? '' : `${sharedRel}/`;
  const dirs: DocDir[] = SHARED_DOC_DIRS.map((dir) => ({
    base: sharedBase,
    displayBase: sharedDisplayBase,
    dirs: [dir],
  }));
  for (const dir of FALLBACK_SHARED_DIRS) {
    if (existsSync(join(sharedBase, dir)))
      dirs.push({ base: sharedBase, displayBase: sharedDisplayBase, dirs: [dir] });
  }
  let personalBase: string | null = null;
  let depth = 0;
  let candidate = root;
  for (let step = 0; step <= MAX_PERSONAL_DEPTH; step += 1) {
    if (PERSONAL_DOC_DIRS.some((dir) => existsSync(join(candidate, dir)))) {
      personalBase = candidate;
      depth = step;
      break;
    }
    const parent = dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  if (personalBase === null) return dirs;
  const present = PERSONAL_DOC_DIRS.filter((dir) => existsSync(join(personalBase, dir)));
  if (present.length === 0) return dirs;
  dirs.push({ base: personalBase, displayBase: '../'.repeat(depth), dirs: present });
  return dirs;
}

/**
 * 文档类别：只由「共享侧 / 个人侧」+「所在目录」决定，不看文件名。
 *
 * 分层依据 docs/DOC-MANAGEMENT.md 的阅读顺序：现态（architecture / agents）→ 决策溯源
 * （adr / versions）→ 运维细节（operations）；个人侧（constitution / lessons / roles /
 * dev/handoff / state）
 * 是跨项目复用的方法与经验，单列一类。
 */
type DocCategory = 'architecture' | 'adr' | 'operations' | 'version' | 'root' | 'personal';

/** 没有显式 kind（根文档 / versions / 老 ADR）或 status 不明时的中性基准。 */
const NEUTRAL_WEIGHT = 16;

/** frontmatter `kind` 的权重：current 描述「现在是什么」，是检索的第一权威。 */
const KIND_WEIGHT: Record<string, number> = {
  current: 30,
  advisory: 26, // 约定与建议：有约束力，但不是现状事实
  target: 22, // 目标态：意图，尚未落地
};

/** ADR 用 `status` 而不是 `kind` 定权：已被取代的决策最该沉底。 */
const ADR_STATUS_WEIGHT: Record<string, number> = {
  accepted: 24,
  proposed: 16,
  superseded: 4,
};

/**
 * 目录类别加成：同一个 kind 内按「现态架构 > 运维手册 > 规则/决策 > 时间线」分层，
 * 与 docs/DOC-MANAGEMENT.md 的阅读顺序一致。数值只是排序刻度，不参与命中分数。
 */
const CATEGORY_BONUS: Record<DocCategory, number> = {
  architecture: 6, // docs/architecture、docs/agents：现态与约定的常青文本
  operations: 3, // docs/operations：按主题查时该紧跟在架构之后
  personal: 2, // constitution / lessons / roles / dev/handoff / state：规则、方法论与真交接
  adr: 2, // docs/adr：解释「为什么」，具体现状仍以架构为准
  root: 0, // 根文档：杂项入口
  version: -8, // docs/versions：版本时间线，只做回溯旁证
};

function classifyDoc(displayBase: string, relativeDir: string): DocCategory {
  if (displayBase !== '') return 'personal';
  switch (normalizePath(relativeDir)) {
    case 'docs/architecture':
    case 'docs/agents':
    // docs/specs：功能定稿（规格 / 设计 / 简报），与 architecture 同属「现态常青文本」，
    // 实现前读它、实现后它冻结；分层加成与 architecture 同档。
    case 'docs/specs':
      return 'architecture';
    case 'docs/adr':
      return 'adr';
    case 'docs/operations':
      return 'operations';
    case 'docs/versions':
      return 'version';
    default:
      return 'root';
  }
}

/**
 * 同分排序用的文档类型权重：数值只由「目录类别 + frontmatter 的 kind / status」推出，
 * 对任何具体文件名都不特判。高者先出，只有权重也相同才继续用命中细节和路径字典序。
 *
 * 旧规则在同分处用 estTokens 升序（越短越靠前），于是 6.4k 的现态总览在「team member
 * 分工」这类查询里被几百 tok 的历史 ADR 挤到后面 —— 体积不是相关性，已移除。
 */
function docTypeWeight(module: ModuleDoc): number {
  const bonus = CATEGORY_BONUS[module.category];
  if (module.category === 'adr') {
    const status = (module.status ?? '').toLowerCase();
    return (ADR_STATUS_WEIGHT[status] ?? NEUTRAL_WEIGHT) + bonus;
  }
  const declared = module.declaredKind?.toLowerCase();
  return (declared ? (KIND_WEIGHT[declared] ?? NEUTRAL_WEIGHT) : NEUTRAL_WEIGHT) + bonus;
}

function fallbackModule(
  relative: string,
  file: string,
  text: string,
  frontmatter: Record<string, string> | null,
  category: DocCategory,
): ModuleDoc {
  const heading = /^#{1,6}\s+(.+?)\s*$/m.exec(text)?.[1]?.trim();
  const title = frontmatter?.title ?? heading ?? file.replace(/\.md$/, '');
  const tags = frontmatter?.tags ? (parseStringArray(frontmatter.tags) ?? []) : [];
  const nameTokens = file
    .replace(/\.md$/, '')
    .split(/[-_.\s]+/)
    .filter(Boolean);
  const triggers = [...new Set([...nameTokens, ...tags, ...tokenize(title)])].slice(0, 30);
  return {
    path: relative,
    title,
    kind: 'current',
    // 兜底模块的 kind 是合成的，只用于展示；类型权重只认 frontmatter 里显式写的值。
    declaredKind: frontmatter?.kind,
    status: frontmatter?.status,
    category,
    triggers,
    paths: [relative],
    text,
  };
}

async function loadModules(dirs: DocDir[]): Promise<LoadResult> {
  const modules: ModuleDoc[] = [];
  const warnings: string[] = [];
  const fallbackDirs = new Set<string>([...FALLBACK_SHARED_DIRS, ...FALLBACK_PERSONAL_DIRS]);
  for (const dir of dirs) {
    for (const relativeDir of dir.dirs) {
      const full = join(dir.base, relativeDir);
      if (!existsSync(full)) continue;
      const files = await readdir(full);
      const markdown = files.filter((file) => file.endsWith('.md') && file !== 'INDEX.md').sort();
      const fallback = fallbackDirs.has(relativeDir);
      const category = classifyDoc(dir.displayBase, relativeDir);
      for (const file of markdown) {
        const relative = `${dir.displayBase}${relativeDir}/${file}`;
        const text = await readFile(join(full, file), 'utf8');
        const frontmatter = parseFrontmatter(text);
        // guide 只做导航（镜像 INDEX.md 排除）：不参与发现与打分。
        if (frontmatter.kind === 'guide') continue;
        if (!frontmatter) {
          if (fallback) {
            modules.push(fallbackModule(relative, file, text, null, category));
            continue;
          }
          warnings.push(`${relative}: 缺少合法 frontmatter，跳过`);
          continue;
        }
        const triggers = parseStringArray(frontmatter.triggers ?? '');
        const paths = parseStringArray(frontmatter.paths ?? '');
        if (!frontmatter.title || !frontmatter.kind || !triggers || !paths) {
          if (fallback) {
            modules.push(fallbackModule(relative, file, text, frontmatter, category));
            continue;
          }
          warnings.push(`${relative}: frontmatter 字段不完整，跳过`);
          continue;
        }
        modules.push({
          path: relative,
          title: frontmatter.title,
          kind: frontmatter.kind,
          declaredKind: frontmatter.kind,
          status: frontmatter.status,
          category,
          triggers,
          paths,
          text,
        });
      }
    }
  }
  return { modules, warnings };
}

function scoreModule(
  module: ModuleDoc,
  options: DocsFindOptions,
  tokens: Set<string>,
  goalLower: string,
): DocsFindResult {
  const why: string[] = [];
  const triggerHits = new Set<string>();
  for (const trigger of module.triggers) {
    if (matchTrigger(trigger, goalLower, tokens)) triggerHits.add(trigger.toLowerCase());
  }
  for (const trigger of options.triggers) {
    const value = trigger.toLowerCase();
    if (module.triggers.some((item) => item.toLowerCase() === value)) triggerHits.add(value);
  }

  const matchedGlobs = new Set<string>();
  for (const queryPath of options.paths) {
    for (const glob of module.paths) {
      try {
        const matcher = new Bun.Glob(glob);
        if (matcher.match(queryPath) || matcher.match(`${queryPath}/__probe__`)) {
          matchedGlobs.add(glob);
          break;
        }
      } catch {
        // 非法 glob 视为不命中；结构门禁会单独报 frontmatter 问题。
      }
    }
  }
  if (matchedGlobs.size > 0) why.push(...[...matchedGlobs].map((glob) => `path:${glob}`));
  for (const trigger of triggerHits) why.push(`trigger:${trigger}`);
  const titleHit = titleMatches(module.title, tokens);
  if (titleHit) why.push('title');

  const score = (matchedGlobs.size > 0 ? 5 : 0) + triggerHits.size + (titleHit ? 2 : 0);
  return {
    title: module.title,
    path: module.path,
    kind: module.kind,
    score,
    why,
    estTokens: estimateTokens(module.text),
    anchors: extractAnchors(module.text),
  };
}

/** 排序用包装：DocsFindResult 保持 JSON 契约不变，类型权重只在内部参与比较。 */
interface ScoredModule {
  result: DocsFindResult;
  /** 文档类型权重，同分时先比它（大者先出）；见 docTypeWeight。 */
  weight: number;
}

function compareResults(left: ScoredModule, right: ScoredModule): number {
  if (right.result.score !== left.result.score) return right.result.score - left.result.score;
  const leftPath = left.result.why.some((item) => item.startsWith('path:')) ? 1 : 0;
  const rightPath = right.result.why.some((item) => item.startsWith('path:')) ? 1 : 0;
  if (rightPath !== leftPath) return rightPath - leftPath;
  const leftTriggers = left.result.why.filter((item) => item.startsWith('trigger:')).length;
  const rightTriggers = right.result.why.filter((item) => item.startsWith('trigger:')).length;
  if (rightTriggers !== leftTriggers) return rightTriggers - leftTriggers;
  const leftTitle = left.result.why.includes('title') ? 1 : 0;
  const rightTitle = right.result.why.includes('title') ? 1 : 0;
  if (rightTitle !== leftTitle) return rightTitle - leftTitle;
  // 更具体的 glob 优先（长度作为代理），避免 packages/** 压过精确模块。
  const pathLength = (result: DocsFindResult): number =>
    result.why
      .filter((item) => item.startsWith('path:'))
      .reduce((max, item) => Math.max(max, item.length), 0);
  const leftPathLength = pathLength(left.result);
  const rightPathLength = pathLength(right.result);
  if (rightPathLength !== leftPathLength) return rightPathLength - leftPathLength;
  // 命中细节都相同时看文档类型（现态 > 决策/规则 > 时间线），不按体积排。
  if (right.weight !== left.weight) return right.weight - left.weight;
  // 最后才用路径字典序兜底：同一输入永远得到同一顺序。
  return left.result.path < right.result.path ? -1 : left.result.path > right.result.path ? 1 : 0;
}

function formatHuman(results: DocsFindResult[], fallback: boolean): string {
  if (results.length === 0) {
    return '无命中，回落 AGENTS.md 硬规则\n';
  }
  const lines: string[] = [];
  for (const result of results) {
    lines.push(
      `${result.score}  ${result.kind}  ${result.path}  ${result.title}  ~${result.estTokens} tok`,
    );
    if (result.why.length > 0) lines.push(`  why: ${result.why.join(', ')}`);
    if (result.anchors.length > 0) {
      const anchors = result.anchors
        .slice(0, 5)
        .map((anchor) => anchor.id ?? `${anchor.text}@${anchor.line}`)
        .join(', ');
      lines.push(`  anchors: ${anchors}`);
    }
  }
  if (fallback) lines.push('（fallback: 无命中，回落 AGENTS.md 硬规则）');
  return `${lines.join('\n')}\n`;
}

export async function runDocsFind(argv: string[], defaultRoot = process.cwd()): Promise<RunResult> {
  const goals: string[] = [];
  const paths: string[] = [];
  const triggers: string[] = [];
  let limit = DEFAULT_LIMIT;
  let root = defaultRoot;
  let rootExplicit = false;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const next = (): string | null => {
      const value = argv[index + 1];
      if (value === undefined) return null;
      index += 1;
      return value;
    };
    if (arg === '--help') {
      return { exitCode: 0, stdout: USAGE, stderr: '' };
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--goal' || arg === '--trigger') {
      const value = next();
      if (value === null || value.trim() === '') {
        return { exitCode: 2, stdout: '', stderr: `${arg} 需要一个非空值\n` };
      }
      (arg === '--goal' ? goals : triggers).push(value.trim());
      continue;
    }
    if (arg === '--paths') {
      const value = next();
      if (value === null) return { exitCode: 2, stdout: '', stderr: '--paths 需要一个值\n' };
      for (const part of value.split(',')) {
        const normalized = normalizePath(part.trim());
        if (normalized) paths.push(normalized);
      }
      continue;
    }
    if (arg === '--limit') {
      const value = next();
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        return { exitCode: 2, stdout: '', stderr: `--limit 必须是 1..${MAX_LIMIT} 的整数\n` };
      }
      limit = parsed;
      continue;
    }
    if (arg === '--root') {
      const value = next();
      if (value === null) return { exitCode: 2, stdout: '', stderr: '--root 需要一个值\n' };
      root = resolve(value);
      rootExplicit = true;
      continue;
    }
    return { exitCode: 2, stdout: '', stderr: `未知参数：${arg}\n\n${USAGE}` };
  }

  if (goals.length === 0 && paths.length === 0 && triggers.length === 0) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `至少给 --goal / --paths / --trigger 之一\n\n${USAGE}`,
    };
  }

  const docDirs = resolveDocDirs(root, rootExplicit ? root : SCRIPT_REPO_ROOT);
  const { modules, warnings } = await loadModules(docDirs);
  const stderr = warnings.length > 0 ? `${warnings.join('\n')}\n` : '';
  if (modules.length === 0) {
    const scanned = [...SHARED_DOC_DIRS, ...PERSONAL_DOC_DIRS].join(' / ');
    return {
      exitCode: 2,
      stdout: '',
      stderr: `${stderr}没有可解析的模块（检查 ${scanned}）\n`,
    };
  }

  const goalLower = goals.join(' ').toLowerCase();
  const tokens = new Set(tokenize(goals.join(' ')));
  const options: DocsFindOptions = { goals, paths, triggers, limit, root, json };
  const results = modules
    .map((module) => ({
      result: scoreModule(module, options, tokens, goalLower),
      weight: docTypeWeight(module),
    }))
    .filter((item) => item.result.score > 0)
    .sort(compareResults)
    .slice(0, limit)
    .map((item) => item.result);

  const fallback = results.length === 0;
  if (json) {
    const payload = {
      query: { goal: goals.join(' '), paths, triggers },
      results,
      count: results.length,
      fallback,
    };
    return { exitCode: fallback ? 1 : 0, stdout: `${JSON.stringify(payload, null, 2)}\n`, stderr };
  }
  return { exitCode: fallback ? 1 : 0, stdout: formatHuman(results, fallback), stderr };
}

if (import.meta.main) {
  const result = await runDocsFind(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
