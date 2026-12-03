/**
 * mcp.set-server 写面装配（q-mcp-config-write-surface，裁点 E）。
 *
 * 专用 RPC 写 mcpServers 单 server（stdio），消除「白名单拒→修复者被迫直写」动机
 * （codegraph 事故实证：直写无锁/校验/备份/provenance，原字节永失，L-064 同族）。
 * 与 gateway-config-control.ts（config.set 写面）同构：gateway 只持结构 dep，
 * 写逻辑（校验/解析/锁+备份/provenance）全在装配层。
 *
 * 安全闸（architect 正式会签 + steward 安全会审双 PASS）：
 * - **方法级权限**：mcp.set-server 声明 permission:'write' ⇒ vessel rpcMethodDecision
 *   判 ask（人类审批）；DEFAULT_NEVER_AUTO_APPROVE 'vessel.mcp.set-server' 保证不可
 *   auto-approve（任意 executable spawn 高危）。本模块只执行，不判定权限。
 * - **形状校验单源**：validateMcpServer（packages/config）——name 正则 / args string[]
 *   拒嵌套对象 / env stringMap / enabled bool。零第二套。
 * - **command 绝对路径解析**（steward 会审建议，防 PATH 劫持/相对路径歧义）：
 *   resolveCommandAbsolutePath 把 command 解析为绝对路径再写盘（与 B 预检 PATH 搜索
 *   同口径；resolve≠validate，非第二套校验）。
 * - **B 预检单源**：validateConfig（@vessel-agent/mcp-client，q-mcp-hot-apply-stale-config B）
 *   存在性预检 + Windows .cmd/.bat shim 识别 fail-loud。解析后的绝对路径喂它校验。
 * - **env 占位符拒**：复用 mask-guard 检测单源（maskPlaceholders 派生自 redact-secrets
 *   rules.ts replacement + secretMarker <set>/<unset>）。mcpServers.env 全值视为 secret
 *   （secrets.ts isMcpSecretValue 单源），故查全键——占位符落盘腐蚀凭据，fail-closed 拒。
 *   RPC 收结构化数据，mask-guard ToolCall 面不直接适用，此处复用其检测逻辑。
 * - **写路单源**：withConfigLock + readUserConfigRoot + writeUserConfigRoot（packages/config），
 *   承 S1 写前快照（q-config-backup-protection，writeUserConfigRoot 内建）+ 注释保留 + 0600。
 * - **provenance journal**（L-064）：caller（session/agent）+ ts + 校验结果留痕。
 *
 * @module vessel/gateway-mcp-control
 */

import { accessSync, constants, existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { validateConfig } from '@vessel-agent/mcp-client';
import {
  type ConfigValidationError,
  type ConfigValidationWarning,
  getUserConfigPath,
  MCP_SERVER_NAME_RE,
  type McpServerConfig,
  readUserConfigRoot,
  secretMarker,
  validateMcpServer,
  withConfigLock,
  writeUserConfigRoot,
} from '../../packages/config/src/index';
import type { Logger } from '../../packages/core/src/index';
import type { McpSetServerRequest, McpSetServerResult } from '../../packages/serve/src/index';
import { maskPlaceholders } from '../../plugins/security/redact-secrets/src/config-write-guard';
import { BUILTIN_RULES } from '../../plugins/security/redact-secrets/src/rules';

export interface GatewayMcpSetServerOptions {
  /** 用户配置路径；缺省 `~/.vessel/config.yaml`（含 VESSEL_USER_CONFIG 隔离覆盖）。 */
  configPath?: string;
  /** provenance journal 出口（L-064 写归属可追）。 */
  logger?: Logger;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * command 解析为绝对路径（steward 会审建议，防 PATH 劫持/相对路径歧义）：
 * - 绝对路径：原样（存在性/shim 由 B 预检校验）；
 * - 含分隔符的相对路径：按 process.cwd() resolve（与 spawn 同口径）；
 * - 裸名：PATH 搜索（win32 逐 PATHEXT；POSIX 查可执行位），与 B 预检 validateCommand
 *   同口径。解析不到 → fail-loud（spawn shell:false 同样 ENOENT）。
 * 解析后的绝对路径喂 validateConfig 做存在性/shim 校验（resolve≠validate，非第二套）。
 */
function resolveCommandAbsolutePath(command: string): string {
  if (isAbsolute(command)) return command;
  const hasSeparator = command.includes('/') || command.includes('\\');
  if (hasSeparator) return resolve(command);

  const win32 = process.platform === 'win32';
  const dirs = (process.env.PATH ?? '').split(win32 ? ';' : ':').filter((dir) => dir !== '');
  if (win32) {
    const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .filter((ext) => ext !== '')
      .map((ext) => ext.toLowerCase());
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = join(dir, command + ext);
        if (existsSync(candidate)) return candidate;
      }
      const bare = join(dir, command);
      if (existsSync(bare)) return bare;
    }
  } else {
    for (const dir of dirs) {
      const candidate = join(dir, command);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // benign: 不存在或不可执行 → 继续下一个 PATH 目录（与 spawn PATH 搜索同口径）。
      }
    }
  }
  throw codedError('invalid_params', `command not found on PATH: "${command}"`);
}

/** redactConfig 标记单源（secrets.ts secretMarker），不复制字面量。 */
const SET_MARKER = secretMarker('x');
const UNSET_MARKER = secretMarker(undefined);

/**
 * env 占位符检测（复用 mask-guard 检测单源）：mcpServers.env 全值视为 secret
 * （secrets.ts isMcpSecretValue），故查全键。值命中 secretMarker（<set>/<unset>）
 * 或 maskPlaceholders（rules.ts replacement 派生 ***REDACTED*** 族）即拒——
 * 占位符落盘腐蚀凭据（fail-closed，与 config-write-guard ToolCall 面同精神）。
 * 只返回键名+占位符（非真值，可安全进拒绝文案）。
 */
function findEnvPlaceholder(
  env: Record<string, string> | undefined,
  placeholders: string[],
): { key: string; placeholder: string } | undefined {
  if (env === undefined) return undefined;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (value === SET_MARKER || value === UNSET_MARKER) return { key, placeholder: value };
    for (const placeholder of placeholders) {
      if (value.includes(placeholder)) return { key, placeholder };
    }
  }
  return undefined;
}

/** 构造 `McpGatewayOptions.setServer`。 */
export function createGatewayMcpSetServer(
  options: GatewayMcpSetServerOptions = {},
): (request: McpSetServerRequest) => Promise<McpSetServerResult> {
  const configPath = options.configPath ?? getUserConfigPath();
  const placeholders = maskPlaceholders(BUILTIN_RULES);

  return async (request: McpSetServerRequest): Promise<McpSetServerResult> => {
    const ts = new Date().toISOString();
    const caller = {
      session_id: request.session_id,
      agent_id: request.agent_id,
    };
    const reject = (reason: string): never => {
      options.logger?.warn('mcp.set-server.rejected', {
        name: request.name,
        ts,
        validation: 'fail',
        reason,
        ...caller,
      });
      throw codedError('invalid_params', reason);
    };

    // 1. name 形状（MCP_SERVER_NAME_RE 单源）。
    if (!MCP_SERVER_NAME_RE.test(request.name)) {
      reject(`MCP server name "${request.name}" must be 1-64 chars of [A-Za-z0-9_-]`);
    }

    // 2. command 绝对路径解析（防 PATH 劫持/相对路径歧义）。
    const command = resolveCommandAbsolutePath(request.command);

    // 3. 构造 stdio server 值（mcpServers map 值不含 name——name 是键）。
    const server: McpServerConfig = {
      transport: 'stdio',
      command,
      ...(request.args !== undefined ? { args: request.args } : {}),
      ...(request.env !== undefined ? { env: request.env } : {}),
      ...(request.enabled !== undefined ? { enabled: request.enabled } : {}),
    };

    // 4. 形状校验单源（validateMcpServer：args string[] 拒嵌套 / env stringMap / enabled bool）。
    const errors: ConfigValidationError[] = [];
    const warnings: ConfigValidationWarning[] = [];
    validateMcpServer(request.name, server, errors, warnings);
    if (errors.length > 0) {
      reject(errors[0]?.message ?? 'invalid mcp server config');
    }

    // 5. B 预检单源（validateConfig：存在性 + Windows shim 识别 fail-loud）。
    const precheck = validateConfig({ name: request.name, ...server });
    if (precheck !== undefined) {
      reject(precheck);
    }

    // 6. env 占位符拒（mask-guard 检测单源；全键，mcp env 全值 secret）。
    const envHit = findEnvPlaceholder(request.env, placeholders);
    if (envHit !== undefined) {
      reject(
        `env field "${envHit.key}" carries the irreversible redaction placeholder ` +
          `"${envHit.placeholder}" — writing it corrupts the on-disk credential. ` +
          'Restore the real value from a trusted source, or omit the field to keep the on-disk value.',
      );
    }

    // 7. 写路单源（锁 + S1 写前快照 + 注释保留 + 0600；只改目标 server，其它键保留）。
    await withConfigLock(configPath, async () => {
      const root = await readUserConfigRoot(configPath);
      const existing = root.mcpServers;
      if (existing !== undefined && existing !== null && !isRecord(existing)) {
        throw codedError('invalid_config', 'mcpServers must be a YAML object');
      }
      root.mcpServers = { ...(existing ?? {}), [request.name]: server };
      // ③-e RPC caller 归属（authoritative，L-064②）：caller 已在请求面
      // （serve handler principal 注入 + vessel-meta session 补注），直接透传。
      await writeUserConfigRoot(configPath, root, {
        attribution: {
          kind: 'rpc',
          confidence: 'authoritative',
          ...(request.agent_id !== undefined ? { agent: request.agent_id } : {}),
          ...(request.session_id !== undefined ? { session: request.session_id } : {}),
        },
      });
    });

    // 8. provenance journal（L-064：caller + ts + 校验结果留痕）。
    options.logger?.info('mcp.set-server.applied', {
      name: request.name,
      command,
      ts,
      validation: 'pass',
      ...caller,
    });
    return { ok: true, name: request.name, command };
  };
}
