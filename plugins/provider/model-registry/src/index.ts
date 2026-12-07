/**
 * @vessel-agent/model-registry — 官方 in-process 模型管理插件（两面重构 §8）。
 *
 * 契约：docs/dev/design/model-registry-two-face-design.md §3/§4/§8（取代上位契约 §3）。
 * 管理 API（models 块读改写）+ 加密凭证库 + 连通性测试。机制在 harness：装配层经
 * registerInProcessPlugin 把本插件的 `rpc` 注册进同一个 PluginRpcRegistry
 * （canonical `plugin.model-registry.<name>`，同一 DTO 校验）；这里只实现 handler 语义，
 * 不自造注册路径。
 *
 * RPC 9 方法：list / model_set / model_remove / default_set / credential_set /
 * credential_remove / credentials_list / test / models_list（vendor_set/remove、
 * alias_set/remove 已删；
 * alias 字段已合并入条目键，q-model-alias-key-merge：model_set 拒 alias 键）。
 *
 * 生效语义：写路径只落盘（config.yaml models 块 / credentials.json），热应用由
 * config-watch + applier 完成——「已保存，下一具 body/run 生效」。
 * 明文纪律：credential value 只在 credential_set 写入瞬间存在；RPC 结果永不回显。
 */

import type { ModelEntry, ModelRegistrySnapshot } from '@vessel-agent/config';
import {
  CREDENTIAL_ID_RE,
  PROTOCOL_DEFAULT_BASE_URLS,
  PROVIDER_DEFAULT_MODELS,
  readMigrationReport,
  resolveEffectiveApiKey,
  resolveModelRef,
} from '@vessel-agent/config';
import type { Plugin } from '@vessel-agent/core';
import { defaultBaseUrlFor, listProviderModels, testConnectivity } from './connectivity';
import { CredentialStore, resolveDataDir } from './credential-store';
import {
  credentialReferences,
  credentialRemoveMeta,
  credentialSetMeta,
  defaultSet,
  entryReferences,
  modelRemove,
  modelSet,
  modelsToCamel,
  readRegistry,
} from './registry-store';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidParams(message: string): Error {
  return new Error(`invalid_params: ${message}`);
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidParams(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidParams(`${key} must be a non-empty string when set`);
  }
  return value;
}

/**
 * model DTO 形状收敛（未知键拒绝，对齐 KNOWN_BLOCK_KEYS['models.entries']；
 * alias 已合并入条目键，出现即拒）；语义校验（credential 命中 / mode 相容 /
 * pricing / param / info）= validateModels。
 */
function parseModelEntry(raw: unknown): ModelEntry {
  if (!isRecord(raw)) throw invalidParams('entry must be an object');
  const knownKeys = new Set(['name', 'provider', 'mode', 'credential', 'pricing', 'param', 'info']);
  for (const key of Object.keys(raw)) {
    if (!knownKeys.has(key)) throw invalidParams(`entry.${key} is not a known model field`);
  }
  const credential = raw.credential;
  if (typeof credential !== 'string' || credential.trim() === '') {
    throw invalidParams('entry.credential is required (a models.credentials.<id> reference)');
  }
  const entry: ModelEntry = { credential };
  for (const field of ['name', 'provider'] as const) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.trim() === '') {
      throw invalidParams(`entry.${field} must be a non-empty string when set`);
    }
    entry[field] = value;
  }
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || raw.mode.trim() === '') {
      throw invalidParams('entry.mode must be a non-empty string when set');
    }
    // 枚举相容性（chat/responses/messages × provider）在 validateModels 语义校验。
    entry.mode = raw.mode as ModelEntry['mode'];
  }
  if (raw.pricing !== undefined) {
    if (!isRecord(raw.pricing)) throw invalidParams('entry.pricing must be an object');
    const pricing: Record<string, unknown> = {};
    for (const key of [
      'inputPerMillion',
      'outputPerMillion',
      'cacheReadPerMillion',
      'cacheWritePerMillion',
    ]) {
      const value = raw.pricing[key];
      if (value === undefined) continue;
      if (typeof value !== 'number') {
        throw invalidParams(`entry.pricing.${key} must be a number when set`);
      }
      pricing[key] = value;
    }
    for (const key of Object.keys(raw.pricing)) {
      if (!(key in pricing)) throw invalidParams(`entry.pricing.${key} is not a known price field`);
    }
    entry.pricing = pricing as unknown as ModelEntry['pricing'];
  }
  if (raw.param !== undefined) {
    if (!isRecord(raw.param)) throw invalidParams('entry.param must be an object');
    const param: Record<string, unknown> = {};
    for (const key of ['temperature', 'maxTokens', 'topP']) {
      const value = raw.param[key];
      if (value === undefined) continue;
      if (typeof value !== 'number') throw invalidParams(`entry.param.${key} must be a number`);
      param[key] = value;
    }
    if (raw.param.promptCache !== undefined) {
      if (typeof raw.param.promptCache !== 'boolean') {
        throw invalidParams('entry.param.promptCache must be a boolean');
      }
      param.promptCache = raw.param.promptCache;
    }
    if (raw.param.extra !== undefined) {
      if (!isRecord(raw.param.extra)) throw invalidParams('entry.param.extra must be an object');
      param.extra = raw.param.extra;
    }
    for (const key of Object.keys(raw.param)) {
      if (!(key in param)) throw invalidParams(`entry.param.${key} is not a known param field`);
    }
    entry.param = param as ModelEntry['param'];
  }
  if (raw.info !== undefined) {
    if (!isRecord(raw.info)) throw invalidParams('entry.info must be an object');
    entry.info = raw.info as ModelEntry['info'];
  }
  return entry;
}

/**
 * 有效默认（与装配 resolveModel 同口径，§2.6 冻结）：VESSEL_MODEL 非空则以其为 ref
 * （env 赢 models.default），否则走默认链。无效配置（default 未命中）时返回
 * undefined——list 仍回 registry 本身供 UI 修复，不整体报错。
 */
function effectiveOf(
  snapshot: ModelRegistrySnapshot,
): { entryId: string; wireModel: string } | undefined {
  const envModel = process.env.VESSEL_MODEL;
  const ref = envModel !== undefined && envModel.trim() !== '' ? envModel : undefined;
  try {
    const resolved = resolveModelRef(snapshot, ref);
    if (resolved === undefined) return undefined;
    return { entryId: resolved.entryId, wireModel: resolved.wireModel };
  } catch {
    return undefined;
  }
}

/** 凭证 DTO（§3.3）：yaml 元数据 ∪ 加密库元数据；值永不回显。 */
async function credentialDtos(
  config: Parameters<typeof resolveDataDir>[0],
  snapshot: ModelRegistrySnapshot,
): Promise<Record<string, unknown>[]> {
  const store = new CredentialStore(resolveDataDir(config));
  const metas = await store.list();
  const metaById = new Map(metas.map((meta) => [meta.id, meta]));
  const ids = new Set<string>([
    ...Object.values(snapshot.credentials)
      .filter((cred) => !cred.legacy)
      .map((cred) => cred.id),
    ...metas.map((meta) => meta.id),
  ]);
  return [...ids].sort().map((id) => {
    const cred = snapshot.credentials[id];
    const meta = metaById.get(id);
    return {
      id,
      ...(cred?.baseUrl !== undefined ? { baseUrl: cred.baseUrl } : {}),
      ...(cred?.apiKeyEnv !== undefined ? { apiKeyEnv: cred.apiKeyEnv } : {}),
      hasValue: meta !== undefined,
      ...(meta !== undefined ? { createdAt: meta.createdAt, updatedAt: meta.updatedAt } : {}),
      usedBy: credentialReferences(snapshot, id),
    };
  });
}

/**
 * 厂商预设（onboarding B3a，additive）：list 响应附带的公开静态预设——
 * 协议默认 baseUrl（PROTOCOL_DEFAULT_BASE_URLS）＋ provider 默认 model
 * （PROVIDER_DEFAULT_MODELS）。单源 = packages/config defaults.ts，经服务端
 * import 透传（web-src 不 import packages/config——defaults.ts 运行时依赖
 * @vessel-agent/core，直接 import 会拖 core 进 iframe 单 chunk）。
 * 只含公开端点与模型名，无任何密钥/敏感值；不读配置、不触凭证库、无副作用。
 */
function vendorPresets(): Record<string, unknown> {
  return {
    baseUrls: { ...PROTOCOL_DEFAULT_BASE_URLS },
    defaultModels: { ...PROVIDER_DEFAULT_MODELS },
  };
}

async function handleList(): Promise<Record<string, unknown>> {
  const { config, snapshot, legacyPresent } = await readRegistry();
  const entries = Object.values(snapshot.entries).map((entry) => ({
    id: entry.id,
    name: entry.wireModel,
    provider: entry.provider,
    mode: entry.mode,
    ...(entry.credentialRef !== undefined ? { credential: entry.credentialRef } : {}),
    ...(entry.baseUrl !== undefined ? { baseUrl: entry.baseUrl } : {}),
    ...(entry.pricing !== undefined ? { pricing: entry.pricing } : {}),
    ...(entry.param !== undefined ? { param: entry.param } : {}),
    ...(entry.info !== undefined ? { info: entry.info } : {}),
    inUse: entryReferences(snapshot, entry.id).length > 0,
    legacy: entry.legacy,
  }));
  const effective = effectiveOf(snapshot);
  // §7.5：一次性迁移报告（迁移完成后为空 = 无报告文件）。
  const migration = await readMigrationReport(resolveDataDir(config));
  return {
    credentials: await credentialDtos(config, snapshot),
    entries,
    ...(snapshot.defaultRef !== undefined ? { default: snapshot.defaultRef } : {}),
    ...(effective !== undefined ? { effective } : {}),
    legacyPresent,
    // B3a additive：既有字段语义不变，仅新增 presets 键（旧客户端忽略未知键）。
    presets: vendorPresets(),
    ...(migration !== undefined ? { migration } : {}),
  };
}

async function handleModelSet(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = requireString(params, 'id');
  const entry = parseModelEntry(params.entry);
  const { models: readBack, warnings } = await modelSet(id, entry);
  const written = modelsToCamel(readBack).entries?.[id];
  if (written === undefined) {
    throw new Error(`model_set_readback_missing: "${id}" not found after write`);
  }
  invalidateModelListCache();
  return { ok: true, entry: written, ...(warnings.length > 0 ? { warnings } : {}) };
}

async function handleDefaultSet(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ref = requireString(params, 'ref');
  await defaultSet(ref);
  // 写后读回：重新合并（user/project/env）再解析 effective。
  const { snapshot } = await readRegistry();
  const effective = effectiveOf(snapshot);
  return { ok: true, ...(effective !== undefined ? { effective } : {}) };
}

/**
 * credential_set：一次写两处（§3.3）——先加密库值、后 yaml 元数据（withConfigLock 内）。
 * id 形状在写值前 fail-fast 校验（无效 id 不再产生孤儿值）；值失败不写 yaml；
 * yaml 失败仍可能留孤儿值（credentials_list 可见未引用条目，可经 credential_remove 清除）。
 * apiKey 缺省 = 不改值（编辑态）；baseUrl 必填。明文纪律：值永不回显。
 */
async function handleCredentialSet(
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = requireString(params, 'id');
  // fail-fast：id 形状与 validateCredentialsBlock 同口径，先于 store.set——
  // 否则加密库值已落盘而 yaml 校验拒绝，留下 credential_remove 曾删不掉的孤儿。
  if (id.startsWith('legacy:')) {
    throw invalidParams(`id "${id}" uses the reserved "legacy:" prefix`);
  }
  if (!CREDENTIAL_ID_RE.test(id)) {
    throw invalidParams(
      'id must match ^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$ (letters, digits, hyphens; up to 64 chars)',
    );
  }
  const baseUrl = requireString(params, 'baseUrl');
  const apiKeyEnv = optionalString(params, 'apiKeyEnv');
  // 迁移期兼容：旧 UI/CLI 的 value 参数 = apiKey（C6 UI 收敛后删除）。
  const apiKey = optionalString(params, 'apiKey') ?? optionalString(params, 'value');
  const { config } = await readRegistry();
  let updatedAt: string | undefined;
  if (apiKey !== undefined) {
    const store = new CredentialStore(resolveDataDir(config));
    updatedAt = (await store.set(id, apiKey)).updatedAt;
  }
  await credentialSetMeta(id, { baseUrl, ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}) });
  invalidateModelListCache();
  return { ok: true, ...(updatedAt !== undefined ? { updatedAt } : {}) };
}

async function handleCredentialRemove(
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = requireString(params, 'id');
  const { config, snapshot } = await readRegistry();
  const refs = credentialReferences(snapshot, id);
  if (refs.length > 0) {
    throw new Error(
      `credential_in_use: "${id}" is referenced by entries: ${refs.join(', ')}; ` +
        'remove those references first',
    );
  }
  // 先删 yaml 元数据，再删库值。两侧缺失各自容忍：yaml 无 = store-only 孤儿
  // （credential_set 先值后 yaml 的失败窗口遗留），库值无 = env-only 凭证；
  // 两处皆无才报 unknown_credential。
  let metaAbsent = false;
  try {
    await credentialRemoveMeta(id);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('unknown_credential'))) throw error;
    metaAbsent = true;
  }
  const store = new CredentialStore(resolveDataDir(config));
  try {
    await store.remove(id);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('unknown_credential'))) throw error;
    if (metaAbsent) {
      throw new Error(
        `unknown_credential: "${id}" is in neither the yaml models.credentials block nor the credential store`,
      );
    }
  }
  invalidateModelListCache();
  return { ok: true };
}

async function handleCredentialsList(): Promise<Record<string, unknown>[]> {
  const { config, snapshot } = await readRegistry();
  return credentialDtos(config, snapshot);
}

/** 凭证值解析：库值优先（D10 解密失败 fail-loud）；缺值回落 env 间接；legacy 走 provider.*。 */
async function apiKeyForCredential(
  config: Parameters<typeof resolveDataDir>[0],
  credentialId: string,
  apiKeyEnv: string | undefined,
  legacy: boolean,
): Promise<string> {
  if (legacy) return resolveEffectiveApiKey(config) ?? '';
  const store = new CredentialStore(resolveDataDir(config));
  try {
    return await store.reveal(credentialId);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('unknown_credential')) {
      if (apiKeyEnv !== undefined) {
        const value = process.env[apiKeyEnv];
        if (typeof value === 'string' && value.trim() !== '') return value;
      }
      return '';
    }
    throw error;
  }
}

/**
 * models_list 协议白名单（q-model-registry-models-list）：只有这些协议有
 * `GET {baseUrl}/models` 列表端点**且 id 形状已核**；anthropic / cohere / gemini / google
 * 本期 `unsupported_for_protocol`（gemini/google 的 id 可能形如 `models/gemini-…`，
 * canary 真 key 实测未做 ⇒ 按「不允许支持但空」移出白名单）。
 */
const MODEL_LIST_PROTOCOLS = new Set(['openai', 'openai-compatible', 'mistral', 'ollama']);

export function isModelListProtocol(protocol: string): boolean {
  return MODEL_LIST_PROTOCOLS.has(protocol);
}

export function modelListCacheKey(credentialId: string, baseUrl: string): string {
  return `${credentialId}\u0000${baseUrl}`;
}

/** 只读模型列表的进程内缓存（60s TTL，键 credentialId+baseUrl；写后整表失效）。 */
export interface ModelListCache {
  get(key: string, now: number): { models: string[]; latencyMs: number } | undefined;
  set(key: string, value: { models: string[]; latencyMs: number }, now: number): void;
  invalidate(): void;
  readonly size: number;
}

export function createModelListCache(ttlMs: number): ModelListCache {
  const store = new Map<string, { models: string[]; latencyMs: number; expiresAt: number }>();
  return {
    get(key, now) {
      const hit = store.get(key);
      if (hit === undefined) return undefined;
      if (hit.expiresAt <= now) {
        store.delete(key);
        return undefined;
      }
      return { models: [...hit.models], latencyMs: hit.latencyMs };
    },
    set(key, value, now) {
      store.set(key, {
        models: [...value.models],
        latencyMs: value.latencyMs,
        expiresAt: now + ttlMs,
      });
    },
    invalidate() {
      store.clear();
    },
    get size() {
      return store.size;
    },
  };
}

const MODEL_LIST_TTL_MS = 60_000;
const modelListCache = createModelListCache(MODEL_LIST_TTL_MS);

/** credential_set / model_set / credential_remove 写后失效（键含 credentialId+baseUrl）。 */
function invalidateModelListCache(): void {
  modelListCache.invalidate();
}

/**
 * test（§8.1 换形）：{ entry }（注册模型：provider+凭证+name 齐备）或
 * { credential, provider?, model? }（凭证级 ping；无 model → GET /models 探测）。
 * 端点恒取凭证 baseUrl（defaultBaseUrlFor 仅 test 兜底）；明文 key 不出现在 test 参数。
 */
async function handleTest(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entryId = optionalString(params, 'entry');
  const credentialId = optionalString(params, 'credential');
  const { config, snapshot } = await readRegistry();

  let protocol: string;
  let baseUrl: string | undefined;
  let model: string | undefined;
  let apiKey: string;

  if (entryId !== undefined) {
    const entry = Object.hasOwn(snapshot.entries, entryId) ? snapshot.entries[entryId] : undefined;
    if (entry === undefined) {
      throw new Error(`unknown_entry: "${entryId}" is not registered; save the model first`);
    }
    protocol = entry.provider;
    baseUrl = entry.baseUrl ?? defaultBaseUrlFor(protocol);
    model = entry.legacy ? (optionalString(params, 'model') ?? entry.wireModel) : entry.wireModel;
    const cred =
      entry.credentialRef !== undefined ? snapshot.credentials[entry.credentialRef] : undefined;
    apiKey = await apiKeyForCredential(
      config,
      entry.credentialRef ?? '',
      entry.apiKeyEnv ?? cred?.apiKeyEnv,
      entry.legacy || (entry.credentialRef?.startsWith('legacy:') ?? false),
    );
  } else if (credentialId !== undefined) {
    const cred = Object.hasOwn(snapshot.credentials, credentialId)
      ? snapshot.credentials[credentialId]
      : undefined;
    if (cred === undefined) {
      throw new Error(`unknown_credential: "${credentialId}" is not registered; save it first`);
    }
    protocol = optionalString(params, 'provider') ?? 'openai';
    baseUrl = cred.baseUrl ?? defaultBaseUrlFor(protocol);
    model = optionalString(params, 'model');
    apiKey = await apiKeyForCredential(config, credentialId, cred.apiKeyEnv, cred.legacy);
  } else {
    throw invalidParams('test requires { entry } or { credential, provider?, model? }');
  }

  if (baseUrl === undefined) {
    throw new Error(
      `unsupported_protocol: connectivity test supports openai-compatible ` +
        `(openai/openai-compatible/gemini/google/mistral/ollama/cohere) and anthropic protocols; ` +
        `"${protocol}" is a custom provider plugin protocol`,
    );
  }
  if (apiKey.trim() === '') {
    throw new Error(
      `no_credential: "${entryId ?? credentialId}" has no usable credential value; ` +
        'record it via credential_set or set an api_key_env first',
    );
  }
  if (protocol === 'anthropic' && (model === undefined || model === '')) {
    throw new Error('no_model: anthropic connectivity test requires a model (no /models endpoint)');
  }

  const result = await testConnectivity({
    protocol,
    baseUrl,
    apiKey,
    ...(model !== undefined && model !== '' ? { model } : {}),
  });
  return { ...result };
}

/**
 * models_list（q-model-registry-models-list）：只读拉 provider 模型列表，**不发 chat**。
 *
 * 入参与 test 对齐：{ entry }（注册模型）或 { credential, provider? }（凭证级；列表不需要 wireModel）。
 * 白名单外协议（anthropic / cohere 等无列表端点）⇒ `unsupported_for_protocol`；custom 插件协议
 * ⇒ `unsupported_protocol`。200 但 data 缺失/空 ⇒ `ok:true` + `models:[]` + `error.code=empty_models`。
 * 60s 进程内 TTL（键 credentialId+baseUrl）；credential_set / model_set / credential_remove 写后失效。
 * DTO：{ ok, latencyMs, models, cached, error?: { code, message } }。
 *
 * **id 原样透传**（`data[].id` 字符串，不做归一化／前缀裁剪）；ollama 依赖 baseUrl 含 `/v1`
 * （与 test 同源继承，不额外改）；`{ credential }` 的 `provider` 缺省＝`openai`（与 test 同源）。
 */
async function handleModelsList(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entryId = optionalString(params, 'entry');
  const credentialId = optionalString(params, 'credential');
  const { config, snapshot } = await readRegistry();

  let protocol: string;
  let baseUrl: string | undefined;
  let apiKey: string;
  let cacheCredentialId: string;

  if (entryId !== undefined) {
    const entry = Object.hasOwn(snapshot.entries, entryId) ? snapshot.entries[entryId] : undefined;
    if (entry === undefined) {
      throw new Error(`unknown_entry: "${entryId}" is not registered; save the model first`);
    }
    protocol = entry.provider;
    baseUrl = entry.baseUrl ?? defaultBaseUrlFor(protocol);
    const cred =
      entry.credentialRef !== undefined ? snapshot.credentials[entry.credentialRef] : undefined;
    apiKey = await apiKeyForCredential(
      config,
      entry.credentialRef ?? '',
      entry.apiKeyEnv ?? cred?.apiKeyEnv,
      entry.legacy || (entry.credentialRef?.startsWith('legacy:') ?? false),
    );
    cacheCredentialId = entry.credentialRef ?? `legacy:${entryId}`;
  } else if (credentialId !== undefined) {
    const cred = Object.hasOwn(snapshot.credentials, credentialId)
      ? snapshot.credentials[credentialId]
      : undefined;
    if (cred === undefined) {
      throw new Error(`unknown_credential: "${credentialId}" is not registered; save it first`);
    }
    protocol = optionalString(params, 'provider') ?? 'openai';
    baseUrl = cred.baseUrl ?? defaultBaseUrlFor(protocol);
    apiKey = await apiKeyForCredential(config, credentialId, cred.apiKeyEnv, cred.legacy);
    cacheCredentialId = credentialId;
  } else {
    throw invalidParams('models_list requires { entry } or { credential, provider? }');
  }

  if (baseUrl === undefined) {
    return {
      ok: false,
      latencyMs: 0,
      models: [],
      cached: false,
      error: {
        code: 'unsupported_protocol',
        message: `model list supports openai-compatible protocols (${[...MODEL_LIST_PROTOCOLS].join('/')}); "${protocol}" is a custom provider plugin protocol`,
      },
    };
  }
  if (!isModelListProtocol(protocol)) {
    return {
      ok: false,
      latencyMs: 0,
      models: [],
      cached: false,
      error: {
        code: 'unsupported_for_protocol',
        message: `protocol "${protocol}" has no model list endpoint (GET {baseUrl}/models)`,
      },
    };
  }
  if (apiKey.trim() === '') {
    throw new Error(
      `no_credential: "${entryId ?? credentialId}" has no usable credential value; ` +
        'record it via credential_set or set an api_key_env first',
    );
  }

  const key = modelListCacheKey(cacheCredentialId, baseUrl);
  const now = Date.now();
  const cached = modelListCache.get(key, now);
  if (cached !== undefined) {
    return { ok: true, latencyMs: cached.latencyMs, models: [...cached.models], cached: true };
  }

  const result = await listProviderModels({ baseUrl, apiKey });
  if (result.ok && result.error === undefined) {
    modelListCache.set(key, { models: [...result.models], latencyMs: result.latencyMs }, now);
  }
  return {
    ok: result.ok,
    latencyMs: result.latencyMs,
    models: [...result.models],
    cached: false,
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

const plugin: Plugin = {
  name: 'model-registry',
  // RPC-only 能力插件：无 tool/provider 注册；rpc handler 由装配层 registerInProcessPlugin
  // 接进宿主 PluginRpcRegistry（install 之后），这里无需消费 host。
  install() {},
  async rpc(name: string, params: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'list':
        return handleList();
      case 'model_set':
        return handleModelSet(params);
      case 'model_remove':
        await modelRemove(requireString(params, 'id'));
        return { ok: true };
      case 'default_set':
        return handleDefaultSet(params);
      case 'credential_set':
        return handleCredentialSet(params);
      case 'credential_remove':
        return handleCredentialRemove(params);
      case 'credentials_list':
        return handleCredentialsList();
      case 'test':
        return handleTest(params);
      case 'models_list':
        return handleModelsList(params);
      default:
        throw new Error(`unknown_method: ${name}`);
    }
  },
};

export default plugin;
