/**
 * 回归测试：ADR-104 §8.3.1 用户裁 2026-12-09（取消「单调收紧」硬条款·三条父子规则）。
 *
 * 口径（用户裁钉死·§10.1 行13）：
 * ① 根（无已知父会话·`spawnedBy` owner principal 不是会话）显式 opt-in 放行；
 * ② 父会话存在且 mode 已知 ⇒ 默认跟随父·子显式可**放宽也可收紧**（旧「子比父松 ⇒ 拒」废止）；
 * ③ 父会话存在但 mode 未知 ⇒ 保守 `placeholder`·显式 `passthrough` 拒 `projection_mode_not_allowed`；
 * ④ 未显式 ⇒ 默认跟随父（`source:'inherited'`）。
 *
 * 补充：rotate 默认跟随＋显式可改（§8.4 旧推论废止）·node `allowed_modes` 正交闸与
 * `params` 只能收紧（§4.2 clamp）**不在**本判据内（独立保留）·**contractor `spawnedBy:'human'`
 * 无父会话 ⇒ 放行**（spawn 修批 scratch ④ 现拒 ⇒ 本批后变，钉死回归）。
 *
 * 判据本体在 core（`resolveSessionProjection` / `collectProjectionParentSessions`），
 * 「是不是真实会话」的成员侧词典在 `packages/agent/src/projection-parents.ts`；
 * 服务层只做适配，故用**真实 MemberRegistry** + 源码锁各守一段。
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { memberProjectionSessionProbe } from '../../packages/agent/src/projection-parents';
import { type MemberRecord, MemberRegistry } from '../../packages/agent/src/registry';
import {
  collectProjectionParentSessions,
  normalizeProjectionParams,
  ProjectionModeNotAllowedError,
  type ProjectionParentSession,
  type ProjectionSessionProbe,
  resetProjectionDeclarations,
  resolveSessionProjection,
} from '../../packages/core/src/context/projection-policy';

const serviceSource = readFileSync(
  join(import.meta.dir, '../../packages/agent/src/service.ts'),
  'utf8',
);
const policySource = readFileSync(
  join(import.meta.dir, '../../packages/core/src/context/projection-policy.ts'),
  'utf8',
);

/** 合成 probe：`sessions` 里列出的 id 是真实会话，`unknown` 里的会话存在但 mode 读不到。 */
function probeOf(
  known: Record<string, 'passthrough' | 'placeholder' | 'archive_notice'>,
  unknown: readonly string[] = [],
): ProjectionSessionProbe {
  const unknownSet = new Set(unknown);
  return {
    isSession: (id) => id in known || unknownSet.has(id),
    modeOf: (id) => known[id],
  };
}

function parentsOf(
  candidates: readonly (string | undefined)[],
  probe: ProjectionSessionProbe,
): ProjectionParentSession[] {
  return collectProjectionParentSessions(candidates, probe);
}

/** 造一条最小可用的成员记录（registry 判据只读 id / binding / bindingHistory）。 */
function memberRecord(
  id: string,
  options: {
    liveSession?: string | undefined;
    retiredSessions?: readonly string[];
  } = {},
): MemberRecord {
  const liveSession = options.liveSession ?? id;
  return {
    id,
    sessionId: id,
    binding: {
      bindingId: liveSession,
      epoch: 0,
      createdAt: 1,
      lastActiveAt: 1,
      primary: true,
    },
    bindingHistory: (options.retiredSessions ?? []).map((sessionId) => ({
      session_id: sessionId,
      epoch: 0,
      started_at: 1,
      retired_at: 2,
    })),
    role: 'member',
    owner: id,
    visibility: 'team',
    state: 'idle',
    presence: 'live',
    membership: 'present',
    rotation: 'stable',
  };
}

beforeEach(() => {
  resetProjectionDeclarations();
});

describe('规则1 · 根（无已知父会话）⇒ 显式 opt-in 放行', () => {
  it('无父会话 + 显式 passthrough ⇒ 放行（basis root）', () => {
    expect(resolveSessionProjection({ requested: 'passthrough', parents: [] })).toEqual({
      mode: 'passthrough',
      basis: 'root',
    });
  });
  it('无父会话 + 未显式 ⇒ 默认 placeholder（§8.1）', () => {
    expect(resolveSessionProjection({ parents: [] })).toEqual({
      mode: 'placeholder',
      basis: 'root',
    });
  });
  it('「不是会话的 id」不进父集（owner principal / 未登记 id）⇒ 仍是根', () => {
    // probe 只认 'real-parent'，其余（'human' / 'ghost-remote'）不是会话。
    const parents = parentsOf(['human', 'human', 'ghost-remote'], probeOf({}));
    expect(parents).toEqual([]);
    expect(resolveSessionProjection({ requested: 'passthrough', parents })).toEqual({
      mode: 'passthrough',
      basis: 'root',
    });
  });
});

describe("回归 ④ · contractor spawnedBy='human' 无父会话 ⇒ 放行（真实 MemberRegistry）", () => {
  it('owner/spawnedBy 都是 human ⇒ 父集为空 ⇒ 显式 passthrough 放行', () => {
    const registry = new MemberRegistry(() => 1);
    const probe = memberProjectionSessionProbe(registry);
    // contractor 的两个候选父（parentId=owner='human'、spawnedBy='human'）都不是会话。
    const parents = parentsOf(['human', 'human'], probe);
    expect(parents).toEqual([]);
    expect(resolveSessionProjection({ requested: 'passthrough', parents })).toEqual({
      mode: 'passthrough',
      basis: 'root',
    });
  });
  it('spawnedBy 是本机在册成员 ⇒ 父集含该会话，且 mode 读不到 ⇒ 规则3 保守（对照）', () => {
    const registry = new MemberRegistry(() => 1);
    registry.add(memberRecord('creator'));
    const probe = memberProjectionSessionProbe(registry);
    const parents = parentsOf(['human', 'creator'], probe);
    expect(parents).toEqual([{ session_id: 'creator' }]);
    expect(() => resolveSessionProjection({ requested: 'passthrough', parents })).toThrow(
      ProjectionModeNotAllowedError,
    );
  });
  it('已退役会话（rotate 换下的旧 body）仍算真实父会话', () => {
    const registry = new MemberRegistry(() => 1);
    registry.add(
      memberRecord('creator', { liveSession: 'creator-2', retiredSessions: ['creator'] }),
    );
    const probe = memberProjectionSessionProbe(registry);
    const parents = parentsOf(['creator'], probe);
    expect(parents).toEqual([{ session_id: 'creator' }]);
  });
});

describe('规则2 · 父会话存在且 mode 已知 ⇒ 默认跟随父·显式可放宽也可收紧', () => {
  it('父 placeholder + 子显式 passthrough ⇒ 放行（旧单调收紧会拒·用户裁改写）', () => {
    const parents = parentsOf(['p'], probeOf({ p: 'placeholder' }));
    expect(resolveSessionProjection({ requested: 'passthrough', parents })).toEqual({
      mode: 'passthrough',
      basis: 'parent_known',
    });
  });
  it('父 passthrough + 子显式 placeholder ⇒ 放行（收紧）', () => {
    const parents = parentsOf(['p'], probeOf({ p: 'passthrough' }));
    expect(resolveSessionProjection({ requested: 'placeholder', parents })).toEqual({
      mode: 'placeholder',
      basis: 'parent_known',
    });
  });
  it('父 placeholder + 子显式 archive_notice ⇒ 放行（§8.3.1 gate 矩阵）', () => {
    const parents = parentsOf(['p'], probeOf({ p: 'placeholder' }));
    expect(resolveSessionProjection({ requested: 'archive_notice', parents })).toEqual({
      mode: 'archive_notice',
      basis: 'parent_known',
    });
  });
  it('父 archive_notice + 子显式 passthrough ⇒ 放行（放宽也允许）', () => {
    const parents = parentsOf(['p'], probeOf({ p: 'archive_notice' }));
    expect(resolveSessionProjection({ requested: 'passthrough', parents })).toEqual({
      mode: 'passthrough',
      basis: 'parent_known',
    });
  });
  it('未显式 ⇒ 默认跟随父（mode = 父·inherited_from = 主父）', () => {
    const parents = parentsOf(['p'], probeOf({ p: 'passthrough' }));
    expect(resolveSessionProjection({ parents })).toEqual({
      mode: 'passthrough',
      basis: 'parent_known',
      inherited_from: 'p',
    });
  });
  it('多父全已知 ⇒ 跟随顺序里的主父（rotate 当前会话 · seeded create 源会话）', () => {
    const parents = parentsOf(['current', 'primary'], probeOf({ primary: 'passthrough' }));
    expect(parents).toEqual([{ session_id: 'primary', mode: 'passthrough' }]);
    const seeded = parentsOf(
      ['source', 'parent', 'creator'],
      probeOf({ source: 'archive_notice', creator: 'passthrough' }),
    );
    expect(resolveSessionProjection({ parents: seeded })).toEqual({
      mode: 'archive_notice',
      basis: 'parent_known',
      inherited_from: 'source',
    });
  });
});

describe('规则3 · 父会话存在但 mode 未知 ⇒ 保守 placeholder', () => {
  it('显式 passthrough ⇒ 拒 projection_mode_not_allowed（保守兜底保留）', () => {
    const parents = parentsOf(['p'], probeOf({}, ['p']));
    expect(parents).toEqual([{ session_id: 'p' }]);
    let caught: unknown;
    try {
      resolveSessionProjection({ requested: 'passthrough', parents });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProjectionModeNotAllowedError);
    expect((caught as ProjectionModeNotAllowedError).code).toBe('projection_mode_not_allowed');
    expect((caught as ProjectionModeNotAllowedError).requested).toBe('passthrough');
    expect((caught as ProjectionModeNotAllowedError).parent).toBeNull();
  });
  it('显式 placeholder / archive_notice ⇒ 放行（同层）', () => {
    const parents = parentsOf(['p'], probeOf({}, ['p']));
    expect(resolveSessionProjection({ requested: 'placeholder', parents }).basis).toBe(
      'parent_unknown',
    );
    expect(resolveSessionProjection({ requested: 'archive_notice', parents })).toEqual({
      mode: 'archive_notice',
      basis: 'parent_unknown',
    });
  });
  it('未显式 ⇒ 保守 placeholder（不继承未知父）', () => {
    const parents = parentsOf(['p'], probeOf({}, ['p']));
    expect(resolveSessionProjection({ parents })).toEqual({
      mode: 'placeholder',
      basis: 'parent_unknown',
    });
  });
  it('多父：任一父 mode 未知 ⇒ 保守（关系级判据·不放宽）', () => {
    const parents = parentsOf(['known', 'unknown'], probeOf({ known: 'passthrough' }, ['unknown']));
    expect(() => resolveSessionProjection({ requested: 'passthrough', parents })).toThrow(
      ProjectionModeNotAllowedError,
    );
  });
});

describe('判据精化 · 「无父会话」与「父 mode 未知」不得混同（旧 strictest??placeholder 病灶）', () => {
  it('去重：同一 id 重复出现只算一个父', () => {
    const parents = parentsOf(['p', 'p', undefined], probeOf({ p: 'passthrough' }));
    expect(parents).toEqual([{ session_id: 'p', mode: 'passthrough' }]);
  });
  it('两种情形判据不同：无父 ⇒ root；父存在但未知 ⇒ parent_unknown', () => {
    expect(resolveSessionProjection({ parents: parentsOf([], probeOf({})) }).basis).toBe('root');
    expect(resolveSessionProjection({ parents: parentsOf(['p'], probeOf({}, ['p'])) }).basis).toBe(
      'parent_unknown',
    );
  });
  it('isSession 独立于 modeOf：会话存在 ≠ 模式可读', () => {
    const probe = probeOf({}, ['p']);
    expect(probe.isSession('p')).toBe(true);
    expect(probe.modeOf('p')).toBeUndefined();
    expect(probe.isSession('human')).toBe(false);
  });
});

describe('保留口径 · 严格度全序只剩「规则3 兜底」与「降级目标」两处用途', () => {
  it('policy：不再导出「子不能放松父」的单调收紧判据', () => {
    expect(policySource.includes('isProjectionModeAllowedForChild(')).toBe(false);
    expect(policySource.includes('assertProjectionModeAllowedForChild(')).toBe(false);
  });
  it('policy：严格度常量仍保留（规则3 / 降级目标），注释写明不再用于「子比父松」拒绝', () => {
    expect(policySource.includes('export const PROJECTION_MODE_STRICTNESS')).toBe(true);
    expect(policySource.includes('不再**用于「子比父松 ⇒ 拒绝」')).toBe(true);
    expect(policySource.includes('assertProjectionModeAllowedUnderUnknownParent')).toBe(true);
  });
});

describe('服务层适配 · 只用三条规则，按真实会话过滤父集', () => {
  it('declareSessionProjection 走 resolveSessionProjection，不再用 strictest??placeholder', () => {
    expect(serviceSource.includes('resolveSessionProjection({')).toBe(true);
    expect(serviceSource.includes('strictest')).toBe(false);
    expect(serviceSource.includes('assertProjectionModeAllowedForChild')).toBe(false);
  });
  it('父集由 memberProjectionSessionProbe 判定（真实会话：live/退役/已声明）', () => {
    expect(serviceSource.includes('memberProjectionSessionProbe(this.registry)')).toBe(true);
    const parentsSource = readFileSync(
      join(import.meta.dir, '../../packages/agent/src/projection-parents.ts'),
      'utf8',
    );
    expect(parentsSource.includes('registry.getBySession(')).toBe(true);
    expect(parentsSource.includes('registry.isRetiredSession(')).toBe(true);
    expect(parentsSource.includes('knownProjectionDeclaration(')).toBe(true);
    expect(parentsSource.includes('isReservedPrincipal(')).toBe(true);
  });
  it('未显式且父已知 ⇒ source inherited；显式 ⇒ 入口自己的 source（session_created / rotate）', () => {
    expect(serviceSource.includes("resolved.basis === 'parent_known'")).toBe(true);
    expect(serviceSource.includes("'inherited'")).toBe(true);
    expect(serviceSource.includes("source: 'rotate',")).toBe(true);
  });
  it('三个声明点的父候选按「主父在前」传入（create / seeded create / rotate）', () => {
    expect(serviceSource.includes('parentSessionIds: [parentId, spawnedBy]')).toBe(true);
    expect(
      serviceSource.includes('parentSessionIds: [fromSessionId, record.parentId, spawnedBy]'),
    ).toBe(true);
    expect(
      serviceSource.includes(
        'parentSessionIds: [sourceSessionId, primaryBinding(record)?.bindingId]',
      ),
    ).toBe(true);
  });
  it('rotate（§8.4）：父 = 源会话 + 当前 primary，默认跟随·显式可改', () => {
    const rotateBlock = serviceSource.slice(serviceSource.indexOf("source: 'rotate',"));
    expect(
      rotateBlock.includes(
        'parentSessionIds: [sourceSessionId, primaryBinding(record)?.bindingId]',
      ),
    ).toBe(true);
    expect(serviceSource.includes('旧「不得比当前更松」')).toBe(true);
  });
  it('params 只能收紧（§4.2 clamp）是独立口径：声明期不裁剪用户写下的值', () => {
    // 声明层只校验形状（非负有限数），clamp 与 `audit.params_clamped` 属决策层，
    // 用户裁未涉 params ⇒ 本批零接触。
    const params = normalizeProjectionParams({ keepRecentMax: 99, volumeRatio: 0.5 });
    expect(params.keepRecentMax).toBe(99);
    expect(params.volumeRatio).toBe(0.5);
    expect(serviceSource.includes('readProjectionParams(rawParams)')).toBe(true);
  });
});
