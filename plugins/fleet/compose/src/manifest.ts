/**
 * vessel-compose.yaml 解析 + 校验（设计 §3.3 五规则；config 动词即干跑此校验）。
 *
 * 最小字段集：fleets.<key>.config（必填）+ data_dir / code_dir / env（可选）。
 * 不声明组件拓扑（舰队 config/registry 唯一真源，D3）；零新状态文件（D6）。
 * 校验 fail-closed：任何规则不满足 → 抛错拒绝，不静默回落。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig } from '@vessel-agent/config';
import { sameDataDir } from '@vessel-agent/core';
import { parse as parseYaml } from 'yaml';

export interface ComposeFleet {
  /** manifest 声明键（组合内唯一） */
  key: string;
  /** 舰队权威 config 绝对路径（显式 --user-config 等价） */
  configPath: string;
  /** 舰队边界 dataDir（声明断言一致 或 config.dataDir；必须可判定） */
  dataDir: string;
  /** 代码隔离 checkout 根（可选；须含 src/cli.ts） */
  codeDir?: string;
  /** 辅助开关注入（仅 VESSEL_* 键；secret 走 config/env_file/SecretStore） */
  env: Record<string, string>;
}

export interface ComposeManifest {
  /** manifest 文件绝对路径（组合身份 = 路径，K3） */
  path: string;
  /** 可选显示名（非隔离键） */
  name?: string;
  /** 声明顺序（up 串行顺序；down 逆序） */
  fleets: ComposeFleet[];
}

const TOP_LEVEL_KEYS = new Set(['name', 'fleets']);
const FLEET_KEYS = new Set(['config', 'data_dir', 'code_dir', 'env']);
const ENV_KEY_RE = /^VESSEL_[A-Z0-9_]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

/** 相对路径相对 manifest 目录解析；绝对路径原样规范化。 */
function resolveFromManifest(manifestDir: string, raw: string): string {
  return path.resolve(manifestDir, raw);
}

/**
 * 加载 + 校验 manifest。规则（设计 §3.3）：
 * 1. config 存在且可解析（loadConfig 同口径）；
 * 2. data_dir 声明与 config.dataDir 不一致 → 拒绝；边界必须可判定（config.dataDir 或声明，至少其一）；
 * 3. fleet key 唯一；code_dir 存在且含 src/cli.ts；
 * 4. env 仅 VESSEL_* 辅助开关、字符串值（明文 yaml 不存 secret）；
 * 5. 路径规范化（manifest 内统一 Windows 原生路径，ops guide §4）。
 */
export async function loadComposeManifest(manifestPath: string): Promise<ComposeManifest> {
  const absPath = path.resolve(manifestPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(
      `compose manifest not found: ${absPath} (no implicit discovery; pass -f <path>)`,
    );
  }
  const manifestDir = path.dirname(absPath);
  let raw: unknown;
  try {
    raw = parseYaml(fs.readFileSync(absPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `compose manifest parse failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(raw)) throw new Error('compose manifest must be a mapping');
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) throw new Error(`compose manifest: unknown key "${key}"`);
  }
  const name = raw.name === undefined ? undefined : requireString(raw.name, 'name');
  if (!isRecord(raw.fleets) || Object.keys(raw.fleets).length === 0) {
    throw new Error('compose manifest: fleets must be a non-empty mapping');
  }

  const fleets: ComposeFleet[] = [];
  for (const [key, entry] of Object.entries(raw.fleets)) {
    const field = `fleets.${key}`;
    if (!isRecord(entry)) throw new Error(`${field} must be a mapping`);
    for (const k of Object.keys(entry)) {
      if (!FLEET_KEYS.has(k)) throw new Error(`${field}: unknown key "${k}"`);
    }
    // 规则 1：config 必填、存在、可解析。
    const configRaw = requireString(entry.config, `${field}.config`);
    const configPath = resolveFromManifest(manifestDir, configRaw);
    if (!fs.existsSync(configPath)) {
      throw new Error(`${field}.config not found: ${configPath}`);
    }
    // 校验用纯文件语义（env:{}）：规则 2 比对的是 config 文件声明的 dataDir，
    // 不得被编排进程 env 的 VESSEL_DATA_DIR（CLI 标记优先链）污染；
    // 运行期 env 注入由宿主适配器逐舰队镜像负责（D-3），与校验解耦。
    const loaded = await loadConfig({ userConfigPath: configPath, env: {} });
    if (loaded.validation.errors.length > 0) {
      throw new Error(
        `${field}.config invalid: ${loaded.validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      );
    }
    // 规则 2：边界断言（fail-closed 防声明漂移；边界必须可判定）。
    const configuredDataDir =
      typeof loaded.config.dataDir === 'string' && loaded.config.dataDir.trim() !== ''
        ? path.resolve(loaded.config.dataDir)
        : undefined;
    let dataDir: string;
    if (entry.data_dir !== undefined) {
      const declared = path.resolve(
        resolveFromManifest(manifestDir, requireString(entry.data_dir, `${field}.data_dir`)),
      );
      // 相等判定派生 core 叶 sameDataDir（resolve + win32 fold）：win32 大小写分歧不误拒。
      if (configuredDataDir !== undefined && !sameDataDir(declared, configuredDataDir)) {
        throw new Error(
          `${field}.data_dir "${declared}" disagrees with config.dataDir "${configuredDataDir}" (config is authoritative)`,
        );
      }
      dataDir = declared;
    } else if (configuredDataDir !== undefined) {
      dataDir = configuredDataDir;
    } else {
      throw new Error(
        `${field}: fleet boundary undetermined — set data_dir in the fleet config or declare data_dir here`,
      );
    }
    // 规则 3：code_dir 存在且含 CLI 入口。
    let codeDir: string | undefined;
    if (entry.code_dir !== undefined) {
      codeDir = resolveFromManifest(
        manifestDir,
        requireString(entry.code_dir, `${field}.code_dir`),
      );
      if (!fs.existsSync(path.join(codeDir, 'src', 'cli.ts'))) {
        throw new Error(`${field}.code_dir must contain src/cli.ts: ${codeDir}`);
      }
    }
    // 规则 4：env 仅辅助开关（VESSEL_*），字符串值。
    const env: Record<string, string> = {};
    if (entry.env !== undefined) {
      if (!isRecord(entry.env)) throw new Error(`${field}.env must be a mapping`);
      for (const [envKey, envValue] of Object.entries(entry.env)) {
        if (!ENV_KEY_RE.test(envKey)) {
          throw new Error(
            `${field}.env key "${envKey}" is not an auxiliary switch (VESSEL_* only; secrets belong in config/env_file/SecretStore)`,
          );
        }
        if (typeof envValue !== 'string') {
          throw new Error(`${field}.env.${envKey} must be a string (quote it in YAML)`);
        }
        env[envKey] = envValue;
      }
    }
    fleets.push({ key, configPath, dataDir, ...(codeDir !== undefined ? { codeDir } : {}), env });
  }
  return { path: absPath, ...(name !== undefined ? { name } : {}), fleets };
}

/** 位置参子集选择：未知 key → 用法错（exit 2 口径由调用方映射）。 */
export function selectFleets(manifest: ComposeManifest, keys: unknown): ComposeFleet[] {
  if (keys === undefined) return manifest.fleets;
  if (!Array.isArray(keys)) throw new Error('fleet selection must be a list of keys');
  const selected: ComposeFleet[] = [];
  for (const key of keys) {
    const fleet = manifest.fleets.find((candidate) => candidate.key === key);
    if (fleet === undefined) {
      throw new Error(
        `unknown fleet key "${String(key)}" (declared: ${manifest.fleets.map((f) => f.key).join(', ')})`,
      );
    }
    if (!selected.includes(fleet)) selected.push(fleet);
  }
  return selected;
}

/** --timeout duration 最小解析（main 裁：string + 插件侧自持；10s/1m/500ms/1h）。 */
export function parseDurationMs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string')
    throw new Error('--timeout must be a duration string (e.g. 10s, 1m)');
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(raw.trim());
  if (match === null) throw new Error(`Invalid --timeout: ${raw} (expected e.g. 10s, 1m)`);
  const value = Number(match[1]);
  const unit = match[2];
  const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000;
  return Math.round(value * factor);
}
