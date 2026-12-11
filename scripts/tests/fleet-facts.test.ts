/**
 * `vessel fleet facts` 回归（q-upgrade-loop·architect 框 `aedbadef`）。
 *
 * 判据（A3/A3b/A3c/A5）：
 * - 三分类互斥且按文件面判据；无法归类默认并入 `needs_restart` 并计入 `unclassified`；
 * - `boot_commit` 未报 ⇒ 沿用 `'unavailable'` 哨兵、`basis=observational`、`changes` **不可算**
 *   ⇒ `incomplete` 含 `changes` 且**不印 0**；
 * - `exit 0 ⇔ 四段全渲染`；incomplete 时**其余能算段照常渲染**；
 * - `residue` fail-closed：探针不可达 ⇒ `unknown`（绝 `none`）；`none`＝未检出。
 *
 * 零进程/零端口：全部 seam 注入。
 */
import { describe, expect, it } from 'bun:test';
import type { VesselConfig } from '../../packages/config/src/index';
import {
  buildResidue,
  classifyChangePath,
  classifyChanges,
  collectFacts,
  type FactsCommandOptions,
  RESIDUE_PROBE_COVERAGE,
  renderFacts,
} from '../../src/cli/commands/fleet/facts-command';
import type { NodeIdentity } from '../../src/gateway/restart-preflight';

const CONFIG = {
  node: { token: 't', port: 0, hostname: '127.0.0.1' },
} as unknown as VesselConfig;

function base(overrides: FactsCommandOptions = {}): FactsCommandOptions & {
  dataDir: string;
  config: VesselConfig;
  env: Record<string, string | undefined>;
} {
  return {
    dataDir: '/tmp/vessel-facts-test',
    config: CONFIG,
    env: {},
    now: () => 1_700_000_000_000,
    checkoutCommit: 'aaaa1111',
    checkoutCommitAt: 1_600_000_000_000,
    mainCommit: 'bbbb2222',
    readAudit: () => undefined,
    readBuildContent: () => null,
    readReservation: async () => null,
    readNodeRecord: async () => null,
    isAlive: () => false,
    diffNames: () => ['src/a.ts', 'apps/web/src/b.tsx', 'docs/c.md'],
    ...overrides,
  };
}

const IDENTITY: NodeIdentity = {
  pid: 4242,
  started_at: 1_650_000_000_000,
  boot_commit: 'aaaa1111',
};

describe('fleet facts · 分类（A3b）', () => {
  it('文件面判据：src/packages⇒restart，apps/web⇒build，docs/scripts/tests/desktop⇒no_action', () => {
    expect(classifyChangePath('src/a.ts')).toBe('needs_restart');
    expect(classifyChangePath('packages/serve/src/a.ts')).toBe('needs_restart');
    expect(classifyChangePath('package.json')).toBe('needs_restart');
    expect(classifyChangePath('apps/web/src/b.tsx')).toBe('needs_build_deploy');
    expect(classifyChangePath('docs/c.md')).toBe('no_action');
    expect(classifyChangePath('scripts/tests/d.test.ts')).toBe('no_action');
    // 正控（PM 判件要求）：桌面壳有独立产物、不随 node 重启 ⇒ ⓑ，**不得落未归类**。
    expect(classifyChangePath('apps/desktop/src/main/ipc.ts')).toBe('needs_build_deploy');
    expect(classifyChangePath('apps/desktop/package.json')).toBe('needs_build_deploy');
  });

  it('无法归类 ⇒ 默认并入 needs_restart 且计入 unclassified（ADR-110 A3b）', () => {
    expect(classifyChangePath('weird/thing.bin')).toBe('unclassified');
    const counts = classifyChanges(['src/a.ts', 'apps/web/x', 'weird/thing.bin']);
    expect(counts).toEqual({
      needs_restart: 2,
      needs_build_deploy: 1,
      no_action: 0,
      unclassified: 1,
    });
  });

  it('range 为空 ⇒ 三 0 是真 0（有 range 背书）', () => {
    expect(classifyChanges([])).toEqual({
      needs_restart: 0,
      needs_build_deploy: 0,
      no_action: 0,
      unclassified: 0,
    });
  });
});

describe('fleet facts · residue（fail-closed）', () => {
  const alive = (): boolean => true;
  it('stale_pid_record：记录在、进程死', () => {
    const residue = buildResidue({
      record: { pid: 111 } as never,
      reservation: null,
      isAlive: () => false,
      buildContent: null,
    });
    expect(residue.state).toBe('found');
    expect(residue.items[0]?.type).toBe('stale_pid_record');
  });

  it('foreign_live_process：记录 pid 活但与 health 自报 pid 不同', () => {
    const residue = buildResidue({
      record: { pid: 111 } as never,
      identity: { pid: 222, started_at: 1_650_000_000_000 } as NodeIdentity,
      reservation: null,
      isAlive: () => true,
      buildContent: null,
    });
    expect(residue.items.map((item) => item.type)).toContain('foreign_live_process');
  });

  it('accepted_reservation_pending：预约时刻晚于运行起点', () => {
    const residue = buildResidue({
      record: null,
      identity: { pid: 222, started_at: 1_650_000_000_000 } as NodeIdentity,
      reservation: { requested_at: 1_660_000_000_000 } as never,
      isAlive: alive,
      buildContent: null,
    });
    expect(residue.items.map((item) => item.type)).toContain('accepted_reservation_pending');
  });

  it('build_content_mismatch：inputs_mismatch=true 或 dist_digest 缺失', () => {
    const residue = buildResidue({
      record: null,
      reservation: null,
      isAlive: alive,
      buildContent: { inputs_mismatch: true, dist_digest: 'd', inputs_digest: 'i' },
    });
    expect(residue.items.map((item) => item.type)).toContain('build_content_mismatch');
    expect(residue.items[0]?.evidence).toMatchObject({ inputs_mismatch: true });
  });

  it('全部干净 ⇒ state=none（未检出，不是「不存在」断言）', () => {
    const residue = buildResidue({
      record: { pid: 111 } as never,
      identity: { pid: 111, started_at: 1_650_000_000_000 } as NodeIdentity,
      reservation: null,
      isAlive: alive,
      buildContent: { dist_digest: 'd', inputs_mismatch: false },
    });
    expect(residue).toEqual({ state: 'none', items: [] });
  });
});

describe('fleet facts · 组装与 exit 语义', () => {
  it('四段齐全 ⇒ 无 incomplete；changes 计数来自 diff 文件面', async () => {
    const { report, incomplete } = await collectFacts(
      base({ probeNodeIdentity: async () => IDENTITY }),
    );
    expect(incomplete).toEqual([]);
    expect(report.basis).toBe('structural');
    expect(report.running).toMatchObject({
      pid: 4242,
      boot_commit: 'aaaa1111',
      checkout_commit: 'aaaa1111',
      predates_checkout: false,
    });
    expect(report.changes).toEqual({
      range: { from: 'aaaa1111', to: 'bbbb2222' },
      needs_restart: 1,
      needs_build_deploy: 1,
      no_action: 1,
      unclassified: 0,
    });
    expect(report.last_upgrade).toEqual({ state: 'none' });
    expect(report.residue?.state).toBe('none');
    expect(report.inputs_digest?.startsWith('sha256:')).toBe(true);
    // 第四源：必须声明读的是哪一个 dist（否则「没有 mismatch」可能与「读错产物」无法区分）。
    expect(report.sources.build.path).toMatch(/[\\/]apps[\\/]web[\\/]dist[\\/]build\.json$/);
    expect(report.sources.build.dist_digest).toBe('unavailable');
    expect(report.sources.build.read_at).toBe(1_700_000_000_000);
  });

  it('boot_commit 未报 ⇒ unavailable 哨兵＋observational＋changes 不可算（不印 0）', async () => {
    const { report, incomplete } = await collectFacts(
      base({ probeNodeIdentity: async () => ({ pid: 4242, started_at: 1_650_000_000_000 }) }),
    );
    expect(report.running?.boot_commit).toBe('unavailable');
    expect(report.basis).toBe('observational');
    expect(report.changes).toBeUndefined();
    expect(incomplete).toContain('changes');
    // 能算的段仍渲染（PM 追加要求：只报错不报能报的＝作废零人工）。
    expect(report.running?.pid).toBe(4242);
    expect(report.last_upgrade).toEqual({ state: 'none' });
    expect(report.residue).toBeDefined();
  });

  it('身份探针不可达 ⇒ running 不可算，但 main/last_upgrade/residue 照常', async () => {
    const { report, incomplete } = await collectFacts(
      base({ probeNodeIdentity: async () => undefined }),
    );
    expect(report.running).toBeUndefined();
    expect(incomplete).toContain('running');
    expect(incomplete).toContain('changes');
    expect(report.main_commit).toBe('bbbb2222');
    expect(report.last_upgrade).toBeDefined();
  });

  it('审计解析失败 ⇒ last_upgrade incomplete（不当作 none）', async () => {
    const { incomplete } = await collectFacts(
      base({
        probeNodeIdentity: async () => IDENTITY,
        readAudit: () => ({ raw: '{not-json', mtimeMs: 1, size: 9 }),
      }),
    );
    expect(incomplete).toContain('last_upgrade');
  });

  it('residue 探针抛错 ⇒ unknown（绝不 none）', async () => {
    const { report } = await collectFacts(
      base({
        probeNodeIdentity: async () => IDENTITY,
        readNodeRecord: async () => {
          throw new Error('probe down');
        },
      }),
    );
    expect(report.residue).toEqual({ state: 'unknown', items: [] });
  });
});
describe('fleet facts · PM 裁定补强', () => {
  it('residue 覆盖面＝机读数组（未覆盖类型从数组缺席即可机检）', async () => {
    const { report } = await collectFacts(base({ probeNodeIdentity: async () => IDENTITY }));
    expect(report.residue_probe_coverage).toEqual([
      'stale_pid_record',
      'foreign_live_process',
      'accepted_reservation_pending',
      'build_content_mismatch',
    ]);
    expect(report.residue_probe_coverage).toEqual([...RESIDUE_PROBE_COVERAGE]);
    expect(report.residue_probe_coverage).not.toContain('mixed_boot_commits');
    expect(report.residue_probe_coverage).not.toContain('dirty_worktree_blocked_rollback');
  });

  it('unclassified>0 ⇒ basis 不得声称 structural（有猜的部分就降 observational）', async () => {
    const { report } = await collectFacts(
      base({
        probeNodeIdentity: async () => IDENTITY,
        diffNames: () => ['src/a.ts', 'weird/thing.bin'],
      }),
    );
    expect(report.changes?.unclassified).toBe(1);
    expect(report.basis).toBe('observational');
  });

  it('审计缺 schema_version ⇒ last_upgrade incomplete（唯一接口必须带版本）', async () => {
    const { incomplete } = await collectFacts(
      base({
        probeNodeIdentity: async () => IDENTITY,
        readAudit: () => ({
          raw: JSON.stringify({ status: 'partial', steps: [] }),
          mtimeMs: 1,
          size: 30,
        }),
      }),
    );
    expect(incomplete).toContain('last_upgrade');
  });

  it('带 schema_version 的审计 ⇒ state=present 且字段直通', async () => {
    const audit = {
      schema_version: 1,
      status: 'partial',
      steps: [{ name: 'stop', status: 'fail' }],
      failed_step: 'stop',
    };
    const { report, incomplete } = await collectFacts(
      base({
        probeNodeIdentity: async () => IDENTITY,
        readAudit: () => ({ raw: JSON.stringify(audit), mtimeMs: 1, size: 60 }),
      }),
    );
    expect(incomplete).toEqual([]);
    expect(report.last_upgrade).toMatchObject({
      state: 'present',
      status: 'partial',
      failed_step: 'stop',
    });
  });

  it('人类可读输出含「未归类」与 incomplete（PM：不能只在 JSON）', async () => {
    const { report } = await collectFacts(
      base({ probeNodeIdentity: async () => IDENTITY, diffNames: () => ['weird/thing.bin'] }),
    );
    const lines = renderFacts(report);
    const text = lines.join('\n');
    expect(text).toContain('未归类=1');
    expect(text).toContain('dist 产物=');
    expect(text).toContain('basis=observational');
    expect(text).toContain('覆盖范围内');
  });

  it('sources.build 反映注入的 dist_digest（第四源可对表）', async () => {
    const { report } = await collectFacts(
      base({
        probeNodeIdentity: async () => IDENTITY,
        readBuildContent: () => ({
          dist_digest: 'abc123',
          inputs_digest: 'i',
          inputs_mismatch: false,
        }),
      }),
    );
    expect(report.sources.build.dist_digest).toBe('abc123');
    expect(report.residue?.state).toBe('none');
  });

  it('inputs_digest 只哈希内容面：同状态两次调用同值；状态变则变', async () => {
    const first = await collectFacts(base({ probeNodeIdentity: async () => IDENTITY }));
    const second = await collectFacts(
      base({ probeNodeIdentity: async () => IDENTITY, now: () => 1_800_000_000_000 }),
    );
    expect(first.report.as_of).not.toBe(second.report.as_of);
    expect(first.report.inputs_digest).toBe(second.report.inputs_digest);
    const third = await collectFacts(
      base({ probeNodeIdentity: async () => IDENTITY, mainCommit: 'cccc3333' }),
    );
    expect(third.report.inputs_digest).not.toBe(first.report.inputs_digest);
  });

  describe('env_hygiene（q-env-datadir-leak 判据②）', () => {
    const PROD = '/tmp/vessel-prod-root';
    const trusted = (): boolean => true;

    it('生产锚可信且等于 effective ⇒ source=env＋is_production=true＋锚来源 flag＋无 reason', async () => {
      const { report } = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          dataDir: PROD,
          env: {
            VESSEL_DATA_DIR: PROD,
            VESSEL_NODE_TOKEN: 'super-secret-value',
            VESSEL_SESSION_ID: 's1',
          },
          config: { dataDir: PROD } as unknown as VesselConfig,
          productionDataDir: PROD,
          anchorTrusted: trusted,
        }),
      );
      const hygiene = report.env_hygiene;
      expect(hygiene.source).toBe('env');
      expect(hygiene.is_production_data_dir).toBe(true);
      expect(hygiene.production_anchor_source).toBe('flag');
      expect(hygiene.production_anchor_path).toBe(PROD);
      expect(hygiene.production_anchor_reason).toBeNull();
      expect(hygiene.credentials_visible).toEqual(['VESSEL_NODE_TOKEN']);
      expect(hygiene.vessel_vars_seen).toEqual([
        'VESSEL_DATA_DIR',
        'VESSEL_NODE_TOKEN',
        'VESSEL_SESSION_ID',
      ]);
      expect(hygiene.isolation).toBe('inherited');
      // 只允许名字：值不得出现在序列化输出里。
      expect(JSON.stringify(report)).not.toContain('super-secret-value');
    });

    it('清空 env＋锚可信但不同 ⇒ isolated＋is_production=false（与显式锚比对）', async () => {
      const { report } = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          env: {},
          productionDataDir: PROD,
          anchorTrusted: trusted,
        }),
      );
      expect(report.env_hygiene.source).toBe('default');
      expect(report.env_hygiene.is_production_data_dir).toBe(false);
      expect(report.env_hygiene.production_anchor_source).toBe('flag');
      expect(report.env_hygiene.production_anchor_reason).toBeNull();
      expect(report.env_hygiene.credentials_visible).toEqual([]);
      expect(report.env_hygiene.isolation).toBe('isolated');
    });

    it('锚缺失 ⇒ unknown＋anchor_missing（fail-closed，绝不 false）', async () => {
      const { report } = await collectFacts(
        base({ probeNodeIdentity: async () => IDENTITY, env: {} }),
      );
      expect(report.env_hygiene.is_production_data_dir).toBe('unknown');
      expect(report.env_hygiene.production_anchor_source).toBe('none');
      expect(report.env_hygiene.production_anchor_reason).toBe('anchor_missing');
    });

    it('锚不可信（路径不存在/不像 data 根）⇒ unknown＋reason，不许宣布隔离', async () => {
      const missing = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          productionDataDir: '/definitely/not/here',
          anchorTrusted: () => false,
        }),
      );
      expect(missing.report.env_hygiene.is_production_data_dir).toBe('unknown');
      expect(missing.report.env_hygiene.production_anchor_reason).toBe('anchor_path_not_found');

      const notRoot = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          productionDataDir: '/tmp',
          anchorTrusted: () => false,
        }),
      );
      expect(notRoot.report.env_hygiene.is_production_data_dir).toBe('unknown');
    });

    it('source 优先级：flag > env > config > default', async () => {
      const flag = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          dataDirExplicit: true,
          dataDir: '/tmp/dev-root',
          env: { VESSEL_DATA_DIR: PROD },
          config: { dataDir: PROD } as unknown as VesselConfig,
          productionDataDir: PROD,
          anchorTrusted: trusted,
        }),
      );
      expect(flag.report.env_hygiene.source).toBe('flag');
      expect(flag.report.env_hygiene.is_production_data_dir).toBe(false);

      const env = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          env: { VESSEL_DATA_DIR: PROD },
          config: { dataDir: '/tmp/config-root' } as unknown as VesselConfig,
          dataDir: PROD,
          productionDataDir: PROD,
          anchorTrusted: trusted,
        }),
      );
      expect(env.report.env_hygiene.source).toBe('env');

      const cfg = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          env: {},
          config: { dataDir: PROD } as unknown as VesselConfig,
          dataDir: PROD,
          productionDataDir: PROD,
          anchorTrusted: trusted,
        }),
      );
      expect(cfg.report.env_hygiene.source).toBe('config');
    });

    it('人读输出带 env 卫生行（锚来源/不可信原因/只名字）', async () => {
      const { report } = await collectFacts(
        base({
          probeNodeIdentity: async () => IDENTITY,
          env: { VESSEL_NODE_TOKEN: 'v' },
          productionDataDir: PROD,
          anchorTrusted: trusted,
        }),
      );
      const text = renderFacts(report).join('\n');
      expect(text).toContain('env 卫生：');
      expect(text).toContain('生产锚=');
      expect(text).toContain('凭证类 1 个');
      expect(text).not.toContain('v=');
    });
  });
});
