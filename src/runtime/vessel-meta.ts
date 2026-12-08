/**
 * vessel 元工具（P1，单工具面）：结构化 RPC 控制面 + 工具调用桥。
 *
 * 设计契约：个人侧 `docs/dev/plans/vessel-meta-tool.md`；论证见个人侧
 * `docs/dev/research/tools-engine-argumentation.md` §4（桥 = ToolCall guardrail 改写接缝，
 * ADR-058 决策 2：鉴权针对改写后的**最终工具与参数**）。
 * **用户裁定（2026-11-18）：模型面只有 vessel 一个工具**，不设独立执行器工具。
 *
 * 两种执行边界（混用口径）：
 * - **op=call_tool**：vessel-bridge guardrail 改写成目标 ToolCall（保留原 tool_call.id，C-05 配对），
 *   鉴权落在目标工具 + args（auto_approve / checkPermission 按目标键控原样命中，零新鉴权逻辑）。
 *   vessel 对 call_tool **fail-closed**：checkPermission=deny、handler 永不转发——关闭 guardrail
 *   阶段的入口（EU delegate 等）直达 vessel 时 deny 先挡，任何入口组合都不能绕过桥校验
 *   直达任意工具。目标可以是 live 注册表任意工具（含 MCP），桥不放宽目标自身任何权限规则。
 * - **op=rpc / op=set_config**：guardrail 原样放行，**vessel 自执行**。方法级鉴权落在
 *   vessel.checkPermission（工具自描述自判，ADR-026）：按方法在 manifest 里声明的 permission
 *   分层（read→allow / write→ask / admin→deny / 未知→deny），另加自审批/自改策略方法硬禁名单。
 *   ask / auto_approve / remember 全走既有 PermissionPolicy；handler 只执行不判定。
 *   RPC 面是启动期冻结的方法表 + 逐方法门，属**有界执行**，与 call_tool 的任意转发风险不同；
 *   checkPermission 对最终 args 判定（ADR-058 决策 2），BeforeTool 改写 op 也逃不过对应门。
 *
 * 机制全在 core 既有接缝（管道 / guardrail / PermissionPolicy），core 零改动；本模块是
 * 装配层实现（宪法 13）。dispatcher 经 getter 晚绑定——bootstrap 的 localDispatcher 建在
 * 插件安装与 owner 派生之后（与 feishuTeamId 同口径）。
 *
 * @module vessel/vessel-meta
 */

import { randomUUID } from 'node:crypto';
import { classifyConfigKey } from '../../packages/config/src/index';
import {
  type Guardrail,
  type GuardrailResult,
  GuardrailStage,
  markBridgeCall,
  resolveToolNameAlias,
  type ToolCall,
  type ToolDefinition,
} from '../../packages/core/src/index';
import { isWhitelistedConfigKey } from '../../packages/serve/src/gateway/methods/config';
import type {
  CapabilityManifest,
  RpcDispatcher,
  RpcRequest,
  RpcResponse,
} from '../../packages/serve/src/rpc';
import { buildConfigApprovalPreview, configWriteTargetOf } from './config-approval-preview';

/** 模型面桥工具名（常驻 tools[]，snake_case 合规；单工具面，无第二执行器）。 */
export const VESSEL_TOOL_NAME = 'vessel';

/**
 * 桥 guardrail 名（core，装配层注册，非插件贡献）。热应用注册面差量的管辖域
 * 必须排除它（pluginManagedGuardrailNames），否则插件目标集里没有它 → 误判 removed。
 */
export const VESSEL_BRIDGE_GUARDRAIL_NAME = 'vessel-bridge';

/**
 * 自审批 / 自改权限策略的方法：只有 human / policy 能答（ADR-077/079/091），
 * 模型经任何通路都不得触碰——否则权限管道形同虚设。
 *
 * capability-approval M5：`ask.respond` 从无条件 denylist 移出，改为**开关条件
 * 放行**（见 rpcMethodDecision）——仅非授权类 ask 的直接上级 agent 应答面；
 * 安全边界＝serve 权威资格闸（开关＋non_authority＋member＋直接上级＋审计），
 * 桥放行不是授权。`permission.respond` / `permissions.setToolPolicy` 仍无条件拒。
 */
const RPC_SELF_SERVICE_DENYLIST: ReadonlySet<string> = new Set([
  'permission.respond',
  'permissions.setToolPolicy',
]);

/** vessel 依赖的本地 RPC 端口（bootstrap 的 LocalRpcDispatcher 的结构子集）。 */
export interface VesselRpcPort {
  dispatch: RpcDispatcher;
  manifest: () => CapabilityManifest;
  /**
   * AP-1（A 身份注入·additive）：以覆盖 principal 派发（connection 仍 `'local'`）。
   * 缺省＝无注入（与旧行为逐字一致）；仅桥面在解析出调用成员时使用。
   */
  dispatchAs?: (patch: { agent_id?: string }, request: RpcRequest) => Promise<RpcResponse>;
}

export interface VesselMetaOptions {
  /** 晚绑定：装配完成前为 undefined（此时 rpc/set_config fail-closed）。 */
  getLocalRpc: () => VesselRpcPort | undefined;
  /**
   * O2：`permission.bridge_deny` 的活引用（热应用经 permission applier 更新）。
   * 缺省 = []（P1 行为零变化）；只影响桥可达性，不影响新会话直调。
   */
  getBridgeDeny?: () => readonly string[];
  /**
   * capability-approval M5：`ask.agent_answer.enabled` 活引用（缺省 = false＝关）。
   * 开 ⇒ op=rpc ask.respond 桥放行（'allow'，应答不再触发人类权限卡）；关 ⇒ deny
   * （M4 现态）。**serve 权威资格闸恒在**——桥放行不是授权。
   */
  getAskAgentAnswerEnabled?: () => boolean;
  /**
   * AP-1（A 身份注入）：`ctx.session_id → agent_id` 解析器。
   * 解析到成员时，桥面 op=rpc 以该 `agent_id` 派发（`dispatchAs`），使 serve 的
   * `principal.agent_id` 键控闸（active_workspace/归属）能区分「成员桥面」与「人类通道」；
   * 缺省/解析不到 ⇒ 维持匿名 admin 派发（CLI/无会话桥面零回归）。
   */
  resolveAgentId?: (sessionId: string) => Promise<string | undefined>;
}

/** O2 配置归一：只留非空字符串，去重（别名解析在匹配时做，表唯一真源 core）。 */
export function normalizeBridgeDeny(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = new Set<string>();
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim() !== '') names.add(entry.trim());
  }
  return [...names];
}

export interface VesselMetaSurface {
  vessel: ToolDefinition;
  bridgeGuardrail: Guardrail;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * bridge 准入：vessel 自身不可桥（单跳递归防护，代码层硬排除，config 不可覆盖）；
 * 其余 live 注册表工具默认可桥，安全性靠「鉴权落在目标自身规则」——高危分级由目标自己的
 * checkPermission / 默认 ask 继承，桥不放宽任何一条。
 * O2（permission.bridge_deny，缺省 [] = P1 行为零变化）：精确工具名匹配，别名经同一
 * TOOL_NAME_ALIASES 表解析（core resolveToolNameAlias，单实现）；命中 → 拦 call_tool，
 * 只影响桥可达性，不影响新会话直调。
 */
function isBridgeEligible(toolName: string, bridgeDeny: readonly string[]): boolean {
  if (toolName === VESSEL_TOOL_NAME) return false;
  if (bridgeDeny.length === 0) return true;
  const resolved = resolveToolNameAlias(toolName);
  return !bridgeDeny.some((entry) => resolveToolNameAlias(entry) === resolved);
}

/**
 * RPC 方法级判定（唯一真源 = dispatcher.manifest 的方法 permission，与分发表同源）。
 * 未知方法 / 控制面不可用一律 deny（fail-closed）；方法发现走 capabilities.list。
 */
function rpcMethodDecision(
  rpc: VesselRpcPort | undefined,
  method: string,
  askAgentAnswerEnabled = false,
): 'allow' | 'deny' | 'ask' {
  // capability-approval M5：ask.respond 开关条件放行（缺省关＝deny＝M4 现态）。
  // 放行只解决「可达」；资格（non_authority／member／直接上级／审计）由 serve
  // 权威闸判定——自答 / 越级 / human 档一律被 serve 拒（桥不是安全边界）。
  if (method === 'ask.respond') return askAgentAnswerEnabled ? 'allow' : 'deny';
  if (RPC_SELF_SERVICE_DENYLIST.has(method)) return 'deny';
  const entry = rpc?.manifest().methods.find((candidate) => candidate.name === method);
  if (entry === undefined) return 'deny';
  if (entry.permission === 'admin') return 'deny';
  if (entry.permission === 'write') return 'ask';
  return 'allow';
}

/** 经既有本地 dispatcher 执行 RPC；失败折稳定错误文本（run 继续，模型自修）。 */
async function executeRpc(
  rpc: VesselRpcPort | undefined,
  method: string | undefined,
  params: unknown,
  caller?: {
    sessionId?: string;
    resolveAgentId?: (sessionId: string) => Promise<string | undefined>;
  },
): Promise<string> {
  if (method === undefined) {
    return 'Error: invalid vessel arguments: method must be a non-empty string';
  }
  if (rpc === undefined) {
    return 'Error: RPC control plane is not available at this entry (not_supported)';
  }
  const request = {
    v: 1 as const,
    id: randomUUID(),
    method,
    ...(params !== undefined ? { params } : {}),
  };
  // AP-1（A）：解析到调用成员时以其身份派发；解析不到/无 resolver ⇒ 匿名 admin（零回归）。
  let agentId: string | undefined;
  if (
    caller?.sessionId !== undefined &&
    caller.sessionId !== '' &&
    caller.resolveAgentId !== undefined
  ) {
    agentId = await caller.resolveAgentId(caller.sessionId).catch(() => undefined);
  }
  // params 原样透传：形状校验交给 dispatcher 的 normalizeParams / params_schema（不另造一份）。
  let response: RpcResponse;
  try {
    response =
      agentId !== undefined && rpc.dispatchAs !== undefined
        ? await rpc.dispatchAs({ agent_id: agentId }, request)
        : await rpc.dispatch(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `Error: RPC ${method} failed: [internal] ${message}`;
  }
  if (response.ok) return JSON.stringify(response.result ?? null);
  return `Error: RPC ${method} failed: [${response.error.code}] ${response.error.message}`;
}

function block(reason: string): GuardrailResult {
  return { allowed: false, reason };
}

/** replacement 保留原 tool_call.id；arguments 序列化为 JSON 字符串（ToolCall 形状）。 */
function replace(id: string, name: string, args: Record<string, unknown>): GuardrailResult {
  const replacement: ToolCall = {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
  // O4 溯源：打标 replacement 对象（WeakMap 随对象回收）；loop started / EU completed/failed 读。
  markBridgeCall(replacement);
  return { allowed: true, replacement };
}

/**
 * capability-approval M2：B 档同 key 限频/合并闸（§2.1 防批准疲劳）。
 * 滑动窗（10 分钟）内同 key 最多 3 次 B 档请求；两次请求间至少 60s cooldown——
 * cooldown 内重复请求暂拒并提示**合并为一次审批**（同 key 多次变更合并展示）。
 * 记录发生在 guardrail 放行时（permission 之前）；人类拒绝/超时同样计入窗（防刷屏）。
 */
const B_TIER_WINDOW_MS = 10 * 60_000;
const B_TIER_MAX_PER_WINDOW = 3;
const B_TIER_COOLDOWN_MS = 60_000;

export type BTierGate = (key: string) => { ok: boolean; reason?: string };

function createBTierGate(): BTierGate {
  const requests = new Map<string, number[]>();
  return (key: string) => {
    const now = Date.now();
    const stamps = (requests.get(key) ?? []).filter((ts) => now - ts < B_TIER_WINDOW_MS);
    const last = stamps[stamps.length - 1];
    if (last !== undefined && now - last < B_TIER_COOLDOWN_MS) {
      const waitSec = Math.ceil((B_TIER_COOLDOWN_MS - (now - last)) / 1000);
      requests.set(key, stamps);
      return {
        ok: false,
        reason:
          `B-tier request for "${key}" is in cooldown (${waitSec}s left). Merge repeated changes ` +
          'to the same key into ONE approval request (同 key 多次变更请合并为一次审批，防批准疲劳).',
      };
    }
    if (stamps.length >= B_TIER_MAX_PER_WINDOW) {
      requests.set(key, stamps);
      return {
        ok: false,
        reason:
          `B-tier requests for "${key}" are rate-limited (${B_TIER_MAX_PER_WINDOW} per ` +
          `${B_TIER_WINDOW_MS / 60_000}min). Back off and retry later; route through your lead if urgent.`,
      };
    }
    stamps.push(now);
    requests.set(key, stamps);
    return { ok: true };
  };
}

/**
 * 翻译 vessel 调用：**只改写 op=call_tool**（→ 目标工具）；op=rpc / set_config 校验形状后
 * 原样放行（vessel 自执行，鉴权在 vessel.checkPermission）。非 vessel 的值一律放行。
 * arguments JSON 解析失败也放行——落 loop 的标准 `Invalid JSON in tool arguments` 路径。
 *
 * capability-approval M2：config 写面（set_config / rpc config.set / rpc plugins.config.set）
 * 在桥阶段加三道展示/防疲劳闸（服务端二次校验仍在，桥不是唯一防线）：
 * - A 档键第一道硬拒（不进 permission 通道，稳定 reason）；
 * - B 档同 key 限频/合并（cooldown/窗上限暂拒）；
 * - 审批预览注入 `approval_preview`（精确 key+value+diff，secret redact＋长度/哈希）。
 */
async function translateVesselCall(
  value: unknown,
  bridgeDeny: readonly string[],
  rpc: VesselRpcPort | undefined,
  bTierGate: BTierGate,
): Promise<GuardrailResult> {
  if (!isRecord(value)) return { allowed: true };
  const fn = value.function;
  if (!isRecord(fn) || fn.name !== VESSEL_TOOL_NAME) return { allowed: true };
  const id = value.id;
  if (typeof id !== 'string') return { allowed: true };

  let args: unknown;
  try {
    args = typeof fn.arguments === 'string' && fn.arguments !== '' ? JSON.parse(fn.arguments) : {};
  } catch {
    return { allowed: true };
  }
  if (!isRecord(args)) return block('vessel arguments must be a JSON object');

  const op = readString(args.op);
  if (op === 'call_tool') {
    const toolName = readString(args.tool_name);
    if (toolName === undefined) return block('vessel call_tool requires a non-empty tool_name');
    if (toolName === VESSEL_TOOL_NAME) {
      return block(
        `vessel call_tool target "${toolName}" is not bridge-eligible (vessel itself is excluded; recursion guard)`,
      );
    }
    if (!isBridgeEligible(toolName, bridgeDeny)) {
      return block(`vessel call_tool target "${toolName}" is denied by permission.bridge_deny`);
    }
    if (args.args !== undefined && !isRecord(args.args)) {
      return block('vessel call_tool args must be an object');
    }
    // 目标不在 live 注册表时不在此拦：管道重 getTool 兜底标准 tool_not_found（稳定错误）。
    return replace(id, toolName, args.args ?? {});
  }
  if (op === 'rpc') {
    if (readString(args.method) === undefined)
      return block('vessel rpc requires a non-empty method');
    if (args.params !== undefined && !isRecord(args.params)) {
      return block('vessel rpc params must be an object');
    }
    return configWriteGuard(args, id, rpc, bTierGate);
  }
  if (op === 'set_config') {
    if (readString(args.key) === undefined)
      return block('vessel set_config requires a non-empty key');
    if (args.value === undefined) return block('vessel set_config requires a value');
    return configWriteGuard(args, id, rpc, bTierGate);
  }
  return block('vessel requires op to be one of: call_tool, rpc, set_config');
}

/**
 * config 写面桥闸（M2）：A 档硬拒 → B 档限频/合并 → 审批预览注入。
 * 非 config 写方法原样放行。预览注入经 replacement（保留原 tool_call.id；
 * vessel 自执行面不打 bridge 标——via_bridge 语义只属 call_tool 翻译）。
 */
async function configWriteGuard(
  args: Record<string, unknown>,
  id: string,
  rpc: VesselRpcPort | undefined,
  bTierGate: BTierGate,
): Promise<GuardrailResult> {
  const target = configWriteTargetOf(args);
  if (target === undefined) return { allowed: true };
  // C 档白名单键（config.set）先行放行——既有 permission 流不变（hub.listen.port /
  // gateway.supervise.enabled 等白名单键与 A 档块前缀同名，分类只对越键表键生效）。
  const whitelisted = target.method === 'config.set' && isWhitelistedConfigKey(target.key);
  const classification = classifyConfigKey(target.key);
  if (!whitelisted && classification.tier === 'A') {
    return block(
      `config key "${target.key}" is A-tier (hard-rejected, never approvable): ` +
        `${classification.reason}. A-tier never enters the permission channel.`,
    );
  }
  // B 档判定：config.set 越键表；plugins.config.set 携 justification（值域越界请求）。
  const isBTier =
    target.method === 'config.set'
      ? !whitelisted
      : isRecord(args.params) && args.params.justification !== undefined;
  if (isBTier) {
    if (target.method === 'config.set' && classification.tier !== 'B') {
      return block(
        `config key "${target.key}" is outside the known config structure (fail-closed; ` +
          'the validator would reject it on load)',
      );
    }
    const gate = bTierGate(target.key);
    if (!gate.ok) return block(gate.reason ?? 'B-tier request rate-limited');
  }
  const preview = await buildConfigApprovalPreview(rpc, args);
  if (preview === undefined) return { allowed: true };
  const enriched: Record<string, unknown> =
    args.op === 'rpc' && isRecord(args.params)
      ? { ...args, params: { ...args.params, approval_preview: preview } }
      : { ...args, approval_preview: preview };
  const replacement: ToolCall = {
    id,
    type: 'function',
    function: { name: VESSEL_TOOL_NAME, arguments: JSON.stringify(enriched) },
  };
  return { allowed: true, replacement };
}

/** 构造 vessel 元工具面（单工具 + 桥 guardrail），由装配层注册进 PluginHost。 */
export function createVesselMetaSurface(options: VesselMetaOptions): VesselMetaSurface {
  // capability-approval M2：B 档同 key 限频/合并闸（每表面一份，跨 run 存活）。
  const bTierGate = createBTierGate();
  const vessel: ToolDefinition = {
    name: VESSEL_TOOL_NAME,
    description:
      'Vessel control-plane bridge. op=call_tool: invoke a registered tool that is not directly ' +
      'callable in this session (tool_name + args). op=rpc: invoke a Vessel RPC method ' +
      '(method + params; discover methods with op=rpc, method=capabilities.list). ' +
      'op=set_config: change a configuration key (key + value; requires approval). ' +
      'Keys outside the whitelist are B-tier: justification {why, alternatives} required, ' +
      'main/domain-lead initiators only, human one-shot approval; A-tier keys ' +
      '(credentials/security/production) are hard-rejected and never approvable. ' +
      'Prefer direct tool calls when the tool is available.',
    inputSchema: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['call_tool', 'rpc', 'set_config'],
          description: 'Operation to perform.',
        },
        tool_name: { type: 'string', description: 'call_tool: name of the target tool.' },
        args: { type: 'object', description: 'call_tool: arguments for the target tool.' },
        method: {
          type: 'string',
          description:
            'rpc: RPC method name, e.g. sessions.list. gateway.restart reserves a graceful ' +
            'self-restart of this node (params: prompt? — omit it for request-level auto-resume; ' +
            'wait_timeout_ms?): the orchestrator waits for this run to finish, then restarts the ' +
            'fleet and delivers the continuation; finish this turn right after it succeeds.',
        },
        params: { type: 'object', description: 'rpc: method parameters.' },
        key: { type: 'string', description: 'set_config: configuration key.' },
        value: {
          description: 'set_config: new value (boolean for boolean keys, string otherwise).',
        },
        justification: {
          type: 'object',
          description:
            'set_config B-tier (key outside the whitelist): REQUIRED { why, alternatives } — ' +
            'why the whitelist must be crossed and whether an alternative path exists. ' +
            'B-tier requests may only be initiated by main or a domain lead; human one-shot ' +
            'approval; A-tier keys (credentials/security/production) are hard-rejected.',
          properties: {
            why: { type: 'string' },
            alternatives: { type: 'string' },
          },
          required: ['why', 'alternatives'],
        },
      },
      required: ['op'],
    },
    // 方法级鉴权落在工具自判（ADR-026），对最终 args 生效（ADR-058 决策 2）：
    // rpc/set_config 按方法分层；call_tool 与未知 op 一律 deny（fail-closed，必须经 guardrail 改写）。
    checkPermission: async (input) => {
      if (!isRecord(input)) return 'deny';
      const op = readString(input.op);
      if (op === 'rpc') {
        const method = readString(input.method);
        if (method === undefined) return 'deny';
        if (input.params !== undefined && !isRecord(input.params)) return 'deny';
        // capability-approval M2：config 写面 A 档第一道闸（直达入口同样硬拒；
        // 白名单键 C 档先行放行，服务端二次校验仍在——桥不是唯一防线）。
        const writeTarget = configWriteTargetOf(input);
        if (
          writeTarget !== undefined &&
          !(writeTarget.method === 'config.set' && isWhitelistedConfigKey(writeTarget.key)) &&
          classifyConfigKey(writeTarget.key).tier === 'A'
        ) {
          return 'deny';
        }
        return rpcMethodDecision(
          options.getLocalRpc(),
          method,
          options.getAskAgentAnswerEnabled?.() === true,
        );
      }
      if (op === 'set_config') {
        const configKey = readString(input.key);
        if (configKey === undefined || input.value === undefined) return 'deny';
        // capability-approval M2：A 档第一道闸（guardrail 之外的直达入口同样硬拒；
        // 白名单键 C 档先行放行；服务端二次校验仍在——桥不是唯一防线）。
        if (!isWhitelistedConfigKey(configKey) && classifyConfigKey(configKey).tier === 'A') {
          return 'deny';
        }
        // 键白名单 / 值校验在 config.set handler；permission.* 不可写，无自升级路径。
        return rpcMethodDecision(options.getLocalRpc(), 'config.set');
      }
      return 'deny';
    },
    // rpc/set_config 自执行（checkPermission 已按方法判定）；call_tool 永不转发。
    handler: async (input, ctx) => {
      const args = isRecord(input) ? input : {};
      const op = readString(args.op);
      if (op === 'rpc') {
        const method = readString(args.method);
        let params = args.params;
        // q-restart-tool：gateway.restart 触发者身份专项补注——RPC handler 拿不到
        // ToolContext，这里把 ctx.session_id / run_id 填进缺省参数（与 bash 工具注入
        // VESSEL_SESSION_ID / VESSEL_RUN_ID 同口径）；显式传入的参数优先。additive，
        // 只影响本方法，其它 RPC 仍原样透传。
        if (method === 'gateway.restart') {
          const record = isRecord(params) ? params : {};
          params = {
            ...record,
            ...(readString(record.session_id) === undefined &&
            ctx.session_id !== undefined &&
            ctx.session_id !== ''
              ? { session_id: ctx.session_id }
              : {}),
            ...(readString(record.run_id) === undefined &&
            ctx.run_id !== undefined &&
            ctx.run_id !== ''
              ? { run_id: ctx.run_id }
              : {}),
          };
        }
        // q-mcp-config-write-surface：mcp.set-server caller 归属补注（provenance journal，
        // L-064）——RPC handler 拿不到 ToolContext，这里把 ctx.session_id 填进缺省参数
        // （与 gateway.restart 同口径）；显式传入优先。agent_id 由 gateway handler 从
        // RPC principal 注入。additive，只影响本方法。
        if (method === 'mcp.set-server') {
          const record = isRecord(params) ? params : {};
          params = {
            ...record,
            ...(readString(record.session_id) === undefined &&
            ctx.session_id !== undefined &&
            ctx.session_id !== ''
              ? { session_id: ctx.session_id }
              : {}),
          };
        }
        // ③-e（L-064②）：config.set caller 归属补注——与 mcp.set-server 同口径，
        // ctx.session_id 填进缺省参数（显式传入优先）；agent_id 由 serve handler
        // 从 RPC principal 注入。additive，只影响本方法。
        if (method === 'config.set') {
          const record = isRecord(params) ? params : {};
          params = {
            ...record,
            ...(readString(record.session_id) === undefined &&
            ctx.session_id !== undefined &&
            ctx.session_id !== ''
              ? { session_id: ctx.session_id }
              : {}),
          };
        }
        // capability-approval M5：ask.respond 应答者身份专项补注——与 gateway.restart
        // 等「显式传入优先」不同，这里**无条件覆盖** responder_session_id 为调用者
        // 运行时会话（ctx.session_id 来自执行上下文，模型不可自报 / 冒用上级会话）。
        // serve 据此权威解析应答者成员 id 并做直接上级校验（M5-2）。additive，
        // 只影响本方法；ctx.session_id 缺省 ⇒ 不注入 ⇒ serve 按人类路径处理。
        if (method === 'ask.respond') {
          const record = isRecord(params) ? params : {};
          params = {
            ...record,
            ...(ctx.session_id !== undefined && ctx.session_id !== ''
              ? { responder_session_id: ctx.session_id }
              : {}),
          };
        }
        return executeRpc(options.getLocalRpc(), method, params, {
          sessionId: ctx.session_id,
          resolveAgentId: options.resolveAgentId,
        });
      }
      if (op === 'set_config') {
        return executeRpc(options.getLocalRpc(), 'config.set', {
          key: args.key,
          value: args.value,
          // ③-e caller 归属（与 op=rpc config.set 同口径）：session 自 ToolContext。
          ...(ctx.session_id !== undefined && ctx.session_id !== ''
            ? { session_id: ctx.session_id }
            : {}),
          // capability-approval M2：B 档 justification 透传（服务端必填校验）。
          ...(isRecord(args.justification) ? { justification: args.justification } : {}),
        });
      }
      if (op === 'call_tool') {
        return (
          'Error: vessel call_tool is fail-closed: it must be translated by the vessel-bridge ' +
          'guardrail. This entry did not run the bridge (guardrail stage disabled).'
        );
      }
      return 'Error: vessel requires op to be one of: call_tool, rpc, set_config';
    },
  };

  const bridgeGuardrail: Guardrail = {
    name: VESSEL_BRIDGE_GUARDRAIL_NAME,
    stage: GuardrailStage.ToolCall,
    // 先于 tool-policy（50）：允许/禁止策略落在改写后的最终工具上。
    priority: 40,
    check: async (value) =>
      translateVesselCall(value, options.getBridgeDeny?.() ?? [], options.getLocalRpc(), bTierGate),
  };

  return { vessel, bridgeGuardrail };
}
