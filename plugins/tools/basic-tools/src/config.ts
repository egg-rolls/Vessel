/**
 * basic-tools 插件配置解析（W1-3 纯移动自 index.ts，零行为变更）。
 * 同时接受 camelCase / snake_case；未知键忽略。
 */

import type { EnvCadence, EnvChannel } from '@vessel-agent/core';
import { isRecord } from './shared.js';

/** 并发上限的硬顶：64 × 32 MiB = 2 GiB 内存上界仍是显式常数，不随配置无界放大。 */
export const MAX_ASYNC_JOBS_HARD_CAP = 64;

/** 批③：写类越根保护模式（缺省 `off`）。 */
export type WriteConfineMode = 'off' | 'ask' | 'deny';

/** 插件配置（同时接受 camelCase / snake_case；未知键忽略） */
export interface BasicToolsConfig {
  /** 配置后 read / bash cwd 必须落在任一 root 内；越界走 ask。空 = 不限制根 */
  allowedRoots?: string[];
  /** 追加到内置 denylist 的敏感路径（read/edit 路径边界 + bash 命令文本匹配） */
  denyPaths?: string[];
  /** 默认工作目录（支持 `~`；相对路径按进程 cwd 解析）。bash 未传 cwd、read/edit 相对路径使用 */
  cwd?: string;
  /**
   * 注入粒度（env_injection 框架轴 A）：scope → 检测节奏，由装配层按 `env_injection` 配置
   * 解析后注入（basic-tools 只产 lock / conflict）。缺省 = 内置字面量默认（lock/conflict=request）。
   */
  envGranularity?: Record<string, EnvCadence>;
  /**
   * 投递通道（env_injection 框架轴 C，P2）：scope → channel，由装配层按 `env_injection.channels`
   * 解析后注入（basic-tools 只产 lock / conflict）。缺省 = model+ui（零回归）。
   */
  envChannels?: Record<string, EnvChannel>;
  /**
   * 异步 bash 缺省超时（毫秒）；**0 = 不限时**（缺省）。per-call `timeout_ms` 始终优先。
   * 同步 bash 不受影响（仍 120s 缺省、必须正数）。用户裁定#8：长驻命令不应被缺省死线杀掉。
   */
  asyncTimeoutMs?: number;
  /**
   * 异步作业超时后是否杀进程树。缺省 **false** = 到点只「断连接」（立即收口通知、释放
   * 并发额度），进程继续跑、输出继续追加进日志；true = 0.55 旧行为（整树杀）。
   */
  killOnTimeout?: boolean;
  /** 同时在跑的后台作业上限（整数 1..64；缺省 16）。超限显式拒绝，不排队。 */
  maxAsyncJobs?: number;
  /**
   * 批③（main 裁 d）：写类（write / edit）越根保护模式，缺省 `off`。
   *
   * - `off`：不启用（零回归）；
   * - `ask`：目标落在**受保护根**（主 checkout＋其他成员 worktree＋fleets canary，见
   *   `protectedRootsFor`）内 ⇒ 走既有 permission 卡；
   * - `deny`：同上 ⇒ 直接拒绝。
   *
   * 仅当成员有**显式** `activeWorkspace` 时才启用（缺省＝共享主 checkout，不算受保护根）。
   * **非法值 fail-loud**（不回落 off）——本 parser 其它字段都是「非法值忽略回落缺省」，
   * 此字段刻意不同：静默回落 off 等于把用户显式配置的越根保护悄悄关掉。
   * bash 不受限（main 裁 c：bash 跑 POSIX 视图，路径口径不同）。
   */
  writeConfine?: WriteConfineMode;
}

/** 从记录读取字符串数组字段（camelCase 优先，兼容 snake_case） */
function readStringArray(
  record: Record<string, unknown>,
  camel: string,
  snake: string,
): string[] | undefined {
  const value = record[camel] ?? record[snake];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
}

/** 从记录读取非空字符串字段（camelCase 优先，空值回落 snake_case） */
function readStringField(
  record: Record<string, unknown>,
  camel: string,
  snake?: string,
): string | undefined {
  for (const value of snake === undefined ? [record[camel]] : [record[camel], record[snake]]) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

/**
 * 读取 envGranularity 字段（scope → cadence；认 'request' / 'run' / 'off'，P2）。
 * 非法值 / 未知键忽略 —— 缺省回落到 producer 的内置字面量节奏（零回归）。
 */
function readEnvGranularity(
  record: Record<string, unknown>,
): Record<string, EnvCadence> | undefined {
  const value = record.envGranularity ?? record.env_granularity;
  if (!isRecord(value)) return undefined;
  const granularity: Record<string, EnvCadence> = {};
  for (const [scope, cadence] of Object.entries(value)) {
    if (cadence === 'request' || cadence === 'run' || cadence === 'off') {
      granularity[scope] = cadence;
    }
  }
  return Object.keys(granularity).length > 0 ? granularity : undefined;
}

/** 读取 envChannels 字段（scope → channel；认 'model+ui' / 'ui-only'，P2 轴 C）。 */
function readEnvChannels(record: Record<string, unknown>): Record<string, EnvChannel> | undefined {
  const value = record.envChannels ?? record.env_channels;
  if (!isRecord(value)) return undefined;
  const channels: Record<string, EnvChannel> = {};
  for (const [scope, channel] of Object.entries(value)) {
    if (channel === 'model+ui' || channel === 'ui-only') channels[scope] = channel;
  }
  return Object.keys(channels).length > 0 ? channels : undefined;
}

/**
 * 读取 `write_confine`（批③）：**非法值 fail-loud**（不回落 `off`）——
 * 静默回落等于把用户显式配置的越根保护悄悄关掉（main 裁 d）。
 */
function readWriteConfine(record: Record<string, unknown>): WriteConfineMode | undefined {
  const value = record.writeConfine ?? record.write_confine;
  if (value === undefined) return undefined;
  if (value === 'off' || value === 'ask' || value === 'deny') return value;
  throw new Error(
    `basic-tools: write_confine 只能是 off | ask | deny（收到 ${JSON.stringify(value)}）；` +
      '非法值不回落 off（fail-loud）。',
  );
}

/** 把 YAML 里的插件配置解析成已知字段（未知键忽略） */
export function parseBasicToolsConfig(value: unknown): BasicToolsConfig {
  if (!isRecord(value)) return {};
  const allowedRoots = readStringArray(value, 'allowedRoots', 'allowed_roots');
  const denyPaths = readStringArray(value, 'denyPaths', 'deny_paths');
  const cwd = readStringField(value, 'cwd', 'working_dir');
  const envGranularity = readEnvGranularity(value);
  const envChannels = readEnvChannels(value);
  // 异步预算三键（用户裁定#8）：非法值忽略回落缺省（与 envGranularity 同口径，零回归）。
  const asyncTimeoutRaw = value.asyncTimeoutMs ?? value.async_timeout_ms;
  const asyncTimeoutMs =
    typeof asyncTimeoutRaw === 'number' && Number.isFinite(asyncTimeoutRaw) && asyncTimeoutRaw >= 0
      ? asyncTimeoutRaw
      : undefined;
  const killRaw = value.killOnTimeout ?? value.kill_on_timeout;
  const killOnTimeout = typeof killRaw === 'boolean' ? killRaw : undefined;
  const maxJobsRaw = value.maxAsyncJobs ?? value.max_async_jobs;
  const maxAsyncJobs =
    typeof maxJobsRaw === 'number' &&
    Number.isInteger(maxJobsRaw) &&
    maxJobsRaw >= 1 &&
    maxJobsRaw <= MAX_ASYNC_JOBS_HARD_CAP
      ? maxJobsRaw
      : undefined;
  // 批③：非法值 fail-loud（抛错向上传播；装配路径不吞 ⇒ 启动/热应用显式失败）。
  const writeConfine = readWriteConfine(value);
  return {
    ...(allowedRoots !== undefined ? { allowedRoots } : {}),
    ...(denyPaths !== undefined ? { denyPaths } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envGranularity !== undefined ? { envGranularity } : {}),
    ...(envChannels !== undefined ? { envChannels } : {}),
    ...(asyncTimeoutMs !== undefined ? { asyncTimeoutMs } : {}),
    ...(killOnTimeout !== undefined ? { killOnTimeout } : {}),
    ...(maxAsyncJobs !== undefined ? { maxAsyncJobs } : {}),
    ...(writeConfine !== undefined ? { writeConfine } : {}),
  };
}
