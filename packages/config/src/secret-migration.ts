/**
 * provider.api_key 源头明文 → 注册形信封迁移（q-config-secret-source-envelope ①-f）。
 *
 * 纯函数层：明文盘点 / legacy provider 块整块注册形变换（S-f=A）/ pin refMap。
 * **零磁盘、零网络、值零输出**（M5 值纪律）：明文值只在内存经手（盘点结果供编排层
 * 传 CredentialStore.set），变换结果只含键路径 / 凭证 id / 条目键 / 布尔，绝不含值。
 *
 * 编排层 = `vessel config migrate-secrets`（src/cli）：去重快路径（同钥 → 直接引用
 * 既有信封 id，零新录值）→ 先落信封值后删 config 明文（M1）→ 经 S1 writeUserConfigRoot
 * （kind:'migration' authoritative）→ rewriteAgentPins（H7 先例复用）→ 报告。
 * 复用 H7 纪律（幂等 / 写前预校验 fail-fast / 归属 / 报告），不改 H7 代码。
 *
 * resolveEffectiveApiKey 本体零改动（DECISION-020 §R1.2 冻结兼容面保留；迁移后
 * 无明文可读 ⇒ 返回 undefined 走注册腿，legacy 分支自然休眠）。
 *
 * @module @vessel-agent/config/secret-migration
 */

import * as path from 'node:path';
import { defaultBaseUrlFor, defaultModelForProvider } from './defaults.js';
import type { CredentialEntry, ModelEntry, ModelsConfig, ProviderConfig } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 非空字符串（纯空白不算；不 trim 值本身，resolveEffectiveApiKey 同口径）。 */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** 端点比较口径：去尾斜杠（credential baseUrl 写入时去尾斜杠，同语义）。 */
function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** 首批射程（S-e）：api_key 链明文键（camelCase 路径）。 */
export type PlaintextApiKeyPath = 'provider.apiKey' | 'apiKey';

/** 盘点命中：键路径 + 内存值（值仅供编排层录信封，绝不进输出 / 日志 / 报告）。 */
export interface PlaintextApiKey {
  path: PlaintextApiKeyPath;
  value: string;
}

/**
 * 明文 api_key 链盘点（幂等闸）：provider.apiKey / 顶层 apiKey，非空即命中。
 * 空串 / 纯空白 = 未设置（resolveEffectiveApiKey 同口径）。其余 secret 键
 * （feishu / node / gateway / transport / connect / mcp）不在首批射程（S-e）。
 */
export function findPlaintextApiKeys(root: Record<string, unknown>): PlaintextApiKey[] {
  const out: PlaintextApiKey[] = [];
  const provider = isRecord(root.provider) ? root.provider : undefined;
  const providerKey = nonEmpty(provider?.apiKey);
  if (providerKey !== undefined) out.push({ path: 'provider.apiKey', value: providerKey });
  const topKey = nonEmpty(root.apiKey);
  if (topKey !== undefined) out.push({ path: 'apiKey', value: topKey });
  return out;
}

/** 注册形变换输入（camelCase；provider.apiKey 值不被变换消费——编排层经手）。 */
export interface LegacyProviderTransformInput {
  /** legacy provider 块（整块退役对象；缺省 = 仅顶层 apiKey 场景）。 */
  provider?: ProviderConfig;
  /** 既有 models 块（注册条目 / 凭证元数据 / default 保留合并）。 */
  models?: ModelsConfig;
  /** 目标凭证 id（去重命中 = 既有信封 id；新录 = legacy-<provider> 缺省 / --credential-id）。 */
  credentialId: string;
}

/** 注册形变换结果（纯元数据；errors 非空 ⇒ 编排层 fail-fast 零写）。 */
export interface LegacyProviderTransformResult {
  /** 下一态 models 块（注册形；既有 credentials / entries 保留合并）。 */
  models: ModelsConfig;
  /** 新建 / 复用的条目键（undefined = 无需新条目：既有 default 已注册且 provider.model 空）。 */
  entryKey?: string;
  /** pin 改写映射：legacy wire / legacy:<name>/<wire> → 条目键（rewriteAgentPins 消费）。 */
  refMap: Map<string, string>;
  /** 写前预校验错误（H7 同口径 fail-fast；非空 ⇒ 零写）。 */
  errors: string[];
  /** 诚实注记（整块退役后果，如 timeoutMs 无注册形等价；非阻断）。 */
  notes: string[];
}

/**
 * legacy provider 块整块注册形化（S-f=A 用户裁）：
 * - 凭证元数据：既有 id 保留（去重快路径不覆盖）；端点不一致 ⇒ fail-fast（防静默换端点）；
 *   新建 = provider.baseUrl ?? 协议默认端点（H7 同规则；无端点可物化 ⇒ fail-fast）。
 * - 条目：provider.model 非空 → 键 = wire（全局唯一）否则 <name>/<wire>（H7 键规则）；
 *   同形既有复用（同凭证 + 同协议 + 同 wire）；provider.model 空且既有 default 已注册 →
 *   不建幻影条目；否则回落协议默认模型建条目。
 * - param 搬移：promptCache / temperature / maxTokens → entry.param（注册链优先消费，
 *   行为等价）；timeoutMs 无注册形等价 ⇒ 诚实注记（请求超时回落 provider 缺省）。
 * - default：已注册保留；legacy wire / legacy:<name>/<wire> 经 refMap 改写；缺省 → 新条目键。
 * - refMap：wire 与显式 legacy ref → 条目键（agent pin 改写；未覆盖的 legacy 透传 pin
 *   迁移后 fail-loud ModelRefError——M4 红绿对照面，doctor model_pins 悬空判定在案）。
 */
export function transformLegacyProviderToRegistered(
  input: LegacyProviderTransformInput,
): LegacyProviderTransformResult {
  const errors: string[] = [];
  const notes: string[] = [];
  const provider = input.provider;
  const providerName = provider?.name ?? 'openai';
  const credentialId = input.credentialId;
  const credentials: Record<string, CredentialEntry> = { ...(input.models?.credentials ?? {}) };
  const entries: Record<string, ModelEntry> = { ...(input.models?.entries ?? {}) };
  const aliases = new Set(
    Object.values(entries)
      .map((entry) => entry.alias)
      .filter((alias): alias is string => alias !== undefined),
  );

  // ── 凭证元数据（去重命中保留既有；新建物化端点）──
  const existingMeta = credentials[credentialId];
  if (existingMeta !== undefined) {
    if (
      provider?.baseUrl !== undefined &&
      trimSlash(provider.baseUrl) !== trimSlash(existingMeta.baseUrl)
    ) {
      errors.push(
        `credential "${credentialId}" already exists with a different base_url; ` +
          'the plaintext key matches its envelope value but the endpoints differ — ' +
          'resolve manually (vessel model credential-set + explicit models.entries) to avoid a silent endpoint swap',
      );
    }
  } else {
    const endpoint = provider?.baseUrl ?? defaultBaseUrlFor(providerName);
    if (endpoint === undefined) {
      errors.push(
        `provider "${providerName}" has no base_url and no protocol default endpoint; ` +
          'cannot materialize a credential (set provider.base_url or models.credentials manually)',
      );
    } else {
      credentials[credentialId] = {
        baseUrl: endpoint,
        ...(provider?.apiKeyEnv !== undefined ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      };
    }
  }

  // ── param 搬移（provider 块非 secret 请求参数 → entry.param）──
  const param: NonNullable<ModelEntry['param']> = {
    ...(provider?.promptCache !== undefined ? { promptCache: provider.promptCache } : {}),
    ...(provider?.temperature !== undefined ? { temperature: provider.temperature } : {}),
    ...(provider?.maxTokens !== undefined ? { maxTokens: provider.maxTokens } : {}),
  };
  const hasParam = Object.keys(param).length > 0;
  if (provider?.timeoutMs !== undefined) {
    notes.push(
      'provider.timeout_ms has no registered-form equivalent; dropped by the whole-block ' +
        'retirement (request timeout falls back to the provider default)',
    );
  }

  // ── 条目键（H7 规则：wire 全局唯一 → wire；否则 <name>/<wire> + name=wire）──
  const registeredDefault =
    input.models?.default !== undefined &&
    (Object.hasOwn(entries, input.models.default) || aliases.has(input.models.default));
  const wire =
    nonEmpty(provider?.model) ??
    (registeredDefault ? undefined : defaultModelForProvider(providerName));
  let entryKey: string | undefined;
  const refMap = new Map<string, string>();
  if (wire !== undefined) {
    const existingEntry = entries[wire];
    const reusable =
      existingEntry !== undefined &&
      existingEntry.credential === credentialId &&
      (existingEntry.provider ?? 'openai') === providerName &&
      (existingEntry.name ?? wire) === wire;
    if (reusable) {
      entryKey = wire;
      if (hasParam) {
        entries[wire] = { ...existingEntry, param: { ...existingEntry.param, ...param } };
      }
    } else if (!Object.hasOwn(entries, wire) && !aliases.has(wire)) {
      entryKey = wire;
      entries[wire] = {
        credential: credentialId,
        provider: providerName,
        ...(hasParam ? { param } : {}),
      };
    } else {
      const alt = `${providerName}/${wire}`;
      if (Object.hasOwn(entries, alt) || aliases.has(alt)) {
        errors.push(
          `entry key collision: "${wire}" and "${alt}" are both occupied; ` +
            'resolve manually (rename the existing entry or pick another model)',
        );
      } else {
        entryKey = alt;
        entries[alt] = {
          name: wire,
          credential: credentialId,
          provider: providerName,
          ...(hasParam ? { param } : {}),
        };
      }
    }
    if (entryKey !== undefined) {
      refMap.set(wire, entryKey);
      refMap.set(`legacy:${providerName}/${wire}`, entryKey);
    }
  } else if (!registeredDefault && input.models?.default === undefined) {
    errors.push(
      `provider "${providerName}" has no model and no protocol default model; ` +
        'cannot determine a registered default (set provider.model or models.default)',
    );
  }

  // ── default 改写（已注册保留；legacy ref 经 refMap；缺省 → 新条目键）──
  let nextDefault = input.models?.default;
  if (nextDefault !== undefined) {
    nextDefault = refMap.get(nextDefault) ?? nextDefault;
  } else if (entryKey !== undefined) {
    nextDefault = entryKey;
  }
  if (nextDefault === undefined && entryKey === undefined && errors.length === 0) {
    errors.push(
      'no registered default can be determined after retiring the legacy provider block ' +
        '(set models.default explicitly)',
    );
  }

  const models: ModelsConfig = {
    ...(nextDefault !== undefined ? { default: nextDefault } : {}),
    ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
    ...(Object.keys(entries).length > 0 ? { entries } : {}),
  };
  return {
    models,
    ...(entryKey !== undefined ? { entryKey } : {}),
    refMap,
    errors,
    notes,
  };
}

/** 迁移报告（落 `<dataDir>/secret-migration.json`；H7 report 同精神，绝不包含值）。 */
export interface SecretMigrationReport {
  migratedAt: string;
  configPath: string;
  /** 命中的明文键路径（首批 api_key 链）。 */
  keys: PlaintextApiKeyPath[];
  /** 目标凭证 id（去重命中 = 既有 id）。 */
  credentialId: string;
  /** 去重快路径命中（同钥 ⇒ 零新录值）。 */
  deduplicated: boolean;
  /** 新录值已落信封（M1：先值后 config）。 */
  valueRecorded: boolean;
  /** 新建 / 复用的条目键。 */
  entryKey?: string;
  /** models.default 改写（from → to；未变缺省）。 */
  defaultRewritten?: { from: string; to: string };
  /** 整块退役诚实注记（timeoutMs 等）。 */
  notes: string[];
  pinsRewritten: Array<{ file: string; member: string; from: string; to: string }>;
  pinsFailed: string[];
  errors: string[];
}

/** 报告落盘路径（doctor / 用户查阅）。 */
export function secretMigrationReportPath(dataDir: string): string {
  return path.join(dataDir, 'secret-migration.json');
}
