/**
 * `vessel fleet upgrade [--target <sha|ref>] [--json]` — q-upgrade-loop 升级闭环
 * （architect 框 `docs/dev/reports/q-upgrade-loop-upgrade-command-frame-architect-2026-12-11.md`
 * ＋ PM 裁定 §9 树口径 A／§10 recovery 块）。
 *
 * 四阶段**由命令自己命名并机读**：
 * 1. `preflight`：原样调用 `evaluateRestartPreflight()`（**不复刻判定**），`can=false ⇒ 什么都不动`；
 * 2. `execute`：非破坏使运行进程执行 target——`tree-sync`（备份＋restore）→ `tree-guard` →
 *    **ff-only** 前进 → sync 新 HEAD → **复用既有 restart**（不另写重启器）。
 *    diverged／会覆盖未提交 ⇒ `reason_code=tree_advance_blocked`，**禁 reset --hard／禁 clean／禁删 lock**；
 * 3. `verify`：**调用 facts 同一实现**（`collectFacts`），把结果**原样**嵌入 `verify.facts`（同源同值）；
 *    `pass ⇔ running.boot_commit==target ∧ basis=structural ∧ residue.state=none ∧ incomplete=[]`；
 * 4. `rollback`：仅 `verify` 非 `pass`（fail／inconclusive 都算，**不可证不许默认成功**）时执行；
 *    `effect=proven` **必须由 facts 取证**（`evidence={facts_boot_commit,pin_commit,equal}`），
 *    **禁用 pid 变化推断**；`kind=none ⇒ performed=false·reason_code=pin_unavailable`（显式不静默）。
 *
 * 三条硬边界（框 §6／PM §8.1）：
 * - 不动 `force` 默认、不改 drain 预算；
 * - **不新增 RPC 方法/权限/错误码语义**：`reason_code` 分两层——既有层
 *   （`RestartPreflightReasonCode` ＋ restart 既有词，原样透传）＋本命令**闭合集**
 *   （`UPGRADE_REASON_CODES`），**只进 CLI 输出与审计文件**；闭合集由测试强制
 *   （出现集外码 ⇒ 测试红）。一旦须经 RPC 暴露 ⇒ 停手报 main；
 * - 单节点、无滚动/灰度、不做 web 构建部署链。
 *
 * 可恢复性（PM §10·判件会查）：`restore` 已执行 ⇒ **任何后续失败回执必带**
 * `recovery{backup_path,backup_porcelain,restore_hint}`，`restore_hint` 是可直接执行的命令且
 * 路径与 `backup_path` **逐字一致**；未发生 restore 的失败（如 restore 前的拒绝/guard 前置）
 * ⇒ `recovery=null`＋`recovery_reason`，**不虚构备份路径**。
 *
 * @module vessel/fleet-upgrade-command
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig, type VesselConfig } from '../../../../packages/config/src/index';
import { resolveDataDir } from '../../../data/data-paths';
import {
  collectGatewayState,
  isProcessAlive,
  isReusedPidForeign,
  readGatewayPidRecord,
} from '../../../gateway/pid';
import {
  evaluateRestartPreflight,
  type NodeIdentity,
  type RestartPreflightReport,
} from '../../../gateway/restart-preflight';
import { readSelfRestartHandoff } from '../../../gateway/self-restart';
import { effectiveNodeTokenAuto } from '../../../node/token-derive';
import { readGitCommit, readPackageVersion } from '../../../shared/version';
import {
  collectFacts,
  type FactsReport,
  LAST_UPGRADE_AUDIT_RELATIVE,
  type ResidueItem,
  type ResidueType,
} from './facts-command';
import { createIdentityProbe, readCheckoutCommitAt } from './restart-preflight-command';

export const UPGRADE_SCHEMA_VERSION = 1 as const;
/** 审计文件相对 dataDir 的路径（与 facts 共用单一常量，禁两套）。 */
export const UPGRADE_AUDIT_RELATIVE = LAST_UPGRADE_AUDIT_RELATIVE;

/**
 * 本命令**闭合集**（只进 CLI 输出与审计文件，不是 RPC 错误码）。
 * 清单闭合：超出即扩展语义须报 main（框 §6②）。
 */
export const UPGRADE_REASON_CODES = [
  'tree_advance_blocked',
  'pin_unavailable',
  'verify_inconclusive',
  'rollback_failed',
  'rollback_unproven',
] as const;
export type UpgradeReasonCode = (typeof UPGRADE_REASON_CODES)[number];

/** 既有层（原样透传，不算新增）：preflight 四码。 */
export const PASSTHROUGH_REASON_CODES = [
  'ready',
  'pid_mismatch',
  'no_running_node',
  'endpoint_invalid',
] as const;

/** 允许出现在回执里的全部 reason 词（测试按此判「闭合」）。 */
export const ALLOWED_REASON_CODES: readonly string[] = [
  ...UPGRADE_REASON_CODES,
  ...PASSTHROUGH_REASON_CODES,
];

export type UpgradeStatus = 'success' | 'partial' | 'failed';
export type StepStatus = 'pass' | 'fail' | 'skipped';
export type VerifyResult = 'pass' | 'fail' | 'inconclusive';
export type RollbackPinKind = 'boot_commit' | 'checkout_fallback' | 'none';
export type RollbackEffect = 'none' | 'proven' | 'unverified' | 'failed';
export type UpgradeStepName = 'preflight' | 'execute' | 'verify' | 'rollback';

export interface UpgradeStep {
  name: UpgradeStepName;
  status: StepStatus;
  reason_code: string | null;
}

export interface RollbackPin {
  commit: string | null;
  kind: RollbackPinKind;
  pinned_at: number;
}

export interface UpgradeReceiptTarget {
  commit: string;
  ref: string;
  commit_at: number | null;
}

/** execute／rollback 的树前进结果（txn：sync→guard→ff→sync）。 */
export interface TreeAdvance {
  ok: boolean;
  reason_code: string | null;
  repo_root: string | null;
  before_head: string | null;
  after_head: string | null;
  /** restore 是否真的跑过（决定 recovery 块是否必须）。 */
  restore_executed: boolean;
  /** 备份 patch 绝对路径（无 tracked 改动 ⇒ null，不虚构）。 */
  backup_path: string | null;
  backup_porcelain: number | null;
  /** 取证行（脚本原文摘录；失败取证靠原文，不靠猜）。 */
  detail: string[];
  /** 失败点：sync／guard／ff／resync（仅供人读与测试断言）。 */
  stage: 'sync' | 'guard' | 'ff' | 'resync' | 'none';
}

export interface RecoveryBlock {
  backup_path: string;
  backup_porcelain: number;
  restore_hint: string;
}

export interface UpgradeReceipt {
  upgrade: 1;
  schema_version: typeof UPGRADE_SCHEMA_VERSION;
  as_of: number;
  target: UpgradeReceiptTarget;
  rollback_target: RollbackPin;
  status: UpgradeStatus;
  steps: UpgradeStep[];
  failed_step: UpgradeStepName | null;
  incomplete: string[];
  preflight: { can: boolean; reason_code: string; report_digest: string };
  verify: { result: VerifyResult; facts: FactsReport | null };
  rollback: {
    performed: boolean;
    target: string | null;
    effect: RollbackEffect;
    reason_code: string | null;
    evidence: {
      facts_boot_commit: string | null;
      pin_commit: string | null;
      equal: boolean;
    } | null;
  };
  residue: { state: 'none' | 'found' | 'unknown'; items: ResidueItem[] };
  /** 树面四字段（PM 判件②）：多 worktree 下「树」不唯一，读者据此判断动的是不是生产在用的那棵。 */
  repo_root: string | null;
  /**
   * 判件⑥「一处真相」：`prev_head` 与 `before_head` **是同一个变量**——它同时进 receipt 与
   * 传给 `tree-sync --prev-head`（滞后/活内容的判别基线）。**禁 `HEAD@{1}`／禁 reflog**
   * （会被 rewrite/prune）；基线不可得 ⇒ fail-closed 拒绝，不许猜。
   */
  before_head: string | null;
  prev_head: string | null;
  after_head: string | null;
  backup_path: string | null;
  backup_porcelain: number | null;
  /** PM §10：restore 已执行后的失败必带；未发生 restore ⇒ null＋recovery_reason。 */
  recovery: RecoveryBlock | null;
  recovery_reason: string | null;
  audit_path: string;
  /** 树面取证行（脚本原文摘录：BACKUP/SYNCED/guard 回执），失败时靠它，不靠猜。 */
  tree_detail: string[];
  inputs_digest?: string;
}

// ── 纯逻辑（无 IO·可单测） ──────────────────────────────────────────────────

/** 绝对 commit 判据：**禁相对式**（`HEAD~1`／`main^`／`@{1}`／`..` 一律不认）。 */
export function isAbsoluteCommitRef(value: string): boolean {
  if (!/^[0-9a-f]{7,40}$/i.test(value)) return false;
  return !/[~^@]|\.\./.test(value);
}

/**
 * 回滚钉子（PM 判件②·三档，禁相对式）：
 * - `boot_commit`：升级前进程自报 boot commit（首选·绝对 commit）；
 * - `checkout_fallback`：boot 未报且 `predates_checkout=false` ⇒ 退一档钉升级前 checkout；
 * - `none`：boot 未报且 `predates_checkout=true`（旧码无身份）⇒ 无诚实的回滚目标。
 */
export function chooseRollbackPin(
  running:
    | { boot_commit?: string; checkout_commit?: string; predates_checkout?: boolean }
    | undefined,
  pinnedAt: number,
): RollbackPin {
  const boot = running?.boot_commit;
  if (typeof boot === 'string' && isAbsoluteCommitRef(boot)) {
    return { commit: boot.toLowerCase(), kind: 'boot_commit', pinned_at: pinnedAt };
  }
  const checkout = running?.checkout_commit;
  if (
    running?.predates_checkout === false &&
    typeof checkout === 'string' &&
    isAbsoluteCommitRef(checkout)
  ) {
    return { commit: checkout.toLowerCase(), kind: 'checkout_fallback', pinned_at: pinnedAt };
  }
  return { commit: null, kind: 'none', pinned_at: pinnedAt };
}

/**
 * verify 判据（框 §2 写死）：
 * - `pass` ⇔ `running.boot_commit == target ∧ basis=structural ∧ residue.state=none ∧ 无 incomplete`；
 * - 有 fail 证据（boot≠target／residue found／residue unknown）⇒ `fail`；
 * - 其余（有 incomplete 段但无 fail 证据）⇒ `inconclusive`（**不可证不许默认成功**）。
 */
export function evaluateVerify(
  facts: FactsReport | null,
  targetCommit: string,
): { result: VerifyResult; fail_evidence: string[] } {
  const failEvidence: string[] = [];
  if (facts === null) return { result: 'inconclusive', fail_evidence: ['facts_unavailable'] };
  if (facts.running !== undefined && facts.running.boot_commit !== targetCommit) {
    failEvidence.push(`boot_commit≠target (${facts.running.boot_commit}≠${targetCommit})`);
  }
  if (facts.residue?.state === 'found') failEvidence.push('residue=found');
  if (facts.residue?.state === 'unknown') failEvidence.push('residue=unknown');
  if (failEvidence.length > 0) return { result: 'fail', fail_evidence: failEvidence };
  const incomplete = facts.incomplete ?? [];
  const pass =
    facts.running !== undefined &&
    facts.running.boot_commit === targetCommit &&
    facts.basis === 'structural' &&
    facts.residue?.state === 'none' &&
    incomplete.length === 0;
  return { result: pass ? 'pass' : 'inconclusive', fail_evidence: [] };
}

/**
 * status 阶梯（框 §3＋PM 判件①），**不变量**：`success ⇒ incomplete=[] ∧ verify=pass`；
 * `status≠success ⇒ exit≠0`。
 */
export function deriveStatus(input: {
  preflightCan: boolean;
  executeOk: boolean;
  verifyResult: VerifyResult;
  rollbackPerformed: boolean;
  rollbackEffect: RollbackEffect;
  incomplete: readonly string[];
}): UpgradeStatus {
  if (
    input.preflightCan &&
    input.executeOk &&
    input.verifyResult === 'pass' &&
    input.incomplete.length === 0 &&
    !input.rollbackPerformed
  ) {
    return 'success';
  }
  // 升级未成但系统已按钉子还原、机读可证 ⇒ partial（incomplete 保留在字段里，不改写）。
  if (
    input.verifyResult !== 'pass' &&
    input.rollbackPerformed &&
    input.rollbackEffect === 'proven'
  ) {
    return 'partial';
  }
  return 'failed';
}

/**
 * 回滚效果（PM §8.2①：**必须由 facts 取证**，禁用 pid 变化推断）：
 * - 未执行（含 `kind=none`）⇒ `none`；
 * - 回退/重启失败 ⇒ `failed`；
 * - facts 读不到（无 running 段）⇒ `unverified`（fail-closed，不静默）；
 * - `facts_boot_commit == pin_commit ∧ residue none` ⇒ `proven`；可读但不等或 residue 非 none ⇒ `unverified`。
 */
export function evaluateRollbackEffect(input: {
  performed: boolean;
  pinCommit: string | null;
  factsAfter: FactsReport | null;
  restartOk: boolean;
}): {
  effect: RollbackEffect;
  reason_code: UpgradeReasonCode | null;
  evidence: { facts_boot_commit: string | null; pin_commit: string | null; equal: boolean } | null;
} {
  if (!input.performed) return { effect: 'none', reason_code: null, evidence: null };
  const factsBoot = input.factsAfter?.running?.boot_commit ?? null;
  const equal = factsBoot !== null && input.pinCommit !== null && factsBoot === input.pinCommit;
  const evidence = { facts_boot_commit: factsBoot, pin_commit: input.pinCommit, equal };
  if (!input.restartOk) return { effect: 'failed', reason_code: 'rollback_failed', evidence };
  if (input.factsAfter === null || input.factsAfter.running === undefined) {
    return { effect: 'unverified', reason_code: 'rollback_unproven', evidence };
  }
  const residueNone = input.factsAfter.residue?.state === 'none';
  if (equal && residueNone) return { effect: 'proven', reason_code: null, evidence };
  return { effect: 'unverified', reason_code: 'rollback_unproven', evidence };
}

/** recovery 块（PM §10.1）：`restore_hint` 是**可直接执行**的命令，路径与 backup_path 逐字一致。 */
export function buildRecovery(input: {
  repoRoot: string | null;
  backupPath: string | null;
  backupPorcelain: number | null;
  restoreExecuted: boolean;
}): { recovery: RecoveryBlock | null; recoveryReason: string | null } {
  if (!input.restoreExecuted) return { recovery: null, recoveryReason: 'restore_not_executed' };
  if (input.backupPath === null || input.repoRoot === null) {
    // 没有任何 tracked 改动 ⇒ 无可丢内容；**不虚构备份路径**（与 §10.2 同一精神）。
    return { recovery: null, recoveryReason: 'no_tracked_changes' };
  }
  // 路径统一成宿主记法（正斜杠）：restore_hint 必须能**直接粘贴执行**，cmd/bash 都要认。
  const repoRoot = toHostPath(input.repoRoot);
  const backupPath = toHostPath(input.backupPath);
  return {
    recovery: {
      backup_path: backupPath,
      backup_porcelain: input.backupPorcelain ?? 0,
      restore_hint: `git -C ${repoRoot} apply ${backupPath}`,
    },
    recoveryReason: null,
  };
}

/** 审计写入（**任何结局都写**·PM §8.2②）：本 receipt 原样＋`schema_version`。 */
export function writeAuditRecord(dataDir: string, receipt: UpgradeReceipt): string {
  const path = join(dataDir, UPGRADE_AUDIT_RELATIVE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt)}\n`, 'utf8');
  return path;
}

/**
 * `inputs_digest` **只哈希内容面**（`as_of`／`pinned_at`／`read_at` 不入哈希，否则每次调用都变，
 * 与 facts 的 `inputs_digest` 同名不同义＝两套真相）。
 */
export function computeUpgradeInputsDigest(receipt: UpgradeReceipt): string {
  const facts = receipt.verify.facts;
  const projectedFacts =
    facts === null
      ? null
      : {
          running: facts.running ?? null,
          main_commit: facts.main_commit ?? null,
          changes: facts.changes ?? null,
          residue: facts.residue ?? null,
          last_upgrade: facts.last_upgrade ?? null,
          sources_build: {
            path: facts.sources.build.path,
            dist_digest: facts.sources.build.dist_digest,
          },
        };
  const payload = {
    target: receipt.target,
    rollback_target: { commit: receipt.rollback_target.commit, kind: receipt.rollback_target.kind },
    status: receipt.status,
    steps: receipt.steps,
    failed_step: receipt.failed_step,
    incomplete: receipt.incomplete,
    preflight: receipt.preflight,
    verify: { result: receipt.verify.result, facts: projectedFacts },
    rollback: receipt.rollback,
    residue: receipt.residue,
    repo_root: receipt.repo_root,
    before_head: receipt.before_head,
    prev_head: receipt.prev_head,
    after_head: receipt.after_head,
    backup_path: receipt.backup_path,
    backup_porcelain: receipt.backup_porcelain,
    recovery: receipt.recovery,
    tree_detail: receipt.tree_detail,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`;
}

/** 回执里出现的全部 reason 词（测试用：必须 ⊆ `ALLOWED_REASON_CODES`）。 */
export function collectReasonCodes(receipt: UpgradeReceipt): string[] {
  const codes: string[] = [];
  for (const step of receipt.steps) if (step.reason_code !== null) codes.push(step.reason_code);
  if (receipt.preflight.reason_code !== '') codes.push(receipt.preflight.reason_code);
  if (receipt.rollback.reason_code !== null) codes.push(receipt.rollback.reason_code);
  return codes;
}

// ── 默认 IO 实现（无注入时的真实面） ─────────────────────────────────────────

function gitCwd(
  args: string[],
  cwd: string | undefined,
): { ok: boolean; out: string; err: string } {
  try {
    const out = execFileSync('git', args, {
      ...(cwd !== undefined ? { cwd } : {}),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, out: out.trim(), err: '' };
  } catch (error) {
    const e = error as { stdout?: unknown; stderr?: unknown; message?: string };
    const err = typeof e.stderr === 'string' ? e.stderr.trim() : (e.message ?? 'git failed');
    return { ok: false, out: '', err };
  }
}

function runScript(
  script: string,
  args: string[],
  cwd: string,
): { ok: boolean; code: number; out: string } {
  try {
    const out = execFileSync('bash', [script, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, code: 0, out };
  } catch (error) {
    const e = error as { status?: number; stdout?: unknown; stderr?: unknown };
    const stdout = typeof e.stdout === 'string' ? e.stdout : '';
    const stderr = typeof e.stderr === 'string' ? e.stderr : '';
    return {
      ok: false,
      code: typeof e.status === 'number' ? e.status : 1,
      out: `${stdout}${stderr}`,
    };
  }
}

/** 仓库根（PM §9.1：`git rev-parse --show-toplevel` 的**绝对路径**，进 receipt）。 */
export function readRepoRoot(): string | null {
  const res = gitCwd(['rev-parse', '--show-toplevel'], undefined);
  return res.ok && res.out !== '' ? toHostPath(res.out) : null;
}

function headOf(repoRoot: string): string | null {
  const res = gitCwd(['rev-parse', 'HEAD'], repoRoot);
  return res.ok && res.out !== '' ? res.out : null;
}

/** porcelain 行数（回执取证用；**不是**判据本体）。 */
function porcelainCount(repoRoot: string): number | null {
  const res = gitCwd(['status', '--porcelain=v1'], repoRoot);
  if (!res.ok) return null;
  if (res.out === '') return 0;
  return res.out.split('\n').length;
}

/**
 * WSL 记法 → 宿主路径（`/mnt/d/tmp/x.patch` → `D:/tmp/x.patch`）。
 *
 * 为什么需要：`tree-sync.sh` 在 bash 里打印 `/mnt/<drive>/…`，而 CLI 跑在 Windows 宿主上；
 * `recovery.restore_hint` 要求**可直接执行**，所以 receipt 里的 `backup_path`／hint 统一成
 * **命令自己所在平台**的记法（同一个文件，仅记法不同；原文仍留在 `detail` 里）。非 win32 恒原样。
 */
export function toHostPath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path;
  const match = /^\/mnt\/([a-z])\/(.*)$/i.exec(path);
  const drive =
    match?.[1] !== undefined && match[2] !== undefined
      ? `${match[1].toUpperCase()}:/${match[2]}`
      : path;
  // 反斜杠统一成正斜杠：`C:/Users/…` 在 cmd **和** bash 里都能执行（`C:\Users\…` 在 bash 里会被当转义）
  return drive.replace(/\\/g, '/');
}

/** tree-sync 输出里备份路径（`BACKUP: tracked changes saved → <path>`）。 */
export function parseBackupPath(output: string): string | null {
  const match = /BACKUP:\s*tracked changes saved\s*→\s*(\S+)/.exec(output);
  return match?.[1] !== undefined ? match[1] : null;
}

/** restore 是否真的跑过：post-fix 的 `exit 2`＝拒绝（未动树），其余「走到 restore」都算。 */
export function restoreExecutedFrom(rc: number, output: string): boolean {
  if (rc === 2) return false;
  return rc === 0 || /RESIDUAL|RESTORE_FAIL|SYNCED/.test(output);
}

export interface TreeAdvanceInput {
  repoRoot: string;
  targetCommit: string;
  /** 树面动作方向：forward＝ff-only 前进；backward＝回滚到钉子（非破坏 checkout）。 */
  direction?: 'forward' | 'backward';
}

export type TreeAdvanceSeam = (input: TreeAdvanceInput) => Promise<TreeAdvance>;

const NO_BACKUP: TreeAdvance = {
  ok: false,
  reason_code: 'tree_advance_blocked',
  repo_root: null,
  before_head: null,
  after_head: null,
  restore_executed: false,
  backup_path: null,
  backup_porcelain: null,
  detail: [],
  stage: 'none',
};

/**
 * 默认树面实现（PM §9.3 事务序·禁拆）：
 * `tree-sync`（备份＋restore）→ `tree-guard` → **ff-only** → `tree-sync`（对齐新 HEAD）。
 * 全程**禁 `reset --hard`／禁 clean 他人文件／禁删 lock**；untracked 保留。
 *
 * backward（回滚）用 `git checkout --detach <pin>`：非破坏（不清 untracked、不 reset），
 * 失败 fail-loud；**不用 `HEAD~1` 类相对式**。
 */
export const advanceTreeDefault: TreeAdvanceSeam = async (input) => {
  const { repoRoot, targetCommit } = input;
  const direction = input.direction ?? 'forward';
  const detail: string[] = [];
  const beforeHead = headOf(repoRoot);
  const porcelainBefore = porcelainCount(repoRoot);

  if (direction === 'backward') {
    const cur = headOf(repoRoot);
    if (cur === null) {
      return { ...NO_BACKUP, repo_root: repoRoot, detail: ['HEAD 不可读'] };
    }
    if (cur === targetCommit) {
      return {
        ...NO_BACKUP,
        ok: true,
        reason_code: null,
        repo_root: repoRoot,
        before_head: cur,
        after_head: cur,
        backup_porcelain: porcelainBefore,
        detail: ['HEAD 已在钉子上，无需移动树'],
        stage: 'none',
      };
    }
    const checkout = gitCwd(['checkout', '--detach', targetCommit], repoRoot);
    detail.push(...(checkout.err !== '' ? [checkout.err] : []));
    const after = headOf(repoRoot);
    if (!checkout.ok || after !== targetCommit) {
      return {
        ...NO_BACKUP,
        repo_root: repoRoot,
        before_head: cur,
        after_head: after,
        backup_porcelain: porcelainBefore,
        detail: [...detail, `checkout --detach ${targetCommit} 失败`],
        stage: 'ff',
      };
    }
    return {
      ...NO_BACKUP,
      ok: true,
      reason_code: null,
      repo_root: repoRoot,
      before_head: cur,
      after_head: after,
      backup_porcelain: porcelainBefore,
      detail: [...detail, `已 checkout --detach ${targetCommit}（非 reset/非 clean）`],
      stage: 'none',
    };
  }

  if (beforeHead === null) {
    return { ...NO_BACKUP, repo_root: repoRoot, detail: ['HEAD 不可读'] };
  }

  // ① tree-sync：备份 tracked 未提交项 + restore 对齐 HEAD（写面；失败⇒备份路径仍要进回执）。
  // `prev_head`＝刚读到的 before_head（**同一变量**，判件⑥）：脚本加固后据此判「滞后 vs 活内容」；
  // 加固前脚本不认这个参数，故先探测支持再传（fail-closed 在脚本侧，不在命令侧猜）。
  const sync = runScript('scripts/tree-sync.sh', treeSyncArgs(repoRoot, beforeHead), repoRoot);
  detail.push(`[sync] rc=${sync.code}`);
  const rawBackupPath = parseBackupPath(sync.out);
  const backupPath = rawBackupPath !== null ? toHostPath(rawBackupPath) : null;
  const restoreExecuted = restoreExecutedFrom(sync.code, sync.out);
  if (!sync.ok) {
    return {
      ok: false,
      reason_code: 'tree_advance_blocked',
      repo_root: repoRoot,
      before_head: beforeHead,
      after_head: headOf(repoRoot),
      restore_executed: restoreExecuted,
      backup_path: backupPath,
      backup_porcelain: porcelainBefore,
      detail: [...detail, ...firstLines(sync.out)],
      stage: 'sync',
    };
  }

  // ② tree-guard：内容级判据（与 merge-runner 同一套校验·同源）。
  const guard = runScript('scripts/tree-guard.sh', ['--quiet'], repoRoot);
  if (!guard.ok) {
    detail.push(`[guard] rc=${guard.code}`);
    return {
      ok: false,
      reason_code: 'tree_advance_blocked',
      repo_root: repoRoot,
      before_head: beforeHead,
      after_head: headOf(repoRoot),
      restore_executed: restoreExecuted,
      backup_path: backupPath,
      backup_porcelain: porcelainBefore,
      detail: [...detail, ...firstLines(guard.out)],
      stage: 'guard',
    };
  }

  // ③ ff-only（diverged／非后代 ⇒ 拒绝；禁 reset、禁 force）。
  const ancestor = gitCwd(['merge-base', '--is-ancestor', 'HEAD', targetCommit], repoRoot);
  if (!ancestor.ok) {
    return {
      ok: false,
      reason_code: 'tree_advance_blocked',
      repo_root: repoRoot,
      before_head: beforeHead,
      after_head: headOf(repoRoot),
      restore_executed: restoreExecuted,
      backup_path: backupPath,
      backup_porcelain: porcelainBefore,
      detail: [
        ...detail,
        `HEAD 不是 ${targetCommit} 的祖先（diverged 或回退请求）⇒ 拒绝非 ff 前进`,
      ],
      stage: 'ff',
    };
  }
  detail.push(`[sync] ${backupPath !== null ? `backup=${backupPath}` : 'no-tracked-backup'}`);
  const ff = gitCwd(['merge', '--ff-only', targetCommit], repoRoot);
  detail.push(`[ff] ${ff.ok ? 'ok' : 'fail'}`);
  if (!ff.ok) {
    return {
      ok: false,
      reason_code: 'tree_advance_blocked',
      repo_root: repoRoot,
      before_head: beforeHead,
      after_head: headOf(repoRoot),
      restore_executed: restoreExecuted,
      backup_path: backupPath,
      backup_porcelain: porcelainBefore,
      detail: [...detail, ff.err],
      stage: 'ff',
    };
  }

  // ④ sync 到新 HEAD（同一事务内对齐索引/工作树）。
  // resync 的滞后基线**仍是 beforeHead**（ff 前那个提交）：ff 之后工作树若停在旧内容，
  // 它等于的是 `beforeHead` 的 blob，不是新 HEAD 的 blob ⇒ 传新 HEAD 会把纯滞后误判成「有人在写」。
  const resync = runScript('scripts/tree-sync.sh', treeSyncArgs(repoRoot, beforeHead), repoRoot);
  detail.push(`[resync] rc=${resync.code}`);
  if (!resync.ok) {
    return {
      ok: false,
      reason_code: 'tree_advance_blocked',
      repo_root: repoRoot,
      before_head: beforeHead,
      after_head: headOf(repoRoot),
      restore_executed: restoreExecuted || restoreExecutedFrom(resync.code, resync.out),
      backup_path: backupPath,
      backup_porcelain: porcelainBefore,
      detail: [...detail, ...firstLines(resync.out)],
      stage: 'resync',
    };
  }
  return {
    ok: true,
    reason_code: null,
    repo_root: repoRoot,
    before_head: beforeHead,
    after_head: headOf(repoRoot),
    restore_executed: restoreExecuted,
    backup_path: backupPath,
    backup_porcelain: porcelainBefore,
    detail,
    stage: 'none',
  };
};

/**
 * `tree-sync.sh` 是否已支持 `--prev-head`：**读脚本文本**，绝不「跑一下看反应」——
 * 探针一旦执行脚本就等于真的做了 backup+restore（把待取证的未提交改动提前吃掉，
 * A4 首跑就被这个 bug 咬到：`backup_path=null` 但 `restore_executed=true`）。
 */
export function treeSyncSupportsPrevHead(
  repoRoot: string,
  readText?: (path: string) => string,
): string[] {
  const read = readText ?? ((path: string) => readFileSync(path, 'utf8'));
  try {
    return read(join(repoRoot, 'scripts', 'tree-sync.sh')).includes('--prev-head')
      ? ['--prev-head']
      : [];
  } catch {
    return [];
  }
}

/**
 * 传给 `tree-sync` 的参数：**必带 `--repo=<绝对路径>`**（q-tree-sync-repo-root：
 * 该脚本不许按调用者 cwd 猜仓库——曾因此对非目标仓执行 restore、抹掉未提交改动），
 * 支持 `--prev-head` 时再带滞后判别基线。
 */
function treeSyncArgs(repoRoot: string, head: string): string[] {
  const args = [`--repo=${repoRoot}`];
  return treeSyncSupportsPrevHead(repoRoot).length > 0 ? [...args, `--prev-head=${head}`] : args;
}

function firstLines(output: string, max = 12): string[] {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .slice(0, max);
}

/** 默认 preflight 实现（原样调用 `evaluateRestartPreflight`，与 `restart --preflight` 同源）。 */
export type PreflightSeam = () => Promise<{
  report: RestartPreflightReport;
  can: boolean;
  reason_code: string;
  report_digest: string;
}>;

export function digestOf(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

function createPreflightSeam(input: {
  config: VesselConfig;
  dataDir: string;
  env: Record<string, string | undefined>;
}): PreflightSeam {
  const { config, dataDir, env } = input;
  return async () => {
    const probe: (
      candidate: { host: string; port: number } | undefined,
    ) => Promise<NodeIdentity | undefined> = createIdentityProbe({ config, dataDir, env });
    const checkoutCommit = readGitCommit();
    const checkoutCommitAt = readCheckoutCommitAt();
    const sessionId = env.VESSEL_SESSION_ID;
    const report = await evaluateRestartPreflight({
      readNodeRecord: () => readGatewayPidRecord(dataDir),
      isAlive: isProcessAlive,
      isPidReusedForeign: (pid) => isReusedPidForeign(pid),
      probeNodeIdentity: probe,
      readReservation: () => readSelfRestartHandoff(dataDir),
      countPlatforms: async () => {
        const resolved = effectiveNodeTokenAuto({ config, dataDir, env });
        const token = resolved.ok ? (resolved.value.token ?? '') : '';
        const snapshot = await collectGatewayState(dataDir, {
          kind: 'platform',
          ...(token !== '' ? { token } : {}),
        });
        return snapshot.entries.length;
      },
      local_version: readPackageVersion(),
      ...(checkoutCommit !== undefined ? { checkout_commit: checkoutCommit } : {}),
      ...(checkoutCommitAt !== undefined ? { checkout_commit_at: checkoutCommitAt } : {}),
      ...(sessionId !== undefined && sessionId !== '' ? { session_id: sessionId } : {}),
      at: 'boundary',
    });
    report.data_dir = dataDir;
    return {
      report,
      can: report.can,
      reason_code: report.reason_code,
      report_digest: digestOf(report),
    };
  };
}

/** 默认 target 解析（sha 或 ref；**只接受可解析为 commit 的值**）。 */
export type TargetSeam = (ref: string) => Promise<UpgradeReceiptTarget>;

export const resolveTargetDefault: TargetSeam = async (ref) => {
  const root = readRepoRoot();
  const commit = gitCwd(['rev-parse', `${ref}^{commit}`], root ?? undefined);
  if (!commit.ok || !isAbsoluteCommitRef(commit.out)) {
    throw new Error(`target_unresolvable: ${ref}`);
  }
  const at = gitCwd(['log', '-1', '--format=%ct', commit.out], root ?? undefined);
  const seconds = at.ok ? Number.parseInt(at.out, 10) : Number.NaN;
  return {
    commit: commit.out.toLowerCase(),
    ref,
    commit_at: Number.isFinite(seconds) ? seconds * 1000 : null,
  };
};

/** 默认 restart：**复用既有 restart 机制**（不另写重启器）。 */
export type RestartSeam = () => Promise<{ ok: boolean; reason_code: string | null }>;

/** 默认 facts：**同一实现**（`collectFacts`）——`verify.facts` 与 `vessel fleet facts` 同源同值。 */
export type FactsSeam = () => Promise<{ report: FactsReport; incomplete: string[] }>;

export interface UpgradeCommandOptions {
  /** `--json`：单行 JSON（与 facts 同形态）。 */
  json?: boolean;
  /** `--target <sha|ref>`（缺省 `refs/heads/main`）。 */
  target?: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  config?: VesselConfig;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  now?: () => number;
  // ── 阶段 seam（A4 失败注入用；注入后零进程/零网络） ──
  preflight?: PreflightSeam;
  resolveTarget?: TargetSeam;
  advanceTree?: TreeAdvanceSeam;
  restart?: RestartSeam;
  facts?: FactsSeam;
  writeAudit?: (receipt: UpgradeReceipt) => string;
}

/**
 * `vessel fleet upgrade` 入口。退出码：`0 ⇔ status=success`；1＝非 success；2＝环境/配置错。
 */
export async function upgradeCommand(options: UpgradeCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  const now = options.now ?? (() => Date.now());
  let config: VesselConfig;
  if (options.config !== undefined) {
    config = options.config;
  } else {
    try {
      const loaded = await loadConfig({ env });
      if (loaded.validation.errors.length > 0) {
        for (const error of loaded.validation.errors) printErr(error.message);
        return 2;
      }
      config = loaded.config;
    } catch (error) {
      printErr(`config_load_failed: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  const dataDir = options.dataDir ?? resolveDataDir(config, env);
  const auditPath = join(dataDir, UPGRADE_AUDIT_RELATIVE);
  const targetRef = options.target ?? 'refs/heads/main';

  const preflight = options.preflight ?? createPreflightSeam({ config, dataDir, env });
  const resolveTarget = options.resolveTarget ?? resolveTargetDefault;
  const advanceTree = options.advanceTree ?? advanceTreeDefault;
  const factsSeam: FactsSeam =
    options.facts ??
    (async () => {
      const { report, incomplete } = await collectFacts({ dataDir, config, env });
      return { report, incomplete };
    });
  const restart: RestartSeam =
    options.restart ??
    (async () => {
      const { restartFleetCommand } = await import('./restart-command');
      const code = await restartFleetCommand({
        dataDir,
        config,
        env,
        print,
        printErr,
        yes: true,
      });
      // 框 §2：execute pass ⇔ 重启确认，**沿用 restart 的 outcome 语义、不新增 reason 词汇**。
      return { ok: code === 0, reason_code: null };
    });
  const writeAudit =
    options.writeAudit ?? ((receipt: UpgradeReceipt) => writeAuditRecord(dataDir, receipt));

  const startedAt = now();
  const steps: UpgradeStep[] = [
    { name: 'preflight', status: 'skipped', reason_code: null },
    { name: 'execute', status: 'skipped', reason_code: null },
    { name: 'verify', status: 'skipped', reason_code: null },
    { name: 'rollback', status: 'skipped', reason_code: null },
  ];
  const setStep = (name: UpgradeStepName, status: StepStatus, reasonCode: string | null): void => {
    const step = steps.find((s) => s.name === name);
    if (step !== undefined) {
      step.status = status;
      step.reason_code = reasonCode;
    }
  };

  const incomplete: string[] = [];
  let failedStep: UpgradeStepName | null = null;

  // ── 1. preflight（原样调用·不复刻判定）──
  let pre: Awaited<ReturnType<PreflightSeam>>;
  try {
    pre = await preflight();
  } catch (error) {
    printErr(`preflight_failed: ${error instanceof Error ? error.message : String(error)}`);
    setStep('preflight', 'fail', null);
    failedStep = 'preflight';
    const receipt = buildReceipt({
      now: startedAt,
      target: { commit: 'unavailable', ref: targetRef, commit_at: null },
      rollbackTarget: { commit: null, kind: 'none', pinned_at: startedAt },
      steps,
      failedStep,
      incomplete: ['preflight'],
      preflight: { can: false, reason_code: '', report_digest: '' },
      verify: { result: 'inconclusive', facts: null },
      rollback: {
        performed: false,
        target: null,
        effect: 'none',
        reason_code: null,
        evidence: null,
      },
      residue: { state: 'unknown', items: [] },
      tree: null,
      auditPath,
    });
    writeAudit(receipt);
    emit(receipt, options, print);
    return 1;
  }
  if (!pre.can) {
    setStep('preflight', 'fail', pre.reason_code);
    failedStep = 'preflight';
    const receipt = buildReceipt({
      now: startedAt,
      target: { commit: 'unavailable', ref: targetRef, commit_at: null },
      rollbackTarget: { commit: null, kind: 'none', pinned_at: startedAt },
      steps,
      failedStep,
      incomplete: ['preflight'],
      preflight: { can: false, reason_code: pre.reason_code, report_digest: pre.report_digest },
      verify: { result: 'inconclusive', facts: null },
      rollback: {
        performed: false,
        target: null,
        effect: 'none',
        reason_code: null,
        evidence: null,
      },
      residue: { state: 'unknown', items: [] },
      tree: null,
      auditPath,
    });
    writeAudit(receipt);
    emit(receipt, options, print);
    return 1;
  }
  setStep('preflight', 'pass', pre.reason_code);

  // 升级前身份：回滚钉子必须**在动手前**钉住（重启后进程身份就变了，事后钉不可信）。
  const before = await factsSeam().catch(() => ({
    report: null,
    incomplete: ['running'] as string[],
  }));
  const pin = chooseRollbackPin(before.report?.running, now());

  // ── 2. execute ──
  let target: UpgradeReceiptTarget;
  try {
    target = await resolveTarget(targetRef);
  } catch (error) {
    setStep('execute', 'fail', 'tree_advance_blocked');
    failedStep = 'execute';
    const receipt = buildReceipt({
      now: startedAt,
      target: { commit: 'unavailable', ref: targetRef, commit_at: null },
      rollbackTarget: pin,
      steps,
      failedStep,
      incomplete,
      preflight: { can: true, reason_code: pre.reason_code, report_digest: pre.report_digest },
      verify: { result: 'inconclusive', facts: null },
      rollback: {
        performed: false,
        target: pin.commit,
        effect: 'none',
        reason_code: null,
        evidence: null,
      },
      residue: { state: 'unknown', items: [] },
      tree: null,
      auditPath,
    });
    writeAudit(receipt);
    emit(receipt, options, print);
    printErr(`target_resolve_failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const repoRoot = readRepoRoot();
  const tree = await advanceTree({
    repoRoot: repoRoot ?? '.',
    targetCommit: target.commit,
    direction: 'forward',
  });
  if (!tree.ok) {
    setStep('execute', 'fail', 'tree_advance_blocked');
    failedStep = 'execute';
    const { recovery, recoveryReason } = buildRecovery({
      repoRoot: tree.repo_root,
      backupPath: tree.backup_path,
      backupPorcelain: tree.backup_porcelain,
      restoreExecuted: tree.restore_executed,
    });
    const receipt = buildReceipt({
      now: startedAt,
      target,
      rollbackTarget: pin,
      steps,
      failedStep,
      incomplete,
      preflight: { can: true, reason_code: pre.reason_code, report_digest: pre.report_digest },
      verify: { result: 'inconclusive', facts: null },
      rollback: {
        performed: false,
        target: pin.commit,
        effect: 'none',
        reason_code: null,
        evidence: null,
      },
      residue: { state: 'unknown', items: [] },
      tree,
      auditPath,
      recovery,
      recoveryReason,
    });
    writeAudit(receipt);
    emit(receipt, options, print);
    return 1;
  }

  const restartResult = await restart();
  if (!restartResult.ok) {
    setStep('execute', 'fail', restartResult.reason_code ?? null);
    failedStep = 'execute';
    const { recovery, recoveryReason } = buildRecovery({
      repoRoot: tree.repo_root,
      backupPath: tree.backup_path,
      backupPorcelain: tree.backup_porcelain,
      restoreExecuted: true,
    });
    const receipt = buildReceipt({
      now: startedAt,
      target,
      rollbackTarget: pin,
      steps,
      failedStep,
      incomplete,
      preflight: { can: true, reason_code: pre.reason_code, report_digest: pre.report_digest },
      verify: { result: 'inconclusive', facts: null },
      rollback: {
        performed: false,
        target: pin.commit,
        effect: 'none',
        reason_code: null,
        evidence: null,
      },
      residue: { state: 'unknown', items: [] },
      tree,
      auditPath,
      recovery,
      recoveryReason,
    });
    writeAudit(receipt);
    emit(receipt, options, print);
    return 1;
  }
  setStep('execute', 'pass', null);

  // ── 3. verify（facts 同一实现·原样嵌入）──
  let factsReport: FactsReport | null = null;
  let factsIncomplete: string[] = [];
  try {
    const collected = await factsSeam();
    factsReport = collected.report;
    factsIncomplete = collected.incomplete;
  } catch {
    factsIncomplete = ['facts'];
  }
  const verify = evaluateVerify(factsReport, target.commit);
  setStep(
    'verify',
    verify.result === 'pass' ? 'pass' : 'fail',
    verify.result === 'inconclusive' ? 'verify_inconclusive' : null,
  );
  if (verify.result !== 'pass') failedStep = 'verify';
  for (const section of factsIncomplete) {
    if (!incomplete.includes(section)) incomplete.push(section);
  }

  // ── 4. rollback（verify 非 pass 即触发；kind=none ⇒ 显式 pin_unavailable）──
  let rollback: UpgradeReceipt['rollback'] = {
    performed: false,
    target: pin.commit,
    effect: 'none',
    reason_code: null,
    evidence: null,
  };
  if (verify.result !== 'pass') {
    if (pin.kind === 'none' || pin.commit === null) {
      setStep('rollback', 'skipped', 'pin_unavailable');
      rollback = {
        performed: false,
        target: null,
        effect: 'none',
        reason_code: 'pin_unavailable',
        evidence: { facts_boot_commit: null, pin_commit: null, equal: false },
      };
    } else {
      const backTree = await advanceTree({
        repoRoot: repoRoot ?? '.',
        targetCommit: pin.commit,
        direction: 'backward',
      });
      if (!backTree.ok) {
        setStep('rollback', 'fail', 'rollback_failed');
        rollback = {
          performed: true,
          target: pin.commit,
          effect: 'failed',
          reason_code: 'rollback_failed',
          evidence: { facts_boot_commit: null, pin_commit: pin.commit, equal: false },
        };
        if (failedStep === null) failedStep = 'rollback';
      } else {
        const backRestart = await restart();
        let afterFacts: FactsReport | null = null;
        try {
          const collected = await factsSeam();
          afterFacts = collected.report;
        } catch {
          afterFacts = null;
        }
        const effect = evaluateRollbackEffect({
          performed: true,
          pinCommit: pin.commit,
          factsAfter: afterFacts,
          restartOk: backRestart.ok,
        });
        setStep('rollback', effect.effect === 'proven' ? 'pass' : 'fail', effect.reason_code);
        rollback = {
          performed: true,
          target: pin.commit,
          effect: effect.effect,
          reason_code: effect.reason_code,
          evidence: effect.evidence,
        };
      }
    }
  }

  const status = deriveStatus({
    preflightCan: pre.can,
    executeOk: true,
    verifyResult: verify.result,
    rollbackPerformed: rollback.performed,
    rollbackEffect: rollback.effect,
    incomplete,
  });

  const receipt = buildReceipt({
    now: startedAt,
    target,
    rollbackTarget: pin,
    steps,
    failedStep,
    incomplete,
    preflight: { can: true, reason_code: pre.reason_code, report_digest: pre.report_digest },
    verify: { result: verify.result, facts: factsReport },
    rollback,
    residue: factsReport?.residue ?? { state: 'unknown', items: [] },
    tree,
    auditPath,
    recovery: null,
    recoveryReason: null,
    status,
  });
  writeAudit(receipt);
  emit(receipt, options, print);
  return status === 'success' ? 0 : 1;
}

interface BuildReceiptInput {
  now: number;
  target: UpgradeReceiptTarget;
  rollbackTarget: RollbackPin;
  steps: UpgradeStep[];
  failedStep: UpgradeStepName | null;
  incomplete: string[];
  preflight: { can: boolean; reason_code: string; report_digest: string };
  verify: { result: VerifyResult; facts: FactsReport | null };
  rollback: UpgradeReceipt['rollback'];
  residue: { state: 'none' | 'found' | 'unknown'; items: ResidueItem[] };
  tree: TreeAdvance | null;
  auditPath: string;
  recovery?: RecoveryBlock | null;
  recoveryReason?: string | null;
  status?: UpgradeStatus;
}

function buildReceipt(input: BuildReceiptInput): UpgradeReceipt {
  const status =
    input.status ??
    deriveStatus({
      preflightCan: input.preflight.can,
      executeOk: input.steps.find((s) => s.name === 'execute')?.status === 'pass',
      verifyResult: input.verify.result,
      rollbackPerformed: input.rollback.performed,
      rollbackEffect: input.rollback.effect,
      incomplete: input.incomplete,
    });
  const receipt: UpgradeReceipt = {
    upgrade: 1,
    schema_version: UPGRADE_SCHEMA_VERSION,
    as_of: input.now,
    target: input.target,
    rollback_target: input.rollbackTarget,
    status,
    steps: input.steps,
    failed_step: input.failedStep,
    incomplete: input.incomplete,
    preflight: input.preflight,
    verify: input.verify,
    rollback: input.rollback,
    residue: input.residue,
    repo_root: input.tree?.repo_root ?? readRepoRoot(),
    before_head: input.tree?.before_head ?? null,
    prev_head: input.tree?.before_head ?? null,
    after_head: input.tree?.after_head ?? null,
    backup_path: input.tree?.backup_path ?? null,
    backup_porcelain: input.tree?.backup_porcelain ?? null,
    recovery: input.recovery ?? null,
    recovery_reason: input.recoveryReason ?? null,
    audit_path: input.auditPath,
    tree_detail: input.tree?.detail ?? [],
  };
  receipt.inputs_digest = computeUpgradeInputsDigest(receipt);
  return receipt;
}

/** 人类可读渲染（`--json` 缺省时才用；机读面是单行 JSON）。 */
export function renderUpgrade(receipt: UpgradeReceipt): string[] {
  const steps = receipt.steps.map((s) => `${s.name}=${s.status}`).join(' ');
  const lines = [
    `升级 target=${receipt.target.commit}（${receipt.target.ref}）｜status=${receipt.status}${receipt.failed_step !== null ? `（failed_step=${receipt.failed_step}）` : ''}`,
    `四阶段 ${steps}｜incomplete=[${receipt.incomplete.join(',')}]`,
    `回滚钉子 ${receipt.rollback_target.kind}:${receipt.rollback_target.commit ?? 'none'}｜回滚 performed=${receipt.rollback.performed} effect=${receipt.rollback.effect}${receipt.rollback.reason_code !== null ? `（${receipt.rollback.reason_code}）` : ''}`,
    `树 repo_root=${receipt.repo_root ?? 'unavailable'}｜before=${receipt.before_head ?? '?'} → after=${receipt.after_head ?? '?'}`,
    `备份 ${receipt.backup_path ?? 'none'}（porcelain=${receipt.backup_porcelain ?? '?'}）`,
  ];
  if (receipt.recovery !== null) {
    lines.push(`恢复：${receipt.recovery.restore_hint}`);
  } else if (receipt.recovery_reason !== null) {
    lines.push(`恢复：无需（${receipt.recovery_reason}）`);
  }
  if (receipt.verify.facts !== null) {
    lines.push(
      `verify=${receipt.verify.result}｜running.boot_commit=${receipt.verify.facts.running?.boot_commit ?? 'unavailable'}｜basis=${receipt.verify.facts.basis}｜residue=${receipt.residue.state}`,
    );
  }
  lines.push(`审计 ${receipt.audit_path}｜inputs_digest=${receipt.inputs_digest}`);
  return lines;
}

function emit(
  receipt: UpgradeReceipt,
  options: UpgradeCommandOptions,
  print: (line: string) => void,
): void {
  if (options.json === true) {
    print(JSON.stringify(receipt));
    return;
  }
  for (const line of renderUpgrade(receipt)) print(line);
}

/** 供测试与外部断言：residue 类型集合（与 facts 同源，避免两套词汇）。 */
export type UpgradeResidueType = ResidueType;
