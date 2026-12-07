/**
 * Runtime（Stage 4，ADR-098 C4）：per-node 的无状态执行框架。
 *
 * 只持有装配期注册的 tenant profile（配置/引用，不是 live 实例）与按
 * `(tenantId, sessionId)` 的执行单元目录（工厂缓存，条目由 ControlPlane retire）。
 * 不持 Session / Run / WorkingContext / lease / RunRecordStore；不做 I/O、
 * 不启定时器、不感知 Scheduler / Team / Inbox。
 *
 * @module @vessel-agent/core/runtime
 */

import { MemoryWorkingContext } from '../context/index.js';
import { noopLogger } from '../logging.js';
import type { ContextSummarizer, WorkingContext } from '../types/context.js';
import type { EventStream, SessionEventReadPort } from '../types/event.js';
import type { LeaseGrant, LeaseServicePort } from '../types/lease.js';
import type { TerminationPolicy, UsageLimits, UsagePricing } from '../types/limits.js';
import type { Logger } from '../types/logging.js';
import type {
  ExecutionUnitOptions,
  Plugin,
  PluginHost,
  RuntimePermissionConfig,
} from '../types/plugin.js';
import type { LLMProvider } from '../types/provider.js';
import type { SessionStore } from '../types/session.js';
import { ExecutionUnit } from './execution-unit.js';
import type { RunJournalFactory } from './run-journal.js';

/** 装配期注册的 tenant 配置；字段是配置/引用，不是 live 实例，也不是 Session。 */
export interface TenantRuntimeProfile {
  tenantId: string;
  providerFactory: () => LLMProvider;
  model: string;
  /**
   * model-registry D4 接缝：把 ModelRef（undefined = 默认模型）解析成 provider +
   * wire model。注入时 materializeOptions 的 provider/model 取解析结果；缺省走
   * legacy providerFactory() + model 路径。core 只调注入函数，不解析厂商语义。
   */
  resolveModel?: (ref: string | undefined) => { provider: LLMProvider; model: string };
  /** 引用；安装仍发生在 EU 构造（装配层可用 wrapper 绑定插件配置） */
  plugins: readonly Plugin[];
  /** 默认 MemoryPluginHost；tenant 策略宿主由 Assembly 提供 */
  pluginHostFactory?: () => PluginHost;
  limits?: UsageLimits;
  termination?: TerminationPolicy;
  /** opt-in 用量计价（按模型查表）；缺省不累计 `totalCost`。 */
  pricing?: UsagePricing;
  includeReasoning?: boolean;
  /**
   * 思考流活配置端口（q-reasoning-truth-source-unify；envCadence/envChannel 同族）。
   * 装配层注入 `() => includeReasoningFor(getLiveConfig() ?? config)`；EU 每请求求值
   * ⇒ 热改 ui.showReasoning 下一请求生效。缺省不注入 ⇒ 回落静态 includeReasoning。
   */
  resolveIncludeReasoning?: () => boolean;
  /** 传输层 / 过载重试策略；缺省 = `DEFAULT_PROVIDER_RETRY_POLICY`（runtime/provider-retry.ts）。 */
  retry?: import('../types/provider.js').ProviderRetryPolicy;
  /**
   * 空响应兜底策略（q-empty-response）；缺省不注入 ⇒ loop 内置缺省（启用、nudge 重试 2 次）。
   * 装配层从 `empty_response` 配置段映射（src/empty-response-settings.ts）。
   */
  emptyResponse?: import('../types/provider.js').EmptyResponsePolicy;
  /**
   * 视觉的**运行期设置**（0.56；kill switch / 单请求张数 / 精度意图）。
   *
   * 能力不在这里：问 `provider.vision`（插件的 `VisionBackend`）。缺省 = 支持即直通。
   */
  vision?: import('../types/vision.js').VisionSettings;
  /**
   * 环境信息检测节奏端口（见 `ExecutionUnitOptions.envCadence`）；
   * 缺省不注入 ⇒ producer 恒按 request 观察（零回归）。
   */
  envCadence?: (scope: string) => import('../types/env-cadence.js').EnvCadence;
  /**
   * 环境信息投递通道端口（见 `ExecutionUnitOptions.envChannel`；P2 轴 C）；
   * 缺省不注入 ⇒ producer 恒 model+ui（零回归）。
   */
  envChannel?: (scope: string) => import('../types/env-cadence.js').EnvChannel;
  context: {
    maxTokens?: number;
    autoCompact?: boolean;
    summarizer?: ContextSummarizer;
    /**
     * 工具结果压缩白名单（q-tool-result-whitelist；additive）。
     * 缺省不注入 ⇒ core 内置默认（inbox read + agent read）；显式 [] ⇒ 关闭。
     * 构造期注入，重启生效（同 agent.teamMemberLimit 先例）。
     */
    toolResultWhitelist?: readonly import('../types/context.js').ToolResultWhitelistRule[];
    /**
     * 请求组成快照开关（q-context-composition；additive）。
     * 缺省/true = 每请求落 `context.composition`；false = 关闭。构造期注入，重启生效。
     */
    compositionRecord?: boolean;
  };
  systemPrompt?: string;
  permission?: RuntimePermissionConfig;
  /** 铁律 1：持久端口只到 Runtime 工厂层；EU 只经 journal 写入。 */
  journalFactory: RunJournalFactory;
}

/** 每次 getOrCreate 的请求；tenant + binding/session 标识 + per-binding 覆盖。 */
export interface ExecutionUnitRequest {
  tenantId: string;
  /** EU 目录键（Stage 3 起会话唯一） */
  sessionId: string;
  /** 成员 / owner 身份；与已有 EU 不一致时拒绝复用 */
  agentId?: string;
  /** EU 只读历史 */
  session?: SessionStore;
  /** per-EU 观察流（tenant 或 member） */
  events: EventStream;
  /** EU 只读历史（0.54 stop-write：类型上没有 `append`，读路径写不进去） */
  eventLog?: SessionEventReadPort;
  /**
   * 0.56 ctx-recall：会话目录根（`<dataDir>/sessions`），压缩索引的落点。
   *
   * 与 `eventLog` 并列而不是塞进 `overrides`：它不是「覆盖 profile 的某个配置」，
   * 而是一个**路径事实**（索引文件写在哪）。
   */
  compactionIndexDir?: string;
  leaseService?: LeaseServicePort;
  bindingLease?: LeaseGrant;
  /** 成员 body 自有宿主（白名单工具/桥接 hook）；缺省用 profile 的工厂 */
  pluginHost?: PluginHost;
  /** 覆盖 profile 的插件引用；成员传空数组避免重复安装 tenant 插件 */
  plugins?: readonly Plugin[];
  limits?: UsageLimits;
  termination?: TerminationPolicy;
  includeReasoning?: boolean;
  /** 覆盖 profile 的传输层重试策略（成员可单独放宽 / 关闭）。 */
  retry?: import('../types/provider.js').ProviderRetryPolicy;
  logger?: Logger;
  /** 成员 RoleAware 包装 */
  contextFactory?: (init: { sessionId: string }) => WorkingContext;
  overrides?: Partial<
    Pick<
      ExecutionUnitOptions,
      'model' | 'systemPrompt' | 'permission' | 'selfCard' | 'contextPressureHint' | 'agentId'
    >
  >;
  /**
   * 0.51：本 EU 的成员 cwd，原样透传到 `ExecutionUnitOptions.cwd`（→ `ToolContext.cwd`）。
   *
   * 不放进 `overrides`：那组字段是「覆盖 tenant profile 的同一份配置」，而 profile 里
   * 从来没有 cwd —— cwd 是**成员**属性，不是被覆盖的 tenant 默认值。
   */
  cwd?: string;
  /**
   * 批③（additive）：本 EU 成员的**显式**工作区绑定（批② `MemberRecord.activeWorkspace`），
   * 原样透传到 `ExecutionUnitOptions.activeWorkspace`（→ `ToolContext.activeWorkspace`）。
   * 与 `cwd` 同款：成员属性，不放进 `overrides`。缺省＝未绑定（写类越根保护不启用）。
   */
  activeWorkspace?: string;
}

/** 同一 (tenant, session) 已绑定到另一个 agent。 */
const BINDING_CONFLICT = 'execution_unit_binding_conflict';
/** 同一 tenant 注册了不同 profile。 */
const PROFILE_CONFLICT = 'tenant_profile_conflict';
/** getOrCreate 前 tenant 未注册 profile。 */
const PROFILE_MISSING = 'tenant_profile_not_registered';

function unitKey(tenantId: string, sessionId: string): string {
  return `${tenantId}\0${sessionId}`;
}

/** per-node 无状态 Runtime：tenant profile 注册表 + EU 工厂缓存。 */
export class Runtime {
  private readonly profiles = new Map<string, TenantRuntimeProfile>();
  private readonly units = new Map<string, ExecutionUnit | Promise<ExecutionUnit>>();
  private readonly logger: Logger;

  constructor(opts: { logger?: Logger } = {}) {
    this.logger = opts.logger ?? noopLogger;
  }

  /** 注册 tenant profile；同一 profile 幂等，同一 tenant 不同 profile 抛错。 */
  registerProfile(profile: TenantRuntimeProfile): void {
    const existing = this.profiles.get(profile.tenantId);
    if (existing === undefined) {
      this.profiles.set(profile.tenantId, profile);
      return;
    }
    if (existing === profile) return;
    throw new Error(`${PROFILE_CONFLICT}: ${profile.tenantId}`);
  }

  /**
   * 取或创建 `(tenantId, sessionId)` 的 ExecutionUnit。
   *
   * 单飞：并发调用只创建一次；已有 EU 但 `agentId` 不一致时拒绝复用，
   * 不静默串台。
   */
  async getOrCreateExecutionUnit(req: ExecutionUnitRequest): Promise<ExecutionUnit> {
    const profile = this.profiles.get(req.tenantId);
    if (profile === undefined) throw new Error(`${PROFILE_MISSING}: ${req.tenantId}`);

    const key = unitKey(req.tenantId, req.sessionId);
    const existing = this.units.get(key);
    if (existing !== undefined) {
      const unit = await existing;
      this.assertBinding(unit, req.agentId);
      return unit;
    }

    const creation = ExecutionUnit.create(this.materializeOptions(profile, req)).then(
      (unit) => {
        this.units.set(key, unit);
        return unit;
      },
      (error: unknown) => {
        this.units.delete(key);
        throw error;
      },
    );
    this.units.set(key, creation);
    return creation;
  }

  /** 已解析的 EU；仍在创建中或不存在时返回 undefined。 */
  getExecutionUnit(key: { tenantId: string; sessionId: string }): ExecutionUnit | undefined {
    const entry = this.units.get(unitKey(key.tenantId, key.sessionId));
    if (entry === undefined || entry instanceof Promise) return undefined;
    return entry;
  }

  /**
   * q-model-live-switch P2：按当前 registry 快照解析 ref 的 routing 身份指纹。
   *
   * 只调 profile.resolveModel 取 wrapper 的 routingFingerprint（delegating wrapper
   * 构造不建 provider 实例、不解密凭证），**不创建 / 不触碰任何 EU**。解析失败
   * （dangling ref / 凭证错误）⇒ undefined，调用方据此跳过对账（抢救径另治）。
   * 缺省 resolveModel / 未挂指纹（legacy providerFactory 路径）⇒ undefined。
   */
  resolveRoutingFingerprint(tenantId: string, ref: string | undefined): string | undefined {
    const profile = this.profiles.get(tenantId);
    if (profile?.resolveModel === undefined) return undefined;
    try {
      return profile.resolveModel(ref).provider.routingFingerprint;
    } catch {
      // benign: 解析失败 = 该 ref 当前不可路由；对账跳过，fail-loud 由 spawn/抢救径承担。
      return undefined;
    }
  }

  /** 幂等 retire：dispose 并移除目录条目；创建失败 / dispose 失败不抛出。 */
  async retireExecutionUnit(key: { tenantId: string; sessionId: string }): Promise<void> {
    const mapKey = unitKey(key.tenantId, key.sessionId);
    const entry = this.units.get(mapKey);
    if (entry === undefined) return;
    this.units.delete(mapKey);
    try {
      const unit = await entry;
      await unit.dispose();
    } catch {
      // 工厂缓存条目已移除；创建/dispose 失败由调用方观测，不在 retire 重复抛出。
    }
  }

  /** 诊断 / 探针用：已解析的 EU 快照。 */
  listExecutionUnits(): readonly ExecutionUnit[] {
    const units: ExecutionUnit[] = [];
    for (const entry of this.units.values()) {
      if (!(entry instanceof Promise)) units.push(entry);
    }
    return units;
  }

  /** 诊断 / 探针用：已注册 tenant 数。 */
  get profileCount(): number {
    return this.profiles.size;
  }

  private assertBinding(unit: ExecutionUnit, requestedAgentId?: string): void {
    if (requestedAgentId === undefined) return;
    if (unit.agentId !== requestedAgentId) {
      throw new Error(`${BINDING_CONFLICT}: ${requestedAgentId}`);
    }
  }

  private materializeOptions(
    profile: TenantRuntimeProfile,
    req: ExecutionUnitRequest,
  ): ExecutionUnitOptions {
    const overrides = req.overrides;
    const agentId = req.agentId ?? overrides?.agentId;
    const systemPrompt = overrides?.systemPrompt ?? profile.systemPrompt;
    const permission = overrides?.permission ?? profile.permission;
    // model-registry D4：注入 resolveModel 时 provider/model 取解析结果；
    // 缺省时下面两行与 legacy 路径逐字等价。
    const resolved = profile.resolveModel?.(overrides?.model);
    return {
      provider: resolved !== undefined ? resolved.provider : profile.providerFactory(),
      model: resolved !== undefined ? resolved.model : (overrides?.model ?? profile.model),
      contextFactory: req.contextFactory ?? this.defaultContextFactory(profile),
      events: req.events,
      limits: req.limits ?? profile.limits ?? {},
      // 缺省不设累计上限：交互 run 靠自动压缩 / 模型自然停止 / 用户中断收口。
      termination: req.termination ?? profile.termination ?? {},
      ...(profile.pricing !== undefined ? { pricing: profile.pricing } : {}),
      plugins: req.plugins !== undefined ? [...req.plugins] : [...profile.plugins],
      journalFactory: profile.journalFactory,
      logger: req.logger ?? this.logger,
      ...(req.session !== undefined ? { session: req.session } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(permission !== undefined ? { permission } : {}),
      ...(req.pluginHost !== undefined
        ? { pluginHost: req.pluginHost }
        : profile.pluginHostFactory !== undefined
          ? { pluginHost: profile.pluginHostFactory() }
          : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      // q-reasoning-truth-source-unify（G1）：req 显式 override > 活端口 > profile 静态快照。
      // override 时**不透传端口**（结构性抑制）：EU 侧无法区分静态值来自 req 还是 profile，
      // 优先级必须在这里保证，否则活端口每请求求值会吞掉 req 显式 override。
      ...(req.includeReasoning !== undefined
        ? { includeReasoning: req.includeReasoning }
        : profile.resolveIncludeReasoning !== undefined
          ? { resolveIncludeReasoning: profile.resolveIncludeReasoning }
          : profile.includeReasoning !== undefined
            ? { includeReasoning: profile.includeReasoning }
            : {}),
      ...(req.retry !== undefined
        ? { retry: req.retry }
        : profile.retry !== undefined
          ? { retry: profile.retry }
          : {}),
      // 0.56：视觉运行期设置（能力在 provider.vision 上，由插件挂）。
      ...(profile.vision !== undefined ? { vision: profile.vision } : {}),
      ...(profile.emptyResponse !== undefined ? { emptyResponse: profile.emptyResponse } : {}),
      // 注入粒度框架：notice producer 的检测节奏端口（缺省不注入 ⇒ 恒 request）。
      ...(profile.envCadence !== undefined ? { envCadence: profile.envCadence } : {}),
      ...(profile.envChannel !== undefined ? { envChannel: profile.envChannel } : {}),
      // q-tool-result-whitelist：构造期注入（重启生效）；缺省不注入 ⇒ core 内置默认。
      ...(profile.context.toolResultWhitelist !== undefined
        ? { toolResultWhitelist: [...profile.context.toolResultWhitelist] }
        : {}),
      // q-context-composition：构造期注入（重启生效）；缺省不注入 ⇒ EU 默认开。
      ...(profile.context.compositionRecord !== undefined
        ? { compositionRecord: profile.context.compositionRecord }
        : {}),
      ...(overrides?.selfCard !== undefined ? { selfCard: overrides.selfCard } : {}),
      ...(overrides?.contextPressureHint !== undefined
        ? { contextPressureHint: overrides.contextPressureHint }
        : {}),
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      ...(req.activeWorkspace !== undefined ? { activeWorkspace: req.activeWorkspace } : {}),
      ...(req.eventLog !== undefined ? { eventLog: req.eventLog } : {}),
      ...(req.compactionIndexDir !== undefined
        ? { compactionIndexDir: req.compactionIndexDir }
        : {}),
      ...(req.leaseService !== undefined ? { leaseService: req.leaseService } : {}),
      ...(req.bindingLease !== undefined ? { bindingLease: req.bindingLease } : {}),
    } satisfies ExecutionUnitOptions;
  }

  private defaultContextFactory(
    profile: TenantRuntimeProfile,
  ): (init: { sessionId: string }) => WorkingContext {
    const config = profile.context;
    return ({ sessionId }) => {
      const context = new MemoryWorkingContext({
        ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
        ...(config.autoCompact !== undefined ? { autoCompact: config.autoCompact } : {}),
        ...(config.summarizer !== undefined ? { summarizer: config.summarizer } : {}),
        // q-tool-result-whitelist：原样透传（undefined ⇒ 消费点走内置默认）。
        ...(config.toolResultWhitelist !== undefined
          ? { toolResultWhitelist: [...config.toolResultWhitelist] }
          : {}),
      });
      context.setSessionId(sessionId);
      return context;
    };
  }
}
