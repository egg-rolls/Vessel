/**
 * subscription.* 方法（list / mute / unmute / add / remove / prune / catalog）—— 订阅注册表控制面
 * （q-sub-unify-p2 M7；q-subscription-control B3 additive：add/remove/catalog；
 * q-subscription-lifecycle B1 additive：prune dead-only + remove bulk 过滤/裸全清 confirm 闸）。
 *
 * 设计 §5.2 / §9.2：模型本地订阅走 subscribe 工具（单一心智）；本组是 **UI / 控制面**
 * 观察与代操作口（vessel op=rpc 亦可达，方法级 permission 单源：list/catalog=read→allow，
 * mute/unmute/add/remove=write→ask）。注册表唯一真相源是 doc-subscription 插件 store
 * （装配经静音镜像桥 attach 的同一实例，per-session 串行链单写者）；serve 只出形状与稳定码。
 * 缺省（装配未注入 subscription 端口）= handler 返回 not_supported（jobs 同先例）。
 *
 * add/remove 单条只收显式源（file/health/script/agent/team-log/directory）；隐式源（inbox/bash-job/bus）
 * 增删走 mute/unmute（语义已裁：remove=静音，冻结稿 §4.4）。remove 无单目标 ⇒ bulk 过滤
 * （隐式账本条目逐条 mute 幂等，永不真删）；prune = dead-only 一键清（§14，write→ask 同 remove）。
 * catalog 是可订目标目录
 * （发现面，全局投影），与 P4 introspect（已注册 notice 源管理）正交（D-11）。
 *
 * @module @vessel-agent/serve
 */

import { RpcError, type RpcMethodDefinition } from '../../rpc.js';
import { isHumanPrincipal } from './agents.js';
import { stringParam } from './common.js';

/**
 * AP-1/Q2（伞卡第 2 批 b2.3）：subscription 归属校验。
 *
 * 修复前：`subscription.list/mute/unmute/add/remove` 直接取 `params.agent_id`，
 * **无任何归属校验**（gate2-prep 实证）⇒ 任意调用者可读写**他人**订阅（含 bulk remove）。
 *
 * 判定（与 Q4 `isHumanPrivilegedPrincipal` 同口径）：
 * - **owner 传输**＝有 `agent_id` ∧ `role==='admin'` ∧ `scope==='admin'` ⇒ 放行任意 agent_id；
 * - **人类**＝无 `agent_id` ∧ 非 `anonymous` ∧ **`connection!=='local'`** ∧ scope∉{control,team}
 *   ⇒ 放行（含经平台代理的浏览器人类）；
 * - **agent 面**＝有 `agent_id` 且非 owner 传输 ⇒ **仅允许 `agentId===principal.agent_id`**；
 * - 其余（in-process 桥面 / 匿名 / team / control / 畸形）⇒ **拒**。
 */
function assertSubscriptionAccess(
  principal: {
    role: 'read' | 'write' | 'admin';
    scope?: string;
    agent_id?: string;
    anonymous?: boolean;
  },
  connection: string | undefined,
  agentId: string | undefined,
): void {
  const scope = principal.scope;
  const isOwnerTransport =
    principal.agent_id !== undefined && principal.role === 'admin' && scope === 'admin';
  if (isOwnerTransport) return;
  const human =
    principal.agent_id === undefined &&
    principal.anonymous !== true &&
    connection !== 'local' &&
    scope !== 'control' &&
    scope !== 'team';
  if (human) return;
  if (principal.agent_id !== undefined && agentId !== undefined) {
    if (agentId === principal.agent_id) return;
  }
  throw new RpcError(
    'forbidden',
    "subscription operations require self, human or owner transport (other agents' subscriptions are not accessible)",
  );
}

/** Q2：bulk 形（target 缺省）仅 human/owner 传输可用的判定（与 assertSubscriptionAccess 同源）。 */
function isHumanOrOwnerTransport(
  principal: {
    role: 'read' | 'write' | 'admin';
    scope?: string;
    agent_id?: string;
    anonymous?: boolean;
  },
  connection: string | undefined,
): boolean {
  const scope = principal.scope;
  const isOwnerTransport =
    principal.agent_id !== undefined && principal.role === 'admin' && scope === 'admin';
  if (isOwnerTransport) return true;
  return (
    principal.agent_id === undefined &&
    principal.anonymous !== true &&
    connection !== 'local' &&
    scope !== 'control' &&
    scope !== 'team'
  );
}

/** 好友边快照（wire 形状；store FriendEdge 同口径） */
export interface FriendEdgeSnapshot {
  since: number;
  origin: string;
  nick?: string;
}

/** 一条订阅快照（wire 形状 snake_case） */
export interface SubscriptionEntrySnapshot {
  key: string;
  source: string;
  target: string;
  muted: boolean;
  origin: string;
  rev: string;
  /** tier 分账（B2 additive，origin 派生单源 tierOf：read/edit⇒auto，manual/implicit⇒persistent）。 */
  tier?: 'auto' | 'persistent';
  friend?: FriendEdgeSnapshot;
}

/** 隐式源默认态投影（lazy default-on：无条目=on） */
export interface ImplicitSourceSnapshot {
  source: string;
  target: string;
  muted: boolean;
}

/** list 结果形状 */
export interface SubscriptionListResult {
  session_id?: string;
  entries: SubscriptionEntrySnapshot[];
  implicit: ImplicitSourceSnapshot[];
}

/** mute/unmute 结果形状 */
export interface SubscriptionMuteResult {
  key: string;
  muted: boolean;
}

/** add 结果形状（q-subscription-control） */
export interface SubscriptionAddResult {
  key: string;
  source: string;
  target: string;
}

/** remove 结果形状：removed=删条目；muted=agent friend/implicit 条目写静音保留（取关≠删好友） */
export interface SubscriptionRemoveResult {
  key: string;
  outcome: 'removed' | 'muted';
}

/**
 * bulk 过滤参数（q-subscription-lifecycle B1 §14，与工具面 parseBulkFilter 同形状单源）：
 * remove 无单目标时按过滤选条目；全缺省 = 裸全清，须 confirm:true 才执行（否则预览）。
 * prune 动作 = dead_only:true 固定过滤（手动清死目标，含 manual 死条目 = S3 批量版）。
 */
export interface SubscriptionBulkFilterParams {
  source?: string;
  tier?: string;
  prefix?: string;
  dead_only?: boolean;
  confirm?: boolean;
}

/** bulk 结果形状（reuse removed/muted 词表 additive 计数 + 有界清单；preview=true 未执行） */
export interface SubscriptionBulkResult {
  preview: boolean;
  removed: number;
  muted: number;
  preserved: number;
  entries: Array<{ key: string; outcome: 'removed' | 'muted' }>;
  truncated: boolean;
}

/** catalog 隐式源行（default-on：无条目=开；管理走 mute/unmute） */
export interface CatalogImplicitRow {
  source: string;
  target: string;
  default_on: boolean;
}

/** catalog script 池行（D-10 fail-closed：只投影声明面元数据，不暴露命令全文/cwd） */
export interface CatalogScriptRow {
  name: string;
  scope: string;
  schedule: 'run' | 'request' | 'interval';
  interval_seconds?: number;
  output: 'diff' | 'full';
}

/** catalog health 节点行（node registry 现态读面；只名/身份，不载路径） */
export interface CatalogNodeRow {
  node_id: string;
  name: string;
}

/** catalog agent 候选行（canView 过滤后；private 不泄漏） */
export interface CatalogAgentRow {
  id: string;
  name?: string;
  role?: string;
  team_id?: string;
  visibility: string;
}

/** catalog team-log 候选行（可见 team） */
export interface CatalogTeamRow {
  team_id: string;
  name: string;
}

/**
 * catalog directory 发现行（F3 D1，additive）：单目标 '*' + 成员面 counts
 * （nodes 注册表 / present 成员 / federation.peers 配置；不含 liveness）。
 */
export interface CatalogDirectoryRow {
  target: string;
  nodes: number;
  agents: number;
  peers: number;
}

/**
 * catalog 结果形状（L-073 表层：只读元数据，有界投影；不载订阅正文/事件全文）。
 * truncated=true ⇒ agents/teams 超上限被截断（roster 分页先例）。
 */
export interface SubscriptionCatalogResult {
  implicit: CatalogImplicitRow[];
  scripts: CatalogScriptRow[];
  nodes: CatalogNodeRow[];
  agents: CatalogAgentRow[];
  teams: CatalogTeamRow[];
  /** F3 D1 additive：directory 发现行（旧 port 无此字段兼容，不入 required） */
  directory?: CatalogDirectoryRow;
  file: { allowed_roots: string[] };
  truncated: boolean;
}

/** 装配注入的订阅控制面端口（缺省 = subscription.* 返回 not_supported）。 */
export interface SubscriptionPort {
  list(agentId?: string): Promise<SubscriptionListResult>;
  mute(agentId: string, source: string, target?: string): Promise<SubscriptionMuteResult>;
  unmute(agentId: string, source: string, target?: string): Promise<SubscriptionMuteResult>;
  /** 显式源增订（file/health/script/agent/team-log）；校验与工具面同口径单源。 */
  add(agentId: string, source: string, target: string): Promise<SubscriptionAddResult>;
  /** 显式源删订；agent friend/implicit 条目 ⇒ 写静音保留（与工具面 remove 同语义）。 */
  remove(agentId: string, source: string, target: string): Promise<SubscriptionRemoveResult>;
  /**
   * §14 bulk 单源路径（q-subscription-lifecycle B1）：过滤 remove / 裸全清（confirm 闸）/
   * prune dead-only 共用；逐条复用 removeSubscriptionEntry（死目标真删 S3 / 活 friend mute D-4）。
   */
  bulkRemove(
    agentId: string,
    filter: SubscriptionBulkFilterParams,
  ): Promise<SubscriptionBulkResult>;
  /** 可订目标目录（发现面，全局投影）；viewer 决定 private 可见性（管理面 '*'）。 */
  catalog(viewer?: string): Promise<SubscriptionCatalogResult>;
}

export interface SubscriptionMethodsDeps {
  subscription?: SubscriptionPort;
}

const entrySchema = {
  type: 'object',
  required: ['key', 'source', 'target', 'muted', 'origin', 'rev'],
  properties: {
    key: { type: 'string' },
    source: { type: 'string' },
    target: { type: 'string' },
    muted: { type: 'boolean' },
    origin: { type: 'string' },
    rev: { type: 'string' },
    // B2 additive：tier 分账投影（origin 派生）；不入 required（旧 port 无此字段兼容）。
    tier: { type: 'string', enum: ['auto', 'persistent'] },
    friend: {
      type: 'object',
      required: ['since', 'origin'],
      properties: {
        since: { type: 'number' },
        origin: { type: 'string' },
        nick: { type: 'string' },
      },
    },
  },
} as const;

const implicitSchema = {
  type: 'object',
  required: ['source', 'target', 'muted'],
  properties: {
    source: { type: 'string' },
    target: { type: 'string' },
    muted: { type: 'boolean' },
  },
} as const;

const muteParamsSchema = {
  type: 'object',
  required: ['agent_id', 'source'],
  properties: {
    agent_id: { type: 'string', minLength: 1 },
    // q-subscription-control：source enum 统一补 team-log（显式源静音同 agent 先例）；
    // F3 D1 补 directory（第五显式源同型）。
    source: {
      type: 'string',
      enum: ['inbox', 'bash-job', 'bus', 'agent', 'team-log', 'directory'],
    },
    target: { type: 'string' },
  },
} as const;

/** add/remove 参数（显式源全量；隐式源增删走 mute/unmute） */
const explicitParamsSchema = {
  type: 'object',
  required: ['agent_id', 'source', 'target'],
  properties: {
    agent_id: { type: 'string', minLength: 1 },
    source: {
      type: 'string',
      enum: ['file', 'health', 'script', 'agent', 'team-log', 'directory'],
    },
    target: { type: 'string', minLength: 1 },
  },
} as const;

const addResultSchema = {
  type: 'object',
  required: ['key', 'source', 'target'],
  properties: {
    key: { type: 'string' },
    source: { type: 'string' },
    target: { type: 'string' },
  },
} as const;

const removeResultSchema = {
  type: 'object',
  required: ['key', 'outcome'],
  properties: {
    key: { type: 'string' },
    outcome: { type: 'string', enum: ['removed', 'muted'] },
  },
} as const;

/** bulk 过滤参数（remove 无单目标 / prune 共用；与工具面 schema 同形状） */
const bulkFilterProps = {
  source: {
    type: 'string',
    enum: [
      'file',
      'health',
      'script',
      'agent',
      'inbox',
      'bash-job',
      'bus',
      'team-log',
      'directory',
    ],
  },
  tier: { type: 'string', enum: ['auto', 'persistent'] },
  prefix: { type: 'string' },
  dead_only: { type: 'boolean' },
  confirm: { type: 'boolean' },
} as const;

const bulkResultSchema = {
  type: 'object',
  required: ['preview', 'removed', 'muted', 'preserved', 'entries', 'truncated'],
  properties: {
    preview: { type: 'boolean' },
    removed: { type: 'number' },
    muted: { type: 'number' },
    preserved: { type: 'number' },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        required: ['key', 'outcome'],
        properties: {
          key: { type: 'string' },
          outcome: { type: 'string', enum: ['removed', 'muted'] },
        },
      },
    },
    truncated: { type: 'boolean' },
  },
} as const;

const catalogResultSchema = {
  type: 'object',
  required: ['implicit', 'scripts', 'nodes', 'agents', 'teams', 'file', 'truncated'],
  properties: {
    implicit: {
      type: 'array',
      items: {
        type: 'object',
        required: ['source', 'target', 'default_on'],
        properties: {
          source: { type: 'string' },
          target: { type: 'string' },
          default_on: { type: 'boolean' },
        },
      },
    },
    scripts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'scope', 'schedule', 'output'],
        properties: {
          name: { type: 'string' },
          scope: { type: 'string' },
          schedule: { type: 'string', enum: ['run', 'request', 'interval'] },
          interval_seconds: { type: 'number' },
          output: { type: 'string', enum: ['diff', 'full'] },
        },
      },
    },
    nodes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['node_id', 'name'],
        properties: { node_id: { type: 'string' }, name: { type: 'string' } },
      },
    },
    agents: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'visibility'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          role: { type: 'string' },
          team_id: { type: 'string' },
          visibility: { type: 'string' },
        },
      },
    },
    teams: {
      type: 'array',
      items: {
        type: 'object',
        required: ['team_id', 'name'],
        properties: { team_id: { type: 'string' }, name: { type: 'string' } },
      },
    },
    // F3 D1 additive：directory 发现行（不入 required，旧 port 无此字段兼容）。
    directory: {
      type: 'object',
      required: ['target', 'nodes', 'agents', 'peers'],
      properties: {
        target: { type: 'string' },
        nodes: { type: 'number' },
        agents: { type: 'number' },
        peers: { type: 'number' },
      },
    },
    file: {
      type: 'object',
      required: ['allowed_roots'],
      properties: { allowed_roots: { type: 'array', items: { type: 'string' } } },
    },
    truncated: { type: 'boolean' },
  },
} as const;

const muteResultSchema = {
  type: 'object',
  required: ['key', 'muted'],
  properties: { key: { type: 'string' }, muted: { type: 'boolean' } },
} as const;

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createSubscriptionMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处
 * （subscription 命名空间自动在位，消 L-075 五次复发类）。
 */
export const SUBSCRIPTION_RPC_NAMESPACES = ['subscription'] as const;

export function createSubscriptionMethods(deps: SubscriptionMethodsDeps): RpcMethodDefinition[] {
  const requirePort = (): SubscriptionPort => {
    if (deps.subscription === undefined) {
      throw new RpcError('not_supported', 'subscription port is not wired');
    }
    return deps.subscription;
  };

  return [
    {
      name: 'subscription.list',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: { agent_id: { type: 'string' } },
      },
      result_schema: {
        type: 'object',
        required: ['entries', 'implicit'],
        properties: {
          session_id: { type: 'string' },
          entries: { type: 'array', items: entrySchema },
          implicit: { type: 'array', items: implicitSchema },
        },
      },
      handler: async (params, ctx) => {
        const port = requirePort();
        const agentId = typeof params.agent_id === 'string' ? params.agent_id : undefined;
        assertSubscriptionAccess(ctx.principal, ctx.connection, agentId);
        return await port.list(agentId);
      },
    },
    {
      name: 'subscription.mute',
      permission: 'write',
      params_schema: muteParamsSchema,
      result_schema: muteResultSchema,
      handler: async (params, ctx) => {
        const port = requirePort();
        const agentId = stringParam(params, 'agent_id');
        const source = stringParam(params, 'source');
        const target = typeof params.target === 'string' ? params.target : undefined;
        assertSubscriptionAccess(ctx.principal, ctx.connection, agentId);
        return await port.mute(agentId, source, target);
      },
    },
    {
      name: 'subscription.unmute',
      permission: 'write',
      params_schema: muteParamsSchema,
      result_schema: muteResultSchema,
      handler: async (params, ctx) => {
        const port = requirePort();
        const agentId = stringParam(params, 'agent_id');
        const source = stringParam(params, 'source');
        const target = typeof params.target === 'string' ? params.target : undefined;
        assertSubscriptionAccess(ctx.principal, ctx.connection, agentId);
        return await port.unmute(agentId, source, target);
      },
    },
    {
      name: 'subscription.add',
      permission: 'write',
      params_schema: explicitParamsSchema,
      result_schema: addResultSchema,
      handler: async (params, ctx) => {
        const port = requirePort();
        const agentId = stringParam(params, 'agent_id');
        assertSubscriptionAccess(ctx.principal, ctx.connection, agentId);
        return await port.add(
          agentId,
          stringParam(params, 'source'),
          stringParam(params, 'target'),
        );
      },
    },
    {
      name: 'subscription.remove',
      permission: 'write',
      // §14 additive：target 在 ⇒ 单条 remove（现态）；缺省 ⇒ bulk 过滤 / 裸全清 confirm 闸。
      params_schema: {
        type: 'object',
        required: ['agent_id'],
        properties: {
          agent_id: { type: 'string', minLength: 1 },
          source: bulkFilterProps.source,
          target: { type: 'string' },
          tier: bulkFilterProps.tier,
          prefix: bulkFilterProps.prefix,
          dead_only: bulkFilterProps.dead_only,
          confirm: bulkFilterProps.confirm,
        },
      },
      // 双形结果（单条 {key,outcome} / bulk {preview,removed,…}）：校验器子集无 oneOf
      // （schemas.ts 口径），用超集形状——两形字段皆可选声明，required 不跨形强加。
      result_schema: {
        type: 'object',
        properties: {
          ...removeResultSchema.properties,
          ...bulkResultSchema.properties,
        },
      },
      handler: async (params, ctx) => {
        const port = requirePort();
        const agentId = stringParam(params, 'agent_id');
        const target =
          typeof params.target === 'string' && params.target.trim() !== ''
            ? params.target
            : undefined;
        assertSubscriptionAccess(ctx.principal, ctx.connection, agentId);
        // Q2：**模糊输入不落 bulk**——agent 面必须给显式 target；
        // 仅 human/owner 传输保留 bulk（其自带 confirm 闸）。
        if (target === undefined && !isHumanOrOwnerTransport(ctx.principal, ctx.connection)) {
          throw new RpcError(
            'invalid_params',
            'bulk subscription removal requires an explicit target unless called from a human or owner transport',
          );
        }
        if (target !== undefined) {
          return await port.remove(agentId, stringParam(params, 'source'), target);
        }
        return await port.bulkRemove(agentId, {
          ...(typeof params.source === 'string' ? { source: params.source } : {}),
          ...(typeof params.tier === 'string' ? { tier: params.tier } : {}),
          ...(typeof params.prefix === 'string' ? { prefix: params.prefix } : {}),
          dead_only: params.dead_only === true,
          confirm: params.confirm === true,
        });
      },
    },
    {
      // §14 prune：dead-only 一键清（含 manual 死条目 = S3 逃生口批量版，手动非自动）。
      // permission write→ask 同 remove 口径；命名空间 subscription 已在 structural 投影（L-075 零改动）。
      name: 'subscription.prune',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['agent_id'],
        properties: { agent_id: { type: 'string', minLength: 1 } },
      },
      result_schema: bulkResultSchema,
      handler: async (params, ctx) => {
        const port = requirePort();
        const agentId = stringParam(params, 'agent_id');
        // 闸2 必修①：`prune`（write·bulkRemove）是 `remove` 的 bulk 旁路，必须同口径挂闸
        // （agent 面仅自身；桥面/匿名/team/control 拒）。
        assertSubscriptionAccess(ctx.principal, ctx.connection, agentId);
        return await port.bulkRemove(agentId, { dead_only: true });
      },
    },
    {
      name: 'subscription.catalog',
      permission: 'read',
      params_schema: { type: 'object', properties: {} },
      result_schema: catalogResultSchema,
      handler: async (_params, ctx) => {
        const port = requirePort();
        // viewer 口径与 agents.list 同（visibleAgents）：agent 身份按自身可见性，
        // human（admin 与非 admin）'*'（C3 canView 旁路 private）；team-scoped（无
        // agent_id）⇒ undefined fail-closed——不得把 '*' 给非 human 而放宽 private。
        const viewer =
          ctx.principal.agent_id ?? (isHumanPrincipal(ctx.principal) ? '*' : undefined);
        return await port.catalog(viewer);
      },
    },
  ];
}
