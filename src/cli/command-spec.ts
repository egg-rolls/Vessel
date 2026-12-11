/**
 * CLI 命令单一真相源（cli-single-source P1 · S1）。
 *
 * 一条 CommandSpec 声明「命令是什么」：路径 / 摘要 / flag / 位置参数 / 约束 /
 * 路由面 / 懒实现引用。六消费面（执行分派 / argv 解析 / 命令页 help / 全局总览 /
 * shell 补全 / i18n 键声明）全部由 `project.ts` 纯函数投射，任何消费面不再手写
 * 命令 / flag 清单（设计 §2.1 / §3）。
 *
 * **纯数据硬约束**（S4 §2.3 help 早退零 IO）：本模块静态 import 闭包只含
 * 纯数据 + 轻校验器 + i18n 类型，**无 commands/* 实现**——实现经 `load()` 动态
 * thunk 懒加载，分派投射模块的 dynamic import 边界保持（cli.ts 先例）。
 *
 * 类型互锁（设计 D3 / §8.4 main 裁定：优先映射类型全推断）：
 * - `ParsedFlags<S>` 由 spec.flags 字面量联合映射——run 读未声明 flag = 编译红；
 * - summary 键由 path 约定派生（help.cmd.<camelPath>，§8.8 main 裁定），
 *   派生键不在 catalog 时强制显式声明。
 *
 * @module vessel/cli-command-spec
 */

import type { MessageKey } from '../i18n';
import { AGENT_SCHEMA } from './command-spec/agent';
import { AUTH_SCHEMA } from './command-spec/auth';
import { BIND_SCHEMA } from './command-spec/bind';
import { CONFIG_SCHEMA } from './command-spec/config';
import { CREDENTIAL_SCHEMA } from './command-spec/credential';
import { FEDERATION_SCHEMA } from './command-spec/federation';
import type { FLAG_DEFS, FlagSpec, FlagValueKind } from './command-spec/flags';
import { GATEWAY_SCHEMA } from './command-spec/gateway';
import { HUB_SCHEMA } from './command-spec/hub';
import { KANBAN_SCHEMA } from './command-spec/kanban';
import {
  MISC_HEAD_SCHEMA,
  MISC_LIFECYCLE_SCHEMA,
  MISC_LOGS_RPC_SCHEMA,
  MISC_MIGRATE_EVAL_SCHEMA,
  MISC_TAIL_SCHEMA,
} from './command-spec/misc';
import { MODEL_SCHEMA } from './command-spec/model';
import { NODE_SCHEMA } from './command-spec/node';
import { PERF_SCHEMA } from './command-spec/perf';
import { PLUGIN_SCHEMA } from './command-spec/plugin';
import { SERVER_SCHEMA } from './command-spec/server';
import { TEAM_SCHEMA } from './command-spec/team';
import { TOKEN_SCHEMA } from './command-spec/token';

export type { DefaultSummaryKey, SummaryField } from './command-spec/define';
export { defaultSummaryKey, defineCommand } from './command-spec/define';
export type { FlagSpec, FlagValueKind } from './command-spec/flags';
export { FLAG_DEFS, flagDef } from './command-spec/flags';

/** flag 字面量联合（取代现 CliFlag 白名单）。 */
export type FlagLiteral = keyof typeof FLAG_DEFS;

// ── 全局 / 入口层字段（现 CliArgs 全局字段原样保留；逐命令字段删除） ──

/**
 * 全局与入口模式字段（parse-engine 全局层产物）。
 * 语义与现 CliArgs 同名字段逐一对应（语义零变化硬验收）；
 * 入口模式（REPL / -c / -r / -p / --run / --serve）不是 schema 命令，
 * 由 cli.ts 入口处理（设计 §3.1 / §3.4）。
 */
export interface Globals {
  demo: boolean;
  /** null = 非 headless；'' = 从 stdin 读；非空 = 文本 prompt 或 @file */
  runArg: string | null;
  pipeMode: boolean;
  sessionArg: string | null;
  continueArg: boolean;
  /** null = 未使用；'' = 列出会话；非空 = 恢复该会话 */
  resumeArg: string | null;
  /** null = 不启动 gateway；0 = 由系统分配端口 */
  servePort: number | null;
  servePortExplicit: boolean;
  serveHost: string | null;
  allowRemote: boolean;
  tlsCert: string | null;
  tlsKey: string | null;
  /** null = 未使用；'' = 列出可恢复 run；非空 = 恢复该 run */
  resumeRunArg: string | null;
  help: boolean;
  version: boolean;
  tools: boolean;
  feishu: boolean;
  connectArg: string | null;
  connectTokenArg: string | null;
  caArg: string | null;
  nodeTargetArg: string | null;
  allowedOrigins: string[];
  dataDirArg: string | null;
  userConfigArg: string | null;
}

/** 一次性命令执行上下文（现 CliCommandContext 形状不变）。 */
export interface CommandContext {
  /** `VESSEL_MOCK=1|true` */
  useMock: boolean;
  /** 已解析配置（入口可注入；hub 等命令缺省自行 loadConfig）。 */
  config?: import('../../packages/config/src/index').VesselConfig;
}

// ── ParsedFlags 映射推断（§8.4 强守卫形态） ──

/** 单个 flag 的解析产物类型（由 value.kind + repeatable 映射）。 */
export type FlagBaseValue<F extends FlagSpec> = F['value'] extends { kind: 'boolean' }
  ? boolean
  : F['value'] extends { kind: 'number' }
    ? number | undefined
    : F['value'] extends { kind: 'enum'; candidates: readonly (infer C)[] }
      ? C | undefined
      : string | undefined;

export type FlagParsedValue<F extends FlagSpec> = F extends { repeatable: true }
  ? Exclude<FlagBaseValue<F>, undefined>[] | undefined
  : FlagBaseValue<F>;

/** spec.flags 字面量联合 → 解析产物映射（run 读未声明 flag = 编译红）。 */
export type ParsedFlags<S extends { readonly flags?: readonly FlagLiteral[] }> = {
  [K in NonNullable<S['flags']>[number]]: FlagParsedValue<(typeof FLAG_DEFS)[K]>;
};

/** 引擎产物：flag 映射 + 位置参数 + 全局层。 */
export interface ParsedCommand<S extends { readonly flags?: readonly FlagLiteral[] }> {
  readonly flags: ParsedFlags<S>;
  readonly positionals: readonly string[];
  readonly globals: Globals;
}

/** 宽形状引擎产物（分派/域映射边界；逐命令字面量互锁在 defineCommand 内）。 */
export interface ParsedCommandBase {
  readonly path: readonly string[];
  readonly flags: Readonly<Record<string, unknown>>;
  readonly positionals: readonly string[];
  readonly globals: Globals;
  readonly help: boolean;
}

// ── CommandSpec ──

/** 命令声明数据面（设计 §2.2 sketch；实施微调见 PLAN §3.4 / S1 决策报告）。 */
export interface CommandSpecBase {
  /** N 级路径：['gateway','nodes','add']，无两级上限（const 泛型推断字面量元组） */
  readonly path: readonly string[];
  /** 位置参数形态：'<name>' / '[<hub-url>]' / '<member> <content...>' */
  readonly positional?: string;
  /** help 展示占位覆盖（completion 先例：引擎可选 '[<shell>]'，展示 '<bash|zsh|...>'） */
  readonly helpArgs?: string;
  /** 位置参数静态候选（completion <shell> 先例；投射为补全候选词） */
  readonly positionalCandidates?: readonly string[];
  /** 本命令 flag 字面量（引用 FLAG_DEFS；不含 -h/--help，渲染统一追加） */
  readonly flags?: readonly FlagLiteral[];
  /** 本命令必填 flag（现 CliHelpCommand.required；usage 行不加方括号 + 引擎校验） */
  readonly required?: readonly FlagLiteral[];
  /** 必填缺失错误文案（migrate 先例；缺省 Missing required flag: X） */
  readonly requiredError?: (flag: string) => string;
  /** 未知 flag 错误文案（attention 形态限制先例；缺省 Unknown argument: X） */
  readonly unknownFlagError?: (token: string) => string;
  /** 命令级覆盖（现 flagValue/flagHelp + 每命令解析差异：--limit/--ttl 错误文案先例） */
  readonly flagOverrides?: Readonly<
    Partial<
      Record<
        FlagLiteral,
        {
          readonly value?: FlagValueKind;
          readonly help?: MessageKey;
          readonly missingError?: string;
          readonly invalidError?: (raw: string) => string;
          /** 本命令内隐藏（接受但不上 help/补全；config path --force 先例） */
          readonly hidden?: boolean;
          /** 本命令内按局部 flag 处理（不写回 Globals；gateway nodes add --data-dir 先例） */
          readonly local?: boolean;
          /** 本命令补全静态候选覆盖 */
          readonly candidates?: readonly string[];
        }
      >
    >
  >;
  /** 互斥形态无法由 flag 列表表达时手写整行 usage（attention respond 先例） */
  readonly usage?: string;
  /** 互斥组（如 --allow|--deny|--answers） */
  readonly exclusive?: readonly (readonly FlagLiteral[])[];
  /** 互斥错误文案（现态 parser 口径 parity；缺省 `<a> and <b> cannot be combined`） */
  readonly exclusiveError?: string;
  /** 位置参数错误文案 parity：missing 整句；extra 自定义整句（缺省 Unknown argument: X） */
  readonly positionalErrors?: {
    readonly missing?: string;
    readonly extra?: (token: string, all: readonly string[]) => string;
  };
  /** 路由面：one-shot 进注册表 / foreground 进前台管线 / entry 在入口处理 */
  readonly surface: 'one-shot' | 'foreground' | 'entry';
  /** 命令页脚注投射（§8.5；缺省不声明 = 无脚注） */
  readonly exitCodes?: readonly { readonly code: number; readonly summary: MessageKey }[];
  /** 不进总览/补全（内部命令面） */
  readonly hidden?: boolean;
  /** 已删除命令 fail-closed（hub pair/token/data-token/node add 先例）：路径命中即报错 */
  readonly removed?: string;
  /**
   * q-lifecycle-restart（catalog C-b 设计 §3/§8）：生命周期语义声明（additive）。
   * 把 keepNodes/完成判据/skipped 回报/常驻豁免/目标 RPC 从 impl 硬编提升为 spec 声明
   * （行为等价搬移；CLI 表生成器只读 spec，K3 架构门消费）。未标注＝非生命周期命令。
   */
  readonly lifecycle?: {
    /** 作用域：顶层全舰队 / gateway 平台族 / node 组件 / hub 组件。 */
    readonly targetScope?: 'top-all' | 'gateway' | 'node' | 'hub';
    /** 停平台层时 node/hub 缺省保活与否（stop 缺省 true／顶层 restart false）。 */
    readonly keepNodesDefault?: boolean;
    /** 完成判据：pid+started_at=verified／health-only=untrusted（历史标注）／none=unknown。 */
    readonly completionCriteria?: 'pid+started_at' | 'health-only' | 'none';
    /** skipped/partial additive 显式回报能力（exit 0＋JSON＋原因）。 */
    readonly reportsSkipped?: boolean;
    /** 目标 RPC（幽灵检测交叉面；无实现 ⇒ ghost_target）。 */
    readonly targetRpc?: string;
    /** 是否豁免常驻主平台（顶层 false＝闸2 裁点①；server 族 true）。 */
    readonly exemptsResidentServer?: boolean;
    /** 弃用旗标（解析保留＋warning；gateway restart --stop-nodes 先例）。 */
    readonly deprecatedFlags?: readonly string[];
  };
}

/** 完整 CommandSpec（含懒实现引用；投射消费的基础形状）。 */
export interface CommandSpec extends CommandSpecBase {
  readonly summary: MessageKey;
  /** 纯分组（自身非命令）摘要（现 CLI_HELP_GROUPS）；兼作命令的分组用自身 summary */
  readonly groupSummary?: MessageKey;
  /** 跨字段约束（selector 互斥 / --self 规则）；返回错误文案或 null */
  readonly validate?: (
    parsed: ParsedCommand<CommandSpecBase>,
  ) => string | null | Promise<string | null>;
  /** 懒实现引用：动态 import + flags→域选项映射（机械转录自现 registry 包装器） */
  readonly load: () => Promise<{
    run: (parsed: ParsedCommandBase, ctx: CommandContext) => Promise<number | undefined>;
    /** foreground-capable spec 加法暴露域映射器（cli.ts 前台路由消费；run 复用同源） */
    domain?: (parsed: ParsedCommandBase) => unknown;
  }>;
}

/**
 * 纯分组（自身非命令）摘要（现 CLI_HELP_GROUPS 中无独立命令的分组，如
 * 'gateway nodes' / 'federation peer' / 'hub node'）。分组**存在性**由命令
 * path 前缀派生（buildHelpTree），此表只声明摘要文案——仍在 schema 模块单一源。
 * 兼作命令的分组（team budget / attention）用自身 summary，不在此表。
 * S2-S4 转录现态 CLI_HELP_GROUPS 时核对哪些是纯分组。
 */
export const PURE_GROUP_SUMMARIES: Readonly<Record<string, MessageKey>> = {
  agent: 'help.group.agent',
  auth: 'help.group.auth',
  'auth master-key': 'help.group.authMasterKey',
  config: 'help.group.config',
  dev: 'help.group.dev',
  federation: 'help.group.federation',
  'federation peer': 'help.group.federationPeer',
  fleet: 'help.group.fleet',
  gateway: 'help.group.gateway',
  'gateway nodes': 'help.group.gatewayNodes',
  hub: 'help.group.hub',
  'hub node': 'help.group.hubNode',
  logs: 'help.group.logs',
  model: 'help.group.model',
  node: 'help.group.node',
  permission: 'help.group.permission',
  plugin: 'help.group.plugin',
  rpc: 'help.group.rpc',
  server: 'help.group.server',
  kanban: 'help.group.kanban',
  session: 'help.group.session',
  team: 'help.group.team',
  trace: 'help.group.trace',
};

/** 纯分组未知子命令错误文案（现态 parser 口径 parity；缺省 Unknown argument: X）。 */
export const PURE_GROUP_ERRORS: Readonly<Record<string, (token: string) => string>> = {
  fleet: (token) => `Unknown fleet subcommand: ${token}`,
  session: (token) => `Unknown subcommand for session: ${token}`,
  permission: (token) => `Unknown subcommand for permission: ${token}`,
};

/**
 * 内置命令 schema（唯一声明处）。顺序 = 现 registry 命中即停顺序 + help 分组页
 * 排列同源（help-spec.ts:295 注释）。S1 为空壳；S2-S4 分批改录现态四份声明。
 * 插件命令不进内置 schema（另走 plugin-cli 预解析，CONTRACT-0.48 §4）。
 */
export const COMMAND_SCHEMA: readonly CommandSpec[] = [
  ...MISC_HEAD_SCHEMA,
  ...AUTH_SCHEMA,
  ...CREDENTIAL_SCHEMA,
  ...CONFIG_SCHEMA,
  ...BIND_SCHEMA,
  ...MISC_MIGRATE_EVAL_SCHEMA,
  ...TOKEN_SCHEMA,
  ...PLUGIN_SCHEMA,
  ...MISC_LOGS_RPC_SCHEMA,
  ...PERF_SCHEMA,
  ...KANBAN_SCHEMA,
  ...MODEL_SCHEMA,
  ...SERVER_SCHEMA,
  ...GATEWAY_SCHEMA,
  ...NODE_SCHEMA,
  ...HUB_SCHEMA,
  ...MISC_LIFECYCLE_SCHEMA,
  ...AGENT_SCHEMA,
  ...TEAM_SCHEMA,
  ...FEDERATION_SCHEMA,
  ...MISC_TAIL_SCHEMA,
];
