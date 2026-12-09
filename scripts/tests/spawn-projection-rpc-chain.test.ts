/**
 * 回归测试：spawn 时声明投射模式 —— **RPC 适配器全链**（闸3 预告 FAIL 的修复证）。
 *
 * 背景（arch-lead d802e7a1 根因）：e9ab8bf8 只在 gateway 单点注入 `projection`，
 * 而 app 侧 `createAgentControl` 的 create 适配器是**显式字段白名单**，没有投影键
 * ⇒ 注入被静默丢弃 ⇒ service 收到 undefined ⇒ 首会话恒 `placeholder`、非法词表
 * 永不校验（passthrough 首会话仍 placeholder / bogus 照样建成）。
 *
 * 改坏即红：
 * - 删掉 `src/agent/agent-control.ts` create 白名单里的 projection 映射 ⇒ 第一组红；
 * - 把 gateway 注入键改回 `projection`（端口契约外键名）⇒ 第一组红；
 * - 删掉 `normalizeCreateFailure` 的投射域码 case ⇒ 第二组红（域码被吞成 internal）；
 * - 改动 ADR-104 §8.3.1 单调收紧裁决 ⇒ 第三组红。
 */
import { describe, expect, it } from 'bun:test';
import type { AgentService } from '../../packages/agent/src/index';
import {
  armProjectionDeclaration,
  assertProjectionModeAllowedForChild,
  declareProjection,
  isProjectionModeAllowedForChild,
  knownProjectionMode,
  type ProjectionMode,
  resetProjectionDeclarations,
} from '../../packages/core/src/context/projection-policy';
import { createAgentMethods } from '../../packages/serve/src/gateway/methods/agents';
import { RpcError } from '../../packages/serve/src/rpc';
import { createAgentControl } from '../../src/agent/agent-control';

/** 一条 `agents.create` 条目在 service 侧实际收到的成员入参。 */
type ServiceMemberInput = Record<string, unknown>;

/**
 * 假的 AgentService 端口：只实现 `create`（适配器白名单要验证的那一段）。
 * `failure` 非空时逐条返回该域码（模拟 agent 层声明校验抛错后的 settleBatch 产物）。
 */
function stubService(options: { failure?: { code: string; error: string } } = {}): {
  service: AgentService;
  seen: ServiceMemberInput[];
} {
  const seen: ServiceMemberInput[] = [];
  const service = {
    async create(input: { members: ServiceMemberInput[] }) {
      seen.push(...input.members);
      const results = input.members.map(() =>
        options.failure !== undefined
          ? { ok: false as const, code: options.failure.code, error: options.failure.error }
          : { ok: false as const, code: 'stub_no_spawn', error: 'stub: 不起 body' },
      );
      return { results };
    },
  } as unknown as AgentService;
  return { service, seen };
}

/** 驱动真实 `agents.create` handler：deps.agent 注入**真实适配器**（wire→control→service 全链）。 */
async function callCreate(
  params: Record<string, unknown>,
  options: { failure?: { code: string; error: string } } = {},
): Promise<{ seen: ServiceMemberInput[]; result: Record<string, unknown> }> {
  const { service, seen } = stubService(options);
  const control = createAgentControl(service, 'tenant-test');
  const methods = createAgentMethods({
    // handler 只用到 deps.agent；registry / liveRuns 供 list 面，本组测试不触达。
    registry: {} as never,
    liveRuns: () => [],
    agent: control,
  });
  const create = methods.find((method) => method.name === 'agents.create');
  if (create === undefined) throw new Error('agents.create 未注册');
  const result = (await create.handler(params, {
    principal: { role: 'write', scope: 'admin' },
    isAdmin: true,
    connection: 'local',
  } as never)) as { results: Array<Record<string, unknown>> };
  return { seen, result: result.results[0] ?? {} };
}

describe('agents.create wire → control → service：projection 透传', () => {
  it('projection_mode 经适配器白名单到达 service 的 projection 键（键名只对齐一次）', async () => {
    const { seen } = await callCreate({
      agents: [{ name: 'probe-proj', projection_mode: 'archive_notice' }],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.projection).toBe('archive_notice');
    // 端口键名不外泄到 service（service 只认 projection；双写会让两套口径并存）。
    expect('projection_mode' in (seen[0] ?? {})).toBe(false);
  });

  it('值原样透传（不被适配器臆改成 placeholder）', async () => {
    for (const mode of ['placeholder', 'passthrough', 'archive_notice', 'externalize', 'bogus']) {
      const { seen } = await callCreate({
        agents: [{ name: 'probe-proj', projection_mode: mode }],
      });
      expect(seen[0]?.projection).toBe(mode);
    }
  });

  it('缺省不写 projection 键（旧行为不变：service 按 placeholder + default 兜底）', async () => {
    const { seen } = await callCreate({ agents: [{ name: 'probe-proj' }] });
    expect('projection' in (seen[0] ?? {})).toBe(false);
  });

  it('projection_mode 非字符串 ⇒ wire 侧 invalid_params（RPC 拒绝，不是逐条 internal）', async () => {
    let caught: unknown;
    try {
      await callCreate({ agents: [{ name: 'probe-proj', projection_mode: 123 }] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RpcError);
    expect((caught as RpcError).code).toBe('invalid_params');
  });
});

/**
 * 分支事实（别再把「agents.create 恒带 spawnedBy」当成前提——scratch 实机推翻过）：
 * 父收窄只在 service 收到 `spawnedBy`（或 `parent_id`）时适用。
 *
 * - 纯 create / `workspace` / `team_id` 分支：只 spread `identity`（owner 传输无 agent 身份时为空），
 *   ⇒ 无父 ⇒ `parentSessionIds:[undefined,undefined]` ⇒ **不**收窄 ⇒ passthrough 可过；
 * - `from_session_id` / `kind:'peer'` / `kind:'contractor'` 分支：写 `spawnedBy: ownerId ?? 'human'`
 *   ⇒ 有父 ⇒ 父 placeholder 时 passthrough 被拒 `projection_mode_not_allowed`。
 *
 * 这两条用例守的是「哪条入口能观测到 passthrough」——canary 闸3 的断言口径依赖它。
 */
describe('agents.create 分支事实：谁带 spawnedBy（父收窄适用面）', () => {
  it('纯 create（owner 传输·无 agent 身份）不写 spawnedBy ⇒ 父收窄不适用（passthrough 可过）', async () => {
    const { seen } = await callCreate({
      agents: [{ name: 'probe-proj', projection_mode: 'passthrough' }],
    });
    expect(seen[0]?.projection).toBe('passthrough');
    expect(seen[0]?.spawnedBy).toBeUndefined();
    expect(seen[0]?.parent_id).toBeUndefined();
  });

  it("kind:'contractor' 分支写 spawnedBy ⇒ 父收窄适用（父 placeholder 时 passthrough 被拒）", async () => {
    const { seen } = await callCreate({
      agents: [{ name: 'probe-proj', kind: 'contractor', projection_mode: 'passthrough' }],
    });
    expect(seen[0]?.projection).toBe('passthrough');
    expect(seen[0]?.spawnedBy).toBe('human');
  });
});

describe('投射域码拒：normalizeCreateFailure 不吞域码（修①后拒路径首次可达）', () => {
  const cases = [
    { code: 'projection_declaration_invalid', error: '未知的投射模式：「bogus」' },
    {
      code: 'projection_mode_unavailable',
      error: '投射模式 externalize 在本版本不可用（destination store 未就绪）',
    },
    {
      code: 'projection_mode_not_allowed',
      error: '子会话不能放松父会话的投射模式：父 placeholder ⇒ 子请求 passthrough',
    },
  ] as const;

  for (const item of cases) {
    it(`${item.code} 原样出 wire（不得降级 internal）`, async () => {
      const { result } = await callCreate(
        { agents: [{ name: 'probe-proj', projection_mode: 'bogus' }] },
        { failure: { code: item.code, error: item.error } },
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe(item.code);
      expect(result.code).not.toBe('internal');
      expect(result.error).toBe(item.error);
    });
  }

  it('未注册的陌生码仍按 internal 兜底（本组修复不扩大网关白名单）', async () => {
    const { result } = await callCreate(
      { agents: [{ name: 'probe-proj' }] },
      { failure: { code: 'stub_no_spawn', error: 'stub' } },
    );
    expect(result.code).toBe('internal');
  });
});

describe('声明落地（S1 接线证）：service 的 projection 值 → 非 placeholder 声明', () => {
  it('archive_notice（父 placeholder 下合法的同层声明）产出非 placeholder 声明', async () => {
    const { seen } = await callCreate({
      agents: [{ name: 'probe-proj', projection_mode: 'archive_notice' }],
    });
    // service.createOne 把这一个值原样交给 declareSessionProjection({requested})（service.ts:1757-1760），
    // 后者交给 declareProjection：同一个值在这层产出 mode=archive_notice（非 placeholder）。
    const declaration = declareProjection({ mode: seen[0]?.projection as string });
    expect(declaration.mode).toBe('archive_notice');
    expect(declaration.mode).not.toBe('placeholder');
    // 父 placeholder 不阻碍它（同层，§8.3.1 只禁放松）。
    expect(() =>
      assertProjectionModeAllowedForChild('placeholder', declaration.mode),
    ).not.toThrow();
    // 声明落进程内登记表后读回一致（首会话状态写入前合并的就是这条）。
    resetProjectionDeclarations();
    armProjectionDeclaration('probe-first-session', declaration);
    expect(knownProjectionMode('probe-first-session')).toBe('archive_notice');
    resetProjectionDeclarations();
  });

  it('passthrough 在父 placeholder 下被拒 ⇒ projection_mode_not_allowed', () => {
    // ADR-104 §8.1 行3 / §8.3.1 / §8.4：父 placeholder ⇒ 子不得 passthrough（放松被拒）。
    // agents.create 恒带 spawnedBy（owner 传输 identity / 工具 caller），故该拒路径在
    // spawn 面上**是常态**：这不是丢键，是校验真的在跑（闸3 的 S1 口径须按此重钉）。
    let caught: unknown;
    try {
      assertProjectionModeAllowedForChild('placeholder', 'passthrough');
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string } | undefined)?.code).toBe('projection_mode_not_allowed');
    // 父模式读不到（未知）时 core 本身放行；**service 侧**用 `strictest ?? 'placeholder'`
    // 兜底成保守 placeholder（declareSessionProjection，service.ts:1401-1402）⇒ 同样被拒。
    const unknownParentMode: ProjectionMode | undefined = undefined;
    expect(isProjectionModeAllowedForChild(unknownParentMode, 'passthrough')).toBe(true);
    const resolvedParent: ProjectionMode = unknownParentMode ?? 'placeholder';
    expect(() => assertProjectionModeAllowedForChild(resolvedParent, 'passthrough')).toThrow();
    // 父 passthrough ⇒ 子 passthrough 合法（同层）。
    expect(() => assertProjectionModeAllowedForChild('passthrough', 'passthrough')).not.toThrow();
  });

  it('bogus ⇒ projection_declaration_invalid；externalize ⇒ projection_mode_unavailable', () => {
    const codes: string[] = [];
    for (const mode of ['bogus', 'externalize']) {
      try {
        declareProjection({ mode });
      } catch (error) {
        codes.push((error as { code?: string }).code ?? 'no-code');
      }
    }
    expect(codes).toEqual(['projection_declaration_invalid', 'projection_mode_unavailable']);
  });
});
