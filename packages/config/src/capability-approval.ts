/**
 * capability-approval M2（B 档写路径）——键分类＋通用写回单源。
 *
 * 设计依据：docs/dev/design/capability-approval-design.md §2/§2.1/§8（用户终裁按设计实施）。
 * 三档分层：**A 硬拒绝**（安全护栏，fail-closed，永不进 permission 通道）｜
 * **B 人类单次批准**（能力/键白名单越界，仅三类）｜**C 现有 permission 不变**。
 *
 * 本模块是分类与 B 档写回的**唯一真源**（§8 硬条件 1/2）：
 * - serve 方法表（gateway/methods/config.ts）消费 `classifyConfigKey` 做服务端二次校验；
 * - 桥（src/runtime/vessel-meta.ts）消费同一分类做第一道闸（A 档不进审批卡）；
 * - CLI / ui-settings `SettableConfigKey` / validator 白名单**零改动**——B 档开口只在
 *   serve 方法表单处，其余层显式不放行（禁多源漂移）。
 *
 * A 档清单（§2 矩阵，与定义层同源）：
 * - `permission.*`（never_auto_approve 安全地板 / autoApprove / bridgeDeny）；
 * - `security.*`（rootSecretEnv master-key 覆盖点）；
 * - token·master-key 凭据面：`isSensitiveKey`（secrets.ts 单源）命中任一键段 +
 *   固定凭据块（auth/node/gateway/hub/connect/transport/feishu/mcpServers/models/provider）；
 * - 生产面：node/gateway/hub 监听与远端、http/attention/federation 网络面、dataDir/envFile
 *   数据根.redirect、update 供应链、evals 网络/目录；
 * - deny_paths 凭据路径边界：任何插件配置里的 denyPaths/deny_paths/allowedRoots/allowed_roots
 *   键段 + 安全插件（redact-secrets/guardrail-pii/tool-policy）的任何配置/启用面。
 *
 * B 档仅限三类（§2.1）：
 * ① 本地运行时配置键（`config.set` 越键表）——**仅 validator 已知结构内的非 A 键**
 *   （KNOWN_CONFIG_KEYS / KNOWN_BLOCK_KEYS 同源派生；未知键 fail-closed 拒，写了也会
 *   被加载校验拒绝，不落不可加载的配置）；
 * ② 插件配置（`plugins.config.set`）——**仅已声明键的值域越界**（manifest 校验在 serve
 *   方法层；未声明键不进 B，本模块对 plugins.* 通用路径一律 unknown）；
 * ③ 订阅脚本声明——`plugins.doc-subscription.config.scripts`（doc-subscription 无
 *   manifest settings，故走 config.set plugins 键；值形状校验在装配层消费
 *   parseScriptSpecs 单源）。
 *
 * 写回：`setConfigValueByPath` 复用 S1 writer 单缝（writeUserConfigRoot → backupConfigFile
 * fail-loud 拒写）——**备份成功才写**（§8 硬条件 3）；保留其它键与 YAML 注释。
 *
 * @module @vessel-agent/config
 */

import { createHash } from 'node:crypto';
import type { ConfigBackupAttribution, ConfigBackupResult } from './config-backup.js';
import { withConfigLock } from './config-lock.js';
import { isSensitiveKey } from './secrets.js';
import type { VesselConfig } from './types.js';
import {
  readUserConfigRoot,
  type WriteUserConfigOptions,
  writeUserConfigRoot,
} from './user-config.js';
import { KNOWN_BLOCK_KEYS, KNOWN_CONFIG_KEYS } from './validator/unknown-keys.js';
import { validateConfig } from './validator.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 键段合法形状（点路径；插件名含 `-`；禁原型污染段）。 */
const KEY_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const PROTO_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** 归一化点路径：trim；空 / 非法段 / 原型污染段返回 undefined（调用方 fail-closed）。 */
export function normalizeConfigKeyPath(key: string): string | undefined {
  const trimmed = key.trim();
  if (trimmed === '') return undefined;
  const segments = trimmed.split('.');
  for (const segment of segments) {
    if (!KEY_SEGMENT_RE.test(segment) || PROTO_SEGMENTS.has(segment)) return undefined;
  }
  return trimmed;
}

/**
 * A 档块前缀（camelCase 点路径前缀；命中即硬拒）。
 * 凭据面 / 生产面 / 安全地板 / 供应链——§2 矩阵逐项落点。
 */
const A_TIER_BLOCK_PREFIXES: readonly string[] = [
  // never_auto_approve 安全地板 + autoApprove + bridgeDeny（禁 auto-approve）。
  'permission.',
  // master-key 覆盖点（rootSecretEnv）。
  'security.',
  // WebUI 登录 / 凭据后端（auth.enabled 不得改）。
  'auth.',
  // 生产监听 / 远端 / token / tokens / drain（864x 零触面）。
  'node.',
  'gateway.',
  'hub.',
  'connect.',
  'transport.',
  // 访问控制 / 节点注意力 / 联邦（生产网络面）。
  'http.',
  'attention.',
  'federation.',
  // IM 凭据（appSecret）与生产通道。
  'feishu.',
  // MCP env/headers 密钥值 + 远端 executable 面。
  'mcpServers.',
  // 模型注册表（credentials 凭据 / entries 端点重定向）。
  'models.',
  // provider 端点与 apiKey（凭据外泄面）。
  'provider.',
  // 工具引擎策略面。
  'toolsEngine.',
  // 声明式 guardrail/hook 条目（安全插件启用/配置面）。
  'guardrails.',
  'hooks.',
  // 团队策略（凭据/权限相关）。
  'teams.',
  // 更新供应链（source/channel 重定向 = 代码执行面）。
  'update.',
  // evals 网络/目录面。
  'evals.',
];

/** A 档精确键（块内非安全键仍可 B，这些键本身是安全/数据根面）。 */
const A_TIER_EXACT_KEYS: ReadonlySet<string> = new Set([
  'apiKey',
  'apiKeyEnv',
  // 数据根 / env 文件重定向（可指向生产数据或注入密钥）。
  'dataDir',
  'envFile',
  'agent.permissionMode',
  'agent.readOnlyTools',
  'agent.ownerId',
  'session.storagePath',
  'durable.path',
  // capability-approval M5：非授权类 ask 的上级 agent 应答总开关（设计 §5/§8，
  // main 一七六批裁「入 never_auto_approve（A 档，防自动放行）」）。agent 写路径
  // 硬拒、永不进审批通道；开启只能由人类直接编辑配置文件（缺省 false＝M4 现态）。
  'ask.agentAnswer.enabled',
]);

/** A 档安全插件名：任何配置/启用面硬拒（redact-secrets / guardrail-pii / tool-policy）。 */
const A_TIER_PLUGIN_NAMES: ReadonlySet<string> = new Set([
  'redact-secrets',
  'guardrail-pii',
  'tool-policy',
]);

/** 路径边界键段（两种拼写）：任何插件配置里命中即 A（deny_paths 凭据路径边界）。 */
const A_TIER_BOUNDARY_SEGMENTS: ReadonlySet<string> = new Set([
  'denyPaths',
  'deny_paths',
  'allowedRoots',
  'allowed_roots',
]);

/**
 * B 档运行时块白名单（§2.1①）：仅这些块内的**validator 已知键**可入 B。
 * 块内 A 档精确键（A_TIER_EXACT_KEYS）与敏感键段仍硬拒。未列入的块一律 unknown
 * （fail-closed：不写加载校验会拒绝的键）。
 */
const B_TIER_RUNTIME_BLOCKS: ReadonlySet<string> = new Set([
  'ui',
  'observability',
  'agent',
  'session',
  'context',
  'envInjection',
  'vision',
  'emptyResponse',
  'usageLog',
  'autoPrune',
  'trace',
  'timeline',
  'scheduler',
  'lease',
  'durable',
  'limits',
  'termination',
  'mobile',
  'engineWebControl',
]);

/** * 订阅脚本声明键（§2.1③）：doc-subscription 无 manifest settings，走 config.set plugins 键。
 * 值形状（ScriptSpec[]）校验在装配层消费 parseScriptSpecs 单源（fail-loud）。
 */
export const SUBSCRIPTION_SCRIPTS_KEY = 'plugins.doc-subscription.config.scripts';

/** 键分类结果（A 硬拒 / B 可审批 / unknown  fail-closed 拒）。 */
export type ConfigKeyClassification =
  | { tier: 'A'; reason: string }
  | { tier: 'B'; kind: 'runtime-key' | 'subscription-scripts' }
  | { tier: 'unknown'; reason: string };

/** A 档命中判定（内部）：返回硬拒原因；未命中返回 undefined。 */
function aTierReason(key: string): string | undefined {
  for (const prefix of A_TIER_BLOCK_PREFIXES) {
    if (key.startsWith(prefix))
      return `A-tier block "${prefix.slice(0, -1)}" (security/production surface)`;
  }
  if (A_TIER_EXACT_KEYS.has(key)) return `A-tier key "${key}" (security/data-root surface)`;
  const segments = key.split('.');
  // 安全插件的任何配置/启用面（plugins.<name>.* / guardrails.<name>.* / hooks.<name>.*）。
  if (segments.length >= 2) {
    const head = segments[0];
    const name = segments[1];
    if (
      (head === 'plugins' || head === 'guardrails' || head === 'hooks') &&
      name !== undefined &&
      A_TIER_PLUGIN_NAMES.has(name)
    ) {
      return `A-tier security plugin "${name}" (config/enable surface hard-rejected)`;
    }
  }
  for (const segment of segments) {
    if (A_TIER_BOUNDARY_SEGMENTS.has(segment)) {
      return `A-tier path boundary key "${segment}" (deny_paths/allowed_roots)`;
    }
    // token·master-key 凭据键段（secrets.ts isSensitiveKey 单源，零新规则副本）。
    if (isSensitiveKey(segment)) {
      return `A-tier sensitive key segment "${segment}" (token/master-key/credential)`;
    }
  }
  return undefined;
}

/** validator 已知结构内的运行时键判定（KNOWN_BLOCK_KEYS 逐层同源派生）。 */
function isKnownRuntimeKey(key: string): boolean {
  const segments = key.split('.');
  const block = segments[0];
  if (block === undefined || !B_TIER_RUNTIME_BLOCKS.has(block)) return false;
  if (!KNOWN_CONFIG_KEYS.includes(block)) return false;
  // 块根 / 已知对象子块不是叶子键（primitive 写会破坏块结构；fail-closed）。
  if (segments.length < 2 || KNOWN_BLOCK_KEYS[key] !== undefined) return false;
  let prefix = block;
  for (let i = 1; i < segments.length; i += 1) {
    const known = KNOWN_BLOCK_KEYS[prefix];
    const segment = segments[i];
    if (known === undefined || segment === undefined || !known.includes(segment)) return false;
    prefix = `${prefix}.${segment}`;
  }
  return true;
}

/**
 * 键分类（服务端二次校验＋桥第一道闸共消费同一份）。
 * 白名单键（C 档）由调用方先行判定；本函数只对**越键表**的键分类。
 * A 档永不入 B（§8 硬条件 2）；unknown 一律 fail-closed 拒。
 */
export function classifyConfigKey(key: string): ConfigKeyClassification {
  const normalized = normalizeConfigKeyPath(key);
  if (normalized === undefined) {
    return {
      tier: 'unknown',
      reason: 'invalid key path (empty/illegal segment/prototype pollution)',
    };
  }
  const aReason = aTierReason(normalized);
  if (aReason !== undefined) return { tier: 'A', reason: aReason };
  if (normalized === SUBSCRIPTION_SCRIPTS_KEY) {
    return { tier: 'B', kind: 'subscription-scripts' };
  }
  if (isKnownRuntimeKey(normalized)) {
    return { tier: 'B', kind: 'runtime-key' };
  }
  return {
    tier: 'unknown',
    reason: 'key is outside the known config structure (validator would reject it on load)',
  };
}

/** camelCase → snake_case（YAML 盘上拼写；loader 映射前的原始根用）。 */
function snakeSpelling(segment: string): string {
  return segment.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`);
}

/**
 * 键段拼写解析：盘上原始根是 snake_case，RPC 键是 camelCase——导航/写叶优先命中
 * 既有拼写（避免同键双拼写并存致 loader 映射碰撞）；都不存在时用入参拼写新建。
 */
function resolveKeySpelling(container: Record<string, unknown>, segment: string): string {
  if (Object.hasOwn(container, segment)) return segment;
  const snake = snakeSpelling(segment);
  if (snake !== segment && Object.hasOwn(container, snake)) return snake;
  return segment;
}

/** 按点路径读值（plugins 数组按 name 定位；只读，不建路径）。 */
export function readConfigValueByPath(
  root: Record<string, unknown>,
  key: string,
): { value: unknown; existed: boolean } {
  const normalized = normalizeConfigKeyPath(key);
  if (normalized === undefined) return { value: undefined, existed: false };
  const segments = normalized.split('.');
  let cursor: unknown = root;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === undefined) return { value: undefined, existed: false };
    if (i === 0 && segment === 'plugins' && segments.length >= 4 && segments[2] === 'config') {
      // plugins.<name>.config.<k...>：数组按 name 定位 entry。
      const name = segments[1];
      const entries = Array.isArray(cursor) ? cursor : [];
      const entry = entries.find((item) => isRecord(item) && item.name === name);
      if (!isRecord(entry)) return { value: undefined, existed: false };
      cursor = entry.config;
      i = 2; // 下一轮从 segments[3] 继续（config 块本身）
      continue;
    }
    if (!isRecord(cursor)) return { value: undefined, existed: false };
    const actual = resolveKeySpelling(cursor, segment);
    if (!Object.hasOwn(cursor, actual)) {
      return { value: undefined, existed: false };
    }
    cursor = cursor[actual];
  }
  return { value: cursor, existed: true };
}

/** setConfigValueByPath 结果（写前原值＋备份指纹；审计/回滚消费）。 */
export interface ConfigPathWriteResult {
  /** 写前原值（existed=false 时为 undefined）。 */
  previous: unknown;
  /** 写前该路径是否已有值。 */
  existed: boolean;
  /** S1 writer 备份结果（undefined = 新建文件无旧可备）。 */
  backup?: ConfigBackupResult;
}

/**
 * B 档通用写回（§8 硬条件 1 单处开口的写侧；备份成功才写 fail-closed）。
 *
 * 复用 S1 writer 单缝：withConfigLock → readUserConfigRoot → 只改目标路径 →
 * writeUserConfigRoot（锁内写前 backupConfigFile，密文落盘失败抛 config_backup_failed
 * 拒写）。保留其它键 / 其它插件 / YAML 注释。plugins 数组按 name 定位/新建 entry。
 * 路径中间节点不存在则建空对象；存在但非对象 ⇒ 抛错（不吞用户数据）。
 */
export async function setConfigValueByPath(
  configPath: string,
  key: string,
  value: unknown,
  options: { attribution?: ConfigBackupAttribution; note?: string } = {},
): Promise<ConfigPathWriteResult> {
  const normalized = normalizeConfigKeyPath(key);
  if (normalized === undefined) {
    throw new Error(`capability_approval_invalid_key: ${key}`);
  }
  const segments = normalized.split('.');
  let backup: ConfigBackupResult | undefined;
  let previous: unknown;
  let existed = false;
  await withConfigLock(configPath, async () => {
    const root = await readUserConfigRoot(configPath);
    // fail-closed 校验闸基线：写前 root 快照（原始 YAML snake_case 根自带映射噪声，
    // 只计**新增** validator 错误——候选配置不得引入新错，绝不落不可加载的配置）。
    const before = structuredClone(root);
    let cursor: Record<string, unknown> = root;
    let leafContainer: Record<string, unknown> | undefined;
    let leafKey: string | undefined;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      if (segment === undefined) throw new Error(`capability_approval_invalid_key: ${key}`);
      if (i === 0 && segment === 'plugins' && segments.length >= 4 && segments[2] === 'config') {
        const name = segments[1];
        if (name === undefined) throw new Error(`capability_approval_invalid_key: ${key}`);
        const raw = root.plugins;
        if (raw !== undefined && !Array.isArray(raw)) {
          throw new Error('capability_approval_invalid_config: plugins must be an array');
        }
        const entries: unknown[] = (raw ?? []).map((entry) =>
          isRecord(entry) ? { ...entry } : entry,
        );
        let index = entries.findIndex((entry) => isRecord(entry) && entry.name === name);
        if (index < 0) {
          entries.push({ name });
          index = entries.length - 1;
        }
        const entry = entries[index] as Record<string, unknown>;
        const config = isRecord(entry.config) ? { ...entry.config } : {};
        entry.config = config;
        entries[index] = entry;
        root.plugins = entries;
        cursor = config;
        i = 2; // 下一轮从 segments[3]（config 内键）继续
        continue;
      }
      const actual = resolveKeySpelling(cursor, segment);
      if (i === segments.length - 1) {
        leafContainer = cursor;
        leafKey = actual;
        break;
      }
      const next = cursor[actual];
      if (next === undefined || next === null) {
        const created: Record<string, unknown> = {};
        cursor[actual] = created;
        cursor = created;
      } else if (isRecord(next)) {
        cursor = next;
      } else {
        throw new Error(
          `capability_approval_invalid_config: ${segments.slice(0, i + 1).join('.')} must be a YAML object`,
        );
      }
    }
    if (leafContainer === undefined || leafKey === undefined) {
      throw new Error(`capability_approval_invalid_key: ${key}`);
    }
    existed = Object.hasOwn(leafContainer, leafKey);
    previous = existed ? leafContainer[leafKey] : undefined;
    leafContainer[leafKey] = value;
    // packages/config validator 显式放行闸（§8 硬条件 1 同源）：候选 root 经
    // validateConfig 不得引入基线之外的新错误（类型/值域/结构破坏 ⇒ 拒写）。
    const baseline = new Set(
      validateConfig(before as VesselConfig).errors.map((e) => `${e.path}\u0000${e.message}`),
    );
    const fresh = validateConfig(root as VesselConfig).errors.filter(
      (e) => !baseline.has(`${e.path}\u0000${e.message}`),
    );
    if (fresh.length > 0) {
      throw new Error(
        `capability_approval_validation_failed: ${fresh
          .map((e) => `${e.path}: ${e.message}`)
          .join('; ')}`,
      );
    }
    const writeOptions: WriteUserConfigOptions = {
      ...(options.attribution !== undefined ? { attribution: options.attribution } : {}),
      ...(options.note !== undefined ? { note: options.note } : {}),
      onBackup: (result) => {
        backup = result;
      },
    };
    await writeUserConfigRoot(configPath, root, writeOptions);
  });
  return { previous, existed, ...(backup !== undefined ? { backup } : {}) };
}

/**
 * B 档回滚删除（写前路径不存在时的回滚语义；设计 §6 禁静默半态）。
 * 只删目标叶子键；plugins entry 的 config 键删除后 entry 保留（其它键不动）。
 * 路径不存在 ⇒ no-op（幂等）。备份成功才写（S1 writer 单缝同口径）。
 */
export async function removeConfigValueByPath(
  configPath: string,
  key: string,
  options: { attribution?: ConfigBackupAttribution; note?: string } = {},
): Promise<void> {
  const normalized = normalizeConfigKeyPath(key);
  if (normalized === undefined) {
    throw new Error(`capability_approval_invalid_key: ${key}`);
  }
  const segments = normalized.split('.');
  await withConfigLock(configPath, async () => {
    const root = await readUserConfigRoot(configPath);
    let cursor: Record<string, unknown> = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      if (segment === undefined) return;
      if (i === 0 && segment === 'plugins' && segments.length >= 4 && segments[2] === 'config') {
        const name = segments[1];
        const entries = Array.isArray(root.plugins) ? root.plugins : [];
        const entry = entries.find((item) => isRecord(item) && item.name === name);
        if (!isRecord(entry) || !isRecord(entry.config)) return;
        cursor = entry.config;
        i = 2;
        continue;
      }
      const actual = resolveKeySpelling(cursor, segment);
      const next = cursor[actual];
      if (!isRecord(next)) return;
      cursor = next;
    }
    const leafSegment = segments[segments.length - 1];
    if (leafSegment === undefined) return;
    const leaf = resolveKeySpelling(cursor, leafSegment);
    if (!Object.hasOwn(cursor, leaf)) return;
    delete cursor[leaf];
    await writeUserConfigRoot(configPath, root, {
      ...(options.attribution !== undefined ? { attribution: options.attribution } : {}),
      ...(options.note !== undefined ? { note: options.note } : {}),
    });
  });
}

/**
 * 复核辅助（§3「未误伤既有字段」）：返回删除目标路径后的 root 深拷贝。
 * 写前/写后快照各 omit 目标路径后深比较 ⇒ 证明其余字段逐字未动。
 */
export function omitConfigPath(
  root: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const clone = structuredClone(root);
  const normalized = normalizeConfigKeyPath(key);
  if (normalized === undefined) return clone;
  const segments = normalized.split('.');
  let cursor: unknown = clone;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (segment === undefined) return clone;
    if (i === 0 && segment === 'plugins' && segments.length >= 4 && segments[2] === 'config') {
      const name = segments[1];
      const entries = Array.isArray(cursor) ? cursor : [];
      const entry = entries.find((item) => isRecord(item) && item.name === name);
      if (!isRecord(entry) || !isRecord(entry.config)) return clone;
      cursor = entry.config;
      i = 2;
      continue;
    }
    if (!isRecord(cursor)) return clone;
    cursor = cursor[resolveKeySpelling(cursor, segment)];
  }
  const leaf = segments[segments.length - 1];
  if (isRecord(cursor) && leaf !== undefined) {
    delete cursor[resolveKeySpelling(cursor, leaf)];
  }
  return clone;
}

/** 结构 diff 上限（防审批展示无界膨胀）。 */
const DIFF_MAX_DEPTH = 6;
const DIFF_MAX_ENTRIES = 64;

/**
 * 结构 diff（审批展示 §3：精确 key+value+diff；仅 secret 值另经 redactApprovalValue）。
 * 相等返回 undefined；对象逐键递归（只列变化键）；数组/原始值整体 {before, after}。
 */
export function configValueDiff(current: unknown, next: unknown, depth = 0): unknown {
  if (deepEqualValues(current, next)) return undefined;
  if (depth >= DIFF_MAX_DEPTH) return { before: current, after: next };
  if (isRecord(current) && isRecord(next)) {
    const out: Record<string, unknown> = {};
    const keys = [...new Set([...Object.keys(current), ...Object.keys(next)])].slice(
      0,
      DIFF_MAX_ENTRIES,
    );
    for (const key of keys) {
      const child = configValueDiff(current[key], next[key], depth + 1);
      if (child !== undefined) out[key] = child;
    }
    return out;
  }
  return { before: current, after: next };
}

/** 深比较（YAML core schema 值域；与 user-config reconcile 同精神）。 */
export function deepEqualValues(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqualValues(item, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && deepEqualValues(a[key], b[key]))
    );
  }
  return false;
}

/** secret 值审批展示形状（§3：redact＋长度/哈希，不显示明文）。 */
export interface RedactedApprovalValue {
  redacted: '[REDACTED]';
  length: number;
  sha256: string;
}

/**
 * 审批展示值脱敏：敏感键段（isSensitiveKey 单源）的字符串值 → [REDACTED]+长度+sha256；
 * 非敏感值原样（精确可判）。当前值来自 config.get 已脱敏视图（'<set>' 标记），不二次还原。
 */
export function redactApprovalValue(key: string, value: unknown): unknown {
  const segments = key.split('.');
  const sensitive = segments.some((segment) => isSensitiveKey(segment));
  if (sensitive && typeof value === 'string') {
    const redacted: RedactedApprovalValue = {
      redacted: '[REDACTED]',
      length: value.length,
      sha256: createHash('sha256').update(value, 'utf-8').digest('hex'),
    };
    return redacted;
  }
  return value;
}
