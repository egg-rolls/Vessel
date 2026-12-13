import * as path from 'node:path';
/**
 * AgentService / REPL owner 装配（P1 批 4，自 bootstrap.ts 迁出；ADR-107 strangler）。
 *
 * 顺序承重契约不变：assembleAgentWiring（含 agent 工具注册 + 工具名闸）→
 * 主干显式调用 wiring.startOwner()（顺序可见）→ finishAgentAssembly（恢复/hub/owner 端点）。
 * 晚绑定回填语义不变：trunk 的 let 由返回值原地回填（均先于 startOwner）；
 * notice router 的父 session 重解析经 ctx.resolveNoticeAgentService getter 读 trunk 活引用。
 * 唯一接线改动 = resolveParentSession 一行改读 getter；其余移动体逐字节（整体缩进 -2）。
 */

import {
  type AgentService,
  ENGINE_ACTIONS,
  HIRE_KINDS,
  type MemberStatus,
  type TeamDeclaration,
} from '@vessel-agent/agent';
import { adoptBackgroundJobs, configureBackgroundJobsDataDir } from '@vessel-agent/basic-tools';
import { parseDocSubscriptionConfig, SubscriptionStore } from '@vessel-agent/doc-subscription';
import type { EngineClient } from '@vessel-agent/engine-client';
import { resolveEnvCadence, type VesselConfig } from '../../packages/config/src/index';
import {
  assertToolNameLegality,
  type Logger,
  type Runtime,
  sameRestartMarker,
  type ToolDefinition,
} from '../../packages/core/src/index';
import type { ResumeAfterRestart } from '../../packages/core/src/types/session';
import { createAgentControl } from '../agent/agent-control';
import { type AgentOwnerServer, startAgentOwnerServer } from '../agent/agent-owner-server';
import { createAgentServiceWiring } from '../agent/agent-service-wiring';
import type { MemberPermissionMode, resolveAgentWiring } from '../agent/agent-wiring';
import { createPeerNoticeRouter, type PeerNoticeRouter } from '../agent/peer-notices';
import { peerSource } from '../agent/peer-source';
import {
  createTeamHumanDelivery,
  createTeamLocalMemberDelivery,
  type LocalHumanTarget,
  type LocalMemberTarget,
} from '../agent/team-human-delivery';
import { registerRefsNoticeHook, registerRuntimeNoticeHook } from '../config/hot-apply-assembly';
import { visionSurfaceOf } from '../config/vision-settings';
import { createConfigAttachmentIngest } from '../data/attachment-ingest';
import { resolveDataDir } from '../data/data-paths';
import { resolveAgentCwd } from '../data/path-resolution';
import type { FederationRuntimeOptions } from '../federation/federation-config';
import { loadFederationPeerSecrets } from '../federation/federation-secrets';
import { createFederationSendPort } from '../federation/federation-send-port';
import { readOwnGatewayPidRecord } from '../gateway/pid';
import { createHubRuntime } from '../hub/hub-wiring';
import { resumeInterruptedRuns } from '../node/node-auto-resume';
import { createNodeResumer } from '../node/node-resume';
import { scanResumeMeta } from '../node/resume-scan';
import { markStartup } from '../observability/startup-timing';
import { buildPluginConfigMap, declarativePluginEntries } from '../plugin/plugin-config';
import type { DurableRunHandleLike } from '../run/durable-wiring';
import { createAbandonRunSettlement } from '../run/run-settlement';
import { callbackRoute } from '../tools-engine/wiring';
import { type AgentActivityWatch, createAgentActivityWatch } from './agent-activity-watch';
import { bindAgentEventsService } from './agent-events-bridge';
import { registerBashJobDelivery } from './bash-job-delivery';
import { resolveDefaultTeamAnchor, resolveDefaultTeamWorkspace } from './bootstrap-connect';
import type { BootstrapResult } from './bootstrap-types';
import { busSource } from './bus-source';
import { bindDirectoryService } from './directory-bridge';
import { createNodeHealthWatch, type NodeHealthWatch } from './node-health-watch';
import { createRuntimeNoticeBus, type RuntimeNoticeBus } from './runtime-notice';
import { createRuntimeNoticeLog } from './runtime-notice-log';
import {
  isSubscriptionEnabled,
  isSubscriptionMuted,
  warmSubscriptionMuteMirror,
} from './subscription-mute-bridge';
import { bindTeamLogService } from './team-log-bridge';
import type { TenantRuntimeBundle } from './tenant-runtime-factory';
import { bindThinkingAgentService, thinkingLevelError } from './thinking-agent-bridge';

// q-sub-unify-p2 M4（D-2）：固定推送源 facade 装配期复核（各模块加载已自断言，
// 此处显式引用保证装配路径加载 + 投递族不变量可见）：bus/peer 走 ambient 注入族。
if (busSource.delivery !== 'ambient' || peerSource.delivery !== 'ambient') {
  throw new Error('source-module invariant: bus/peer facades must be ambient');
}

/** 装配输入：全部为 trunk 的稳定 const 引用（destructure 后移动体逐字节不变）。 */
export interface AgentAssemblyContext {
  config: VesselConfig;
  liveConfigRef: { current: VesselConfig };
  bundle: TenantRuntimeBundle;
  executionRuntime: Runtime;
  engineClient: EngineClient;
  currentSessionId: string;
  interactiveHumanAvailable: boolean;
  headless: boolean;
  logger: Logger;
  dataDir: string;
  nodeId: string;
  nodeName: string;
  tenantId: string;
  agentPlan: ReturnType<typeof resolveAgentWiring>;
  termination: { maxIterations: number | undefined; maxRuntimeSeconds: number | undefined };
  limits: NonNullable<VesselConfig['limits']>;
  permission: { default: 'allow' | 'ask'; autoApprove: string[]; neverAutoApprove: string[] };
  /** trunk 的标记单写口（函数声明提升；finishAgentAssembly 用）。 */
  updateResumeMarker: (
    sessionId: string,
    key: { run_id: string; interrupted_at: number },
    transform: (marker: ResumeAfterRestart) => ResumeAfterRestart | undefined,
  ) => Promise<boolean>;
  /** q-restart-p1：durable resume 面（run 锁 + ask 注入）；启动 auto-resume 接线用。 */
  startResume: (runId: string) => Promise<DurableRunHandleLike>;
  /** notice router flush 时读 trunk 的 noticeAgentService 活引用（shutdown 会清它）。 */
  resolveNoticeAgentService: () => AgentService | undefined;
}

type AgentServiceWiring = Awaited<ReturnType<typeof createAgentServiceWiring>>;

/** assembleAgentWiring 的产出：wiring + 需回填 trunk let 的晚绑定面。 */
export interface AgentWiringAssembly {
  wiring: AgentServiceWiring;
  noticeBus: RuntimeNoticeBus | undefined;
  peerNotices: PeerNoticeRouter | undefined;
  nodeHealthWatch: NodeHealthWatch | undefined;
  agentActivityWatch: AgentActivityWatch | undefined;
  federationApply: ((next: FederationRuntimeOptions) => void) | undefined;
  /**
   * B1（q-fed-watch-secrets-live）：装配层单一可变 secrets 容器。cli 热应用
   * fresh 加载后原子替换 `.current`（同一对象写回，勿清空重填）；watcher 持
   * 同一 ref 每 tick re-resolve ⇒ 热应用新增/轮换 tokenSecret peer 免冷重启。
   */
  federationSecretsRef: { current: Record<string, string> };
  feishuTeamId: string | undefined;
  feishuAgentService: AgentService | undefined;
  noticeAgentService: AgentService | undefined;
}

/**
 * HC-1（`q-hc1-member-hire-schema-runtime-gap`）方案 B ∩ M-5（hire+kind 契约）：
 * 把内置 `agent` 工具定义**复制**一份、仅把 engine 机械校验面放宽为 **owner∪member 并集**
 * （`action.enum ← ENGINE_ACTIONS` 含兼容窗口的 `create`；`kind.enum ← HIRE_KINDS` 含
 * 成员侧 `peer`），供 **engine 注册**使用。
 *
 * 成因：engine 派发前按注册 schema 机械校验，而面向 owner 的 def 收窄（action 无 create、
 * kind 仅 contractor）⇒ 成员经 engine 调 `agent create` / `hire kind:"peer"` 在到达 handler
 * 前即被 `$.action / $.kind: value is not in enum` 拒。逐条语义校验（owner 不可 create/peer、
 * 兼容窗口计数与拒绝日志）仍由 handler 单源执行；宿主面 `finalPluginHost.registerTool` 与
 * 模型可见描述保持 M-5 契约不变 ⇒ owner 行为不变。
 * 只改这层 envelope，不改 def 身份不变式（wireTool 就地换的是副本的 handler）。
 */
function widenAgentEngineEnvelope(def: ToolDefinition): ToolDefinition {
  const schema = def.inputSchema;
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const action = (properties.action ?? {}) as Record<string, unknown>;
  const kind = (properties.kind ?? {}) as Record<string, unknown>;
  return {
    ...def,
    inputSchema: {
      ...schema,
      properties: {
        ...properties,
        action: { ...action, enum: [...ENGINE_ACTIONS] },
        kind: { ...kind, enum: [...HIRE_KINDS] },
      },
    },
  };
}

/**
 * agent 装配前半（原 bootstrap `if (agentServiceEnabled)` 块自 A3c 至工具名闸）：
 * federation/通知总线/peer router → createAgentServiceWiring → 回填 → agent 工具注册。
 * startOwner 调用点留主干（顺序可见），不在本函数内。
 */
export async function assembleAgentWiring(ctx: AgentAssemblyContext): Promise<AgentWiringAssembly> {
  const {
    config,
    liveConfigRef,
    bundle,
    executionRuntime,
    engineClient,
    currentSessionId,
    interactiveHumanAvailable,
    headless,
    logger,
    dataDir,
    nodeId,
    nodeName,
    tenantId,
    agentPlan,
    termination,
    limits,
    permission,
    resolveNoticeAgentService,
  } = ctx;
  const {
    providerModel,
    providerModelRef,
    session,
    sessionControl,
    pluginHost: finalPluginHost,
    runtimeEvents,
    runStore,
    eventLog,
  } = bundle;
  // 晚绑定面（原 trunk 函数级 let；装配后经返回值回填 trunk，时序不变）。
  // federationApply 条件赋值保持 let；其余单赋值用 const（biome useConst，语义等价）。
  let federationApply: ((next: FederationRuntimeOptions) => void) | undefined;
  // A3c：交互入口成员 ask 经父事件流弹现有权限卡片；headless 直接 allow。
  const memberPermissionMode: MemberPermissionMode = agentPlan.permissionMode;
  const memberTermination =
    agentPlan.termination !== undefined
      ? {
          maxIterations: agentPlan.termination.maxIterations ?? termination.maxIterations,
          maxRuntimeSeconds:
            agentPlan.termination.maxRuntimeSeconds ?? termination.maxRuntimeSeconds,
        }
      : termination;
  // 0.19 S3：配置声明（camelCase → TeamDeclaration 的 snake_case）+ 默认 workspace。
  const teamDeclarations: TeamDeclaration[] = (config.teams ?? []).map((team) => ({
    ...(team.name !== undefined ? { name: team.name } : {}),
    workspace: team.workspace,
    ...(team.policy !== undefined ? { policy: team.policy } : {}),
  }));
  // 0.28 C3：打开目录即建 Team。声明命中优先；否则交互 / serve 入口用 agent.cwd，
  // 未配置时用 dataDir 派生的稳定锚点（不是各进程 cwd，TUI 与 gateway 的 node 子进程
  // 因此共用同一个默认 Team）。headless（`--run` / 管道）保持 undefined：
  // 一次性进程不该在数据目录里留空 Team。
  const defaultWorkspace =
    resolveDefaultTeamWorkspace(config, teamDeclarations, logger) ??
    (headless ? undefined : (resolveAgentCwd(config) ?? resolveDefaultTeamAnchor(dataDir)));
  // 0.27：发给人类的 send 直接写本机 Team 日志（异步委派，不阻塞 agent）。
  // Team 服务在 createAgentServiceWiring 之后才存在，这里用晚绑定 getter 回填。
  let localHuman: LocalHumanTarget | undefined;
  let localMember: LocalMemberTarget | undefined;
  // 0.21 S8.2：federation 缺省启用；显式 `federation.enabled: false` 才不注入。
  // 语义不只是「跨节点所以关掉就没」：本机人类投递也挂在这个端口上，关掉 federation
  // 等于连「agent 找本机人类」一起关掉。见下方 localHuman 的构造。
  // q-fed-simple：`tokenSecret` peer 的 token 先从 SecretStore 预加载进内存。
  // B1（q-fed-watch-secrets-live）：装配层持单一可变 secrets 容器（{current} ref，
  // 与 liveConfigRef 同族）。cli 热应用 fresh 加载后原子替换 ref.current（绝不
  // Object.assign 清空重填——中间态空 map 会被 watcher 读到）；watcher 每 tick
  // re-resolve 读同一 ref ⇒ 热应用新增/轮换的 tokenSecret peer 下一拍即拾新，
  // 与 getConfig 一起两输入全 live（15.5：inbound/send port/watcher 三面单源）。
  const federationSecretsRef: { current: Record<string, string> } = {
    current: await loadFederationPeerSecrets({
      dataDir,
      federation: config.federation,
      logger,
    }),
  };
  // q-health-subscription：node 健康订阅 watcher（doc-subscription health 源的宿主侧）。
  // 需求驱动：扫到 health 订阅才探测；快照落插件 stateDir，插件 run 边界读快照发通知
  //（与文件订阅同一投递路径）。federation 关掉也建：本机 node 订阅不依赖 federation。
  const nodeHealthWatch = createNodeHealthWatch({
    getConfig: () => liveConfigRef.current,
    dataDir,
    nodeId,
    // B1：传活容器本体（非值快照）——watcher 每 tick 读 ref.current 拾热应用新值。
    secrets: federationSecretsRef,
    logger,
  });
  nodeHealthWatch.start();
  const federation =
    config.federation?.enabled !== false
      ? createFederationSendPort({
          federation: config.federation ?? {},
          nodeId,
          // 构造期解析用当前值；运行期热应用经 federationApply(resolved.options)
          // 原地刷新（cli 同一次 fresh 加载也原子替换 federationSecretsRef.current）。
          secrets: federationSecretsRef.current,
          // 展示名只用于把指向本机的 `to` 归一化，不参与向外的 from。
          nodeName,
          localHuman: () => localHuman,
          localMember: () => localMember,
          // 4.1：durable outbox —— peer down 的出站消息持久化待投递（bounded
          // retry + 重连补投 + 幂等），进程重启续投；事件进结构日志（不含 token）。
          outboxDir: dataDir,
          onOutboxEvent: (event) => {
            if (
              event.kind === 'exhausted' ||
              event.kind === 'full' ||
              event.kind === 'load_failed'
            ) {
              logger.warn(`federation.outbox.${event.kind}`, { ...event });
            } else {
              logger.info(`federation.outbox.${event.kind}`, { ...event });
            }
          },
          // q-federation-peer-alias：别名展开留痕 —— 上 wire 的永远是展开后的
          // 全 node_id / team_id，日志里同时留着用户写的短形（可对照排查）。
          onAddressExpanded: (event) => {
            logger.info('federation.address.expanded', { ...event });
          },
        })
      : undefined;
  if (federation !== undefined) {
    federationApply = (next) => federation.applyFederationOptions(next);
  }
  // 运行期通知总线（CONTRACT-hot-apply §3）：热应用 / 版本检查 / 成员停下共用同一条
  // 总线与同一个 BeforeLlm hook —— 两个总线会让两个 hook 争同一个注册名（后者被跳过）。
  // 建在这里而不是 serve 壳里：TUI 入口同样要看到成员停下通知，serve 复用这一个实例。
  // q-runtime-notice-subscription-scoping：通知有界落盘（10 MiB 轮转／保留 2 份）。
  // 落盘失败只 warn：通知投递语义不受影响（旁路语义）。
  const noticeLog = createRuntimeNoticeLog({
    file: path.join(dataDir, 'logs', 'runtime-notices.jsonl'),
    onError: (error: unknown) => {
      logger.warn('runtime.notice.log_failed', { error: String(error) });
    },
  });
  const noticeBus = createRuntimeNoticeBus({
    events: runtimeEvents,
    tenantId,
    // P2：off 在 publish 入口丢（live getter）；诊断日志走中枢。
    envInjection: () => liveConfigRef.current.envInjection,
    logger,
    // q-sub-unify-p2 M3b（§4.3）：bus:<scope> 静音闸——游标照常推进内容丢弃。
    isMuted: (sessionId, scope) => isSubscriptionMuted(sessionId, `bus:${scope}`),
    // q-runtime-notice-subscription-scoping：去重窗口内的重复只计数不投递 + 有界落盘。
    log: noticeLog,
  });
  registerRuntimeNoticeHook(
    finalPluginHost,
    noticeBus,
    eventLog,
    () => liveConfigRef.current.envInjection,
    {
      // 正向订阅查询与 isMuted 同源（无双真相）；kill-switch 一键回到全员广播。
      isSubscribed: (sessionId, scope) => isSubscriptionEnabled(sessionId, `bus:${scope}`),
      scopingEnabled: () => process.env.VESSEL_NOTICE_SCOPING !== 'off',
      log: noticeLog,
    },
  );
  // 0.52：附件引用的环境信息行（模型据此知道有附件、该用 media 工具读）。
  // 0.56 P1：带上视觉面探针——有 `provider.vision` 且没被 kill switch 关时，尾注改说
  // 「图已随本条消息附上，不要再读」（避免模型把图再 media: read 一遍 = 双倍花费）。
  registerRefsNoticeHook(finalPluginHost, {
    vision: () => visionSurfaceOf({ config, backend: bundle.provider.vision }),
  });
  const peerNotices = createPeerNoticeRouter({
    bus: noticeBus,
    events: runtimeEvents,
    logger,
    // 0.53 notice-rotate：变更上的 `parent_session_id` 是报告时刻父 body 的 session；
    // 合并窗口内父若 rotate，新 body 换了 session，这条 notice 就只落到旧 body 上。
    // 真正投递那一刻用这条链接重解析父成员**当前** primary body 的 session
    // （`AgentService.peerParentSessionOf` 内部即 `currentBindingSession`）。
    // 注意入参是**上报变更的成员（子）id**（`PeerStopChange.agent_id`），不是父 id。
    // 晚绑定：router 建在 wiring 之前，闭包在 flush 时才读。
    resolveParentSession: (memberId) => resolveNoticeAgentService()?.peerParentSessionOf(memberId),
    // ★D5（subscription-unify errata 用户裁定 + main 裁 A 补注）：peer 停下是 agent 源类
    // 隐式实例，cadence 统一读 agent 词（废 peer 独立旋钮）。默认 run = hold 到父 run
    // 收口一轮一条（完全统一终态，不新增实例级默认机制）；逃生门 agent:request 恢复
    // mid-run 即发（原 q-peer-notice-cadence 的 request 语义）；off = 静默。
    // live resolver：report / schedule / flush 实时求值 ⇒ 热改即时生效。
    cadence: () => resolveEnvCadence('agent', liveConfigRef.current.envInjection),
    // q-sub-unify-p2 M3c（D-4）：agent:<child> 静音闸——report 入口 + flush 复查。
    isMuted: (parentSessionId, childAgentId) =>
      isSubscriptionMuted(parentSessionId, `agent:${childAgentId}`),
  });
  // q-zombie-orphan-origin-prevention：源头收口端口的 fence 读口 —— 窄化到局部常量，
  // 避免在回调里写非空断言（`bundle.leaseService` 生命周期与装配同长）。
  const settlementLease = bundle.leaseService;
  const wiring = await createAgentServiceWiring({
    // 来源行的 node 段与 federation 端口共用 nodeIdentity：federation 关掉时
    // 来源行仍要本机 node 段，不能只挂在 send port 上。
    nodeId,
    // q-addr-display：node 名同源传入（name 档来源行）；显示风格读 ui.addressStyle，
    // 装配期取值（重启生效；hot-apply 留扩展位）。缺省由执行内核兜底 name。
    nodeName,
    ...(config.ui?.addressStyle !== undefined ? { addressStyle: config.ui.addressStyle } : {}),
    tenantId,
    dataDir,
    sessionId: currentSessionId,
    pluginHost: finalPluginHost,
    // q-sub-unify-p2 M3a（§4.3）：inbox 计数静音闸——镜像桥同步查询（session 键）。
    isSourceMuted: (sessionId, source, target) =>
      isSubscriptionMuted(sessionId, `${source}:${target}`),
    // Stage 4：成员 EU 经同一 Runtime 的 getOrCreateExecutionUnit 取得；
    // agentId 绑定保证同 session 不会被 tenant / 成员两条路径静默复用。
    runtime: executionRuntime,
    // 成员 run durable：RunRecord 与 tenant run 同一条 journal 写路径。
    ...(runStore !== undefined ? { runStore } : {}),
    // q-zombie-orphan-origin-prevention（R-12 修序②·源头收口）：
    // agent close / body dispose 把在飞 run 抛下 ⇒ 由这条端口把 RunRecord 收口成
    // failed＋process_lost（不可 resume·幂等三约束见 `src/run/run-settlement.ts`）。
    // 没有 durable runStore 的部署（纯内存 / 测试）不装 ⇒ 行为与旧版逐字一致。
    ...(runStore !== undefined
      ? {
          settleAbandonedRun: createAbandonRunSettlement({
            tenantDir: bundle.tenantPaths.root,
            runStore,
            ...(eventLog !== undefined ? { eventLog } : {}),
            logger,
            ...(settlementLease !== undefined
              ? {
                  // 收口端口据此判「这条会话是否已被别人接管」（fence 越过手里的 token ⇒ 不越权）。
                  fenceOf: (kind, key) => settlementLease.fenceOf(kind, key),
                }
              : {}),
          }),
        }
      : {}),
    // 第 6 修（SPAWN-02）：宿主缺省存**ref**（条目键 / legacy 透传 ref）而非 wire——
    // spawn 继承 member.model ?? this.model 经 resolveModelRef 解析，裸 wire 名在
    // legacyPresent=false（纯 registry / provider 块已删）时无命中 → spawn_failed，
    // 全新 dataDir 的 main 创建（createOrRestoreOwner 不带 model）即 boot 死。
    // 展示面（selfCard / REPL / summary）仍用 wire：modelWire 与缺省 ref 分离。
    // config.agent.model 是用户显式值，原样作 ref（与旧语义字节等价）。
    model: agentPlan.model ?? providerModelRef,
    modelWire: agentPlan.model ?? providerModel,
    // 第 6 修（CHAIN-11/SPAWN-05）：tool 层 create/hire 显式 pin 与 RPC 同闸。
    ...(bundle.validateModelRefDetailed !== undefined
      ? { modelRefError: bundle.validateModelRefDetailed }
      : {}),
    // thinking 档位枚举闸（q-thinking-agent-level-b2）：单源 = 插件 isLevel，经桥注入。
    thinkingLevelError,
    limits: agentPlan.limits ?? limits,
    termination: memberTermination,
    ...(agentPlan.readOnlyTools !== undefined ? { readOnlyTools: agentPlan.readOnlyTools } : {}),
    // 0.51：成员工具面 = 节点全量（只剩 deny 只读档与 bridge 两条闸），`ask` 不再由
    // 装配层点名放行。它的可用性现在完全由两条真实事实决定：父宿主真的注册了 `ask`
    // （按入口 + `ui.askUser` 决定），且这具身体能 bridge（`permissionMode: 'bridge'`
    // + 父事件流）；缺任何一条就不进工具面，而不是靠这里传一个名字。详见
    // `packages/agent/src/runtime.ts` 的 `toolBlocked`。
    ...(config.context?.maxTokens !== undefined
      ? { contextMaxTokens: config.context.maxTokens }
      : {}),
    ...(config.context?.compactThreshold !== undefined
      ? { contextCompactThreshold: config.context.compactThreshold }
      : {}),
    // q-tool-result-whitelist：成员窗口与 owner 同一口径（缺省 ⇒ core 内置默认）。
    ...(config.context?.toolResultWhitelist !== undefined
      ? { contextToolResultWhitelist: config.context.toolResultWhitelist }
      : {}),
    // 注入粒度框架：self-card hook 的检测节奏（缺省不传 ⇒ 内置默认表，零回归）。
    // P2：读 live ref ⇒ 热应用后新 spawn 的 body 用新配置（live body 的 hook 走 resolver）。
    ...(liveConfigRef.current.envInjection !== undefined
      ? { envInjection: liveConfigRef.current.envInjection }
      : {}),
    // P2 热加载：self-card hook 的 cadence/channel/off resolver 读 live ref（live body 同步）。
    getEnvInjection: () => liveConfigRef.current.envInjection,
    permission,
    permissionMode: memberPermissionMode,
    // 0.31：按**入口是否真有进程内应答者**判定，而不是 `!headless`：feishu 非 TTY
    // （headless=false）既没有 TUI 也没有 gateway 权限卡片，用 !headless 会让
    // rotate 请求永远等不到人。0.33 起 headless 注册 ask 但不等于有应答者，
    // 所以这里用 interactiveHumanAvailable（排除 headless）。
    humanApproval: interactiveHumanAvailable,
    // 成员 bridge 请求 / 应答与 TUI 订阅的是同一条父事件流。
    parentEvents: runtimeEvents,
    // 好友边投影（q-sub-unify-p1 M6）：读 viewer 当前 primary 会话状态的 friend 块。
    // 晚绑定：wiring 之后才有 service；只读 load，不与插件 store 写链竞态。
    friendsOf: async (viewerId: string) => {
      const svc = resolveNoticeAgentService();
      if (svc === undefined) return new Set<string>();
      const members = await svc.list();
      const session = members.find((member) => member.id === viewerId)?.session_id;
      if (session === undefined) return new Set<string>();
      const live = liveConfigRef.current;
      // A1 单源口径：走 buildPluginConfigMap 生效视图（与插件 install / watcher 同链，
      // data_dir 注入逐字同口径），缺省 stateDir fleet-aware <dataDir>/subscriptions。
      const stateDir = parseDocSubscriptionConfig(
        buildPluginConfigMap(
          live.plugins,
          declarativePluginEntries(live),
          resolveAgentCwd(live),
          resolveDataDir(live),
          live.envInjection,
        )['doc-subscription'],
      ).stateDir;
      const state = await new SubscriptionStore(stateDir).load(session);
      const ids = new Set<string>();
      for (const entry of Object.values(state.subscriptions)) {
        if (entry.source === 'agent' && entry.friend !== undefined) ids.add(entry.path);
      }
      return ids;
    },
    // 0.27（spec §5.1）：每 tenant 唯一 scheduler，由 tenant bundle 构造。
    scheduler: bundle.scheduler,
    ...(config.agent?.ownerId !== undefined ? { ownerId: config.agent.ownerId } : {}),
    // 成员停下 / 被关闭 → 定向到父 session 的一条 runtime.notice（scope agent，★D5）。
    ...(peerNotices !== undefined ? { peerStops: peerNotices.report } : {}),
    // R-33（architect 认）：inbox 恒留**主进程直执行**，永不 wireTool 到引擎——
    // 引擎 degraded/suspended 时成员仍能收件箱读。端口形状保留（runtime.ts:2050
    // 调用点不变），此处仅不再转发/推注册表（inbox 不属引擎执行面）。
    // 对拢 inbox-inject-toggle-r2：injectInbox 闸只判 `this.inbox !== undefined`
    // 与 `entry.inboxState`（runtime.ts:2018-2020,2159），不依赖工具是否 wire 到引擎；
    // hold/claim/consume 语义在原 host 闭包内不变，单一路径无重复消费。
    wireInboxTool: () => {},
    logger,
    // 成员 ExecutionUnit 与父级共用 tenant 存储：同 session_id 可在新进程恢复历史。
    session,
    ...(eventLog !== undefined ? { eventLog } : {}),
    ...(bundle.leaseService !== undefined ? { leaseService: bundle.leaseService } : {}),
    // 0.56（决策 2：上传即落）：引用到达节点的第一刻就算 sha256 + 落 blob。
    // 边界从活的 basic-tools 配置来（与 `attachments.list` 同一份判定）。
    attachIngest: createConfigAttachmentIngest({ getConfig: () => config }),
    ...(bundle.summarizer !== undefined ? { summarizer: bundle.summarizer } : {}),
    ...(bundle.summarizerForSession !== undefined
      ? { summarizerForSession: bundle.summarizerForSession }
      : {}),
    teamDeclarations,
    ...(defaultWorkspace !== undefined ? { defaultWorkspace } : {}),
    ...(federation !== undefined ? { federation } : {}),
    ...(config.agent?.temporaryTtlHours !== undefined
      ? { temporaryTtlHours: config.agent.temporaryTtlHours }
      : {}),
    ...(config.agent?.inboxMaxMessages !== undefined
      ? { inboxMaxMessages: config.agent.inboxMaxMessages }
      : {}),
    ...(config.agent?.teamMemberLimit !== undefined
      ? { teamMemberLimit: config.agent.teamMemberLimit }
      : {}),
    // CREATE-0.39 §2.5：seeded create 的失败清理走 core 的 session-data 删除路径
    // （先 detach 再删 event log / SessionState / RunRecord）。
    deleteSessionData: async (sessionId: string) => {
      await sessionControl.delete(sessionId);
    },
  });
  // 0.27：回填本机投递端口（federation 端口的 getter 在此之后才读得到）。
  // 0.57：`agent` 段（1s 级）拆开记账：装配（TeamStore / AgentService）与派生 `main`
  // 是两件不同的事，谁的代价大要能直接读出来。
  markStartup('agent.wiring');
  localHuman = createTeamHumanDelivery(wiring.team);
  localMember = createTeamLocalMemberDelivery(wiring.team);
  // 0.28 F2：回填飞书成员复活用的 Team（默认 workspace 的 Team；缺省不复活）。
  const feishuTeamId = wiring.defaultTeam?.team_id;
  // 0.28：回填渠道执行面（渠道 `start()` 时才读取；此处不提前构造 / 不改变次序）。
  const feishuAgentService = wiring.service;
  // 0.53 notice-rotate：回填通知的重解析口（router 早在上面就建好了，flush 时才读）。
  const noticeAgentService = wiring.service;
  // q-sub-unify-p1 M4a：agent 活动订阅 watcher（doc-subscription agent 源的宿主侧）。
  // 双流事件驱动（lead 裁定 R1）：service.subscribe（agent.* 白名单）+ runtimeEvents
  //（run.* 终态父流，与 TeamService/peer-notices 同源）。需求驱动：扫到 agent 订阅才写快照。
  const agentActivityWatch = createAgentActivityWatch({
    getConfig: () => liveConfigRef.current,
    service: wiring.service,
    parentEvents: runtimeEvents,
    logger,
  });
  agentActivityWatch.start();
  // q-sub-unify-p1 M6：好友边事件桥接上真实 service（install 时注册的 listener 即刻生效）。
  bindAgentEventsService(wiring.service);
  // q-sub-unify-p2 M2（D-1）：静音镜像 warm——逐成员当前 primary session load 入镜像，
  // 覆盖重启后首 run 前窗口（best-effort，空镜像=on fail-open；hook 每 run 兜底 refresh）。
  void warmSubscriptionMuteMirror(wiring.service);
  // q-sub-unify-p2 M6：team-log 端口桥接上真实 service / dataDir / tenantId
  // （install 时插件已拿端口；canRead fail-closed 只订本 team）。
  bindTeamLogService(wiring.service, ctx.dataDir, ctx.tenantId);
  // F3 D1：directory 端口桥接上真实 service / dataDir / 活配置（bindTeamLogService 同位）
  // ——snapshot 组合 nodes 注册表 + roster（viewer canView + present 过滤）+ peers 配置面。
  bindDirectoryService(wiring.service, ctx.dataDir, () => liveConfigRef.current);
  // q-thinking-agent-level-b2：thinking agent 级端口桥接上真实 service（同范式）——
  // 插件读/写 agent 记录 thinkingLevel 单源（sessionLevels 已退役，零副本）。
  bindThinkingAgentService(wiring.service);
  // q-restart-pa：作业元数据持久化 / 重启意图判据的权威 dataDir（进程级单槽，先于任何
  // 作业起步注入；缺省回退 env VESSEL_DATA_DIR）。
  configureBackgroundJobsDataDir(ctx.dataDir);
  registerBashJobDelivery({ service: wiring.service, logger });
  logger.debug('agent.bash_job.delivery_ready', {});
  finalPluginHost.registerTool(wiring.tool);
  // tools-engine P2 批次 3：agent 恒 callback（Team 注册表 / body spawn / SessionStore
  // 状态留 host；内部端点 = 原 handler 闭包）。注册后立即接线，先于 startOwner（spawn
  // 顺序不变式）；喂账本失败只记日志（engine disabled → fail-closed）。
  // q-hc1-member-hire-schema-runtime-gap（HC-1·方案 B）：engine 注册用**放宽副本**
  // （action.enum = owner∪member 并集），避免成员 `agent create` 在 handler 之前被
  // engine 机械 enum 校验拒；宿主面 def 与 owner 行为见 widenAgentEngineEnvelope 注释。
  engineClient.wireTool(widenAgentEngineEnvelope(wiring.tool), callbackRoute('agent'));
  try {
    await engineClient.pushRegistry();
  } catch (error) {
    logger.warn('tools-engine registry push failed (agent)', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
  // 0.55：装配收尾的工具名闸（`agent` 工具是插件装完之后才注册的，所以要在这一句之后）。
  // 内置 / 插件工具名不合规 ⇒ 启动失败并列出全部违规项；外部（MCP）工具名只记 warning。
  for (const warning of assertToolNameLegality(finalPluginHost, 'bootstrap.final').warnings) {
    logger.warn('external tool name is not snake_case; passed through as-is', {
      tool_name: warning.name,
      suggestion: warning.suggestion,
    });
  }
  return {
    wiring,
    noticeBus,
    peerNotices,
    nodeHealthWatch,
    agentActivityWatch,
    federationApply,
    federationSecretsRef,
    feishuTeamId,
    feishuAgentService,
    noticeAgentService,
  };
}

/**
 * agent 装配后半（原 startOwner 之后至 agentControl 组装）：启动即扫恢复 →
 * hub 投影 → canonical 控制面 → owner 端点（headless 不监听）→ agentControl。
 */
export async function finishAgentAssembly(
  ctx: AgentAssemblyContext,
  wiring: AgentServiceWiring,
  owner: MemberStatus,
): Promise<BootstrapResult['agent']> {
  const { headless, logger, dataDir, nodeName, tenantId, updateResumeMarker, startResume } = ctx;
  const { session, sessionControl, runtimeEvents, runStore, eventLog, journalFactory } = ctx.bundle;
  // 0.53：**启动即扫**。gateway / 本地 dispatcher 开始收 RPC 之前，把「进程死亡时还没
  // 变成 run input 的 human 输入」重新投递一次（判据、幂等、上限 8 会话见
  // `AgentService.recoverPendingInputs`：unread + 未 held + 有 session_id + human 源）。
  // 放在 `startOwner()` 之后：成员 EU spawn 时快照父宿主工具列表，恢复出来的 run 要用同一批。
  // headless（`--run` / 管道）是一次性进程：不替别的会话恢复队列，退出时会留半截 run。
  //
  // 0.52 S1c：顺序改成「先发卡、再重放、准入后清标记」——
  // 1) 读 `resume_after_restart` 标记（落盘 SessionState 是唯一权威）；
  // 2) 每个带标记的会话发一张「重启恢复」环境信息卡：一次 `runtime.notice`，
  //    由环境信息通道在下一次请求的用户输入之前注入 ⇒ 同一份文本既进模型上下文，
  //    也在聊天流里渲染成 EnvCard（用户裁定：不是隐藏输入，两边可见一致）；
  // 3) 卡之后才调既有的 `recoverPendingInputs()` 重放**已接受**的输入（最早 ts FIFO）；
  // 4) 卡片落成消息且随请求进了模型上下文之后才清标记（清标记走 RunJournal 单写口）。
  // 任何一步失败都不阻断启动：标记与 unread 条目都还在，下次启动再判（幂等）。
  //
  // q-restart-p1：intent='restart' 标记的 auto-resume（续同一 run）在发卡**之前**提交；
  // 降级出来的普通标记恰好被随后的 node-resume 发卡。node-resume 跳过 intent='restart' 标记。
  // （标记单写口更新 updateResumeMarker 是函数声明，提升在本函数作用域，见 selfRestart 旁。）
  // q-restart-p2b 启动序终定（§11.1）：恢复链（auto-resume→node-resume→recover）延迟到
  // cli.ts 的 liveness sweep **之后**执行（sweep 先把硬崩 stale running 修成 interrupted，
  // auto-resume 再判标记）。重 attach 扫描 / 对账 / background_stopped 诚实化仍在下方先行。
  let runStartupRecovery: (() => Promise<void>) | undefined;
  if (!headless) {
    // q-restart-pa：重 attach 扫描置于对账 / auto-resume **之前**（作业先重 attach 再续 run，
    // 通知流正确）：活过重启的 detached 作业恢复通知槽（完成投递复用 bash-job-delivery 链），
    // 死作业 / pid 复用标 lost；上一进程 exit sweep 杀掉的 live job 清单用于诚实化。
    // 失败不阻断启动（盘上清单还在，下次启动再判）。
    let adoptedJobIds: ReadonlySet<string> | undefined;
    // 诚实化清单 = exit sweep 杀掉的（killed_at_exit）+ 没活下来的（lost：force 杀 /
    // 崩溃 / pid 复用）——凡没活过重启的作业都入 background_stopped 与有疤卡明细。
    let stoppedJobs: Awaited<ReturnType<typeof adoptBackgroundJobs>>['killedAtExit'] = [];
    try {
      const adopt = await adoptBackgroundJobs();
      adoptedJobIds = new Set(adopt.adopted);
      stoppedJobs = [...adopt.killedAtExit, ...adopt.lost];
      if (adopt.adopted.length > 0 || adopt.lost.length > 0 || adopt.killedAtExit.length > 0) {
        logger.info('agent.bash_job.adopt_done', {
          adopted: adopt.adopted.length,
          lost: adopt.lost.length,
          killed_at_exit: adopt.killedAtExit.length,
        });
      }
    } catch (error) {
      logger.warn('agent.bash_job.adopt_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // background_stopped 诚实化（lead 裁定替代路）：有 live job 没活过重启（exit sweep
    // 杀掉 / force 杀 / 崩溃死亡）⇒ 经既有 marker 单写口把 background_stopped 置 true
    // （marker 不加新字段；清单单一真相源在 background-jobs.json，发卡时渲染进有疤卡）。
    // 新进程注册表为空，journal 合并不会把旧值带回来。失败不阻断（卡仍按盘上 marker 渲染）。
    if (stoppedJobs.length > 0) {
      const sessions = new Set(
        stoppedJobs
          .map((record) => record.sessionId)
          .filter((sessionId): sessionId is string => sessionId !== undefined),
      );
      for (const sessionId of sessions) {
        try {
          const state = await session.load(sessionId);
          const marker = state?.resume_after_restart;
          if (state === null || marker === undefined) continue;
          await updateResumeMarker(
            sessionId,
            { run_id: marker.run_id, interrupted_at: marker.interrupted_at },
            (current) => ({ ...current, background_stopped: true }),
          );
        } catch (error) {
          logger.warn('node.resume_marker.background_stopped_failed', {
            session_id: sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    // q-async-job-reconcile：对账孤儿异步作业占位卡，再走队列恢复。作业注册表是
    // 进程内存、占位卡随 inbox 落盘 ⇒ 启动时盘上的 running 卡必属上一进程；重 attach
    // 成功的 jobId 跳过（占位卡保持 running），其余原位回写 lost；quiet 留档不起 run，
    // 与恢复链互不干扰。失败不阻断启动（卡保持 running，下次启动再试）。
    try {
      const reconciled = await wiring.service.reconcileAsyncJobs(
        adoptedJobIds !== undefined ? { adoptedJobIds } : undefined,
      );
      if (reconciled.reconciled > 0 || reconciled.failed > 0) {
        logger.info('agent.async_job.reconcile_done', { ...reconciled });
      }
    } catch (error) {
      logger.warn('agent.async_job.reconcile_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // 恢复链整体延迟执行（runStartupRecovery）：cli.ts 在 liveness sweep 之后调用，
    // 保证 sweep（修 stale running）先于 auto-resume 判标记。内部顺序不变：
    // auto-resume → node-resume 有疤卡 → recoverPendingInputs（skipSessions 防双投）。
    runStartupRecovery = async () => {
      try {
        if (eventLog === undefined) {
          // memory 后端 / 只读执行面没有事件日志：拿不到「卡发过没、准入没」的证据，
          // 不另造一套状态 —— 退回 0.53 的队列重放（不发卡）。
          const recovered = await wiring.service.recoverPendingInputs();
          if (recovered.recovered > 0 || recovered.deferred > 0 || recovered.failed > 0) {
            logger.info('agent.inbox.recover_done', { ...recovered });
          }
        } else {
          // q-restart-p1（§3.2）：auto-resume 先行——intent='restart' 标记的 run 仍
          // interrupted/running 时经 durable 面续**同一 run**（fire-and-forget，收口后
          // 才清标记）；completed 静默清；failed/cancelled/缺失/hardStop/attempts 超限
          // 降级普通标记，由下面 node-resume 发卡。先 submit 后重放（recoverPendingInputs），
          // scheduler 串行消化；headless 不进此分支（一次性进程不替别的会话续跑）。
          // q-restart-p2b：auto-resume 接管的会话集合——recoverPendingInputs 跳过这些会话
          // 的重放（防与续跑 run 抢单 run 守卫 / 双点火）；输入留 inbox 由续跑 run 拾取。
          let autoResumedSessions: ReadonlySet<string> = new Set();
          // q-read-metadata-a V1：resume 链共享单扫——枚举全会话取 resume 元数据**一次**
          // （头部快路径免整壳 load；旧壳退回整份 parse），auto-resume 与 node-resume 共用
          // 这一份结果，消掉原来两轮各扫一遍的 ×2 整壳放大。扫描失败 ⇒ undefined ⇒ 两轮
          // 各自退回自扫（fail-safe，不阻断启动）。
          let resumePrescan: Awaited<ReturnType<typeof scanResumeMeta>> | undefined;
          try {
            resumePrescan = await scanResumeMeta(session, {
              warn: (event, meta) => logger.warn(event, meta),
            });
          } catch (error) {
            logger.warn('node.resume_scan.failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          if (runStore !== undefined) {
            try {
              const autoResume = await resumeInterruptedRuns({
                session,
                prescan: resumePrescan,
                runStatus: async (runId) => (await runStore.load(runId))?.status,
                startResume,
                hardStop: (sessionId) => wiring.service.sessionHardStop(sessionId) !== undefined,
                updateMarker: updateResumeMarker,
                clearRegistry: (sessionId) => ctx.bundle.resumeMarkers.clear(sessionId),
                armRegistry: (sessionId, marker) => {
                  ctx.bundle.resumeMarkers.arm(sessionId, marker);
                },
                // q-restart-p2b：逃生门（node.drain.auto_resume，缺省 true）。
                autoResume: ctx.config.node?.drain?.autoResume !== false,
                warn: (event, meta) => logger.warn(event, meta),
                info: (event, meta) => logger.info(event, meta),
              });
              autoResumedSessions = new Set(autoResume.resumed);
              if (autoResume.found > 0) {
                logger.info('node.auto_resume.done', { ...autoResume });
              }
            } catch (error) {
              // auto-resume 扫描失败不阻断启动：标记仍在盘上，下次启动再试。
              logger.warn('node.auto_resume.failed', {
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          const restarted = createNodeResumer({
            session,
            prescan: resumePrescan,
            eventLog,
            // R1（stop-epoch-restart-notice）：本世代 started_at = 本进程 pid 记录里的
            // started_at（与 gateway.shutdown 世代校验同一个值）；读不到 ⇒ 卡里不出该行。
            generationStartedAt: async () =>
              (await readOwnGatewayPidRecord(dataDir, 'node'))?.started_at,
            // q-restart-pa：被杀 live job 清单入有疤卡（background_stopped 诚实化的明细面）。
            backgroundJobs: stoppedJobs.map((record) => ({
              job_id: record.jobId,
              command: record.command,
              ...(record.sessionId !== undefined ? { session_id: record.sessionId } : {}),
            })),
            // q-restart-p2b：逃生门同口径——auto_resume=false 时不跳过任何标记（全发卡）。
            autoResume: ctx.config.node?.drain?.autoResume !== false,
            // q-env-notice-dedup P3（B-1）：跨重启工具面差入 restart 卡摘要行。
            // 经 service.toolSurface 真实注册路径取数（活体实读 / 无活体按 spawn 同一套
            // 推导），与 EU 请求 pin 同源；答不出 ⇒ undefined ⇒ 不出行（未知 ≠ 变更）。
            currentToolsCount: async (sessionId) => {
              const members = await wiring.service.list();
              const record = members.find((member) => member.session_id === sessionId);
              if (record === undefined) return undefined;
              return wiring.service.toolSurface(record.id)?.length;
            },
            announce: (sessionId, text) => wiring.service.announceEnvironmentCard(sessionId, text),
            // 清标记：只清「还是同一份标记」的那一个；拷贝里去掉该字段，
            // 落盘仍走 RunJournal（`saveSessionState` 是 SessionState 的唯一写口）。
            clearMarker: async (sessionId, marker) => {
              const state = await session.load(sessionId);
              if (state === null) return false;
              if (!sameRestartMarker(state.resume_after_restart, marker)) return false;
              const { resume_after_restart: _cleared, ...rest } = state;
              const journal = journalFactory.transient({
                runId: 'manual',
                events: runtimeEvents,
                sessionId,
              });
              await journal.saveSessionState(rest);
              return true;
            },
            replay: async () => {
              const recovered = await wiring.service.recoverPendingInputs({
                skipSessions: autoResumedSessions,
              });
              return { recovered: recovered.recovered, sessions: recovered.sessions };
            },
            // P0-run-stops P3 僵尸标记判据的另一半：会话已完成。与 announce 的
            // `no_member` 原因联合成立时，node-resume 经 clearMarker（单写口）清掉
            // 永远不可能准入的标记（headless CLI 会话遗留），不再只增不减。
            unrecoverable: async (sessionId) => {
              const state = await session.load(sessionId);
              return state !== null && state.status === 'completed';
            },
            warn: (event, meta) => logger.warn(event, meta),
          });
          const report = await restarted.beginResume();
          markStartup('agent.resume');
          if (report.marked > 0 || report.replayed_inputs > 0) {
            logger.info('agent.resume.recover_done', {
              marked: report.marked,
              announced: report.announced,
              deduped: report.deduped,
              skipped: report.skipped,
              replayed_inputs: report.replayed_inputs,
              replayed_sessions: report.replayed_sessions,
              // P0-run-stops P4：per-session skip 原因聚合（只扩日志内容）——
              // skipped=9 这种读数必须能直接看出「为什么」，不用回去翻代码。
              ...(report.skipped > 0
                ? {
                    skipped_sessions: report.marks
                      .filter((mark) => mark.card === 'skipped')
                      .map((mark) => ({
                        session_id: mark.session_id,
                        reason: mark.skip_reason ?? 'unknown',
                      })),
                  }
                : {}),
            });
          }
          // 准入是异步的（要等下一轮请求真的发出）：不阻塞启动，只在后台收尾清标记。
          void restarted.whenSettled().then((final) => {
            if (final.cleared.length > 0 || final.settle === 'timeout') {
              logger.info('agent.resume.settle_done', {
                cleared: final.cleared,
                settle: final.settle,
                marked: final.marked,
              });
            }
          });
        }
        // q-agent-self-close-deferred：启动对账——auto-resume / recoverPendingInputs 之后，
        // pending_close 记录无活轮即真 close（续轮起跳已 re-arm，轮末钩子收口）；失败不阻断启动。
        await wiring.service.reconcilePendingCloses();
      } catch (error) {
        // 恢复失败不阻断启动：条目仍是 unread，标记仍落盘，下次启动再试。
        logger.warn('agent.inbox.recover_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
  }

  // S5：hub 目录投影（node → hub 出站快照）。
  const hubRuntime = await createHubRuntime({
    service: wiring.service,
    // S6：真实 TeamService 作为 hub 指针源（只带 team_id / kind / message_id）。
    teamSource: wiring.team,
    nodeName,
    logger,
  });

  // owner 端点与 gateway 共用同一 canonical 控制面适配器。
  // CREATE-0.39 §2.1：mode=both 的 git restore 需要 agent 所属 Team 的 workspace。
  const agentControlLike = createAgentControl(wiring.service, tenantId, {
    resolveWorkspace: async (agentId: string) => {
      const status = await wiring.service.identify(agentId);
      const teamId = status?.team_id;
      return teamId === undefined ? undefined : wiring.teamStore.get(teamId)?.workspace;
    },
  });
  // 0.34 Stage 3：CLI / TUI / gateway 的所有 delete 入口共用同一个前置钩子。
  sessionControl.setDetachSession((sessionId) => wiring.service.detachSession(sessionId));
  let ownerServer: AgentOwnerServer | undefined;
  // owner 端点只服务交互 REPL / serve 的 CLI attach；headless（`--run` / 管道）
  // 是一次性进程，不监听端口。AgentService / Team 仍在进程内可用。
  if (!headless) {
    try {
      ownerServer = await startAgentOwnerServer({
        control: agentControlLike,
        sessionFor: () => session,
        teams: wiring.team,
        ownerId: wiring.ownerId,
        dataDir,
        tenantId,
        logger,
      });
    } catch (error) {
      // 同一 dataDir 已有 owner 时第二个 REPL 仍可用进程内工具；
      // CLI attach 保持在原 owner 上。
      console.warn(
        `⚠ agent owner endpoint unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const agentControl: BootstrapResult['agent'] = {
    service: wiring.service,
    team: wiring.team,
    owner,
    ownerId: wiring.ownerId,
    ...(ownerServer !== undefined ? { ownerServer } : {}),
    hubControl: hubRuntime.hubControl,
    control: agentControlLike,
    applyDefaultModel: wiring.applyDefaultModel,
    // q-restart-p2b 启动序终定：恢复链延迟到 cli.ts liveness sweep 之后调用（§11.1）。
    ...(runStartupRecovery !== undefined ? { runStartupRecovery } : {}),
    dispose: async () => {
      await ownerServer?.stop();
      // 回收定时器必须先停：否则 drain 期间 sweep 仍可能回收正要收口的 agent。
      wiring.stopSweep();
      // 成员轮必须在 tenant eventLog 关闭前收口：否则尾部事件 append 会被
      // `session_event_log_closed` 拒绝，子会话审计缺尾。
      await wiring.service.drain({ timeoutMs: 5000 });
      // Team 退订后再 flush 日志写链，避免关闭期间又追加系统消息。
      wiring.team.dispose();
      await wiring.teamStore.flush();
      await wiring.conversationStore?.flush();
      await wiring.service.flushSnapshot();
    },
  };
  return agentControl;
}
