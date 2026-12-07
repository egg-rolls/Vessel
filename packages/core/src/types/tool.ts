/**
 * Tool 类型定义
 * @module @vessel-agent/core/tools
 */

import type { EventStream, RunEvent } from './event.js';
import type { Message } from './provider.js';

/** 工具上下文 */
export interface ToolContext {
  session_id?: string;
  run_id: string;
  /**
   * 当前工具调用 ID（0.13，DECISION-024 §2.1）：与 `tool.call.started/completed`
   * 的 `tool_call_id` 对齐，供权限请求等交互事件关联。
   */
  tool_call_id?: string;
  messages: Message[];
  /** 事件流（ADR-026/027：工具可发事件、等事件，实现交互暂停） */
  events: EventStream;
  /**
   * 事实发射端口（q-card-robust P-A，additive）：经装配方的 `publishEvent`
   * （journal → 时间线双写）发布**用户应见的事实事件**，与内置 PermissionPolicy
   * 的 emit 包装同构（execution-unit.ts 装配处）。
   *
   * 为什么需要它：`events.publish` 是裸流——只到 hub 广播 / 注册表，**不进会话
   * 时间线**；时间线 epoch 的 Web 连接只收时间线记录，裸流发布的审批卡 live 永远
   * 到不了浏览器（rotate 审批卡根因，见 docs/dev/plans/envcard-run-visibility-research.md
   * Part II）。工具手搓审批（publish + waitFor）时，请求 / 收卡信号应走本端口；
   * `waitFor` 仍用 `events`（同一条流，应答照旧到达）。
   *
   * 缺省（旧装配 / harness 未注入）= 工具退回 `events.publish`，行为逐字节不变。
   * 只用于事实类型；过程信号（observe/internal）仍走 `events`。
   */
  emitFact?: (event: RunEvent) => void;
  /** 当前 run 的 AbortSignal（F10）；工具可用它响应取消 */
  signal?: AbortSignal;
  /**
   * 权限请求来源（0.13）：管道默认 `runtime`；host 装配方可显式覆盖。
   * 仅用于事件关联，不参与权限判定。
   */
  source?: 'runtime' | 'host';
  /**
   * 成员默认工作目录（0.51）：工具解析**相对路径**时的起点，缺省退回工具自己的配置。
   *
   * 为什么放在 ctx 而不是装配期常量：cwd 是**成员**属性，而工具对同一 tenant 只安装
   * 一次（`installPluginsIntoHost` 的闭包被全 tenant 复用）。放在 ctx 才能让同一批工具
   * 对象给不同成员算出不同的起点（见 `plugins/tools/basic-tools` 的调用期解析）。
   *
   * 语义边界：**只是默认起点，不是允许范围**。deny 目录 / `allowed_roots` 仍由工具自己的
   * 路径边界判定，本字段不放宽任何一条（工具级显式 `cwd` 参数优先于它）。
   */
  cwd?: string;
  /**
   * 批③（additive）：成员**显式**绑定的工作区（批② `MemberRecord.activeWorkspace`）。
   *
   * 与 `cwd` 的分工：`cwd` 是「默认起点」（成员快照 / Team 派生都可能填）；本字段只在
   * **显式绑定**时存在——写类越根保护（`basic-tools.write_confine`）只在它存在时启用
   * （main 裁：缺省＝共享主 checkout，**不算**受保护根）。
   * 语义边界同 `cwd`：只是事实注入，允许/拒绝判定仍由工具自己的边界单一真值源做。
   */
  activeWorkspace?: string;
}

/** 工具处理函数 */
export type ToolHandler = (args: unknown, ctx: ToolContext) => Promise<string>;

/**
 * 工具展示元数据（0.14.1，additive，可序列化）。
 *
 * 仅供 Web/TUI 在通用回退之上做增强显示；不进入 LLM schema，
 * 也不参与权限 / 执行判定。
 */
export interface ToolDisplay {
  /** 人类可读短标签（例如 “Run tests”）；缺省由调用方回退到工具名 */
  label?: string;
  /** 展示分类；未知值由调用方按 `generic` 处理 */
  kind?: 'command' | 'file' | 'search' | 'generic';
}

/**
 * 工具定义（ADR-026：自描述对象——权限判定下沉到工具节点）
 * 工具的唯一注册入口是 PluginHost（插件在 install 里 registerTool）。
 */
export interface ToolDefinition {
  /**
   * 工具名：原样进 provider 的 `tools[].function.name`。
   *
   * 0.55 起本仓工具名统一 **snake_case**：`^[a-z][a-z0-9_]*$`（≤64 字符），判据的唯一真源是
   * `packages/core/src/runtime/tool-name.ts`。它同时满足 provider 的硬约束
   * `^[a-zA-Z0-9_-]{1,64}$`（OpenAI 兼容接口与 Anthropic 的共同约束；点号等字符会让整个
   * 请求 400）。`MemoryPluginHost.registerTool` 在注册期校验，装配期还有一道全量审计
   * （`assertToolNameLegality`）；外部来源（MCP）的名字原样透传，只告警不阻断。
   * 规则见 `docs/architecture/tools.md`「命名规则」。
   */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: ToolHandler;
  /** 0.14.1：可选展示元数据；不影响执行与 LLM schema */
  display?: ToolDisplay;
  /** 超时毫秒数；缺省或 0 = 不限时 */
  timeout?: number;
  /**
   * 只读、无共享副作用：同一响应内连续的 concurrencySafe 调用会并批发车（0.6.1 P1）。
   * 缺省 false（串行）。有写副作用或依赖执行顺序的工具不要开启。
   */
  concurrencySafe?: boolean;
  /** 执行时权限判定（allow/deny/ask）；缺省走 runtime 默认策略 */
  checkPermission?(input: unknown, ctx: ToolContext): Promise<'allow' | 'deny' | 'ask'>;
}

/** 工具 Schema（用于 LLM） */
export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** 工具调用请求 */
export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}
