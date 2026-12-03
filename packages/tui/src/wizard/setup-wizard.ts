/**
 * 首启配置向导
 * @module @vessel-agent/tui
 *
 * 架构：TUI 层交互逻辑。
 * - 不在 core（core 不知道"向导"）
 * - 不在 config（config 只管文件读写）
 * - cli.ts 启动闸双腿（legacy key / 注册凭证）均无值时自动调用
 * - /setup 斜杠命令可重新配置
 *
 * ①-f S-g（q-config-secret-source-envelope）：保存 = 信封值先落（CredentialStore
 * 端口，应用层注入）+ config 注册形经 S1 writer——**绝不写明文 api_key**（T5' 根治）。
 */

import * as readline from 'node:readline';
import type {
  ConfigValidationError,
  ModelsConfig,
  ProviderConfig,
  UserConfig,
} from '@vessel-agent/config';
import {
  credentialToYaml,
  entryToYaml,
  getUserConfigPath,
  preserveConfigMapKeys,
  readUserConfigRoot,
  snakeToCamel,
  validateModels,
  withConfigLock,
  writeUserConfigRoot,
} from '@vessel-agent/config';
import { vesselUserAgent, withDeadline } from '@vessel-agent/core';
import { parse as fromYaml } from 'yaml';
import { resolveLocale, setLocale, t } from '../i18n/index.js';

// ── 类型 ──────────────────────────────────────────

export interface SetupWizardConfig {
  skipConnectivityTest?: boolean;
  /**
   * 信封写端口（q-config-secret-source-envelope ①-f S-g）：应用层注入
   * CredentialStore（plugins/provider/model-registry）——packages/tui 不反依赖
   * plugins（依赖方向），经最小端口复用同一信封存储（单写路径 + 串行写队列）。
   * 缺省未注入 ⇒ 保存 fail-loud（绝不回落明文写盘，T5' 根治）。
   */
  credentialStore?: { set(id: string, value: string): Promise<{ updatedAt: string }> };
}

/** 向导返回值：`provider` 为内存态，便于调用方立即使用 */
export interface WizardUserConfig extends UserConfig {
  provider?: ProviderConfig;
}

interface ModelEntry {
  id: string;
  owned_by?: string;
}

/** 从 YAML 读出的松结构：同时兼容新版 `provider:` 与 legacy 键 */
type WizardConfigFile = Record<string, unknown>;

// ── 工具函数 ──────────────────────────────────────

/** 读取用户配置文件 */
async function readUserConfig(): Promise<WizardConfigFile> {
  try {
    const p = getUserConfigPath();
    if (!(await Bun.file(p).exists())) return {};
    const text = await Bun.file(p).text();
    const parsed = fromYaml(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    /* ignore */
  }
  return {};
}

/**
 * 注册形落盘（①-f S-g：明文摄入根治）。值经信封端口先落（M1），config 只写
 * models 注册形（credentials 元数据 + entries + default），经 S1 writer
 * （withConfigLock + 写前快照 + 0600 + attribution kind:'cli' note:'setup-wizard'）。
 * 既有 models 其它条目/凭证保留合并；legacy provider 块与明文 api_key 键整块退役。
 */
async function writeRegisteredConfig(
  baseUrl: string,
  model: string,
  providerName: string,
  credentialId: string,
): Promise<void> {
  const configPath = getUserConfigPath();
  await withConfigLock(configPath, async () => {
    const root = await readUserConfigRoot(configPath);
    // 既有 models snake→camel（map 键保留：凭证 id / 条目键 / env 名）。
    const existing =
      snakeToCamel<{ models?: ModelsConfig }>(
        { models: root.models },
        { preserveKey: preserveConfigMapKeys },
      ).models ?? {};
    const nextModels: ModelsConfig = {
      ...existing,
      default: model,
      credentials: {
        ...existing.credentials,
        [credentialId]: { baseUrl },
      },
      entries: {
        ...existing.entries,
        [model]: { credential: credentialId, provider: providerName },
      },
    };
    // 写前预校验（camelCase 口径，fail-fast；信封值已落 = store-only 孤儿，既有容忍语义）。
    const errors: ConfigValidationError[] = [];
    validateModels(nextModels as unknown as Record<string, unknown>, undefined, errors);
    if (errors.length > 0) {
      throw new Error(
        `setup wizard: invalid registered config: ${errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      );
    }
    // camelCase → snake_case 磁盘形状（credentialToYaml / entryToYaml 单源）。
    const nextRoot = { ...root };
    delete nextRoot.provider;
    delete nextRoot.api_key;
    delete nextRoot.apiKey;
    nextRoot.models = {
      default: model,
      credentials: Object.fromEntries(
        Object.entries(nextModels.credentials ?? {}).map(([id, cred]) => [
          id,
          credentialToYaml(cred),
        ]),
      ),
      entries: Object.fromEntries(
        Object.entries(nextModels.entries ?? {}).map(([id, entry]) => [id, entryToYaml(entry)]),
      ),
    };
    await writeUserConfigRoot(configPath, nextRoot, {
      attribution: { kind: 'cli', confidence: 'authoritative' },
      note: 'setup-wizard',
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/** 新配置形状中解析 provider 块（snake_case / camelCase 都接受） */
function readProviderBlock(
  config: WizardConfigFile,
): { name?: string; apiKey?: string; baseUrl?: string; model?: string; apiKeyEnv?: string } | null {
  if (!isRecord(config.provider)) return null;
  const provider = config.provider;
  return {
    ...(readString(provider, 'name') !== undefined ? { name: readString(provider, 'name') } : {}),
    ...(readString(provider, 'api_key', 'apiKey') !== undefined
      ? { apiKey: readString(provider, 'api_key', 'apiKey') }
      : {}),
    ...(readString(provider, 'base_url', 'baseUrl') !== undefined
      ? { baseUrl: readString(provider, 'base_url', 'baseUrl') }
      : {}),
    ...(readString(provider, 'model') !== undefined
      ? { model: readString(provider, 'model') }
      : {}),
    ...(readString(provider, 'api_key_env', 'apiKeyEnv') !== undefined
      ? { apiKeyEnv: readString(provider, 'api_key_env', 'apiKeyEnv') }
      : {}),
  };
}

/** legacy 用户配置：default_provider / providers（只读兼容） */
function readLegacyBlock(config: WizardConfigFile): {
  apiKey?: string;
  providerName?: string;
  baseUrl?: string;
  model?: string;
} {
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey : undefined;
  const defaultProvider =
    typeof config.defaultProvider === 'string' ? config.defaultProvider : undefined;
  const providers = isRecord(config.providers) ? config.providers : undefined;
  const providerName = defaultProvider ?? (providers ? Object.keys(providers)[0] : undefined);
  const provider =
    providerName !== undefined && providers && isRecord(providers[providerName])
      ? (providers[providerName] as Record<string, unknown>)
      : undefined;
  const model =
    (typeof config.defaultModel === 'string' ? config.defaultModel : undefined) ??
    (provider ? readString(provider, 'model') : undefined);
  return {
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(providerName !== undefined ? { providerName } : {}),
    ...(provider && readString(provider, 'baseUrl') !== undefined
      ? { baseUrl: readString(provider, 'baseUrl') }
      : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

/**
 * 凭证 id（注册形）：provider 名即天然 id（openai / anthropic / ...）。
 * 重配场景同 id 既有元数据被新端点覆盖（重配语义）；信封值经 set 增/轮换合一。
 */
function wizardCredentialId(providerName: string): string {
  return providerName;
}

/** 测试连接：调用 /models 获取模型列表 */
async function fetchModels(
  baseUrl: string,
  apiKey: string,
  providerName: string,
): Promise<ModelEntry[]> {
  const url = `${baseUrl.replace(/\/+$/, '')}/models`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': vesselUserAgent(),
  };
  if (providerName === 'anthropic') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  // 0.64：交互式向导里「拉模型列表」是唯一的挂起 await（旁边的 UI 定时器不保证存在），
  // `AbortSignal.timeout` 不触发时用户看到的是向导卡死 ⇒ 换成会真正触发的截止时间。
  const res = await withDeadline(15000, async (signal) => fetch(url, { headers, signal }));

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }

  const data = (await res.json()) as { data?: ModelEntry[] };
  return data.data ?? [];
}

/** 从模型列表过滤出 chat 模型（无匹配则回退到全部） */
function filterChatModels(models: ModelEntry[]): ModelEntry[] {
  const chat = models.filter(
    (m) =>
      m.id.includes('gpt') ||
      m.id.includes('claude') ||
      m.id.includes('gemini') ||
      m.id.includes('command') ||
      m.id.includes('llama') ||
      m.id.includes('mistral') ||
      (!m.id.includes('embed') && !m.id.includes('moderation') && !m.id.includes('dall')),
  );
  return chat.length > 0 ? chat : models;
}

// ── 向导类 ───────────────────────────────────────

export class SetupWizard {
  private cfg: SetupWizardConfig;
  private rl: readline.Interface;

  constructor(config: SetupWizardConfig = {}) {
    this.cfg = config;
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
  }

  /** 运行向导，返回内存态配置（供 CLI 使用） */
  async run(): Promise<WizardUserConfig> {
    setLocale(resolveLocale({ env: process.env }));
    this.printHeader();

    const existing = await readUserConfig();
    const reused = await this.reuseExisting(existing);
    if (reused) return reused;

    const { baseUrl, apiKey, models } = await this.collectConnection();
    const selectedModel = await this.selectModel(models);

    const providerName = inferProvider(baseUrl);
    // 返回值保留 apiKey 供现有 CLI 分支继续（内存态；盘上 = 注册形 + 信封，无明文）。
    const memoryConfig: WizardUserConfig = {
      apiKey,
      provider: { name: providerName, baseUrl, model: selectedModel, apiKey },
    };

    return this.confirmAndSave(memoryConfig, providerName, baseUrl, selectedModel, apiKey);
  }

  /** 打印向导头 */
  private printHeader(): void {
    console.log(`\n${'═'.repeat(56)}`);
    console.log(t('wizard.headerTitle'));
    console.log(t('wizard.headerSubtitle'));
    console.log(`${'═'.repeat(56)}`);
  }

  /** 打印步骤标题（emoji 分组 + 步骤号） */
  private step(emoji: string, n: number, title: string): void {
    console.log(`\n${t('wizard.step', { emoji, number: n, title })}`);
    console.log(`  ${'─'.repeat(44)}`);
  }

  /** 检查并复用已有配置（新旧形状都识别）；返回 null 表示继续新配置 */
  private async reuseExisting(existing: WizardConfigFile): Promise<WizardUserConfig | null> {
    const provider = readProviderBlock(existing);
    const legacy = readLegacyBlock(existing);
    const envKey = provider?.apiKeyEnv ? process.env[provider.apiKeyEnv] : undefined;
    const apiKey = provider?.apiKey ?? legacy.apiKey ?? envKey;

    if (!apiKey) return null;

    console.log(`\n${t('wizard.existing')}`);
    console.log(`    Provider: ${provider?.name ?? legacy.providerName ?? '(default)'}`);
    console.log(`    API Key:  ****${apiKey.slice(-4)}`);
    const reuse = await this.ask(`\n${t('wizard.reusePrompt')}`);
    if (reuse.toLowerCase() !== 'n') {
      this.rl.close();
      const baseUrl = provider?.baseUrl ?? legacy.baseUrl;
      const model = provider?.model ?? legacy.model;
      return {
        apiKey,
        ...(provider !== null
          ? {
              provider: {
                name: provider.name ?? legacy.providerName ?? 'openai',
                apiKey,
                ...(baseUrl !== undefined ? { baseUrl } : {}),
                ...(model !== undefined ? { model } : {}),
              },
            }
          : {}),
      };
    }
    return null;
  }

  /** 步骤 1-2：连接配置（BaseURL + API Key）并测试连接 */
  private async collectConnection(): Promise<{
    baseUrl: string;
    apiKey: string;
    models: ModelEntry[];
  }> {
    let baseUrl = '';
    let apiKey = '';
    let models: ModelEntry[] = [];
    let connected = false;

    while (!connected) {
      this.step('⚙️', 1, t('wizard.step.connection'));
      baseUrl = await this.ask(t('wizard.baseUrlPrompt'));
      if (!baseUrl) baseUrl = 'https://api.openai.com/v1';

      apiKey = await this.ask('  API Key  (sk-...): ');
      if (!apiKey) {
        console.log(`\n${t('wizard.apiKeyEmpty')}`);
        continue;
      }

      this.step('🔌', 2, t('wizard.step.test'));
      if (this.cfg.skipConnectivityTest) {
        connected = true;
        continue;
      }
      const probe = inferProvider(baseUrl);
      console.log(`\n${t('wizard.testing', { provider: probe })}`);

      // Anthropic 等非 OpenAI-compat provider 无 /models 端点，跳过模型列表
      if (probe !== 'openai' && probe !== 'custom') {
        console.log(t('wizard.noModelList', { provider: probe }));
        models = [];
        connected = true;
      } else {
        try {
          models = await fetchModels(baseUrl, apiKey, probe);
          models = filterChatModels(models);
          console.log(`\n${t('wizard.connected', { count: models.length })}`);
          for (let i = 0; i < Math.min(models.length, 20); i++) {
            console.log(`      ${i + 1}. ${models[i]?.id}`);
          }
          if (models.length > 20) {
            console.log(t('wizard.moreModels', { count: models.length - 20 }));
          }
          connected = true;
        } catch (err) {
          console.log(
            `\n${t('wizard.connectFailed', {
              error: err instanceof Error ? err.message : String(err),
            })}`,
          );
          console.log(t('wizard.connectRetry'));
        }
      }
    }
    return { baseUrl, apiKey, models };
  }

  /** 步骤 3：选择默认模型 */
  private async selectModel(models: ModelEntry[]): Promise<string> {
    this.step('🤖', 3, t('wizard.step.model'));
    const defaultModel = models.length > 0 ? (models[0]?.id ?? 'gpt-4') : 'gpt-4';

    if (models.length > 0) {
      const choice = await this.ask(
        `\n${t('wizard.selectModelPrompt', { max: Math.min(models.length, 20) })}`,
      );
      const idx = Number.parseInt(choice, 10) - 1;
      if (!Number.isNaN(idx) && idx >= 0 && idx < models.length) {
        return models[idx]?.id ?? defaultModel;
      }
      return defaultModel;
    }

    const input = await this.ask(`\n${t('wizard.modelNamePrompt')}`);
    return input || 'gpt-4';
  }

  /** 步骤 4：显示摘要并确认保存（信封值先落 M1，config 注册形经 S1 writer；内存返回 apiKey+provider） */
  private async confirmAndSave(
    memoryConfig: WizardUserConfig,
    providerName: string,
    baseUrl: string,
    selectedModel: string,
    apiKey: string,
  ): Promise<WizardUserConfig> {
    this.step('📋', 4, t('wizard.step.save'));
    console.log(`\n  Provider:  ${providerName}`);
    console.log(`  BaseURL:   ${baseUrl}`);
    console.log(`  Model:     ${selectedModel}`);
    console.log(`  API Key:   ****${apiKey.slice(-4)}`);

    const save = await this.ask(`\n${t('wizard.savePrompt')}`);
    if (save.toLowerCase() === 'n') {
      console.log(`\n${t('wizard.notSaved')}`);
      this.rl.close();
      return memoryConfig;
    }

    // ①-f S-g：明文摄入根治——值只进信封（CredentialStore 端口），config 注册形。
    const store = this.cfg.credentialStore;
    if (store === undefined) {
      this.rl.close();
      throw new Error(
        'setup wizard: credentialStore port not injected; refusing to write a plaintext api_key ' +
          '(q-config-secret-source-envelope: the app layer must inject CredentialStore)',
      );
    }
    const credentialId = wizardCredentialId(providerName);
    await store.set(credentialId, apiKey); // M1：先落信封值
    await writeRegisteredConfig(baseUrl, selectedModel, providerName, credentialId);
    console.log(`\n${t('wizard.saved', { path: getUserConfigPath() })}`);
    console.log(t('wizard.savedEnvelope', { id: credentialId }));
    console.log(t('wizard.editHint'));
    console.log(`${'═'.repeat(56)}\n`);

    this.rl.close();
    return memoryConfig;
  }

  private ask(prompt: string): Promise<string> {
    return new Promise((resolve) => {
      this.rl.question(prompt, (answer) => {
        resolve(answer.trim());
      });
    });
  }
}

/**
 * 从 BaseURL 推断 provider 名称。
 * 无法识别时按 OpenAI 兼容处理：新版 `provider:` 只写 `name` 时，
 * `custom` 会被启动校验当成未注册 provider；带 base_url 的 openai 是合法形态。
 */
export function inferProvider(baseUrl: string): string {
  const u = baseUrl.toLowerCase();
  if (u.includes('openai') || u.includes('api.openai')) return 'openai';
  if (u.includes('anthropic') || u.includes('api.anthropic')) return 'anthropic';
  if (u.includes('google') || u.includes('generativelanguage')) return 'google';
  if (u.includes('mistral')) return 'mistral';
  if (u.includes('cohere')) return 'cohere';
  if (u.includes('localhost') || u.includes('127.0.0.1') || u.includes('ollama')) return 'ollama';
  return 'openai';
}

/** 便捷函数：运行向导 */
export async function runSetupWizard(cfg?: SetupWizardConfig): Promise<WizardUserConfig> {
  const wizard = new SetupWizard(cfg);
  return wizard.run();
}
