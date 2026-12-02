/**
 * config 文件写面 fail-closed guardrail（q-config-mask-write-guard，修复 A）。
 *
 * 根因（docs/dev/reports/q-config-secret-mask-roundtrip-probe.md）：secret 字段经
 * **不可逆字面掩码**（本插件 rules.ts 的 `***REDACTED***` 族）或 redactConfig 标记
 * （`<set>`/`<unset>`）进入模型上下文后，模型经 write/edit 工具直接文件写回 config，
 * 占位符原样落盘腐蚀 provider.api_key（deref-at-execution 只还原 `«pii:»` 句柄，
 * 不还原字面 mask）。本 guardrail 在 ToolCall 阶段（stage 3.5 句柄替换**之前**）
 * 对「目标为 config 文件 + secret 字段值命中已知遮蔽占位符」的写 fail-closed 拒写
 * ——宁可失败，不把占位符落盘毁 key。
 *
 * 收窄双条件（防误拒）：
 * - 路径：用户层 `getUserConfigPath()`（含 VESSEL_USER_CONFIG 覆盖，单源）+
 *   `.vessel/config.yaml` 形态 + 项目层 `vessel.yaml`（loader 缺省文件名）；
 * - 字段：`isSensitiveKey`（@vessel-agent/config secrets.ts 单源）。
 *
 * **不拒 `«pii:»` 句柄**：有效句柄由管道 stage 3.5 deref 还原真值（合法写）；
 * 无效句柄 3.5 已 fail-closed，本面不重复实体。
 *
 * 占位符集合派生自 rules.ts 的 replacement（单源，零新规则副本）：整串 replacement
 * + 其中的 `***…***` 族 token（keepPrefix 拼接产物如 `sk-***REDACTED***` 含该 token）。
 *
 * 边界（best-effort，与 bash denylist 同精神）：词法路径匹配，不解析符号链接；
 * 相对路径按进程 cwd 解析（GuardrailContext 无成员 cwd）；行级 `key: value` 扫描
 * 覆盖 YAML 块状/片段与逐行 JSON，不覆盖紧凑单行流式（`{api_key: …}`）与块标量
 * （`|`）多行值——config secret 均为单行标量，PEM 掩码本身也是单行 replacement。
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { getUserConfigPath, isSensitiveKey, secretMarker } from '@vessel-agent/config';
import type { Guardrail, GuardrailContext, GuardrailResult } from '@vessel-agent/core';
import { GuardrailStage } from '@vessel-agent/core';
import type { RedactRule } from './rules.js';

/** redactConfig 标记单源（secrets.ts secretMarker），不复制字面量。 */
const SET_MARKER = secretMarker('x');
const UNSET_MARKER = secretMarker(undefined);

/**
 * 从规则 replacement 派生已知遮蔽占位符集合（单源 rules.ts）：
 * 整串 replacement + 其中 `***…***` 族 token（keepPrefix/keepSuffix 拼接后
 * 落盘形态含 token 而非整串，如 `sk-***REDACTED***`）。
 */
export function maskPlaceholders(rules: RedactRule[]): string[] {
  const set = new Set<string>();
  for (const rule of rules) {
    if (rule.replacement === '') continue;
    set.add(rule.replacement);
    for (const match of rule.replacement.matchAll(/\*{3}[A-Za-z0-9-]+\*{3}/g)) {
      const token = match[0];
      if (token !== undefined) set.add(token);
    }
  }
  return [...set];
}

/** 路径归一：`~` 展开 + resolve + 分隔符统一；win32 大小写不敏感。 */
function normalizePath(entry: string): string {
  let expanded = entry;
  if (expanded === '~') expanded = os.homedir();
  else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  const slashed = path.resolve(expanded).replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * config 文件判定（复用现 path 单源）：
 * - 等于 `getUserConfigPath()`（用户层，含 VESSEL_USER_CONFIG 隔离覆盖）；
 * - `.vessel/config.yaml` 形态（用户层文件名，任意 home）；
 * -  basename `vessel.yaml`（项目层，loader.ts 缺省 `configPath ?? 'vessel.yaml'`）。
 */
export function isConfigFilePath(entry: string): boolean {
  const normalized = normalizePath(entry);
  if (normalized === normalizePath(getUserConfigPath())) return true;
  if (normalized.endsWith('/.vessel/config.yaml')) return true;
  return path.basename(normalized) === 'vessel.yaml';
}

/** YAML/JSON 行级赋值：`key: value`（可带引号键 / 列表项前缀）。 */
const ASSIGNMENT_LINE = /^\s*(?:-\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*:\s*(.*)$/;

/** 取标量值：引号内内容优先；未引号时 ` #` 起为行内注释，尾逗号（JSON 流式）不属于值。 */
function scalarValue(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    if (end > 0) return value.slice(1, end);
  }
  const comment = value.search(/\s#/);
  const body = comment >= 0 ? value.slice(0, comment) : value;
  return body.replace(/,\s*$/, '').trim();
}

/** 命中报告：只含键名与占位符（占位符非真值，可安全进拒绝文案）。 */
export interface MaskedSecretHit {
  key: string;
  placeholder: string;
}

/**
 * 扫描待写文本：secret 字段（isSensitiveKey 单源）值命中已知遮蔽占位符即返回命中。
 * 整行注释跳过（注释不落值）；`«pii:»` 句柄不含占位符字面量，天然放行。
 */
export function findMaskedSecret(
  text: string,
  placeholders: string[],
): MaskedSecretHit | undefined {
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const match = ASSIGNMENT_LINE.exec(line);
    if (match === null) continue;
    const key = match[1];
    if (key === undefined || !isSensitiveKey(key)) continue;
    const value = scalarValue(match[2] ?? '');
    if (value === SET_MARKER || value === UNSET_MARKER) return { key, placeholder: value };
    for (const placeholder of placeholders) {
      if (value.includes(placeholder)) return { key, placeholder };
    }
  }
  return undefined;
}

/** 拒绝文案：键名+占位符+修复指引；不回显任何真值。 */
function blockedReason(hit: MaskedSecretHit): string {
  return (
    `config write rejected (fail-closed): secret field "${hit.key}" carries the irreversible ` +
    `redaction placeholder "${hit.placeholder}" — writing it corrupts the on-disk credential. ` +
    'Restore the real value from a trusted source, or keep the existing on-disk value untouched. ' +
    '«pii:» handles are allowed (resolved at execution). ' +
    `配置写回被拒：secret 字段「${hit.key}」携带不可逆遮蔽占位符「${hit.placeholder}」，` +
    '落盘会腐蚀凭据。请从可信源取回真值，或保留盘上原值不写该字段；«pii:» 句柄属合法写。'
  );
}

/**
 * 创建 config 写面 guardrail（ToolCall 阶段）。只判 write/edit；其余工具、
 * 非 config 目标、非 secret 字段、真值/句柄写一律放行（四路不误拒）。
 */
export function createConfigWriteGuard(rules: RedactRule[]): Guardrail {
  const placeholders = maskPlaceholders(rules);
  return {
    name: 'config-mask-write-guard',
    stage: GuardrailStage.ToolCall,
    priority: 10,
    check: async (value: unknown, _ctx: GuardrailContext): Promise<GuardrailResult> => {
      if (typeof value !== 'object' || value === null) return { allowed: true };
      const fn = (value as Record<string, unknown>).function;
      if (typeof fn !== 'object' || fn === null) return { allowed: true };
      const name = (fn as Record<string, unknown>).name;
      const argsText = (fn as Record<string, unknown>).arguments;
      if (typeof name !== 'string' || typeof argsText !== 'string') return { allowed: true };
      if (name !== 'write' && name !== 'edit') return { allowed: true };

      let args: unknown;
      try {
        args = JSON.parse(argsText);
      } catch {
        // benign: 非法 JSON 参数是工具自身失败面（handler 会拒），guardrail 只判良构写。
        return { allowed: true };
      }
      if (typeof args !== 'object' || args === null) return { allowed: true };
      const record = args as Record<string, unknown>;
      const target = record.path;
      if (typeof target !== 'string' || !isConfigFilePath(target)) return { allowed: true };
      // write 判 content（全量/追加同判）；edit 判 new_string（old_string 是盘上现状，
      // 携掩码的 old_string + 真值 new_string 属修复写，不得误拒）。
      const text = name === 'write' ? record.content : record.new_string;
      if (typeof text !== 'string') return { allowed: true };

      const hit = findMaskedSecret(text, placeholders);
      if (hit === undefined) return { allowed: true };
      return { allowed: false, reason: blockedReason(hit) };
    },
  };
}
