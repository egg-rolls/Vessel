/**
 * q-active-workspace-binding-cli（PM 裁 A＋甲1）：`vessel bind` / `vessel unbind` 验收。
 *
 * 断言（PM 五条 + 判件会盯的两处）：
 * ① `--dry-run` 零写入，且计划字段与真写输出**一致**；
 * ② 真写后**按持久层回读**一致（`verification_basis=persisted-snapshot`，提示可能滞后）；
 * ③ **agent 身份调用被拒**（`VESSEL_SESSION_ID`/`VESSEL_RUN_ID` ⇒ fail-closed，零 RPC、零读）；
 * ④ `unbind` 后回读为空；
 * ⑤ 目录校验走既有 `checkActiveWorkspace()`（相对路径即拒、零 RPC）；
 * ⑥ **区分「未绑定」与「读不到」**：`ok+''` ⇒ 未绑定；`field_absent`/`snapshot_missing`
 *    等 ⇒ `unverified:<code>`（绝不合并）；
 * ⑦ 服务端错误**原文透传**（CLI 不再自己判一遍权限）；
 * ⑧ 读面单源：`parseAgentSnapshotText()` 复用的解析在真实快照文件上工作（五种结果各一）。
 *
 * 全部 scratch（mkdtemp），不碰 `~/.vessel`、不连真 gateway（target/reader 注入）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentSnapshotStore, type PersistedAgentRecord } from '../../packages/agent/src/index';
import type { VesselConfig } from '../../packages/config/src/index';
import {
  type ActiveWorkspaceReader,
  type ActiveWorkspaceReadResult,
  createPersistedActiveWorkspaceReader,
} from '../../src/cli/commands/active-workspace-read';
import {
  AGENT_SESSION_ENV_MARKERS,
  activeWorkspaceCommand,
  detectAgentSession,
} from '../../src/cli/commands/bind-command';
import type { ControlPlaneTarget } from '../../src/cli/control-plane-target';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* 临时目录交给系统回收 */
    }
  }
});

interface Call {
  method: string;
  params: unknown;
}

function fakeTarget(input: {
  calls: Call[];
  agents?: Array<{ id: string; depth: number }>;
  updateError?: string;
  onUpdate?: (params: unknown) => void;
}): ControlPlaneTarget {
  return {
    kind: 'local',
    baseUrl: 'http://127.0.0.1:0',
    token: 'test',
    async request<T>(method: string, params?: unknown): Promise<T> {
      input.calls.push({ method, params });
      if (method === 'agents.list') {
        return { agents: input.agents ?? [{ id: 'main-1', depth: 0 }] } as unknown as T;
      }
      if (method === 'agents.update') {
        if (input.updateError !== undefined) throw new Error(input.updateError);
        input.onUpdate?.(params);
        return {} as unknown as T;
      }
      throw new Error(`unexpected method: ${method}`);
    },
    close(): void {},
  } as ControlPlaneTarget;
}

function readerOf(
  result: ActiveWorkspaceReadResult | (() => ActiveWorkspaceReadResult),
  state: { reads: number },
): ActiveWorkspaceReader {
  return {
    basis: 'persisted-snapshot',
    file: '/scratch/agents/default.json',
    async read(): Promise<ActiveWorkspaceReadResult> {
      state.reads += 1;
      return typeof result === 'function' ? result() : result;
    },
  };
}

const CONFIG = { tenantId: 'default' } as unknown as VesselConfig;

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'q-ws-bind-'));
  dirs.push(dir);
  return dir;
}

describe('③ agent 身份 fail-closed（负数用例）', () => {
  it.each([...AGENT_SESSION_ENV_MARKERS])(
    'env %s 命中 ⇒ 拒绝执行，且零 RPC、零读',
    async (marker) => {
      const calls: Call[] = [];
      const state = { reads: 0 };
      const result = await activeWorkspaceCommand({
        action: 'bind',
        dir: scratch(),
        env: { [marker]: 'agent-session-1' },
        config: CONFIG,
        dataDir: scratch(),
        target: fakeTarget({ calls }),
        reader: readerOf({ status: 'ok', value: '' }, state),
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('human-only');
      expect(result.stderr).toContain(marker);
      expect(calls).toHaveLength(0);
      expect(state.reads).toBe(0);
    },
  );

  it('无标记时放行（人类终端形状）', () => {
    expect(detectAgentSession({})).toBeUndefined();
    expect(detectAgentSession({ VESSEL_SESSION_ID: 'x' })).toBe('VESSEL_SESSION_ID');
  });
});

describe('⑤ 目录校验走既有 checkActiveWorkspace（单源）', () => {
  it('相对路径 ⇒ 既有错误码，零 RPC', async () => {
    const calls: Call[] = [];
    const result = await activeWorkspaceCommand({
      action: 'bind',
      dir: 'relative/workspace',
      env: {},
      config: CONFIG,
      dataDir: scratch(),
      target: fakeTarget({ calls }),
      reader: readerOf({ status: 'ok', value: '' }, { reads: 0 }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('active_workspace_not_absolute');
    expect(calls).toHaveLength(0);
  });
});

describe('① dry-run 零写入 与 真写输出一致；② 回读一致', () => {
  it('bind：dry-run 无写；真写一次 agents.update；计划字段一致；回读 verified', async () => {
    const workspace = scratch();
    const dataDir = scratch();
    const calls: Call[] = [];
    let stored = '/old/workspace';
    const readerState = { reads: 0 };
    const reader = readerOf(() => ({ status: 'ok', value: stored }), readerState);

    const dry = await activeWorkspaceCommand({
      action: 'bind',
      dir: workspace,
      dryRun: true,
      json: true,
      env: {},
      config: CONFIG,
      dataDir,
      target: fakeTarget({ calls }),
      reader,
    });
    expect(dry.exitCode).toBe(0);
    expect(calls.filter((call) => call.method === 'agents.update')).toHaveLength(0);
    const dryPlan = JSON.parse(dry.stdout) as Record<string, unknown>;
    expect(dryPlan.key).toBe('active_workspace');
    expect(dryPlan.from).toBe('/old/workspace');
    expect(dryPlan.to).toBe(workspace);
    expect(dryPlan.write).toBe('skipped');

    const real = await activeWorkspaceCommand({
      action: 'bind',
      dir: workspace,
      json: true,
      env: {},
      config: CONFIG,
      dataDir,
      target: fakeTarget({
        calls,
        onUpdate: () => {
          stored = workspace; // 模拟服务端落库
        },
      }),
      reader,
    });
    expect(real.exitCode).toBe(0);
    const realPlan = JSON.parse(real.stdout) as Record<string, unknown>;
    // ① dry-run 与真写：计划字段逐个一致（只允许 write/verification 不同）
    for (const key of [
      'command',
      'agent_id',
      'key',
      'from',
      'to',
      'rollback',
      'self_binding_only',
    ]) {
      expect(realPlan[key]).toEqual(dryPlan[key] as unknown);
    }
    const updates = calls.filter((call) => call.method === 'agents.update');
    expect(updates).toHaveLength(1);
    expect(updates[0]?.params).toEqual({
      agents: [{ agent_id: 'main-1', active_workspace: workspace }],
    });
    // ② 回读口径写明基准
    expect(realPlan.verification).toBe('verified');
    expect(realPlan.verification_basis).toBe('persisted-snapshot');
    expect(realPlan.snapshot_may_lag_runtime).toBe(true);
  });

  it('② 负例：服务端没落库 ⇒ mismatch 且 exit 1', async () => {
    const workspace = scratch();
    const result = await activeWorkspaceCommand({
      action: 'bind',
      dir: workspace,
      json: true,
      env: {},
      config: CONFIG,
      dataDir: scratch(),
      target: fakeTarget({ calls: [] }),
      reader: readerOf({ status: 'ok', value: '/old/workspace' }, { reads: 0 }),
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).verification).toContain('mismatch');
    expect(result.stderr).toContain('post-write verification failed');
  });
});

describe('④ unbind 回读为空', () => {
  it('unbind 写空串 ⇒ verified；计划 to=(cleared)', async () => {
    const calls: Call[] = [];
    let stored = '/bound/workspace';
    const result = await activeWorkspaceCommand({
      action: 'unbind',
      json: true,
      env: {},
      config: CONFIG,
      dataDir: scratch(),
      target: fakeTarget({
        calls,
        onUpdate: () => {
          stored = '';
        },
      }),
      reader: readerOf(() => ({ status: 'ok', value: stored }), { reads: 0 }),
    });
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(out.to).toBe('(cleared)');
    expect(out.verification).toBe('verified');
    expect(calls.find((call) => call.method === 'agents.update')?.params).toEqual({
      agents: [{ agent_id: 'main-1', active_workspace: '' }],
    });
  });

  it('unbind 后回读仍有值 ⇒ exit 1', async () => {
    const result = await activeWorkspaceCommand({
      action: 'unbind',
      json: true,
      env: {},
      config: CONFIG,
      dataDir: scratch(),
      target: fakeTarget({ calls: [] }),
      reader: readerOf({ status: 'ok', value: '/still/bound' }, { reads: 0 }),
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).verification).toContain('mismatch');
  });
});

describe('⑥ 「未绑定」与「读不到」必须分开（判件盯点）', () => {
  it('ok+空串 ⇒ 未绑定；field_absent / snapshot_missing ⇒ unverified:<code>', async () => {
    const cases: Array<{ read: ActiveWorkspaceReadResult; expect: string }> = [
      { read: { status: 'ok', value: '' }, expect: '(none: 未绑定)' },
      {
        read: { status: 'unverified', code: 'field_absent', detail: 'never bound' },
        expect: '(unverified: field_absent',
      },
      {
        read: { status: 'unverified', code: 'snapshot_missing', detail: 'not found' },
        expect: '(unverified: snapshot_missing',
      },
      {
        read: { status: 'unverified', code: 'snapshot_unparsable', detail: 'bad json' },
        expect: '(unverified: snapshot_unparsable',
      },
    ];
    for (const testCase of cases) {
      const result = await activeWorkspaceCommand({
        action: 'bind',
        dir: scratch(),
        dryRun: true,
        env: {},
        config: CONFIG,
        dataDir: scratch(),
        target: fakeTarget({ calls: [] }),
        reader: readerOf(testCase.read, { reads: 0 }),
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`from: ${testCase.expect}`);
    }
  });
});

describe('⑦ 服务端错误原文透传（CLI 不自己判权限）', () => {
  it('self-binding 闸错误原文出现在 stderr', async () => {
    const workspace = scratch();
    const message =
      'invalid_params: active_workspace is only allowed for self-binding (approval_id primitive not implemented)';
    const result = await activeWorkspaceCommand({
      action: 'bind',
      dir: workspace,
      env: {},
      config: CONFIG,
      dataDir: scratch(),
      target: fakeTarget({ calls: [], updateError: message }),
      reader: readerOf({ status: 'ok', value: '' }, { reads: 0 }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
  });
});

describe('⑧ 读面单源：parseAgentSnapshotText 复用的真实快照解析', () => {
  function snapshotFile(dataDir: string, content?: string): void {
    mkdirSync(join(dataDir, 'agents'), { recursive: true });
    if (content !== undefined)
      writeFileSync(join(dataDir, 'agents', 'default.json'), content, 'utf8');
  }

  const member = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      version: 5,
      members: [
        {
          id: 'main-1',
          session_id: 'sess-1',
          visibility: 'private',
          state: 'idle',
          active_workspace: '/bound/dir',
          ...extra,
        },
      ],
    });

  it('五种结果各自可辨（ok / field_absent / agent_absent / snapshot_missing / unparsable）', async () => {
    const okDir = scratch();
    snapshotFile(okDir, member());
    expect(
      await createPersistedActiveWorkspaceReader({ dataDir: okDir, tenantId: 'default' }).read(
        'main-1',
      ),
    ).toEqual({
      status: 'ok',
      value: '/bound/dir',
    });

    const emptyDir = scratch();
    snapshotFile(emptyDir, member({ active_workspace: '' }));
    expect(
      await createPersistedActiveWorkspaceReader({ dataDir: emptyDir, tenantId: 'default' }).read(
        'main-1',
      ),
    ).toEqual({
      status: 'ok',
      value: '',
    });

    const absentFieldDir = scratch();
    snapshotFile(
      absentFieldDir,
      JSON.stringify({
        version: 5,
        members: [{ id: 'main-1', session_id: 'sess-1', visibility: 'private', state: 'idle' }],
      }),
    );
    expect(
      (
        await createPersistedActiveWorkspaceReader({
          dataDir: absentFieldDir,
          tenantId: 'default',
        }).read('main-1')
      ).status,
    ).toBe('unverified');
    expect(
      await createPersistedActiveWorkspaceReader({
        dataDir: absentFieldDir,
        tenantId: 'default',
      }).read('main-1'),
    ).toMatchObject({ code: 'field_absent' });

    const okDir2 = scratch();
    snapshotFile(okDir2, member());
    expect(
      await createPersistedActiveWorkspaceReader({ dataDir: okDir2, tenantId: 'default' }).read(
        'ghost',
      ),
    ).toMatchObject({ status: 'unverified', code: 'agent_absent' });

    const missingDir = scratch();
    snapshotFile(missingDir);
    expect(
      await createPersistedActiveWorkspaceReader({ dataDir: missingDir, tenantId: 'default' }).read(
        'main-1',
      ),
    ).toMatchObject({ status: 'unverified', code: 'snapshot_missing' });

    const badDir = scratch();
    snapshotFile(badDir, '{ not json');
    expect(
      await createPersistedActiveWorkspaceReader({ dataDir: badDir, tenantId: 'default' }).read(
        'main-1',
      ),
    ).toMatchObject({ status: 'unverified', code: 'snapshot_unparsable' });
  });
});

describe('① 正控：绑定经持久层「重启重放」后仍生效（走既有 AgentSnapshotStore.load）', () => {
  const silentLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as unknown as ConstructorParameters<typeof AgentSnapshotStore>[1] extends
    | { logger?: infer L }
    | undefined
    ? L
    : never;

  function record(extra: Partial<PersistedAgentRecord> = {}): PersistedAgentRecord {
    return {
      id: 'main-1',
      session_id: 'sess-1',
      visibility: 'private',
      state: 'idle',
      ...extra,
    } as PersistedAgentRecord;
  }

  it('绑定写入快照 → 新实例 load()（模拟重启）后 active_workspace 仍在', async () => {
    const dataDir = scratch();
    const file = join(dataDir, 'agents', 'default.json');
    const bound = '/bound/workspace';

    const writer = new AgentSnapshotStore(file, { logger: silentLogger });
    expect(await writer.write([record({ active_workspace: bound })])).toBe(true);

    // 模拟重启：同一条路径、全新的 store 实例、只依赖持久层
    const restarted = new AgentSnapshotStore(file, { logger: silentLogger });
    const loaded = await restarted.load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.active_workspace).toBe(bound);
    // 并且 CLI 读面（复用同一解析）看到同一结论
    const read = await createPersistedActiveWorkspaceReader({ dataDir, tenantId: 'default' }).read(
      'main-1',
    );
    expect(read).toEqual({ status: 'ok', value: bound });
  });

  it('② 空串 ≠ 字段缺失：load() 层与读面层都区分「已解绑」与「从未绑定」', async () => {
    const clearedDir = scratch();
    const clearedFile = join(clearedDir, 'agents', 'default.json');
    const clearedStore = new AgentSnapshotStore(clearedFile, { logger: silentLogger });
    await clearedStore.write([record({ active_workspace: '' })]);

    const absentDir = scratch();
    const absentFile = join(absentDir, 'agents', 'default.json');
    const absentStore = new AgentSnapshotStore(absentFile, { logger: silentLogger });
    await absentStore.write([record()]);

    // load() 层：'' 被保留为 ''，缺失仍是 undefined
    const clearedLoaded = await new AgentSnapshotStore(clearedFile, {
      logger: silentLogger,
    }).load();
    expect(clearedLoaded[0]?.active_workspace).toBe('');
    expect(Object.hasOwn(clearedLoaded[0] as object, 'active_workspace')).toBe(true);

    const absentLoaded = await new AgentSnapshotStore(absentFile, { logger: silentLogger }).load();
    expect(absentLoaded[0]?.active_workspace).toBeUndefined();
    expect(Object.hasOwn(absentLoaded[0] as object, 'active_workspace')).toBe(false);

    // 读面层：两者输出必须不同
    const clearedRead = await createPersistedActiveWorkspaceReader({
      dataDir: clearedDir,
      tenantId: 'default',
    }).read('main-1');
    const absentRead = await createPersistedActiveWorkspaceReader({
      dataDir: absentDir,
      tenantId: 'default',
    }).read('main-1');
    expect(clearedRead).toEqual({ status: 'ok', value: '' });
    expect(absentRead).toMatchObject({ status: 'unverified', code: 'field_absent' });
    expect(clearedRead).not.toEqual(absentRead);
  });
});
