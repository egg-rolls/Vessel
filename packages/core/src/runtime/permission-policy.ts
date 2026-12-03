/**
 * 权限策略（ADR-026/029）——工具执行前的权限判定。
 * 从 ExecutionUnit 抽出（ADR-033 编排逻辑外推），保持单一职责。
 * @module @vessel-agent/core/runtime
 */

import { randomUUID } from 'node:crypto';
import { getPiiVault } from '../pii/vault.js';
import type { EventStream, RunEvent } from '../types/event.js';
import type { RuntimePermissionConfig } from '../types/plugin.js';
import type { ToolContext, ToolDefinition } from '../types/tool.js';

/**
 * 始终免确认的非阻塞工具（E7 不变量，perm-F3 单一真源）。
 *
 * `ask` / `notify` 是人机通道本身：非阻塞、无副作用，给通道加确认 = 自锁
 * （headless 下无人批 ⇒ run 挂死）。四处消费**同一份**名单，禁止各写副本：
 * - 装配层强制并入 autoApprove（`src/runtime/tenant-runtime-factory.ts`
 *   `resolveRuntimePermission`）；
 * - 成员 wiring 同源并入（`src/runtime/bootstrap.ts`，q-arch-review-p1 c4 归并）；
 * - 运行期 `hitsNeverExact` 豁免（本文件）——never exact 不得降级它们；
 * - 写入面 guard（`src/data/permission-store.ts` `applyToolPolicy`）——
 *   拒绝把 ask/notify 设成 never，防展示与运行期漂移。
 */
export const NON_BLOCKING_TOOLS: readonly string[] = ['ask', 'notify'];

/**
 * 权限请求超时（0.11.1，DECISION-022 §2.2）。
 *
 * 超时是致命的：调用方必须终止 run，不得把它当作普通工具错误回给模型重试。
 * 0.13（DECISION-024 Addendum A）：默认无限等待，只有显式正数 `timeoutMs` 才产生该错误。
 */
export class PermissionTimeoutError extends Error {
  /** 稳定错误码，供事件 / 调用方判定 */
  readonly code = 'permission_timeout' as const;

  constructor(message = 'Permission request timed out') {
    super(message);
    this.name = 'PermissionTimeoutError';
  }
}

/**
 * 权限等待被取消（0.13，DECISION-024 §2.3）。
 *
 * 与 `PermissionTimeoutError` 区分：取消不是 `permission_timeout`，run 按取消收尾；
 * 错误名沿用原生 abort 语义（`AbortError`），message 取 `signal.reason`。
 */
export class PermissionAbortedError extends Error {
  /** 稳定错误码：取消（非超时） */
  readonly code = 'permission_cancelled' as const;

  constructor(reason?: unknown) {
    const message =
      reason instanceof Error
        ? reason.message
        : typeof reason === 'string' && reason.length > 0
          ? reason
          : 'Permission request cancelled';
    super(message);
    this.name = 'AbortError';
  }
}

/**
 * scoped never 键命中判定（纯函数，键派生**单一真源**）。
 *
 * q-mcp-write-ask-runtime-bypass（方案 A）：从 `PermissionPolicy.hitsNeverScoped`
 * 抽出导出，core authorize 与 agent 成员包装层（`packages/agent/src/runtime.ts`
 * `autoApproved`）共消费同一份派生逻辑，防第二份副本漂移（L-011 同源教训）。
 *
 * 派生规则（与 CONTRACT-tool-policy-ui §1 / q-mcp-config-write-surface 一致）：
 * - args 必须是对象（非 null / 非数组）；
 * - `args.action` 为字符串 ⇒ 查 `${toolName}.${action}`（如 `agent.close`）；
 * - `args.op === 'rpc'` 且 `args.method` 为字符串 ⇒ 查 `${toolName}.${method}`
 *   （vessel 单控制面工具的子动作 = rpc method，如 `vessel.mcp.set-server`）。
 * 未配置时零开销。本函数只判键命中，**不判来源降级语义**——scoped 只降 auto
 * 来源的 allow（工具显式 allow 保持）仍由 authorize 决定。
 */
export function neverScopedHit(
  toolName: string,
  args: unknown,
  neverSet: ReadonlySet<string>,
): boolean {
  if (neverSet.size === 0) return false;
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  const action = record.action;
  if (typeof action === 'string' && neverSet.has(`${toolName}.${action}`)) {
    return true;
  }
  if (record.op === 'rpc' && typeof record.method === 'string') {
    return neverSet.has(`${toolName}.${record.method}`);
  }
  return false;
}

/**
 * 工具执行前的权限判定器。持有 remember-always 状态（跨 run，与运行时生命周期一致）。
 */
export class PermissionPolicy {
  private defaultDecision: 'allow' | 'ask';
  /**
   * 自动放行键（工具名或 `${tool.name}.${action}`）。exact 工具名把 ask 升级为 allow；
   * scoped 键只升级 auto 来源的 ask（perm-F2 对称读，见 `hitsAutoScoped`）。
   */
  private autoApprove: Set<string>;
  /**
   * 自动放行的例外键（工具名或 `${tool.name}.${action}`）。exact 工具名把任何 allow
   * 降级为 ask；scoped 键只降级 auto 来源的 allow（显式工具 allow 保持）。
   */
  private neverAutoApprove: Set<string>;
  private approved: Set<string>;
  /** 显式正数超时；undefined = 无限等待（Addendum A） */
  private readonly timeoutMs?: number;
  /**
   * 事件发布出口（0.18：ExecutionUnit 注入以先落盘再发布；缺省直接发布）。
   * q-pii-plug G3：additive 可选 `persistData`（journal 落盘副本分离，llm.request
   * 先例）——活事件 `data` 不变，只有落盘副本可被 producer 遮蔽。
   */
  private readonly emit: (event: RunEvent, options?: { persistData?: unknown }) => void;
  /** 累计等待用户授权的时长（毫秒）；终止判定把它从 elapsed 中扣除。 */
  private pausedMsTotal = 0;

  constructor(
    private events: EventStream,
    config?: RuntimePermissionConfig,
    emit?: (event: RunEvent, options?: { persistData?: unknown }) => void,
  ) {
    this.emit = emit ?? ((event) => this.events.publish(event));
    this.defaultDecision = config?.default ?? 'allow';
    this.autoApprove = new Set(config?.autoApprove ?? []);
    this.neverAutoApprove = new Set(config?.neverAutoApprove ?? []);
    this.approved = new Set();
    const timeoutMs = config?.timeoutMs;
    this.timeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : undefined;
  }

  /** 累计等待用户授权的时长（毫秒），供终止判定从 `max_runtime` 中扣除。 */
  get pausedMs(): number {
    return this.pausedMsTotal;
  }

  /** 每次 run 开始时重置等待统计；策略实例跨 run 复用，不能把上一次的等待带入下一次。 */
  resetPausedMs(): void {
    this.pausedMsTotal = 0;
  }

  /**
   * 就地替换规则（热应用）。策略实例跨 run 存活，配置变更后无需重建 runtime：
   * 下一轮工具调用即按新规则判定。`default` 缺省时保持当前判定。
   * 已记住的 "always"（`approved`）不受影响——那是用户在本进程里做出的决定。
   */
  replaceRules(
    config: Pick<RuntimePermissionConfig, 'default' | 'autoApprove' | 'neverAutoApprove'>,
  ): void {
    if (config.default !== undefined) this.defaultDecision = config.default;
    this.autoApprove = new Set(config.autoApprove ?? []);
    this.neverAutoApprove = new Set(config.neverAutoApprove ?? []);
  }

  /** 当前规则快照（诊断 / 通知用）。 */
  snapshotRules(): {
    default: 'allow' | 'ask';
    autoApprove: string[];
    neverAutoApprove: string[];
  } {
    return {
      default: this.defaultDecision,
      autoApprove: [...this.autoApprove],
      neverAutoApprove: [...this.neverAutoApprove],
    };
  }

  /**
   * 判定并放行/拒绝工具执行。允许则正常返回；拒绝则抛错。
   * - 工具自带 checkPermission → 用工具的判定；若返回 `ask`，仍受 autoApprove /
   *   已记住（always）约束，命中则放行，否则由本策略统一发一次请求；
   * - 未声明 → 默认策略：default='ask'（且非 autoApprove/已记住）走事件流确认。
   *   库默认 'allow'（不确认），交互模式由 app 层传 permission.default='ask' 开启。
   */
  async authorize(tool: ToolDefinition, args: unknown, ctx: ToolContext): Promise<void> {
    let decision: 'allow' | 'deny' | 'ask';
    // 判定来源：'tool' = 工具 checkPermission 的显式判定；'auto' = autoApprove / default / remember。
    let source: 'tool' | 'auto';
    if (tool.checkPermission) {
      decision = await tool.checkPermission(args, ctx);
      source = 'tool';
      // 工具要求确认时，autoApprove / remember-always 仍是用户已表达过的意图。
      if (decision === 'ask' && (this.autoApprove.has(tool.name) || this.approved.has(tool.name))) {
        decision = 'allow';
        source = 'auto';
      }
    } else if (
      this.defaultDecision === 'allow' ||
      this.autoApprove.has(tool.name) ||
      this.approved.has(tool.name)
    ) {
      decision = 'allow';
      source = 'auto';
    } else {
      decision = 'ask';
      source = 'auto';
    }

    // perm-F2（q-arch-review-p1 c1）：scoped auto_approve 的对称读路径。
    // `${tool.name}.${action}` 命中 autoApprove 时把 auto 来源的 ask 升级为 allow——
    // 镜像 hitsNeverScoped 的语义与限制（b321aaf2 口径）：只作用于 auto 来源，
    // 工具 checkPermission 的显式 ask 保持（与 scoped never 不降级显式 allow 对称）。
    // 升级发生在 never 判定**之前**：同键同时配了 scoped auto 与 scoped never 时 never 赢。
    if (decision === 'ask' && source === 'auto' && this.hitsAutoScoped(tool, args)) {
      decision = 'allow';
    }

    // 0.27 / CONTRACT-tool-policy-ui §1：neverAutoApprove 的 exact 与 scoped 语义不同。
    // - exact 工具名（`read` / `agent`）：把**任何** allow 降级为 ask，强制确认才生效；
    // - scoped `${tool.name}.${action}`（`agent.close`）：只降级 auto 来源的 allow，
    //   工具 checkPermission 的显式 allow 保持——例如关自己的 contractor 不需要批准，
    //   而 peer close 经 autoApprove 升级来的 allow 仍需确认。
    // `deny` 不受影响。
    if (decision === 'allow') {
      if (this.hitsNeverExact(tool)) {
        decision = 'ask';
      } else if (source === 'auto' && this.hitsNeverScoped(tool, args)) {
        decision = 'ask';
      }
    }

    if (decision === 'deny') {
      // 归属：工具自己的 checkPermission 判的 deny（例如路径边界）要能被模型读出来，
      // 否则它会把「被策略拒」当成「环境坏了」反复重试。前缀保持稳定短语，
      // error-envelope 的 PERMISSION_DENIED_PATTERNS 按前缀匹配，不受影响。
      throw new Error(
        source === 'tool'
          ? `Tool "${tool.name}" execution denied by permission policy (the tool's own permission check returned deny)`
          : `Tool "${tool.name}" execution denied by permission policy`,
      );
    }
    if (decision === 'ask') {
      const requestId = randomUUID();
      const ts = Date.now();
      const data = {
        requestId,
        tool: tool.name,
        input: args,
        // 0.13（DECISION-024 §2.1）：交互事件与 run / session / tool call 关联，additive。
        ...(ctx.session_id !== undefined ? { session_id: ctx.session_id } : {}),
        ...(ctx.tool_call_id !== undefined ? { tool_call_id: ctx.tool_call_id } : {}),
        // 只有显式正数超时才承诺 deadline；默认无限等待时不写（Addendum A）。
        ...(this.timeoutMs !== undefined ? { deadline_at: ts + this.timeoutMs } : {}),
        source: ctx.source ?? 'runtime',
      };
      // q-pii-plug G3=b：**活卡保留真值**（人批的必须是真实参数——3.5 替换刻意在
      // 权限判定之前，tool-pipeline.ts 头注）；**journal 落盘副本遮蔽**（persistData
      // 分离，llm.request 先例）。只遮 `input`：requestId / tool_call_id 等配对字段
      // 原样保留——审批证据链（reveal.ts findApprovalId）读活事件，回放配对也不削弱。
      // 审计回放从此看不到真值参数（用户已裁接受的语义）。无 session 作用域时
      // protectDeep 降级直掩码（fail-closed，与 inbox/spill 同口径）。
      this.emit(
        {
          type: 'tool.permission.request',
          run_id: ctx.run_id,
          data,
          ts,
        },
        { persistData: { ...data, input: getPiiVault().protectDeep(args, ctx.session_id) } },
      );
      const decided = (await this.waitForDecision(tool, requestId, ctx)) as
        | { decision?: 'allow' | 'deny' | 'ask'; allowed?: boolean; remember?: boolean }
        | undefined;
      const userDecision = decided?.decision ?? (decided?.allowed === false ? 'deny' : 'allow');
      if (userDecision !== 'allow') {
        // 同上：让模型知道这次确认是**工具自己要求**的（文件工具的越界 / 危险操作），
        // 而不是默认策略在拦；前缀保持稳定短语供 envelope 分类。
        throw new Error(
          source === 'tool'
            ? `Tool "${tool.name}" execution denied by user (the tool's own permission check asked for confirmation)`
            : `Tool "${tool.name}" execution denied by user`,
        );
      }
      // 用户选 "always" → 记住，后续同工具不再确认
      if (decided?.remember) {
        this.approved.add(tool.name);
      }
    }
  }

  /**
   * exact 工具名命中：降级任何 allow。未配置时零开销。
   * perm-F3：`NON_BLOCKING_TOOLS`（ask/notify）豁免——E7「始终免确认」不变量
   * 不得被 never exact 后置覆盖（与装配层强制 autoApprove 同源单源）。
   */
  private hitsNeverExact(tool: ToolDefinition): boolean {
    if (this.neverAutoApprove.size === 0) return false;
    if (NON_BLOCKING_TOOLS.includes(tool.name)) return false;
    return this.neverAutoApprove.has(tool.name);
  }

  /**
   * scoped `${tool.name}.${action}` 命中：把 auto 来源的 ask 升级为 allow（perm-F2）。
   * 与 `hitsNeverScoped` 对称：args 必须是对象且 `action` 为字符串。未配置时零开销。
   */
  private hitsAutoScoped(tool: ToolDefinition, args: unknown): boolean {
    if (this.autoApprove.size === 0) return false;
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return false;
    const action = (args as Record<string, unknown>).action;
    return typeof action === 'string' && this.autoApprove.has(`${tool.name}.${action}`);
  }

  /**
   * scoped `${tool.name}.${action}` 命中：只降级 auto 来源的 allow。
   * 键派生委托导出纯函数 `neverScopedHit`（单源，agent 包装层共消费）；
   * 来源降级语义（只降 auto）留在 authorize，本方法不改。
   */
  private hitsNeverScoped(tool: ToolDefinition, args: unknown): boolean {
    return neverScopedHit(tool.name, args, this.neverAutoApprove);
  }

  /**
   * 等待用户决定。默认无限等待，直到应答或 abort（Addendum A）；
   * 只有显式正数 `timeoutMs` 才在超时后抛 `PermissionTimeoutError`（0.11.1）。
   * 0.13（DECISION-024 §2.3）：等待绑定 `ctx.signal`；abort 时立即结束并把取消错误
   * 原样抛出，不得误报 `permission_timeout`。
   */
  private async waitForDecision(
    tool: ToolDefinition,
    requestId: string,
    ctx: ToolContext,
  ): Promise<unknown> {
    const waitStartedAt = Date.now();
    try {
      return await this.events.waitFor('tool.permission.response', {
        requestId,
        // 不传 timeout = 不设 timer；显式正数才计时。
        ...(this.timeoutMs !== undefined ? { timeout: this.timeoutMs } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (error) {
      // 取消优先于超时：run 已被中止时保留取消语义，不转换成权限超时。
      if (ctx.signal?.aborted) {
        throw new PermissionAbortedError(ctx.signal.reason ?? error);
      }
      // 未配置超时时不存在“超时”语义，原样抛出（不伪造 permission_timeout）。
      if (this.timeoutMs === undefined) throw error;
      throw new PermissionTimeoutError(
        `Permission request for tool "${tool.name}" timed out after ${this.timeoutMs}ms`,
      );
    } finally {
      // 人工确认不是机器执行时间：累计后由终止判定从 elapsed 中扣除。
      this.pausedMsTotal += Date.now() - waitStartedAt;
    }
  }
}
