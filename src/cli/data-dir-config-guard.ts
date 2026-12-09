/**
 * 假生产守卫（fleet-userconfig-guard）：**隔离 data dir ＋ 隐式生产配置 ⇒ 绑端口前 fail-loud**。
 *
 * 事故面（ops near-miss，drill hub 漏 `--user-config`）：CLI 缺省配置 = 生产配置
 * （`~/.vessel/config.yaml`），端口从它来（hub 8643 / gateway 8642）。若同时给了
 * **隔离 data dir** 而没给**显式配置源**，进程就会「绑生产端口 ＋ 只写隔离 data」——
 * 一台「生产端口上的假生产」。生产不在跑时它会起得来（不是 EADDRINUSE 就不会自曝），
 * 于是它 accept 生产端口的请求、把数据写进隔离目录。人手纪律（一律带 `--user-config`）
 * 只能覆盖一个人，故这里改成结构性消歧：**不一致组合直接拒启动**。
 *
 * 判据（backend-steward 裁 = 生产根树判据）：
 * - **port-binding 命令** 才判（`gateway/server start|restart`、`node start`、
 *   `hub start|restart`、fleet 级 `start|restart`（spawn 绑端口子进程）、legacy `--serve`）；
 *   一次性读命令（list/status/get…）不绑端口 ⇒ 不判。
 * - **显式 data dir** 才判：`--data-dir`（全局或命令级 local flag，hub 族是 local）或
 *   **带 `DATA_DIR_CLI_MARKER_ENV` 标记的 `VESSEL_DATA_DIR`**（CLI 镜像 / supervisor /
 *   registry 注入，即「CLI 层权威」）。裸 env `VESSEL_DATA_DIR`（无标记，服务化部署自己
 *   设的）不算显式 ⇒ 不判（零回归）。
 * - **显式配置源**（`--user-config` / `VESSEL_USER_CONFIG` / `node start --config`）
 *   ⇒ 端口归属该隔离配置 ⇒ 放行。
 * - data dir **落在生产配置根 `getUserConfigDir()`（`~/.vessel`）树内** ⇒ 非隔离
 *   （与 `data-paths.ts resolveIsolatedConfigRoot` 的「树外即隔离」单源同口径）⇒ 放行。
 *   **这一条是生产内部 spawn 链的豁免**：platform gateway 起的 hub 子进程
 *   （`hub start --data-dir <dataDir>/hub`，node-supervisor.ts）与 node 子进程
 *   （env `VESSEL_DATA_DIR=<node dataDir>` ＋ 标记，node-supervisor.ts）都带显式 data dir，
 *   但它们全在生产根树内 ⇒ 不触发（否则生产 hub/node 起不来）。
 *
 * 残留 edge（有意为之）：自建 data 根在 `~/.vessel` 之外、又不给显式配置源 ⇒ 拒；
 * 补救＝该进程 env 设 `VESSEL_USER_CONFIG`（daemon / node / hub 子进程继承）——错误消息
 * 里明写这条路。即「data 根树外 ＋ 无 config」这个危险组合才被拒，不是对外来请求加限制。
 *
 * @module vessel/cli-data-dir-config-guard
 */

import * as path from 'node:path';
import { DATA_DIR_CLI_MARKER_ENV, getUserConfigDir } from '../../packages/config/src/index';
import { expandHome } from '../data/data-paths';
import { isWithinDir } from '../runtime/tool-output-env';

/**
 * 会**绑定监听端口**的命令路径（`path.join(' ')`）。
 *
 * 只放「本进程或其派生子进程会 bind」的命令：
 * - `gateway/server start|restart`：平台 gateway 前台（`--foreground`）／`--daemon` 父进程
 *   （父进程拒绝即拦住派生的子进程；子进程继承 env 标记，同一条守卫在它那里同样生效）。
 * - `node start|restart`：node API 监听（`8642` 缺省）；`restart` 复用同一个
 *   node daemon start 接缝（`startGatewayDaemon` ⇒ 派生 `node start` 子进程）。
 * - `hub start|restart`：hub 监听（`8643` 缺省）。
 * - fleet 级 `start|restart`：不自己 bind，但 spawn 平台 gateway／node／hub 子进程 ⇒ 早拒
 *   好过「拉起来一半再失败」（子进程守卫仍在，这是更早的一层）。
 *
 * 一次性读命令（`gateway status|list|ps`、`hub ps|directory`…）与 `demo` **不在**表内。
 */
export const PORT_BINDING_COMMANDS: readonly string[] = [
  'gateway start',
  'gateway restart',
  'server start',
  'server restart',
  'node start',
  'node restart',
  'hub start',
  'hub restart',
  'start',
  'restart',
];

const PORT_BINDING_SET: ReadonlySet<string> = new Set(PORT_BINDING_COMMANDS);

/** 放行原因（可观测性：日志 / 测试断言用，非用户可见文案）。 */
export type DataDirConfigGuardExemptReason =
  /** 非 port-binding 命令（一次性读命令 / demo / REPL 等）。 */
  | 'not-port-binding'
  /** 没有显式 data dir（生产缺省布局：生产配置 ＋ 生产 data dir ＋ 生产端口，合法）。 */
  | 'no-explicit-data-dir'
  /** 有显式配置源（`--user-config` / `VESSEL_USER_CONFIG` / `node start --config`）。 */
  | 'explicit-config-source'
  /** data dir 落在生产配置根树内（含生产内部 spawn 链的子目录）。 */
  | 'data-dir-inside-production-root';

export type DataDirConfigGuardVerdict =
  | { readonly refuse: false; readonly reason: DataDirConfigGuardExemptReason }
  | {
      readonly refuse: true;
      /** 拒启动不带放行原因（类型层面显式留空，便于消费方统一读 `.reason`）。 */
      readonly reason?: undefined;
      /** 命令形态（`hub start` / `--serve`）。 */
      readonly command: string;
      /** 解析后的隔离 data dir（绝对路径）。 */
      readonly dataDir: string;
      /** 解析后的生产配置根（绝对路径）。 */
      readonly productionRoot: string;
      /** 用户可见的 fail-loud 文案（含补救）。 */
      readonly message: string;
    };

export interface DataDirConfigGuardInput {
  /** 解析产物命令路径（entry 模式 `--serve` 为空数组）。 */
  readonly path: readonly string[];
  /** 全局层 `--data-dir`（`gateway/server/node/--serve` 面；hub 族是 local ⇒ 恒 null）。 */
  readonly dataDirArg: string | null;
  /** 命令级 local `--data-dir`（`hub start/restart`；其余命令 undefined）。 */
  readonly commandDataDir?: string | undefined;
  /** legacy `--serve` 的入口端口（非 null = 前台绑端口入口）。 */
  readonly servePort: number | null;
  /** 显式配置源（已 trim）：`--user-config` 或 `VESSEL_USER_CONFIG`；空串 = 未给。 */
  readonly explicitUserConfig: string;
  /** `node start --config <path>` 的解析结果；其它命令 undefined。 */
  readonly nodeConfigPath?: string | undefined;
  /** 生产配置根（缺省 `getUserConfigDir()`；测试注入替身）。 */
  readonly productionConfigRoot?: string | undefined;
  /** env（缺省 `process.env`；测试注入）。 */
  readonly env?: Record<string, string | undefined>;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * 该调用是否**会绑定端口**（含其派生子进程 bind 的 fleet 级 start/restart）。
 * entry 模式只有 legacy `--serve` 是绑端口入口。
 */
export function isPortBindingInvocation(
  commandPath: readonly string[],
  servePort: number | null,
): boolean {
  if (commandPath.length === 0) return servePort !== null;
  return PORT_BINDING_SET.has(commandPath.join(' '));
}

/** 带 CLI 标记的 `VESSEL_DATA_DIR`（CLI 层权威）；裸 env 不算显式。 */
function markedEnvDataDir(env: Record<string, string | undefined>): string | undefined {
  if (env[DATA_DIR_CLI_MARKER_ENV] !== '1') return undefined;
  return nonEmpty(env.VESSEL_DATA_DIR);
}

function describeCommand(input: DataDirConfigGuardInput): string {
  return input.path.length === 0 ? '--serve' : input.path.join(' ');
}

function refusalMessage(options: {
  command: string;
  dataDir: string;
  productionRoot: string;
}): string {
  return [
    `refusing to start \`vessel ${options.command}\`: isolated data dir + implicit production config`,
    '',
    `  --data-dir      ${options.dataDir}`,
    `  production cfg  ${options.productionRoot} (default user config; no explicit config source given)`,
    '',
    'The data dir is outside the production config root, so this process would read the default',
    'production config and bind the ports it declares (hub 8643 / gateway 8642 by default) while',
    'writing only to the isolated data dir above — a fake production listening on production ports.',
    'If the real production is running this is an EADDRINUSE near-miss; if it is not, the fake',
    'production wins the port and serves with the wrong data root.',
    '',
    'Fix: give the isolated run an explicit config source (with its own listen ports):',
    '  --user-config <path>        e.g. `vessel hub start --data-dir D --user-config C`',
    '  VESSEL_USER_CONFIG=<path>   env form; inherited by daemon / node / hub child processes',
    '  node start --config <path>  node subcommand only',
    'Or drop --data-dir to run the production layout (default config + default data dir).',
  ].join('\n');
}

/**
 * 判定一次调用是否触发假生产守卫。
 *
 * 纯函数（零 IO、零配置读）：所有输入来自 argv 解析产物 / env 快照，故可在绑端口与
 * bootstrap 之前调用，也可单测全覆盖。
 */
export function evaluateDataDirConfigGuard(
  input: DataDirConfigGuardInput,
): DataDirConfigGuardVerdict {
  if (!isPortBindingInvocation(input.path, input.servePort)) {
    return { refuse: false, reason: 'not-port-binding' };
  }
  const explicitDataDir =
    nonEmpty(input.commandDataDir) ??
    nonEmpty(input.dataDirArg) ??
    markedEnvDataDir(input.env ?? process.env);
  if (explicitDataDir === undefined) return { refuse: false, reason: 'no-explicit-data-dir' };

  if (nonEmpty(input.explicitUserConfig) !== undefined) {
    return { refuse: false, reason: 'explicit-config-source' };
  }
  if (nonEmpty(input.nodeConfigPath) !== undefined) {
    return { refuse: false, reason: 'explicit-config-source' };
  }

  const productionRoot = path.resolve(
    expandHome(nonEmpty(input.productionConfigRoot) ?? getUserConfigDir()),
  );
  const dataDir = path.resolve(expandHome(explicitDataDir));
  if (isWithinDir(productionRoot, dataDir)) {
    return { refuse: false, reason: 'data-dir-inside-production-root' };
  }

  const command = describeCommand(input);
  return {
    refuse: true,
    command,
    dataDir,
    productionRoot,
    message: refusalMessage({ command, dataDir, productionRoot }),
  };
}
