/**
 * 假生产守卫（fleet-userconfig-guard · main 修订目标 v2）：**运行目标指向生产 ⇒ fail-loud**。
 *
 * ## 事故面（两次）
 * 1. ops near-miss：drill hub 漏 `--user-config` ⇒ 端口仍从生产缺省配置来（hub 8643 /
 *    gateway 8642）＋ data dir 却是隔离目录 ⇒ 生产不在跑时起出「生产端口上的假生产」
 *    （生产在跑则是 EADDRINUSE）。
 * 2. canary 急件（v1 目标被击穿）：v1 用**来源判据**（「缺 --user-config 才拒」）⇒ 继承的
 *    ambient env（`VESSEL_USER_CONFIG` / `VESSEL_DATA_DIR`）让豁免条件成立 ⇒ **FALSE GREEN**
 *    ⇒ 实际绑了生产端口、canary-data 被触。
 *
 * ## 修订目标（来源无关·目标判定·main 裁）
 * 判定**最终运行目标**：该进程会 bind 的监听端口 ＋ 它会写的 data root；目标指向生产
 * ⇒ 一律拒，「无论 flag / env / 默认」：
 *
 * ```
 * 拒 ⇔ 目标端口落在生产端口段（8640–8649） 且 目标 data root 不属生产
 * ```
 *
 * - **data root 属生产**（生产配置根树 `~/.vessel` 内，或生产 `user config` 声明的 data_dir）
 *   ⇒ 这是生产本体 ⇒ 放行（合法生产启动零影响，含生产内部 spawn 链）。
 * - **data root 隔离 ＋ 端口在生产段** ⇒ 假生产 ⇒ 拒（exit 2·绑端口前）。
 * - **data root 隔离 ＋ 端口明确非生产** ⇒ 正确隔离的实例 ⇒ 放行（「目标明确非生产」豁免）。
 *
 * ## E2 取消（v1 的显式配置源豁免整体删除）
 * 「有 `--user-config` / `VESSEL_USER_CONFIG` / `node --config` ⇒ 豁免」与「端口是不是生产端口」
 * 无关——canary 洞正是这条。同理 v1 的「裸 env `VESSEL_DATA_DIR` 不算显式」也取消：来源无关
 * ⇒ ambient env 挪动 data root 同样计入目标。
 *
 * ## 生产内部 spawn 链（必须不破坏）
 * platform gateway 起的 hub 子进程（`hub start --data-dir <gatewayData>/hub`）与 node 子进程
 * （env `VESSEL_DATA_DIR=<node dataDir>`）都落在生产 data root 内 ⇒ 放行；drill 起的子进程
 * data root 在 drill 下、端口来自 drill 配置 ⇒ 放行。
 *
 * @module vessel/cli-data-dir-config-guard
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { getUserConfigDir, loadConfig, type VesselConfig } from '../../packages/config/src/index';
import { expandHome, resolveDataDir } from '../data/data-paths';
import { isWithinDir } from '../runtime/tool-output-env';

/**
 * **生产端口段**（含端点）：本舰队生产端口平台 gateway `8642`、hub `8643`、独立 node `8644`
 * （legacy `--serve` / legacy node `8642`）、gateway 模式派生 node 端口 —— 全在 `864x`。
 * main 裁定「864x 段 / 生产 data dir」⇒ 段判据即生产判据。
 */
export const PRODUCTION_PORT_SEGMENT: { readonly min: number; readonly max: number } = {
  min: 8640,
  max: 8649,
};

/** 各命令族的端口缺省值（仅用于「配置未声明」时的目标解析；判据看段不看具体值）。 */
const DEFAULT_GATEWAY_PORT = 8642;
const DEFAULT_HUB_PORT = 8643;
const DEFAULT_NODE_PORT_SPLIT = 8644;

/**
 * 会**绑定监听端口**的命令路径（`path.join(' ')`）。只放「本进程或其派生子进程会 bind」的：
 * - `gateway/server start|restart`：平台 gateway 前台／`--daemon` 父进程；
 * - `node start|restart`：node API 监听（`restart` 复用同一个 node daemon start 接缝）；
 * - `hub start|restart`：hub 监听；
 * - fleet 级 `start|restart`：自己不 bind，但 spawn 平台 gateway／node／hub 子进程 ⇒ 早拒
 *   好过「拉起来一半再失败」。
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

/** 放行原因（可观测性 / 测试断言用，非用户文案）。 */
export type TargetGuardSkipReason =
  /** 非 port-binding 命令（一次性读命令 / demo / REPL 等）。 */
  | 'not-port-binding'
  /** 目标 data root 属生产（生产本体或生产内部 spawn 链）⇒ 不是假生产。 */
  | 'data-root-production-owned'
  /** 目标端口明确在生产端口段之外 ⇒ 目标明确非生产。 */
  | 'port-outside-production-segment'
  /** 端口无法解析（配置不可读）⇒ 不判；真正的配置错误由各自命令路径报告。 */
  | 'port-unresolved';

export type ProductionTargetGuardVerdict =
  | { readonly refuse: false; readonly reason: TargetGuardSkipReason }
  | {
      readonly refuse: true;
      /** 拒启动不带放行原因（类型层面显式留空，便于消费方统一读 `.reason`）。 */
      readonly reason?: undefined;
      /** 命令形态（`hub start` / `--serve`）。 */
      readonly command: string;
      /** 解析后的目标监听端口。 */
      readonly port: number;
      /** 解析后的目标 data root（绝对路径）。 */
      readonly dataRoot: string;
      /** 生产归属根（命中任一即视为生产本体）。 */
      readonly productionRoots: readonly string[];
      /** 用户可见 fail-loud 文案（含补救）。 */
      readonly message: string;
    };

/** 一次调用的**最终运行目标**（来源无关：flag / env / config / 默认 已合并完毕）。 */
export interface ResolvedRuntimeTarget {
  /** 该命令会写的数据根（绝对路径）。 */
  readonly dataRoot: string;
  /** 该命令会 bind 的监听端口；无法解析时 null。 */
  readonly port: number | null;
}

/** 生产归属（data root 判据）。 */
export interface ProductionOwnership {
  /** 命中任一即视为生产本体（生产配置根树 ＋ 生产配置声明的 data_dir）。 */
  readonly roots: readonly string[];
  readonly portSegment: { readonly min: number; readonly max: number };
}

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * 该调用是否**会绑定端口**（含派生绑端口子进程的 fleet 级 start/restart）。
 * entry 模式只有 legacy `--serve` 是绑端口入口。
 */
export function isPortBindingInvocation(
  commandPath: readonly string[],
  servePort: number | null,
): boolean {
  if (commandPath.length === 0) return servePort !== null;
  return PORT_BINDING_SET.has(commandPath.join(' '));
}

/** 端口是否落在生产端口段（`port === null` ⇒ false）。 */
export function isProductionPort(
  port: number | null,
  segment: { readonly min: number; readonly max: number } = PRODUCTION_PORT_SEGMENT,
): boolean {
  if (port === null || !Number.isFinite(port)) return false;
  return port >= segment.min && port <= segment.max;
}

/**
 * 解析该命令**实际会 bind 的监听端口**（与各命令自己的解析同口径，仅用于段判定）：
 * - `--port` 显式（gateway/server start、hub start）优先；
 * - hub 族：`config.hub.listen.port ?? 8643`；
 * - node 族：`config.node.port ?? 8644`（legacy 为 8642，同段 ⇒ 判据等价）；
 * - gateway/server 族：legacy（`VESSEL_LEGACY_SERVE=1`）走 `config.node.port ?? 8642`，
 *   否则 `config.gateway.port ?? 8642`；
 * - fleet 级 `start|restart`：起平台 gateway ⇒ `config.gateway.port ?? 8642`；
 * - legacy `--serve`：`--serve <port>` 值 ?? `config.node.port ?? 8642`。
 */
export function resolveTargetPort(input: {
  readonly commandPath: readonly string[];
  readonly servePort: number | null;
  readonly flagPort?: number | undefined;
  readonly config: VesselConfig;
  readonly env?: Record<string, string | undefined>;
}): number | null {
  if (input.flagPort !== undefined && Number.isFinite(input.flagPort)) return input.flagPort;
  const legacyServe = (input.env ?? process.env).VESSEL_LEGACY_SERVE === '1';
  const head = input.commandPath[0];
  if (head === 'hub') return input.config.hub?.listen?.port ?? DEFAULT_HUB_PORT;
  if (head === 'node') {
    return (
      input.config.node?.port ?? (legacyServe ? DEFAULT_GATEWAY_PORT : DEFAULT_NODE_PORT_SPLIT)
    );
  }
  if (head === 'gateway' || head === 'server') {
    return legacyServe
      ? (input.config.node?.port ?? DEFAULT_GATEWAY_PORT)
      : (input.config.gateway?.port ?? DEFAULT_GATEWAY_PORT);
  }
  if (head === 'start' || head === 'restart') {
    return input.config.gateway?.port ?? DEFAULT_GATEWAY_PORT;
  }
  if (input.commandPath.length === 0) {
    return input.servePort ?? input.config.node?.port ?? DEFAULT_GATEWAY_PORT;
  }
  return null;
}

/**
 * 解析该命令**实际会写的 data root**（来源无关）：
 * 命令级 `--data-dir`（hub 族是 local flag）> 全局 `--data-dir` >
 * `resolveDataDir(config, env)`（`config.data_dir` ?? env `VESSEL_DATA_DIR` ?? `~/.vessel/data`）。
 */
export function resolveTargetDataRoot(input: {
  readonly commandDataDir?: string | undefined;
  readonly dataDirArg?: string | null;
  readonly config: VesselConfig;
  readonly env?: Record<string, string | undefined>;
}): string {
  const explicit = nonEmpty(input.commandDataDir) ?? nonEmpty(input.dataDirArg);
  if (explicit !== undefined) return path.resolve(expandHome(explicit));
  return path.resolve(resolveDataDir(input.config, input.env ?? process.env));
}

function refusalMessage(options: {
  command: string;
  port: number;
  dataRoot: string;
  productionRoots: readonly string[];
  portSegment: { readonly min: number; readonly max: number };
}): string {
  return [
    `refusing to start \`vessel ${options.command}\`: the resolved runtime target points at the production fleet`,
    '',
    `  listen port     ${options.port}   (production port segment ${options.portSegment.min}-${options.portSegment.max})`,
    `  data root       ${options.dataRoot}   (not production-owned)`,
    `  production root ${options.productionRoots.join(' , ')}`,
    '',
    'This process would bind a production port while writing to a non-production data root — a fake',
    'production: if the real production is down it wins the port and serves production-port traffic',
    'from the wrong data root (if production is up it is an EADDRINUSE near-miss).',
    'The check is target-based and source-independent: flags, inherited env, config files and',
    'defaults are resolved first, so no combination of them can silently land here.',
    '',
    'Fix: give the isolated run a target that is clearly non-production:',
    `  --port <n>          a listen port outside ${options.portSegment.min}-${options.portSegment.max} (e.g. 18643)`,
    '  --user-config <p>   a config that declares its own listen ports (outside the production',
    '                      segment) and its own data_dir',
    '  --data-dir <p>      keep the isolated data root as is (outside the production data root)',
    'Production itself is unaffected: a run whose data root is production-owned (default config +',
    'default data dir) is always allowed, whatever port it uses.',
  ].join('\n');
}

/**
 * 判定一次调用是否命中「假生产」（**纯函数·零 IO**）：拒 ⇔ 端口在生产段 且 data root 不属生产。
 */
export function evaluateProductionTargetGuard(input: {
  readonly commandPath: readonly string[];
  readonly servePort: number | null;
  readonly target: ResolvedRuntimeTarget;
  readonly production: ProductionOwnership;
}): ProductionTargetGuardVerdict {
  if (!isPortBindingInvocation(input.commandPath, input.servePort)) {
    return { refuse: false, reason: 'not-port-binding' };
  }
  const dataRoot = path.resolve(expandHome(input.target.dataRoot));
  const ownsProductionData = input.production.roots.some((root) =>
    isWithinDir(path.resolve(expandHome(root)), dataRoot),
  );
  if (ownsProductionData) return { refuse: false, reason: 'data-root-production-owned' };
  if (input.target.port === null) return { refuse: false, reason: 'port-unresolved' };
  if (!isProductionPort(input.target.port, input.production.portSegment)) {
    return { refuse: false, reason: 'port-outside-production-segment' };
  }
  const command = input.commandPath.length === 0 ? '--serve' : input.commandPath.join(' ');
  return {
    refuse: true,
    command,
    port: input.target.port,
    dataRoot,
    productionRoots: input.production.roots,
    message: refusalMessage({
      command,
      port: input.target.port,
      dataRoot,
      productionRoots: input.production.roots,
      portSegment: input.production.portSegment,
    }),
  };
}

/**
 * 解析**生产归属**（data root 判据）。
 *
 * 1. 生产配置根树 `getUserConfigDir()`（`~/.vessel`·与 `data-paths.ts resolveIsolatedConfigRoot`
 *    的「树外即隔离」同源）——生产缺省 data dir `~/.vessel/data` 在其内。
 * 2. 生产 **user config**（`<configRoot>/config.yaml`·**不看 `VESSEL_USER_CONFIG`**·只取
 *    `layers.user`）声明的 `data_dir` —— 覆盖「生产 data 根在 `~/.vessel` 之外」的自建布局。
 *
 * 只读、best-effort：文件不存在或不可解析 ⇒ 只用 ①（不新增失败面、不读就拒）。
 */
export async function resolveProductionOwnership(options?: {
  readonly configRoot?: string | undefined;
  readonly env?: Record<string, string | undefined>;
}): Promise<ProductionOwnership> {
  const configRoot = path.resolve(expandHome(nonEmpty(options?.configRoot) ?? getUserConfigDir()));
  const roots = new Set<string>([configRoot]);
  const productionUserConfigPath = path.join(configRoot, 'config.yaml');
  if (existsSync(productionUserConfigPath)) {
    try {
      const { layers } = await loadConfig({
        userConfigPath: productionUserConfigPath,
        captureLayers: true,
        ...(options?.env !== undefined ? { env: options.env } : {}),
      });
      const declared = nonEmpty(layers?.user?.dataDir);
      if (declared !== undefined) roots.add(path.resolve(expandHome(declared)));
    } catch {
      // 生产配置不可解析：只用配置根树判据（不因此拒启动；配置错误由命令路径报告）。
    }
  }
  return { roots: [...roots], portSegment: PRODUCTION_PORT_SEGMENT };
}
