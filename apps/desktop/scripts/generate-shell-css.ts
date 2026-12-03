/**
 * shell.css 构建期生成（D-E 定案，冻结规范 §4.2：build-time generation 真单源）。
 *
 * tokens.css（apps/web/src/styles/tokens.css）是唯一值权威；本脚本提取 functional
 * token 子集（亮/暗双档）生成壳页 shell.css 的 **token 定义区（禁手改）**，再拼接
 * **组件类手写区**（scripts/shell-components.css，引用生成 token，禁裸 hex）。
 * generate-icons.ts 同型先例（构建期生成产物，宪法 04 不违）。
 *
 * 产物：src/renderer/shell.css（gitignore，build.ts 构建期生成+拷贝 dist）。
 * tokens.css 改 → 重生成 → 壳页同步（零漂移）；缺 token 即 fail-loud。
 *
 * 用法：bun run scripts/generate-shell-css.ts（build.ts 自动调用）。
 *
 * @module @vessel-agent/desktop/scripts/generate-shell-css
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const packageRoot = resolve(__dirname, '..');
const repoRoot = resolve(packageRoot, '..', '..');
const tokensPath = join(repoRoot, 'apps', 'web', 'src', 'styles', 'tokens.css');
const componentsPath = join(packageRoot, 'scripts', 'shell-components.css');
const outPath = join(packageRoot, 'src', 'renderer', 'shell.css');

/** 冻结规范 §4.2 functional token 子集（禁扩缩，修订须 main 裁）。 */
const SUBSET = [
  '--bg',
  '--surface',
  '--surface-raised',
  '--surface-sunken',
  '--ink',
  '--muted',
  '--faint',
  '--line',
  '--accent',
  '--accent-ink',
  '--accent-soft',
  '--ok',
  '--amber',
  '--danger',
  '--danger-soft',
  '--elev-1',
  '--hover-tint',
  '--press-tint',
  '--font-sans',
  '--font-mono',
  '--radius-sm',
  '--radius-md',
  '--ease',
  '--motion-fast',
  '--motion-base',
  '--control-h',
] as const;

/** 提取块内 CSS 声明（多行值折叠为单空格）。 */
function declarations(block: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  for (const m of block.matchAll(re)) {
    map.set(m[1], m[2].replace(/\s+/g, ' ').trim());
  }
  return map;
}

/**
 * var() 传递闭包解析（G1 必修，arch 裁）：SUBSET 语义面不变，但值内
 * var(--shape-sm) 等依赖须内联落值——否则生成区悬空引用致 border-radius
 * 静默归零（违 §4.2 computed-style 逐值验收）。依赖 token 不必入生成区
 * （内联即消副本）；环引用/缺失 fail-loud。
 */
function resolveValue(name: string, map: Map<string, string>, seen: Set<string>): string {
  const raw = map.get(name);
  if (raw === undefined) {
    throw new Error(`tokens.css missing required token: ${name} (fail-loud, 禁静默缺省)`);
  }
  if (seen.has(name)) {
    throw new Error(`tokens.css var() cycle at ${name} (fail-loud)`);
  }
  seen.add(name);
  const resolved = raw.replace(
    /var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]*))?\)/gi,
    (_all, dep: string, fallback: string | undefined) => {
      if (map.has(dep)) return resolveValue(dep, map, seen);
      if (fallback !== undefined) return fallback.trim();
      throw new Error(`tokens.css dangling var(${dep}) in ${name} (fail-loud)`);
    },
  );
  seen.delete(name);
  return resolved;
}

/** 取第一个 `marker` 之后到首个行首 `}` 的块文本。 */
function blockAfter(text: string, marker: string): string {
  const start = text.indexOf(marker);
  if (start < 0) throw new Error(`tokens.css marker not found: ${marker}`);
  const rest = text.slice(start + marker.length);
  const end = rest.indexOf('\n}');
  if (end < 0) throw new Error(`tokens.css block not closed: ${marker}`);
  return rest.slice(0, end);
}

function renderBlock(values: Map<string, string>, indent: string): string {
  const lines: string[] = [];
  for (const name of SUBSET) {
    // var() 闭包内联（G1）：生成区只落字面值，零悬空引用。
    const value = resolveValue(name, values, new Set());
    lines.push(`${indent}${name}: ${value};`);
  }
  return lines.join('\n');
}

export function generateShellCss(): void {
  const tokens = readFileSync(tokensPath, 'utf8');
  // 亮档 = 首个 :root；暗档 = prefers-color-scheme: dark media 内层
  // （:root[data-theme="dark"] 显式档与 media 档同值，壳页无 data-theme 走 media）。
  const light = declarations(blockAfter(tokens, ':root {'));
  const darkOverrides = declarations(blockAfter(tokens, '@media (prefers-color-scheme: dark) {'));
  // 暗档只覆盖色板；字体/圆角/动效等继承亮档（CSS 级联语义）——生成区双档
  // 同定义全子集（暗档显式落值，壳页无数据主题属性走 media）。
  const dark = new Map(light);
  for (const [name, value] of darkOverrides) dark.set(name, value);
  const components = readFileSync(componentsPath, 'utf8');

  const out = `/* ─────────────────────────────────────────────────────────────
   GENERATED — 禁手改（D-E 定案，冻结规范 §4.2）。
   值权威：apps/web/src/styles/tokens.css（functional token 子集，亮/暗双档）。
   重生成：bun run scripts/generate-shell-css.ts（build.ts 自动调用）。
   组件类手写区源：scripts/shell-components.css（引用生成 token，禁裸 hex）。
   ───────────────────────────────────────────────────────────── */

:root {
  color-scheme: light;
${renderBlock(light, '  ')}
}

@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
${renderBlock(dark, '    ')}
  }
}

/* ── 组件类手写区（scripts/shell-components.css 拼接，禁塑料边框盒）── */

${components}`;
  writeFileSync(outPath, out);
  console.log(`[desktop] shell.css generated (${SUBSET.length} tokens × 2 tiers) → ${outPath}`);
}

if (import.meta.main) {
  generateShellCss();
}
