/**
 * 引擎配置本地读（壳主进程 Node 侧，B1 auto-onboarding）。
 *
 * 架构定位：引擎实际态的权威在引擎侧（config 责任链 + dataDir 状态文件）；
 * 本模块是壳的**只读派生面**——只取壳需要的四个值（configPath/dataDir/port/token），
 * 语义逐条镜像引擎侧单源，不另立配置体系：
 * - configPath：`VESSEL_USER_CONFIG` 显式覆盖 > `~/.vessel/config.yaml`
 *   （packages/config/src/loader.ts:getUserConfigPath 同口径）；
 * - dataDir：`config.data_dir` > `~/.vessel/data`（DEFAULT_DATA_DIR，
 *   packages/config/src/defaults.ts:214；expandHome 镜像 src/data/data-paths.ts:29）；
 * - port：`config.gateway.port` > 8642（DEFAULT_GATEWAY_OPTIONS.port，defaults.ts:129）；
 * - token：`gateway.token` > `gateway.token_env` 指向的环境变量 > 空（回环匿名）
 *   （packages/config/src/gateway.ts:resolvePlatformToken 同口径）。
 *
 * 零配置首启：config 文件缺失/空文档 ⇒ 全部缺省（loader.ts:229-237 同语义）。
 * YAML 解析错误 ⇒ 抛错 fail-loud（DECISION-020 §R1.3：不得静默回落默认配置），
 * 由 EngineSupervisor 投影为 error 态呈现给用户。
 *
 * 运行时边界：Electron main 是 Node，不能 import 引擎侧 Bun 代码（probe §9.2）；
 * YAML 解析复用与引擎相同的 `yaml` 库（根 package.json 同线 ^2.9.0）。
 * token 只在主进程内消费（ShellGateway.configure），永不出壳（IPC 状态不含 token）。
 *
 * @module @vessel-agent/desktop/main/engine-config
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

/** 平台缺省端口（defaults.ts:129 DEFAULT_GATEWAY_OPTIONS.port 镜像）。 */
export const DEFAULT_PLATFORM_PORT = 8642;
/** 缺省数据根（defaults.ts:214 DEFAULT_DATA_DIR 镜像）。 */
export const DEFAULT_DATA_DIR = '~/.vessel/data';

export interface EngineConfig {
  /** 解析出的用户配置文件路径（可能不存在——零配置首启合法）。 */
  configPath: string;
  configExists: boolean;
  /** 绝对路径数据根（引擎 pid/health 探测与 spawn 注入的权威输入）。 */
  dataDir: string;
  /** 平台监听端口（探测/连接 origin 派生）。 */
  port: number;
  /** 平台 token；空串 = 未显式配置（回环匿名，platform/auth.ts:112-146）。 */
  token: string;
}

/** 展开开头的 `~`（data-paths.ts:expandHome 镜像：`~`、`~/x`、`~\x`）。 */
function expandHome(input: string): string {
  if (input === '~') return homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(homedir(), input.slice(2));
  }
  return input;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * 用户配置文件路径（loader.ts:getUserConfigPath 镜像）。
 * 壳读自身 env 的 VESSEL_USER_CONFIG 做配置发现——与 CLI 同语义；
 * 子进程 env 由 EngineSupervisor 显式构造（不继承壳 VESSEL_*，L-067）。
 */
export function engineConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.VESSEL_USER_CONFIG ?? '').trim();
  if (override !== '') return resolve(override);
  return join(homedir(), '.vessel', 'config.yaml');
}

/**
 * 读引擎配置（只读；不写任何文件）。
 * 缺失/空文档 ⇒ 缺省（零配置）；形状非法/解析错误 ⇒ 抛错（fail-loud）。
 */
export function loadEngineConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const configPath = engineConfigPath(env);
  const configExists = existsSync(configPath);
  let root: Record<string, unknown> = {};
  if (configExists) {
    const raw = readFileSync(configPath, 'utf8');
    const parsed: unknown = parseYaml(raw);
    // 空文档/纯注释 ⇒ null ⇒ 缺省（loadYamlConfig 同语义）；标量/数组非法根。
    if (parsed !== null && parsed !== undefined) {
      if (!isRecord(parsed)) {
        throw new Error(`config root is not a mapping: ${configPath}`);
      }
      root = parsed;
    }
  }

  const dataDirRaw = nonEmptyString(root.data_dir) ?? DEFAULT_DATA_DIR;
  const dataDir = resolve(expandHome(dataDirRaw));

  const gateway = isRecord(root.gateway) ? root.gateway : {};
  const portRaw = gateway.port;
  let port = DEFAULT_PLATFORM_PORT;
  if (portRaw !== undefined) {
    if (
      typeof portRaw !== 'number' ||
      !Number.isInteger(portRaw) ||
      portRaw < 1 ||
      portRaw > 65535
    ) {
      throw new Error(`invalid gateway.port in ${configPath}: ${String(portRaw)}`);
    }
    port = portRaw;
  }

  // resolvePlatformToken 镜像：gateway.token > gateway.token_env 指向的 env > 空。
  const tokenEnvName = nonEmptyString(gateway.token_env);
  const token =
    nonEmptyString(gateway.token) ??
    (tokenEnvName !== undefined ? nonEmptyString(env[tokenEnvName]) : undefined) ??
    '';

  return { configPath, configExists, dataDir, port, token };
}
