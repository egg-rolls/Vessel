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
 * - 删掉 `normalizeCreateFailure` 的投射域码 case ⇒ 第三组红（域码被吞成 internal）；
 * - 改动 ADR-104 §8.3.1 三条父子规则（父已知可放宽/父未知保守）⇒ 第四组红。
 *
 * 2026-12-09 用户裁（ADR-104 §8.3.1 改写）：**单调收紧已废止**——父 mode 已知时子显式
 * 可放宽也可收紧；只有「父会话存在但 mode 未知」才保守拒 `passthrough`。本文件第四组
 * 原验的旧口径（`assertProjectionModeAllowedForChild('placeholder','passthrough')` 必抛）
 * 已随之改写为规则2/规则3 分验（原断言在新规则下必红）。
 */
import { describe, expect, it } from 'bun:test';
import type { AgentService } from '../../packages/agent/src/index';
import {
  armProjectionDeclaration,
  declareProjection,
  knownProjectionMode,
  resetProjectionDeclarations,
  resolveSessionProjection,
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
 * 分支事实（2026-12-09 用户裁后重钉·别把「agents.create 恒带 spawnedBy ⇒ 恒被收窄」当前提）：
 *
 * 父子规则只在**候选 id 是真实会话**时才落到规则2/3（`projection-parents.ts` 的
 * `isSession`：live body ∥ 已退役 ∥ 已声明；保留 principal 与未登记 id **不是会话**）。
 *
 * - 纯 create / `workspace` / `team_id` 分支：只 spread `identity`（owner 传输无 agent 身份时为空），
 *   ⇒ 无 `spawnedBy` ⇒ 无父 ⇒ 规则1（根）⇒ passthrough **放行**；
 * - `from_session_id` / `kind:'peer'` / `kind:'contractor'` 分支：写 `spawnedBy: ownerId ?? 'human'`；
 *   owner 为 owner principal（`human`）⇒ **不是会话** ⇒ 仍是根 ⇒ passthrough **放行**
 *   （**本批用户裁的翻转点**：旧码把 'human' 当「父 mode 未知」而误拒）；
 *   仅当 owner 是本机在册成员会话时才走规则2（可放宽）/规则3（父未知保守）。
 *
 * 这两条用例守的是「哪条入口能观测到 passthrough」——canary 闸3 的断言口径依赖它；
 * 规则层（根/父已知/父未知）由 `adr104-projection-rules.test.ts` 27 例独立守。
 */
describe('agents.create 分支事实：谁写 spawnedBy（父会话判据适用面）', () => {
  it('纯 create（owner 传输·无 agent 身份）不写 spawnedBy ⇒ 无父 ⇒ 规则1 放行', async () => {
    const { seen } = await callCreate({
      agents: [{ name: 'probe-proj', projection_mode: 'passthrough' }],
    });
    expect(seen[0]?.projection).toBe('passthrough');
    expect(seen[0]?.spawnedBy).toBeUndefined();
    expect(seen[0]?.parent_id).toBeUndefined();
  });

  it("kind:'contractor' 分支写 spawnedBy='human' ⇒ owner principal 非会话 ⇒ 规则1 根 ⇒ passthrough 放行", async () => {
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
      error: '父会话存在但投射模式未知（保守按 placeholder）：子会话不能显式放宽到 passthrough',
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
    // 父 placeholder 不阻碍它（同层）；§8.3.1 规则2：父已知 ⇒ 子显式任意（放宽/收紧/同层）。
    expect(
      resolveSessionProjection({
        requested: declaration.mode,
        parents: [{ session_id: 'parent', mode: 'placeholder' }],
      }),
    ).toEqual({ mode: 'archive_notice', basis: 'parent_known' });
    // 声明落进程内登记表后读回一致（首会话状态写入前合并的就是这条）。
    resetProjectionDeclarations();
    armProjectionDeclaration('probe-first-session', declaration);
    expect(knownProjectionMode('probe-first-session')).toBe('archive_notice');
    resetProjectionDeclarations();
  });

  it('规则2：父已知 ⇒ 子显式放宽不被拒（2026-12-09 用户裁翻转·旧断言必红）', () => {
    // ADR-104 §8.3.1 规则2：父会话存在且 mode 已知 ⇒ 默认跟随父，子显式**可放宽也可收紧**。
    // 旧口径（`assertProjectionModeAllowedForChild('placeholder','passthrough')` 必抛）已废止。
    expect(
      resolveSessionProjection({
        requested: 'passthrough',
        parents: [{ session_id: 'parent', mode: 'placeholder' }],
      }),
    ).toEqual({ mode: 'passthrough', basis: 'parent_known' });
    // 收紧同样放行（父 passthrough ⇒ 子 placeholder）。
    expect(
      resolveSessionProjection({
        requested: 'placeholder',
        parents: [{ session_id: 'parent', mode: 'passthrough' }],
      }),
    ).toEqual({ mode: 'placeholder', basis: 'parent_known' });
    // 未显式 ⇒ 默认跟随父（§8.1 来源 inherited）。
    expect(
      resolveSessionProjection({ parents: [{ session_id: 'parent', mode: 'passthrough' }] }),
    ).toEqual({ mode: 'passthrough', basis: 'parent_known', inherited_from: 'parent' });
  });

  it('规则3：父会话存在但 mode 未知 ⇒ 显式 passthrough 仍拒 projection_mode_not_allowed', () => {
    // 「真正无法裁决」＝父会话存在但读不到 mode（规则3 保守兜底·2026-12-09 用户裁保留）。
    // 这不是已废止的单调收紧：父 mode 已知时子可放宽（上一用例）。
    let caught: unknown;
    try {
      resolveSessionProjection({
        requested: 'passthrough',
        parents: [{ session_id: 'parent-unknown-mode' }],
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as { code?: string } | undefined)?.code).toBe('projection_mode_not_allowed');
    // 同层放行；未显式 ⇒ 保守 placeholder。
    expect(
      resolveSessionProjection({ requested: 'archive_notice', parents: [{ session_id: 'x' }] }),
    ).toEqual({ mode: 'archive_notice', basis: 'parent_unknown' });
    expect(resolveSessionProjection({ parents: [{ session_id: 'x' }] })).toEqual({
      mode: 'placeholder',
      basis: 'parent_unknown',
    });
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
