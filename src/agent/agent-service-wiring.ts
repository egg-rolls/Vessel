/**
 * 进程内 AgentService 装配（0.17 Phase A / 0.27 统一 agent-body）。
 *
 * 入口层在这里把 provider / 工具面 / 限额 / 事件流 / scheduler 交给成员执行内核：
 * - 交互入口传 `permissionMode: 'bridge'` 与父事件流，成员 ask 经父流弹到现有权限卡片；
 * - headless 传 `allow`；
 * - `main` 走普通 create（role `single`），由 `admit` 正常执行；不再有 owner 特例。
 *
 * @module vessel/agent-service-wiring
 */

import * as path from 'node:path';
import {
  type AddressStyle,
  AgentError,
  type AgentService,
  type AgentServiceOptions,
  type AgentTeamService,
  ConversationBudget,
  ConversationStore,
  createAgentService,
  createAgentTool,
  createMemberExecutionHost,
  createTeamService,
  DEFAULT_OWNER,
  type FederationSendPort,
  FileTeamStore,
  type MemberExecutionHostOptions,
  type MemberExecutionPermissionMode,
  type MemberPermissionState,
  type MemberStatus,
  type ModelRefErrorInfo,
  memberCwdFromTeam,
  type PeerStopSink,
  type TeamDeclaration,
  type TeamRecord,
  type TeamStore,
} from '@vessel-agent/agent';
import type { EnvInjectionConfig } from '@vessel-agent/config';
import type {
  ContextSummarizer,
  EventStream,
  ExecutionUnitOptions,
  LeaseServicePort,
  Logger,
  PluginHost,
  RunEvent,
  RunRecordStore,
  Runtime,
  RuntimePermissionConfig,
  Scheduler,
  SessionEventLogPort,
  TerminationPolicy,
  ToolDefinition,
  ToolResultWhitelistRule,
  UsageLimits,
} from '@vessel-agent/core';
import { createContextRatioSource, withLiveContextRatio } from '../session/context-ratio-source';
import { createTeamHumanDelivery } from './team-human-delivery';

/**
 * V8（L2-06 写放大治理）：roster 快照 schedule 合并窗。缺省 0 时每调即整份+备份
 * 落盘（MB/s 写放大）；1000ms 窗内 N 次 schedule 只落最后一次。崩溃窗 ≤1s 可接受：
 * registry（members.json）才是权威，快照仅加速恢复；graceful 退出经 flushSnapshot
 * 强制落盘零丢失（设计稿 backend-arch-v8-roster-snapshot-throttle.md，main 裁①1000②命名常量）。
 */
const ROSTER_SNAPSHOT_THROTTLE_MS = 1000;

export interface AgentServiceWiringOptions {
  /**
   * 本机 node id：唯一的 nodeId 来源是 bootstrap 的 `resolveNodeIdentity()`，
   * 装配层只做分发，不自己解析。
   *
   * 两个消费者共用这一个值：成员来源行（`<principal>@<node>:<team>`）与
   * federation 发送端口。必填 —— federation 关闭时来源行仍要 node 段。
   */
  nodeId: string;
  /**
   * 本机展示名（q-addr-display）：与 nodeId 同源（bootstrap `resolveNodeIdentity()`）。
   * 来源行 node 段 name 档的渲染来源；缺省时兜底短 id。
   */
  nodeName?: string;
  /**
   * 地址显示风格（q-addr-display；装配层传 `config.ui.addressStyle`）。
   * 透传成员来源行与 federation 抬头显示行；缺省 name 优先。
   */
  addressStyle?: AddressStyle;
  tenantId: string;
  /** 全局 dataDir；snapshot 落 `<dataDir>/agents/<tenant>.json` */
  dataDir: string;
  sessionId: string;
  pluginHost: PluginHost;
  /**
   * 0.27（spec §5.1）：每 tenant 唯一 scheduler，由装配层（tenant bundle）构造并注入。
   * `AgentService` 的所有执行都经它的 executor。
   */
  scheduler: Scheduler;
  /**
   * Stage 4：per-node Runtime（bootstrap 构造）。成员 ExecutionUnit 一律经
   * `getOrCreateExecutionUnit` 取得；host 不再自己构造 provider / EU。
   */
  runtime: Runtime;
  /**
   * 宿主缺省 model **ref**（第 6 修：条目键 / legacy 透传 ref，spawn 继承经
   * resolveModelRef 解析）；展示 wire 走 modelWire。
   */
  model: string;
  /** 宿主缺省的展示 wire 名（selfCard / delta 真值盒）；缺省回落 model 原值。 */
  modelWire?: string;
  /**
   * 第 6 修（CHAIN-11/SPAWN-05）：显式 model pin 校验口（透传 AgentService，
   * 与 gateway 参数闸同源）；缺省不校验（mock）。
   * q-error-e2（§3.6）：结构化透传（code/ref/message/candidates）。
   */
  modelRefError?: (ref: string) => ModelRefErrorInfo | undefined;
  /**
   * 显式 thinking 档位校验口（q-thinking-agent-level-b2，透传 AgentService；
   * 枚举单源在插件，装配层经 thinking-agent-bridge 注入）；缺省不校验（mock）。
   */
  thinkingLevelError?: (level: string) => string | undefined;
  limits?: UsageLimits;
  termination?: TerminationPolicy;
  contextMaxTokens?: number;
  /** 0.34 S2 / C5：成员上下文的压缩阈值；装配层传 `config.context.compactThreshold`。 */
  contextCompactThreshold?: number;
  /**
   * q-tool-result-whitelist：成员窗口的工具结果压缩白名单；装配层传
   * `config.context.toolResultWhitelist`（缺省不传 ⇒ core 内置默认）。
   */
  contextToolResultWhitelist?: readonly ToolResultWhitelistRule[];
  /** 注入粒度框架：装配层传 `config.envInjection`；self-card hook 取最细节奏。 */
  envInjection?: EnvInjectionConfig;
  /** P2 热加载：活配置 env_injection getter（self-card hook live resolver）；透传 AgentRuntime。 */
  getEnvInjection?: () => EnvInjectionConfig | undefined;
  /**
   * 0.56：附件入池（上传即落 blob）。装配层传 `createConfigAttachmentIngest`。
   * 缺省 = 不入池（图不内联，但不报错）。
   */
  attachIngest?: AgentServiceOptions['attachIngest'];
  permission?: RuntimePermissionConfig;
  /** deny 模式保留的只读工具（默认 ['read']） */
  readOnlyTools?: readonly string[];
  logger?: Logger;
  ownerId?: string;
  /**
   * 0.17 A3c：父入口（REPL owner）事件流。成员 bridge 的
   * `tool.permission.request` 与父级共用同一流，TUI / Web 的现有权限控制器
   * 与 `permission.respond` 无需第二套协议。
   */
  parentEvents?: EventStream;
  /**
   * 好友边投影（q-sub-unify-p1 M6，additive）：viewer 的好友成员 id 集。
   * 装配层注入（读订阅状态 friend 块）；缺省 ⇒ agent list 输出逐字不变。
   */
  friendsOf?: (viewerId: string) => Promise<ReadonlySet<string>>;
  /** 成员权限模式：交互 bridge、headless allow（缺省沿用 agent 包缺省 allow） */
  permissionMode?: MemberExecutionPermissionMode;
  /**
   * 0.31：是否存在能应答权限确认的人类通道。headless 传 false —— 模型 rotate
   * 不发请求、直接 `rotate_not_needed`，避免等不到应答而挂死。
   * 缺省 false（纯内存 / 工具清单场景不需要确认）。
   */
  humanApproval?: boolean;
  /** tenant SessionStore；成员 ExecutionUnit 用同一份存储按 session_id 续接历史 */
  session?: ExecutionUnitOptions['session'];
  /** tenant 的事件日志（写口）；与父入口同源（缺省不落 trace） */
  eventLog?: SessionEventLogPort;
  /**
   * ADR-098 C2：per-tenant 租约服务。透传给 AgentService（BindingLease）与成员
   * ExecutionUnit（SessionLease）；缺省时两级租约都是 no-op。
   */
  leaseService?: LeaseServicePort;
  /**
   * 0.34 Stage 3：seeded create（seed=compact）的压缩摘要器；与 tenant 上下文共用。
   * 缺省时 `compactMessagesForSeed` 使用占位摘要。
   */
  summarizer?: ContextSummarizer;
  /**
   * 0.34 S4 / R7：成员上下文按 session 取带熔断的摘要器（与 owner 共享计数）。
   * 缺省时成员回落到 `summarizer`。
   */
  summarizerForSession?: (sessionId: string) => ContextSummarizer;
  /**
   * Stage 4：成员 run durable 的 RunRecord 存储（内部装配选项，不是公开 RPC）。
   * 经 journal 工厂让成员 run 与 tenant run 走同一条写路径。
   */
  runStore?: RunRecordStore;
  /**
   * q-zombie-orphan-origin-prevention（R-12 修序②）：**源头**收口端口 —— agent close /
   * body dispose 把在飞 run 抛下时，把那条 RunRecord 收口成 `failed` ＋
   * `error_envelope{process_lost}`（不可 resume）。由装配层（`agent-assembly`）用
   * `createAbandonRunSettlement(...)` 注入实现，`AgentService` 只知道窄端口。
   *
   * 缺省 undefined ⇒ 不装（纯内存 / 无 durable runStore 的路径行为与旧版逐字一致）。
   */
  settleAbandonedRun?: AgentServiceOptions['settleAbandonedRun'];
  /** 上面那条端口之前的自然收口等待上限（毫秒；缺省见 `AgentService` 实现常量）。 */
  abandonSettleGraceMs?: AgentServiceOptions['abandonSettleGraceMs'];
  /** 0.19 S3：全局配置声明的 Team；只补写缺失的 team.json */
  teamDeclarations?: readonly TeamDeclaration[];
  /**
   * 0.19 S3：`new` 未显式传 workspace 时的默认 Team workspace。
   * 仅当声明与 `agent.cwd` 归一化后精确相等时提供。
   */
  defaultWorkspace?: string;
  /** 0.21：跨节点发送端口；只在 federation 启用时由 bootstrap 注入 */
  federation?: FederationSendPort;
  /**
   * 0.28（D5）：临时 agent 空闲回收 TTL（小时）；缺省 2，0 = 关闭。
   *
   * 定时器由装配层持（`AgentService` 自身无定时器，否则 CLI / smoke / probe 会挂住）。
   */
  temporaryTtlHours?: number;
  /**
   * 0.32：成员收件箱消息上限（条）；缺省 200（AgentInboxStore 默认）。
   * 只在 `dataDir` 存在时生效。
   */
  inboxMaxMessages?: number;
  /**
   * q-team-limit-config：Team present 成员上限；缺省 100（AgentService 兜底）。
   * 装配层传 `config.agent.teamMemberLimit`；构造期读取，改后需重启。
   */
  teamMemberLimit?: number;
  /**
   * CREATE-0.39 §2.5：seeded create 失败时清理新 session 的事件日志 / 元数据。
   * 装配层注入 core 的 session-data 删除路径；缺省时只记录
   * `agent.create_cleanup_skipped`，会留下孤儿 session。
   */
  deleteSessionData?: (sessionId: string) => Promise<void>;
  /**
   * 成员停下 / 被关闭的通知端口（内部装配 / 非 wire）。
   *
   * 收口不再自动回传正文：「停了」这个信号改走 `runtime.notice`（scope agent，★D5），
   * 由装配层（bootstrap）把一个 PeerNoticeRouter 的 report 注入到这里。
   * 缺省 = 不报（纯内存 / 无通知总线的入口）。
   */
  peerStops?: PeerStopSink;
  /**
   * tools-engine P2 批次 3：inbox 转发接线端口（透传执行内核；装配层注入
   * engine-client wireTool + 喂账本）。缺省 = 不接线（in-process 直执行）。
   */
  wireInboxTool?: MemberExecutionHostOptions['wireInboxTool'];
  /**
   * q-sub-unify-p2 M3a（§4.3）：订阅静音查询透传（装配层注入静音镜像桥）。
   * 缺省 = 不接线（恒不静音，零回归）。
   */
  isSourceMuted?: MemberExecutionHostOptions['isSourceMuted'];
}

export interface AgentServiceWiring {
  service: AgentService;
  tool: ToolDefinition;
  /**
   * 派生 `main`（role `single`）成员，返回建好或复用的状态。
   *
   * 排序契约：**必须在父宿主 `registerTool(tool)` 之后调用**。成员 ExecutionUnit 在 spawn
   * 时快照父宿主的工具列表（`packages/agent/src/runtime.ts` 的 `selectTools`），
   * 装配期就 spawn 会让 `main` 永久缺 `agent` 工具。幂等：并发/重复调用只 create 一次。
   */
  startOwner: () => Promise<MemberStatus>;
  ownerId: string;
  /** 0.19 S3：Team 能力层（owner 端点 / gateway 注入 / agent 工具共用） */
  team: AgentTeamService;
  /** Team 文件存储；dispose 时需 flush（内部字段） */
  teamStore: TeamStore;
  /**
   * 0.28 C3：打开目录对应的 Team（`defaultWorkspace` 的 ensure 结果）。
   * headless / 无 defaultWorkspace / ensure 失败时缺省。内部字段，不上 wire。
   */
  defaultTeam?: TeamRecord;
  /** 0.19 S4：conversation 预算（有 dataDir 时构造） */
  budget?: ConversationBudget;
  /** 0.19 S4：预算状态文件存储；dispose 时需 flush */
  conversationStore?: ConversationStore;
  /**
   * 0.28：停掉临时 agent 回收定时器。**必须先于** `service.drain()` 调用：
   * 否则 drain 期间 sweep 仍可能回收正要收口的 agent。
   * TTL=0（关闭）时是 no-op。
   */
  stopSweep: () => void;
  /**
   * `provider.model` 热应用（P0-1 D4 批准）：替换成员宿主的缺省 model。
   * 只影响此后 spawn 的 body；live body 构造期只读，本具仍旧值、下一具才用新值
   * （前缀不变量）。装配内部入口，不上 wire。
   * 第 6 修：`model` = 缺省 ref（spawn 继承），`wireModel` = 配套展示 wire。
   */
  applyDefaultModel: (model: string, wireModel?: string) => void;
}

/** 构造成员 runtime 选项（导出便于测试选项传递，不直接构造 runtime） */
export function buildMemberExecutionOptions(
  options: AgentServiceWiringOptions,
  onPermissionState?: (memberId: string, sessionId: string, state: MemberPermissionState) => void,
  onMemberEvent?: (memberId: string, sessionId: string, event: RunEvent) => void,
  teamPolicy?: MemberExecutionHostOptions['permissionPolicy'],
  /**
   * 0.51：成员 cwd 的运行期兜底（记录里没有 cwd 时按 `team_id` 重查 Team）。
   * 由 `createAgentServiceWiring` 用 `teamStore` 构造；纯选项构造场景可缺省。
   */
  cwdFor?: MemberExecutionHostOptions['cwdFor'],
  /**
   * depth-color D1：per-member 树深度解析（self-card 与卡片颜色同口径）。
   * 由 `createAgentServiceWiring` 用 `AgentService.memberDepth` 晚绑定构造；
   * 纯选项构造场景可缺省（执行内核回落 host depth 兜底）。
   */
  depthFor?: MemberExecutionHostOptions['depthFor'],
): MemberExecutionHostOptions {
  // 成员 ExecutionUnit 只能通过 `agent` 工具 rotate 自己（tool handler 收紧），
  // 因此 member runtime 免确认该工具；owner 侧权限不变。
  const permission =
    options.permission !== undefined
      ? {
          ...options.permission,
          autoApprove: [...new Set([...(options.permission.autoApprove ?? []), 'agent'])],
        }
      : undefined;
  return {
    runtime: options.runtime,
    model: options.model,
    ...(options.modelWire !== undefined ? { modelWire: options.modelWire } : {}),
    pluginHost: options.pluginHost,
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
    ...(options.termination !== undefined ? { termination: options.termination } : {}),
    ...(options.contextMaxTokens !== undefined
      ? { contextMaxTokens: options.contextMaxTokens }
      : {}),
    ...(options.contextCompactThreshold !== undefined
      ? { contextCompactThreshold: options.contextCompactThreshold }
      : {}),
    ...(options.contextToolResultWhitelist !== undefined
      ? { contextToolResultWhitelist: options.contextToolResultWhitelist }
      : {}),
    ...(options.envInjection !== undefined ? { envInjection: options.envInjection } : {}),
    ...(options.getEnvInjection !== undefined ? { getEnvInjection: options.getEnvInjection } : {}),
    ...(options.isSourceMuted !== undefined ? { isSourceMuted: options.isSourceMuted } : {}),
    ...(options.summarizer !== undefined ? { summarizer: options.summarizer } : {}),
    ...(options.summarizerForSession !== undefined
      ? { summarizerForSession: options.summarizerForSession }
      : {}),
    ...(permission !== undefined ? { permission } : {}),
    ...(options.permissionMode !== undefined ? { permissionMode: options.permissionMode } : {}),
    // 0.19 S4：Team 成员强制 bridge；无人值守策略按成员所属 Team 解析。
    forceBridgeForTeams: true,
    ...(teamPolicy !== undefined ? { permissionPolicy: teamPolicy } : {}),
    ...(options.readOnlyTools !== undefined ? { readOnlyTools: options.readOnlyTools } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    // A3c：bridge 权限事件与父入口同源；未提供时成员保持无父流。
    ...(options.parentEvents !== undefined ? { parentEvents: options.parentEvents } : {}),
    ...(onPermissionState !== undefined ? { onPermissionState } : {}),
    ...(onMemberEvent !== undefined ? { onMemberEvent } : {}),
    ...(options.session !== undefined ? { session: options.session } : {}),
    ...(options.eventLog !== undefined ? { eventLog: options.eventLog } : {}),
    ...(options.leaseService !== undefined ? { leaseService: options.leaseService } : {}),
    ...(options.wireInboxTool !== undefined ? { wireInboxTool: options.wireInboxTool } : {}),
    ...(cwdFor !== undefined ? { cwdFor } : {}),
    ...(depthFor !== undefined ? { depthFor } : {}),
    tenantId: options.tenantId,
    // 来源行的 node 段：与 federation 端口同源（bootstrap 的 nodeIdentity），
    // 只在装配期传一次，执行内核不自己解析。
    nodeId: options.nodeId,
    // q-addr-display：node 名与显示风格同样装配期传一次（缺省由执行内核兜底）。
    ...(options.nodeName !== undefined ? { nodeName: options.nodeName } : {}),
    ...(options.addressStyle !== undefined ? { addressStyle: options.addressStyle } : {}),
  };
}

/**
 * 创建 `main`（`role: 'member'` 的普通 Team 成员）或复用已存在的记录。
 *
 * `kind: 'peer'` 是唯一的角色来源（CONTRACT §2）：peer → member，owner = self，
 * 必须有 Team。所以这里必须给 `workspace` —— `create` 会经 TeamBinder
 * `ensureForWorkspace` 建好（或复用）该目录的 Team，再把 main 绑进去。
 * **不用 `role` 覆盖**：`create` 只把 role 用作一致性校验，peer 推导出的 member
 * 不可被改写。
 *
 * 同一 dataDir 可能被装配多次（REPL 重启 / snapshot 重载），此时 `main` 已在
 * snapshot 里，`create` 会以 `duplicate member id` 拒绝。只吞这一种错误，
 * 其它（invalid_input 的其它原因、spawn_failed…）原样抛出。`main` 是 team 可见，
 * 回读仍带 `viewer` 身份：owner 语义一致，且不依赖可见性放宽。
 */
async function createOrRestoreOwner(
  service: AgentService,
  ownerId: string,
  ownerWorkspace: string,
  teamBinder: TeamStore,
): Promise<MemberStatus> {
  try {
    // `name` 与 id 同值：来源行有名字就渲染名字、没名字才退回 id。不给 name 时
    // main 靠「id 恰好叫 main」碰巧渲染正确；一旦 `agent.ownerId` 配成别的值，
    // 渲染出的 principal 就是那个配置值（一个 id），与「有名字用名字」不一致。
    // 注意：已存在的 main 回读时不补 name（见下方 catch），旧快照靠 id 兜底，结果相同。
    return await service.create({
      id: ownerId,
      name: ownerId,
      kind: 'peer',
      workspace: ownerWorkspace,
    });
  } catch (error) {
    const duplicate =
      error instanceof AgentError &&
      error.code === 'invalid_input' &&
      error.message === `duplicate member id: ${ownerId}`;
    if (!duplicate) throw error;
    const existing = (await service.list({ viewer: ownerId })).find(
      (status) => status.id === ownerId,
    );
    // 回读不到说明不是“已存在”的重复，而是别的问题：保留原始错误。
    if (existing === undefined) throw error;
    // 存量 `main`（0.27 是 private single、无 Team）迁移成 member 后可能仍是 unbound：
    // 冷启动期 `defaultWorkspace` 缺失时迁移只能先保住记录（见
    // `AgentServiceImpl.bindMigratedMember`）。这里补做绑定 —— 不变式是
    // 「所有 agent 都属于某个 Team」，main 尤其不能悬空。`reinstate` 正是
    // 「把 present 成员绑到 Team」的既有入口，不新增方法。
    if (existing.role === 'member' && existing.team_id === undefined) {
      const team = await teamBinder.ensureForWorkspace({ workspace: ownerWorkspace });
      return service.reinstate({ to: ownerId, team_id: team.team_id, from: ownerId });
    }
    return existing;
  }
}

/** 构造成员 runtime + AgentService；`main` 由返回的 `startOwner()` 在工具注册后再派生 */
export async function createAgentServiceWiring(
  options: AgentServiceWiringOptions,
): Promise<AgentServiceWiring> {
  const ownerId = options.ownerId ?? DEFAULT_OWNER;

  // Team 元数据必须先于成员 runtime 与 AgentService 就绪：`new` 的 ensure / seed
  // 都经 TeamBinder，成员的 unmanned 权限策略也从同一 store 解析。
  const teamStore = new FileTeamStore({
    dataDir: options.dataDir,
    tenantId: options.tenantId,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  await teamStore.ready();
  await teamStore.seed(options.teamDeclarations ?? []);

  // 0.28 C3：打开目录即建 Team。`defaultWorkspace` 已由 bootstrap 判定（声明命中、
  // `agent.cwd`，或 dataDir 派生的稳定锚点）；headless 传 undefined，这里不建，
  // 避免一次性进程留空 Team。
  // 建失败只警告不阻断启动：Team 缺失时成员创建按原有 unbound 路径降级。
  let defaultTeam: TeamRecord | undefined;
  if (options.defaultWorkspace !== undefined) {
    try {
      defaultTeam = await teamStore.ensureForWorkspace({ workspace: options.defaultWorkspace });
    } catch (error) {
      options.logger?.warn('team.default_workspace_unavailable', {
        workspace: options.defaultWorkspace,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 0.28 f1：headless（bootstrap 不传 defaultWorkspace）没有可复用的 Team，而 `main`
  // 又必须属于某个 Team（CONTRACT §2）。这里给「同一个 data root」一个固定锚点，
  // 不再用 `process.cwd()`：cwd 是进程属性，两个不同 cwd 的 headless 首启会把 Team
  // 钉在各自的目录上（并发时都在快照落盘前开始，数据根会留下两个 Team）。
  // 锚点不需要目录存在 —— `ensureForWorkspace` 只按路径算身份，不建目录。
  const headlessTeamWorkspace = path.join(options.dataDir, 'headless');

  /**
   * 0.51 Bug 1：系统锚点 workspace。两者都**只按路径算身份**（目录可能不存在），
   * 所以绝不能当 cwd —— 那会让 `main` 的 bash / read / edit 直接报「目录不存在」。
   * 与 `bootstrap` 的 `resolveDefaultTeamAnchor` 同一条口径（`<dataDir>/default`）。
   */
  const anchorWorkspaces = [path.resolve(options.dataDir, 'default'), headlessTeamWorkspace];

  /**
   * 成员 cwd 的运行期兜底：记录里没有 cwd 时，按持久化的 `team_id` 重查 Team 基础路径。
   *
   * 为什么不在 create 时就算完：老快照 / 手工记录没有 `MemberRecord.cwd`，而 `team_id`
   * 一定在；`Team.workspace` 创建后不可改，所以重查与快照等价。
   */
  const memberCwdFor: MemberExecutionHostOptions['cwdFor'] = (member) => {
    const teamId = member.team_id;
    if (teamId === undefined) return undefined;
    const team = teamStore.get(teamId);
    if (team === undefined) return undefined;
    return memberCwdFromTeam(team.workspace, anchorWorkspaces);
  };

  // 成员 bridge 进入/离开权限等待时回调 AgentService；service 在 runtime 之后构造，
  // 用晚绑定避免循环依赖。
  let serviceRef: AgentService | undefined;
  const innerRuntime = createMemberExecutionHost(
    buildMemberExecutionOptions(
      options,
      (memberId, sessionId, state) => serviceRef?.notePermissionState(memberId, sessionId, state),
      (memberId, sessionId, event) => serviceRef?.noteMemberEvent(memberId, sessionId, event),
      (teamId) => (teamId === undefined ? undefined : teamStore.policy(teamId)?.permission),
      memberCwdFor,
      // depth-color D1：self-card 树深度 = parent 链服务端真值（与卡片颜色同一
      // resolver）；service 晚绑定，spawn 期（ready 之后）才解析。
      (member) => serviceRef?.memberDepth(member.id),
    ),
  );

  // 0.52：上下文占用只有一个真相源（界面那一份）。
  // 宿主自带的 `contextRatio` 读的是 run 结束时才写下的旧值，run 进行中（rotate 工具正是
  // 此时调用）要么没有、要么过时，于是提示说 unknown 而界面同时在报百分比。这里订阅父流
  // —— 所有 body 的 `context.changed` 都并入这条流，与 TUI / web 订阅的是同一条 —— 把
  // `token_count` 原值记下来喂给端口，口径见 `context-ratio-source.ts`。
  const contextRatioSource = createContextRatioSource(
    options.contextMaxTokens === undefined ? {} : { fallbackMaxTokens: options.contextMaxTokens },
  );
  options.parentEvents?.subscribe((event) => contextRatioSource.observe(event));
  const bodyRuntime = withLiveContextRatio(innerRuntime, contextRatioSource);

  // 0.27：body lease 取代 per-run session 写锁；`main` 也不再走特殊执行路径。

  // 0.19 S4：有 dataDir 才落 conversation 预算；否则保持纯内存。
  const conversationStore =
    options.dataDir !== undefined
      ? new ConversationStore({
          dataDir: options.dataDir,
          tenantId: options.tenantId,
          ...(options.logger !== undefined ? { logger: options.logger } : {}),
        })
      : undefined;
  const budget =
    conversationStore !== undefined
      ? new ConversationBudget({
          store: conversationStore,
          policyFor: (teamId) => (teamId === undefined ? undefined : teamStore.policy(teamId)),
          ...(options.logger !== undefined ? { logger: options.logger } : {}),
        })
      : undefined;

  // q-distress-message：人类求救兜底要写 Team 日志，但 Team 服务在 service 之后才构造
  // （createTeamService 依赖 service）——晚绑定 ref，闭包投递时读已就位的 team。
  let teamRef: AgentTeamService | undefined;

  const service = createAgentService({
    tenantId: options.tenantId,
    dataDir: options.dataDir,
    // 0.52：端口上多一层 `contextRatio` 实时读数（实时值 → 宿主旧值），其余方法原样委托。
    runtime: bodyRuntime,
    // 0.27（spec §5.1）：执行只经 tenant scheduler 的 executor，不再有第二套队列。
    scheduler: options.scheduler,
    ...(options.runStore !== undefined ? { runStore: options.runStore } : {}),
    ...(options.settleAbandonedRun !== undefined
      ? { settleAbandonedRun: options.settleAbandonedRun }
      : {}),
    ...(options.abandonSettleGraceMs !== undefined
      ? { abandonSettleGraceMs: options.abandonSettleGraceMs }
      : {}),
    ownerId,
    // 成员生命周期事件与父入口同源；缺省时只有 subscribe，不进入父流。
    ...(options.parentEvents !== undefined ? { events: options.parentEvents } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.defaultWorkspace !== undefined
      ? { defaultWorkspace: options.defaultWorkspace }
      : {}),
    teamBinder: teamStore,
    teamPolicy: (teamId) => teamStore.policy(teamId),
    // 0.51 Bug 1：锚点 workspace 不进成员 cwd（判据见 packages/agent/src/member-cwd.ts）
    anchorWorkspaces,
    ...(budget !== undefined ? { budget } : {}),
    ...(options.temporaryTtlHours !== undefined
      ? { temporaryTtlHours: options.temporaryTtlHours }
      : {}),
    ...(options.inboxMaxMessages !== undefined
      ? { inboxMaxMessages: options.inboxMaxMessages }
      : {}),
    ...(options.teamMemberLimit !== undefined ? { teamMemberLimit: options.teamMemberLimit } : {}),
    // 0.56：附件入池（上传即落 blob）。缺省不入池（图不内联，但不报错）。
    ...(options.attachIngest !== undefined ? { attachIngest: options.attachIngest } : {}),
    ...(options.leaseService !== undefined ? { leaseService: options.leaseService } : {}),
    ...(options.summarizer !== undefined ? { summarizer: options.summarizer } : {}),
    // 0.34 S2：seeded create 的压缩预算与 tenant 上下文同源。
    ...(options.contextMaxTokens !== undefined
      ? { contextMaxTokens: options.contextMaxTokens }
      : {}),
    // Stage 3：seeded create 从来源 Session 事件日志重建 / 压缩 transcript。
    ...(options.eventLog !== undefined ? { eventLog: options.eventLog } : {}),
    // CREATE-0.39 §2.5：新 session 写入后切换失败时删除事件日志 / 元数据。
    ...(options.deleteSessionData !== undefined
      ? { deleteSessionData: options.deleteSessionData }
      : {}),
    snapshot: { enabled: true, throttleMs: ROSTER_SNAPSHOT_THROTTLE_MS },
    ...(options.peerStops !== undefined ? { peerStops: options.peerStops } : {}),
    // q-distress-message 顶层 fallback：成员收件人皆无/皆投不进时，求救写面向人类的
    // 本机 Team 日志（复用 0.27 createTeamHumanDelivery，to=['human']、零 dispatch）。
    // team_id 取遇难者所在 Team，缺省回落默认 Team；两者皆无则抛错由 service 记日志。
    humanDistress: async (input) => {
      const team = teamRef;
      if (team === undefined) throw new Error('human_distress: team service not ready');
      const teamId = input.teamId ?? defaultTeam?.team_id;
      if (teamId === undefined) throw new Error('human_distress: no team available');
      await createTeamHumanDelivery(team).deliver({
        team_id: teamId,
        from: input.from,
        content: input.content,
      });
    },
    ...(options.modelRefError !== undefined ? { modelRefError: options.modelRefError } : {}),
    ...(options.thinkingLevelError !== undefined
      ? { thinkingLevelError: options.thinkingLevelError }
      : {}),
  });
  serviceRef = service;

  // 0.28（C2）：临时 agent 空闲回收的定时器只在装配层。
  // `.unref()` 让 headless / smoke / probe 不被它挂住；`stopSweep` 由 dispose 先调。
  const sweepIntervalMs = service.sweepIntervalMs();
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  if (sweepIntervalMs !== undefined) {
    sweepTimer = setInterval(() => {
      void service.sweepIdleTemporaries().catch((error: unknown) => {
        options.logger?.warn('agent.sweep.failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, sweepIntervalMs);
    (sweepTimer as { unref?: () => void }).unref?.();
  }
  const stopSweep = (): void => {
    if (sweepTimer === undefined) return;
    clearInterval(sweepTimer);
    sweepTimer = undefined;
  };
  // 装配只组装，不 spawn：`main` 的 ExecutionUnit 会快照父宿主工具列表，调用方必须先
  // `registerTool(tool)` 再调 `startOwner()`。并发/重复调用共享同一个 promise；
  // 失败时清掉 memo，避免用缓存住的 rejection 毒化重试。
  let ownerPromise: Promise<MemberStatus> | undefined;
  const startOwner = (): Promise<MemberStatus> => {
    if (ownerPromise === undefined) {
      // `main` 是 peer member，必须有 Team（CONTRACT §2 的前置不变式）。peer 无
      // Team 会被 `create` 直接拒绝，而 `main` 不存在等于整个入口不存在。
      //
      // `options.defaultWorkspace` 由 bootstrap 判定（声明命中、`agent.cwd`，或
      // dataDir 派生的稳定锚点）。交互 / serve 入口有 defaultWorkspace：沿用它的
      // Team，行为不变。headless 故意传 undefined（CONTRACT §6）—— 但 §2 的「所有
      // agent 都属于某个 Team」是无条件的：不建 Team 就没有 `main`。这里按 §2 解，
      // 并用与 cwd 无关的固定锚点（同一 data root 只有一个），保证 headless 至多
      // 留下一个 Team。`defaultWorkspace` 存在但 ensure 失败时保持原兜底（cwd），
      // 只在降级路径触发，交互路径不受影响。
      const ownerWorkspace =
        defaultTeam?.workspace ??
        (options.defaultWorkspace === undefined ? headlessTeamWorkspace : process.cwd());
      ownerPromise = createOrRestoreOwner(service, ownerId, ownerWorkspace, teamStore).catch(
        (error: unknown) => {
          ownerPromise = undefined;
          throw error;
        },
      );
    }
    return ownerPromise;
  };
  const team = createTeamService({
    tenantId: options.tenantId,
    agent: service,
    store: teamStore,
    // 0.27：Team 日志的 reply / 失败条目改从 run.* 终态读，与 agent.* 同一条父流。
    ...(options.parentEvents !== undefined ? { events: options.parentEvents } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.federation !== undefined ? { federation: options.federation } : {}),
    // q-addr-display：federation 抬头显示行按风格渲染（reply-with 恒 canonical）。
    ...(options.addressStyle !== undefined ? { addressStyle: options.addressStyle } : {}),
  });
  teamRef = team;

  return {
    service,
    tool: createAgentTool(service, {
      ownerId,
      ownerSessionId: options.sessionId,
      team,
      humanApproval: options.humanApproval === true,
      // 好友边投影（q-sub-unify-p1 M6）：装配层注入；缺省 ⇒ list 输出逐字不变。
      ...(options.friendsOf !== undefined ? { friendsOf: options.friendsOf } : {}),
      // read 走既有 SessionStore（与 sessions.get RPC 同一份 SessionState），只读。
      ...(options.session !== undefined
        ? {
            readSession: async (sessionId: string) => {
              const state = await options.session?.load(sessionId);
              if (state === null || state === undefined) return null;
              // `messages` 是派生投影缓存，缺失 = 还没写过（视作空历史，不是错误）。
              return {
                messages: (state.messages ?? []).map((message) => ({
                  role: message.role,
                  content: message.content,
                })),
              };
            },
          }
        : {}),
    }),
    startOwner,
    ownerId,
    team,
    teamStore,
    ...(defaultTeam !== undefined ? { defaultTeam } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(conversationStore !== undefined ? { conversationStore } : {}),
    stopSweep,
    // provider.model 热应用的配套管线：只替换宿主缺省，不动 live body（见接口注释）。
    applyDefaultModel: (model, wireModel) => innerRuntime.updateDefaultModel(model, wireModel),
  };
}
