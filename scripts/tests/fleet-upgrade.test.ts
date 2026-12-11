/**
 * `vessel fleet upgrade` 回归（q-upgrade-loop·architect 框 + PM §8.2/§9/§10 裁定）。
 *
 * 判据（PM 判件五条＋§8.2 四条）：
 * - pin 三档（boot_commit > checkout_fallback > none）且**禁相对式**；
 * - status 阶梯与不变量（success ⇒ incomplete=[] ∧ verify=pass；status≠success ⇒ exit≠0）；
 * - reason_code **闭合集由测试强制**（回执里出现集外码 ⇒ 红）；
 * - 审计**任何结局都写**＋`schema_version`＋`rollback_target`；
 * - **bootstrap `none` 路径**（旧码首跑真实态）必须有用例；
 * - **`verify.facts` 与 facts 同源同值**（同一对象原样嵌入）；
 * - `recovery` 三字段齐且 `restore_hint` 路径与 `backup_path` 逐字一致（含「restore 已执行后失败」格）。
 *
 * 零进程/零端口/零 git 写：全部 seam 注入。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VesselConfig } from '../../packages/config/src/index';
import type { FactsReport } from '../../src/cli/commands/fleet/facts-command';
import {
  ALLOWED_REASON_CODES,
  buildRecovery,
  chooseRollbackPin,
  collectReasonCodes,
  computeUpgradeInputsDigest,
  deriveStatus,
  evaluateRollbackEffect,
  evaluateVerify,
  isAbsoluteCommitRef,
  parseBackupPath,
  restoreExecutedFrom,
  type TreeAdvance,
  toHostPath,
  UPGRADE_REASON_CODES,
  type UpgradeCommandOptions,
  type UpgradeReceipt,
  upgradeCommand,
  writeAuditRecord,
} from '../../src/cli/commands/fleet/upgrade-command';

const CONFIG = { node: { token: 't', port: 0, hostname: '127.0.0.1' } } as unknown as VesselConfig;

const TARGET = 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111';
const PIN = 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222';
const NOW = 1_700_000_000_000;

function facts(overrides: Partial<FactsReport> = {}): FactsReport {
  return {
    facts: 1,
    as_of: NOW,
    basis: 'structural',
    residue_probe_coverage: [
      'stale_pid_record',
      'foreign_live_process',
      'accepted_reservation_pending',
      'build_content_mismatch',
    ],
    sources: {
      running: 'health.get:node',
      pid_record: 'gateway.pid',
      checkout: 'git rev-parse HEAD',
      main: 'git rev-parse refs/heads/main',
      audit: '/tmp/audit',
      residue: 'probe',
      build: { path: '/tmp/build.json', dist_digest: 'unavailable', read_at: NOW },
    },
    running: {
      version: '3.1.0',
      pid: 4242,
      started_at: NOW - 1000,
      boot_commit: TARGET,
      checkout_commit: TARGET,
      predates_checkout: false,
    },
    main_commit: TARGET,
    changes: {
      range: { from: TARGET, to: TARGET },
      needs_restart: 0,
      needs_build_deploy: 0,
      no_action: 0,
      unclassified: 0,
    },
    last_upgrade: { state: 'none' },
    residue: { state: 'none', items: [] },
    env_hygiene: {
      effective_data_dir: '/tmp/vessel-upgrade-test',
      source: 'flag',
      is_production_data_dir: false,
      production_anchor_source: 'none',
      production_anchor_path: null,
      production_anchor_reason: 'anchor_missing',
      vessel_vars_seen: [],
      credentials_visible: [],
      isolation: 'isolated',
    },
    inputs_digest: 'sha256:deadbeef',
    ...overrides,
  };
}

const TREE_OK: TreeAdvance = {
  ok: true,
  reason_code: null,
  repo_root: '/repo',
  before_head: PIN,
  after_head: TARGET,
  restore_executed: false,
  backup_path: null,
  backup_porcelain: 0,
  detail: [],
  stage: 'none',
};

function baseOptions(overrides: UpgradeCommandOptions = {}): UpgradeCommandOptions & {
  dataDir: string;
  config: VesselConfig;
  env: Record<string, string | undefined>;
} {
  return {
    dataDir: '/tmp/vessel-upgrade-test',
    config: CONFIG,
    env: {},
    now: () => NOW,
    target: 'refs/heads/main',
    preflight: async () => ({
      report: {} as never,
      can: true,
      reason_code: 'ready',
      report_digest: 'sha256:pf',
    }),
    resolveTarget: async (ref) => ({ commit: TARGET, ref, commit_at: NOW - 5000 }),
    advanceTree: async () => TREE_OK,
    restart: async () => ({ ok: true, reason_code: null }),
    facts: async () => ({ report: facts(), incomplete: [] }),
    writeAudit: () => '/tmp/vessel-upgrade-test/upgrade/last-upgrade.json',
    print: () => {},
    printErr: () => {},
    ...overrides,
  };
}

describe('upgrade · 回滚钉子（PM 判件②·三档·禁相对式）', () => {
  it('boot_commit 有值 ⇒ 首选（绝对 commit）', () => {
    const pin = chooseRollbackPin(
      { boot_commit: PIN, checkout_commit: TARGET, predates_checkout: false },
      NOW,
    );
    expect(pin).toEqual({ commit: PIN, kind: 'boot_commit', pinned_at: NOW });
  });

  it('boot 未报且 predates_checkout=false ⇒ checkout_fallback（显式退一档）', () => {
    const pin = chooseRollbackPin(
      { boot_commit: 'unavailable', checkout_commit: TARGET, predates_checkout: false },
      NOW,
    );
    expect(pin.kind).toBe('checkout_fallback');
    expect(pin.commit).toBe(TARGET);
  });

  it('bootstrap 旧码（boot 未报 ∧ predates_checkout=true）⇒ none（无诚实目标）', () => {
    const pin = chooseRollbackPin(
      { boot_commit: 'unavailable', checkout_commit: TARGET, predates_checkout: true },
      NOW,
    );
    expect(pin).toEqual({ commit: null, kind: 'none', pinned_at: NOW });
  });

  it('相对式一律不认（HEAD~1／main^／@{1}／..）', () => {
    expect(isAbsoluteCommitRef('HEAD~1')).toBe(false);
    expect(isAbsoluteCommitRef('main^')).toBe(false);
    expect(isAbsoluteCommitRef('main@{1}')).toBe(false);
    expect(isAbsoluteCommitRef('origin/main..HEAD')).toBe(false);
    expect(isAbsoluteCommitRef('main')).toBe(false);
    expect(isAbsoluteCommitRef(PIN)).toBe(true);
    const pin = chooseRollbackPin({ boot_commit: 'HEAD~1', predates_checkout: false }, NOW);
    expect(pin.kind).toBe('none');
    expect(pin.commit).toBeNull();
  });
});

describe('upgrade · verify 判据（同源同值·不可证不许默认成功）', () => {
  it('pass ⇔ boot==target ∧ structural ∧ residue none ∧ 无 incomplete', () => {
    expect(evaluateVerify(facts(), TARGET).result).toBe('pass');
  });

  it('boot≠target ⇒ fail（有 fail 证据）', () => {
    const report = facts({
      running: { ...facts().running!, boot_commit: PIN },
    });
    const verdict = evaluateVerify(report, TARGET);
    expect(verdict.result).toBe('fail');
    expect(verdict.fail_evidence.length).toBeGreaterThan(0);
  });

  it('residue unknown／found ⇒ fail（fail-closed）', () => {
    expect(evaluateVerify(facts({ residue: { state: 'unknown', items: [] } }), TARGET).result).toBe(
      'fail',
    );
    expect(
      evaluateVerify(
        facts({ residue: { state: 'found', items: [{ type: 'stale_pid_record', evidence: {} }] } }),
        TARGET,
      ).result,
    ).toBe('fail');
  });

  it('有 incomplete 但无 fail 证据 ⇒ inconclusive（不是 pass）', () => {
    const report = facts({ incomplete: ['changes'] });
    expect(evaluateVerify(report, TARGET).result).toBe('inconclusive');
  });

  it('basis=observational（unclassified>0）⇒ 不算 pass', () => {
    expect(evaluateVerify(facts({ basis: 'observational' }), TARGET).result).toBe('inconclusive');
  });
});

describe('upgrade · status 阶梯与不变量', () => {
  it('success ⇔ preflight/execute/verify 全 pass ∧ incomplete=[] ∧ 未回滚', () => {
    expect(
      deriveStatus({
        preflightCan: true,
        executeOk: true,
        verifyResult: 'pass',
        rollbackPerformed: false,
        rollbackEffect: 'none',
        incomplete: [],
      }),
    ).toBe('success');
    // 不变量反控：incomplete 非空 ⇒ 绝不 success
    expect(
      deriveStatus({
        preflightCan: true,
        executeOk: true,
        verifyResult: 'pass',
        rollbackPerformed: false,
        rollbackEffect: 'none',
        incomplete: ['changes'],
      }),
    ).not.toBe('success');
  });

  it('verify 非 pass ∧ 回滚 proven ⇒ partial；回滚未证 ⇒ failed', () => {
    const base = {
      preflightCan: true,
      executeOk: true,
      verifyResult: 'fail' as const,
      rollbackPerformed: true,
      incomplete: [],
    };
    expect(deriveStatus({ ...base, rollbackEffect: 'proven' })).toBe('partial');
    expect(deriveStatus({ ...base, rollbackEffect: 'unverified' })).toBe('failed');
    expect(deriveStatus({ ...base, rollbackEffect: 'failed' })).toBe('failed');
    expect(deriveStatus({ ...base, rollbackPerformed: false, rollbackEffect: 'none' })).toBe(
      'failed',
    );
  });

  it('preflight fail／execute fail ⇒ failed（即使 verify 假 pass）', () => {
    expect(
      deriveStatus({
        preflightCan: false,
        executeOk: true,
        verifyResult: 'pass',
        rollbackPerformed: false,
        rollbackEffect: 'none',
        incomplete: [],
      }),
    ).toBe('failed');
    expect(
      deriveStatus({
        preflightCan: true,
        executeOk: false,
        verifyResult: 'pass',
        rollbackPerformed: false,
        rollbackEffect: 'none',
        incomplete: [],
      }),
    ).toBe('failed');
  });
});

describe('upgrade · 回滚效果必须由 facts 取证（禁 pid 推断）', () => {
  it('proven 仅在 facts.boot_commit==pin 且 residue none 时成立，并带 evidence 三字段', () => {
    const out = evaluateRollbackEffect({
      performed: true,
      pinCommit: PIN,
      factsAfter: facts({ running: { ...facts().running!, boot_commit: PIN } }),
      restartOk: true,
    });
    expect(out.effect).toBe('proven');
    expect(out.evidence).toEqual({ facts_boot_commit: PIN, pin_commit: PIN, equal: true });
  });

  it('facts 读不到 ⇒ unverified（fail-closed，不静默当成功）', () => {
    const out = evaluateRollbackEffect({
      performed: true,
      pinCommit: PIN,
      factsAfter: null,
      restartOk: true,
    });
    expect(out.effect).toBe('unverified');
    expect(out.reason_code).toBe('rollback_unproven');
  });

  it('回滚重启失败 ⇒ failed', () => {
    const out = evaluateRollbackEffect({
      performed: true,
      pinCommit: PIN,
      factsAfter: facts(),
      restartOk: false,
    });
    expect(out.effect).toBe('failed');
    expect(out.reason_code).toBe('rollback_failed');
  });
});

describe('upgrade · recovery 块（PM §10）', () => {
  it('restore 已执行且备份存在 ⇒ 三字段齐，restore_hint 路径逐字＝backup_path', () => {
    const backup = '/tmp/shared-tree-uncommitted-20261211T115137Z.patch';
    const { recovery } = buildRecovery({
      repoRoot: 'D:/Application/APP/Vessel/Vessel',
      backupPath: backup,
      backupPorcelain: 3,
      restoreExecuted: true,
    });
    const block = recovery;
    if (block === null) throw new Error('recovery_block_missing'); // 路径按宿主记法归一（win32 下 /mnt/d/… → D:/…；其余平台原样）——两字段同源

    const expectBackup = toHostPath(backup);
    expect(block.backup_path).toBe(expectBackup);
    expect(block.backup_porcelain).toBe(3);
    // 判件④：hint 里的路径与 backup_path **逐字一致**
    expect(block.restore_hint).toContain(block.backup_path);
    expect(block.restore_hint).toBe(
      `git -C D:/Application/APP/Vessel/Vessel apply ${expectBackup}`,
    );
  });

  it('未执行 restore ⇒ recovery=null（不虚构备份路径·§10.2）', () => {
    const out = buildRecovery({
      repoRoot: '/repo',
      backupPath: null,
      backupPorcelain: 0,
      restoreExecuted: false,
    });
    expect(out.recovery).toBeNull();
    expect(out.recoveryReason).toBe('restore_not_executed');
  });

  it('restore 已执行但无 tracked 改动 ⇒ recovery=null＋no_tracked_changes', () => {
    const out = buildRecovery({
      repoRoot: '/repo',
      backupPath: null,
      backupPorcelain: 0,
      restoreExecuted: true,
    });
    expect(out.recovery).toBeNull();
    expect(out.recoveryReason).toBe('no_tracked_changes');
  });
});

describe('upgrade · tree-sync 输出解析', () => {
  it('备份路径取自 BACKUP 行', () => {
    expect(
      parseBackupPath('BACKUP: tracked changes saved → /mnt/d/tmp/x.patch (12 lines, 345 bytes)'),
    ).toBe('/mnt/d/tmp/x.patch');
    expect(parseBackupPath('SYNCED: HEAD=aa porcelain=0 → 0 tracked=0 untracked=2')).toBeNull();
  });

  it('备份路径按平台归一（restore_hint 必须可直接执行）', () => {
    expect(toHostPath('/mnt/d/tmp/x.patch', 'win32')).toBe('D:/tmp/x.patch');
    expect(toHostPath('/mnt/d/tmp/x.patch', 'linux')).toBe('/mnt/d/tmp/x.patch');
    // 反斜杠归一：restore_hint 的 -C 参数要 cmd 和 bash 都能执行
    expect(toHostPath('C:\\Users\\x\\Vessel', 'win32')).toBe('C:/Users/x/Vessel');
    expect(toHostPath('D:/tmp/x.patch', 'win32')).toBe('D:/tmp/x.patch');
  });

  it('restore 是否执行：exit 2（post-fix 拒绝）⇒ false；RESIDUAL/RESTORE_FAIL ⇒ true', () => {
    expect(restoreExecutedFrom(2, 'DRIFT_TRACKED: a.txt')).toBe(false);
    expect(restoreExecutedFrom(1, 'RESIDUAL: tracked=1')).toBe(true);
    expect(restoreExecutedFrom(1, 'RESTORE_FAIL: git restore failed')).toBe(true);
    expect(restoreExecutedFrom(0, 'SYNCED: HEAD=aa porcelain=0 → 0 tracked=0 untracked=0')).toBe(
      true,
    );
  });
});

const tmpDirs: string[] = [];
function tmpDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vessel-upgrade-'));
  tmpDirs.push(dir);
  return dir;
}

async function runUpgrade(
  overrides: UpgradeCommandOptions = {},
): Promise<{ code: number; receipt: UpgradeReceipt; written: UpgradeReceipt[] }> {
  const written: UpgradeReceipt[] = [];
  const opts = baseOptions({
    ...overrides,
    writeAudit: (receipt) => {
      written.push(receipt);
      return '/virtual/last-upgrade.json';
    },
  });
  const code = await upgradeCommand(opts);
  const receipt = written.at(-1);
  // 任何结局都必须落审计（PM §8.2②）——没写就是 bug，测试直接炸，而不是让断言静默跳过
  if (receipt === undefined) throw new Error('audit_not_written');
  return { code, receipt, written };
}

describe('upgrade · 全链路 seam（成功路径）', () => {
  it('success：exit 0 ＋ verify.facts 与 facts 同一对象原样嵌入（同源同值）＋审计写', async () => {
    const report = facts();
    const { code, receipt } = await runUpgrade({ facts: async () => ({ report, incomplete: [] }) });
    expect(code).toBe(0);
    expect(receipt.status).toBe('success');
    expect(receipt.incomplete).toEqual([]);
    expect(receipt.steps.map((s) => `${s.name}:${s.status}`)).toEqual([
      'preflight:pass',
      'execute:pass',
      'verify:pass',
      'rollback:skipped',
    ]);
    // 同源同值：不是「抄一份」，是同一对象
    expect(receipt.verify.facts).toBe(report);
    // 树面四字段齐（PM 判件②）
    expect(receipt.repo_root).toBe('/repo');
    expect(receipt.before_head).toBe(PIN);
    // 判件⑥「一处真相」：prev_head 与 before_head 同一变量（同一值，禁 reflog/HEAD@{1}）
    expect(receipt.prev_head).toBe(receipt.before_head);
    expect(receipt.after_head).toBe(TARGET);
    expect(receipt.residue.state).toBe('none');
    expect(receipt.audit_path).toContain('last-upgrade.json');
  });

  it('审计文件 shape：schema_version ＋ rollback_target{commit,kind,pinned_at}（任何结局都写）', async () => {
    const dir = tmpDataDir();
    // 真实两读：升级前（boot=PIN，钉这儿）→ verify（boot=TARGET，升级生效）
    const queue = [
      facts({ running: { ...facts().running!, boot_commit: PIN } }),
      facts({ running: { ...facts().running!, boot_commit: TARGET } }),
    ];
    const code = await upgradeCommand(
      baseOptions({
        dataDir: dir,
        facts: async () => ({ report: queue.shift() ?? facts(), incomplete: [] }),
        writeAudit: (receipt) => writeAuditRecord(dir, receipt),
      }),
    );
    expect(code).toBe(0);
    const raw = readFileSync(join(dir, 'upgrade', 'last-upgrade.json'), 'utf8');
    const parsed = JSON.parse(raw) as UpgradeReceipt;
    expect(parsed.schema_version).toBe(1);
    expect(parsed.upgrade).toBe(1);
    expect(parsed.rollback_target).toEqual({ commit: PIN, kind: 'boot_commit', pinned_at: NOW });
    expect(parsed.audit_path).toBe(join(dir, 'upgrade', 'last-upgrade.json'));
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('upgrade · 失败面（PM 判件①③⑤）', () => {
  it('preflight can=false ⇒ 什么都不动（无 execute）、status=failed、exit 1', async () => {
    let advanced = 0;
    const { code, receipt } = await runUpgrade({
      preflight: async () => ({
        report: {} as never,
        can: false,
        reason_code: 'no_running_node',
        report_digest: 'sha256:pf',
      }),
      advanceTree: async () => {
        advanced += 1;
        return TREE_OK;
      },
    });
    expect(code).toBe(1);
    expect(advanced).toBe(0);
    expect(receipt.status).toBe('failed');
    expect(receipt.failed_step).toBe('preflight');
    expect(receipt.steps.find((s) => s.name === 'execute')?.status).toBe('skipped');
    expect(receipt.recovery).toBeNull();
  });

  it('tree_advance_blocked（restore 前拒绝）⇒ recovery=null＋recovery_reason，reason 闭集内', async () => {
    const { code, receipt } = await runUpgrade({
      advanceTree: async () => ({
        ...TREE_OK,
        ok: false,
        reason_code: 'tree_advance_blocked',
        stage: 'sync',
        restore_executed: false,
        detail: ['DRIFT_TRACKED: src/a.ts'],
      }),
    });
    expect(code).toBe(1);
    expect(receipt.status).toBe('failed');
    expect(receipt.failed_step).toBe('execute');
    expect(receipt.steps.find((s) => s.name === 'execute')?.reason_code).toBe(
      'tree_advance_blocked',
    );
    expect(receipt.recovery).toBeNull();
    expect(receipt.recovery_reason).toBe('restore_not_executed');
    expect(ALLOWED_REASON_CODES).toContain(
      receipt.steps.find((s) => s.name === 'execute')?.reason_code as string,
    );
  });

  it('「restore 已执行后失败」格：guard 失败 ⇒ recovery 三字段齐、路径逐字一致', async () => {
    const backup = '/mnt/d/tmp/shared-tree-uncommitted-20261211T120000Z.patch';
    const { code, receipt } = await runUpgrade({
      advanceTree: async () => ({
        ...TREE_OK,
        ok: false,
        reason_code: 'tree_advance_blocked',
        stage: 'guard',
        restore_executed: true,
        backup_path: backup,
        backup_porcelain: 2,
        detail: ['REFUSE(build/gate/evidence): tree NOT aligned'],
      }),
    });
    expect(code).toBe(1);
    expect(receipt.failed_step).toBe('execute');
    const block = receipt.recovery;
    if (block === null) throw new Error('recovery_block_missing');
    expect(block.backup_path).toBe(toHostPath(backup));
    expect(block.backup_porcelain).toBe(2);
    expect(block.restore_hint).toBe(`git -C /repo apply ${toHostPath(backup)}`);
  });

  it('「restore 已执行后失败」格·restart 失败 ⇒ recovery 必带', async () => {
    const backup = '/mnt/d/tmp/b.patch';
    const { code, receipt } = await runUpgrade({
      advanceTree: async () => ({
        ...TREE_OK,
        restore_executed: true,
        backup_path: backup,
        backup_porcelain: 1,
      }),
      restart: async () => ({ ok: false, reason_code: null }),
    });
    expect(code).toBe(1);
    expect(receipt.failed_step).toBe('execute');
    expect(receipt.recovery?.backup_path).toBe(toHostPath(backup));
  });

  it('verify 非 pass ∧ 回滚 proven ⇒ partial、exit 1、回滚带 facts 取证', async () => {
    // 第一次 facts：升级前（钉 boot_commit=PIN）；第二次：升级后仍是旧 commit（验证失败）；第三次：回滚后回到 PIN
    const before = facts({ running: { ...facts().running!, boot_commit: PIN } });
    const afterUpgrade = facts({ running: { ...facts().running!, boot_commit: PIN } });
    const afterRollback = facts({ running: { ...facts().running!, boot_commit: PIN } });
    const queue = [before, afterUpgrade, afterRollback];
    const { code, receipt } = await runUpgrade({
      facts: async () => {
        const report = queue.shift() ?? afterRollback;
        return { report, incomplete: [] };
      },
    });
    expect(code).toBe(1);
    expect(receipt.status).toBe('partial');
    expect(receipt.failed_step).toBe('verify');
    expect(receipt.rollback.performed).toBe(true);
    expect(receipt.rollback.effect).toBe('proven');
    expect(receipt.rollback.evidence).toEqual({
      facts_boot_commit: PIN,
      pin_commit: PIN,
      equal: true,
    });
  });

  it('bootstrap none（旧码首跑真实态）⇒ performed=false·effect=none·pin_unavailable·status=failed', async () => {
    const bootstrap = facts({
      basis: 'observational',
      incomplete: ['changes'],
      running: {
        ...facts().running!,
        boot_commit: 'unavailable',
        predates_checkout: true,
      },
    });
    const { code, receipt } = await runUpgrade({
      facts: async () => ({ report: bootstrap, incomplete: ['changes'] }),
    });
    expect(code).toBe(1);
    expect(receipt.rollback_target).toEqual({ commit: null, kind: 'none', pinned_at: NOW });
    expect(receipt.rollback.performed).toBe(false);
    expect(receipt.rollback.effect).toBe('none');
    expect(receipt.rollback.reason_code).toBe('pin_unavailable');
    expect(receipt.status).toBe('failed');
    expect(receipt.incomplete).toContain('changes');
    // 不变量：verify 非 pass ⇒ 绝不 success
    expect(receipt.verify.result).not.toBe('pass');
  });

  it('verify inconclusive 也触发回滚（不可证不许默认成功）', async () => {
    const before = facts({ running: { ...facts().running!, boot_commit: PIN } });
    const after = facts({ incomplete: ['changes'] });
    const afterRollback = facts({ running: { ...facts().running!, boot_commit: PIN } });
    const queue = [before, after, afterRollback];
    const { receipt } = await runUpgrade({
      facts: async () => ({ report: queue.shift() ?? afterRollback, incomplete: ['changes'] }),
    });
    expect(receipt.verify.result).toBe('inconclusive');
    expect(receipt.rollback.performed).toBe(true);
  });

  it('回滚树失败 ⇒ rollback_failed 且 status=failed（不是 partial）', async () => {
    const before = facts({ running: { ...facts().running!, boot_commit: PIN } });
    // verify 失败证据：升级后 boot_commit 仍是 PIN（≠ target TARGET）
    const after = facts({ running: { ...facts().running!, boot_commit: PIN } });
    const queue = [before, after];
    let call = 0;
    const { receipt } = await runUpgrade({
      facts: async () => ({ report: queue[Math.min(call++, 1)]!, incomplete: [] }),
      advanceTree: async (input) => {
        if (input.direction === 'backward') {
          return { ...TREE_OK, ok: false, reason_code: 'tree_advance_blocked', stage: 'ff' };
        }
        return TREE_OK;
      },
    });
    expect(receipt.rollback.performed).toBe(true);
    expect(receipt.rollback.effect).toBe('failed');
    expect(receipt.rollback.reason_code).toBe('rollback_failed');
    expect(receipt.status).toBe('failed');
  });
});

describe('upgrade · 不变量与闭集（机器可查）', () => {
  it('所有结局的 reason 词 ⊆ ALLOWED_REASON_CODES（闭合集由测试强制）', async () => {
    const scenarios: UpgradeCommandOptions[] = [
      {},
      {
        preflight: async () => ({
          report: {} as never,
          can: false,
          reason_code: 'pid_mismatch',
          report_digest: 'sha256:x',
        }),
      },
      {
        advanceTree: async () => ({
          ...TREE_OK,
          ok: false,
          reason_code: 'tree_advance_blocked',
          stage: 'ff',
          restore_executed: true,
          backup_path: '/tmp/p.patch',
          backup_porcelain: 1,
        }),
      },
      {
        restart: async () => ({ ok: false, reason_code: null }),
      },
      {
        facts: async () => ({
          report: facts({ incomplete: ['changes'] }),
          incomplete: ['changes'],
        }),
      },
    ];
    for (const scenario of scenarios) {
      const { receipt } = await runUpgrade(scenario);
      for (const code of collectReasonCodes(receipt!)) {
        expect(ALLOWED_REASON_CODES).toContain(code);
      }
    }
  });

  it('status=success ⇒ incomplete=[] ∧ verify=pass；status≠success ⇒ exit≠0', async () => {
    const okRun = await runUpgrade({});
    expect(okRun.code).toBe(0);
    expect(okRun.receipt.status).toBe('success');
    expect(okRun.receipt.incomplete).toEqual([]);
    expect(okRun.receipt.verify.result).toBe('pass');
    const badRun = await runUpgrade({
      restart: async () => ({ ok: false, reason_code: null }),
    });
    expect(badRun.code).not.toBe(0);
    expect(badRun.receipt.status).not.toBe('success');
  });

  it('inputs_digest 只哈希内容面：as_of 变同值、状态变则变', async () => {
    const a = await runUpgrade({});
    const b = await runUpgrade({ now: () => NOW + 99_000 });
    expect(a.receipt.inputs_digest).toBe(b.receipt.inputs_digest);
    const c = await runUpgrade({
      facts: async () => ({
        report: facts({ main_commit: 'cccc3333cccc3333cccc3333cccc3333cccc3333' }),
        incomplete: [],
      }),
    });
    expect(c.receipt.inputs_digest).not.toBe(a.receipt.inputs_digest);
    expect(computeUpgradeInputsDigest(a.receipt!)).toBe(a.receipt.inputs_digest as string);
  });

  it('reason 闭合集常量写死（扩展语义须报 main）', () => {
    expect([...UPGRADE_REASON_CODES]).toEqual([
      'tree_advance_blocked',
      'pin_unavailable',
      'verify_inconclusive',
      'rollback_failed',
      'rollback_unproven',
    ]);
  });
});
