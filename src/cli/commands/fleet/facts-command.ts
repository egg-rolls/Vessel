/**
 * `vessel fleet facts --json` — q-upgrade-loop「事实」只读命令（architect 框 `aedbadef`）。
 *
 * 一次回答四个事实（单行 JSON）：
 * - `running`：跑的是哪版（version/pid/started_at/boot_commit/checkout_commit/predates_checkout）；
 * - `changes`：`boot_commit..main` 文件面三分类（needs_restart／needs_build_deploy／no_action）；
 * - `last_upgrade`：上次升级审计记录（`state=present|none`，**none≠failed**）；
 * - `residue`：半生效残留（typed·fail-closed：`none|found|unknown`，读不到 ⇒ unknown，绝不 none）。
 *
 * 三条硬约束（PM/ADR-110 写死）：
 * 1. **三源各标来源层，禁跨源相减**（health.get 进程自钟／pid 记录／git 对象／审计文件）；
 * 2. `boot_commit` 未报 ⇒ 沿用 `restart --preflight` 的 `'unavailable'` 哨兵（禁第二套真相）；
 *    此时 `basis=observational`，`changes` **不可算**（不得印 0）。
 * 3. `exit 0 ⇔ 四段全渲染`；任一不可算 ⇒ `exit 1 + incomplete:[段名]`，**其余能算的段照常渲染**。
 *
 * 只读：不写 pid/审计/config、不 spawn/stop、不新增 RPC 方法（复用既有读面）。
 *
 * @module vessel/fleet-facts-command
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type VesselConfig } from '../../../../packages/config/src/index';
import { resolveDataDir } from '../../../data/data-paths';
import { type GatewayPidRecord, isProcessAlive, readGatewayPidRecord } from '../../../gateway/pid';
import type { NodeIdentity } from '../../../gateway/restart-preflight';
import { readSelfRestartHandoff, type SelfRestartHandoff } from '../../../gateway/self-restart';
import {
  readGitCommit,
  readGitDiffNames,
  readGitRef,
  readPackageVersion,
} from '../../../shared/version';
import { createIdentityProbe, readCheckoutCommitAt } from './restart-preflight-command';

/** 审计文件约定（升级命令在出口分叉落盘；facts 只读）。 */
export const LAST_UPGRADE_AUDIT_RELATIVE = join('upgrade', 'last-upgrade.json');

/** env 面卫生判据（PM 定稿·q-env-datadir-leak 判据②）：一条命令回答「这次跑的是不是生产语境」。 */
export interface EnvHygiene {
  /** 本次运行真正会用到的 dataDir（绝对路径）。 */
  effective_data_dir: string;
  /** 哪一层赢了：flag > env > config > default（不许只给结果不给来源）。 */
  source: 'flag' | 'env' | 'config' | 'default';
  /**
   * 是否等于**运行中节点**的 dataDir：生产根从 pid record 解析（不硬编码机器路径）；
   * 无法解析 ⇒ 'unknown'（fail-closed，绝不默认 false）。
   */
  is_production_data_dir: boolean | 'unknown';
  /**
   * 生产锚来源（PM 硬要求：只给 true/false 读者判断不了结论可不可信）：
   * flag＝`--production-data-dir`；config＝生产配置路径；none＝未提供。
   */
  production_anchor_source: 'flag' | 'config' | 'none';
  /** 生产锚路径（none 时 null）。 */
  production_anchor_path: string | null;
  /**
   * 锚不可信的原因（trusted 时 null）：`anchor_missing`／`anchor_path_not_found`／
   * `anchor_not_data_root`。**不可信 ⇒ is_production_data_dir=unknown，绝不 false**。
   */
  production_anchor_reason: string | null;
  /** 环境里出现的 VESSEL_* 变量名（**只名字，值永不输出**）。 */
  vessel_vars_seen: string[];
  /** 凭证类（TOKEN/SECRET/KEY/PASSWORD）变量名（只名字）。 */
  credentials_visible: string[];
  /** 测试/gate 场景必须 isolated；inherited ⇒ 判件 FAIL（隔离没生效）。 */
  isolation: 'isolated' | 'inherited' | 'unknown';
}

export type ChangeClass = 'needs_restart' | 'needs_build_deploy' | 'no_action';

export interface ChangeCounts {
  needs_restart: number;
  needs_build_deploy: number;
  no_action: number;
  /** 无法归类、默认并入 needs_restart 的条数（ADR-110 A3b：默认按 ⓐ 报并标「未归类」）。 */
  unclassified: number;
}

/** 本命令实际探测的残留类型（机读覆盖面：未覆盖类型从数组缺席即可被机器看出）。 */
export const RESIDUE_PROBE_COVERAGE: readonly ResidueType[] = [
  'stale_pid_record',
  'foreign_live_process',
  'accepted_reservation_pending',
  'build_content_mismatch',
] as const;

export type ResidueType =
  | 'stale_pid_record'
  | 'foreign_live_process'
  | 'accepted_reservation_pending'
  | 'mixed_boot_commits'
  | 'dirty_worktree_blocked_rollback'
  | 'build_content_mismatch';

export interface ResidueItem {
  type: ResidueType;
  evidence: Record<string, unknown>;
}

export interface LastUpgradeRecord {
  status?: string;
  steps?: Array<{ name: string; status: string }>;
  failed_step?: string | null;
  [key: string]: unknown;
}

export interface FactsReport {
  facts: 1;
  as_of: number;
  basis: 'structural' | 'observational';
  /**
   * 三源＋审计＋**第四源 build**：每源标来源层。`build` 必须声明「读的是哪一个 dist」——
   * 否则「没有 mismatch」可能只是读到了另一份产物（读者无法区分一致与没看对地方）。
   */
  sources: {
    running: string;
    pid_record: string;
    checkout: string;
    main: string;
    audit: string;
    residue: string;
    build: { path: string; dist_digest: string; read_at: number };
  };
  running?: {
    version: string;
    pid: number;
    started_at: number;
    boot_commit: string;
    checkout_commit: string;
    predates_checkout: boolean;
  };
  main_commit?: string;
  changes?: { range: { from: string; to: string } } & ChangeCounts;
  last_upgrade?: ({ state: 'present' } & LastUpgradeRecord) | { state: 'none' };
  /**
   * `residue.state=none` 的语义写死：**在 `residue_probe_coverage` 范围内未检出**，
   * 不是「不存在」断言。
   */
  residue?: { state: 'none' | 'found' | 'unknown'; items: ResidueItem[] };
  /** 机读覆盖面（PM 裁定：字符串无法 diff/断言 ⇒ 必须数组）。 */
  residue_probe_coverage: ResidueType[];
  /** env 面判据②（机读·与对外暴露判据同一个 precheck 面）。 */
  env_hygiene: EnvHygiene;
  inputs_digest?: string;
  incomplete?: string[];
}

/** 路径 → 分类（ADR-110 A3b：文件面判据，不靠记忆）。 */
export function classifyChangePath(path: string): ChangeClass | 'unclassified' {
  // apps/web/ 与 apps/desktop/ 都各自有构建产物、**不随 node 重启生效** ⇒ ⓑ。
  // （PM 定的正控：桌面壳不得落「未归类」，否则每次注释改动都会虚报「必须重启」。）
  if (path.startsWith('apps/web/') || path.startsWith('apps/desktop/')) return 'needs_build_deploy';
  if (
    path.startsWith('docs/') ||
    path.startsWith('scripts/') ||
    path.startsWith('examples/') ||
    path.startsWith('.github/') ||
    path.startsWith('.') ||
    path === 'README.md'
  ) {
    return 'no_action';
  }
  if (
    path.startsWith('src/') ||
    path.startsWith('packages/') ||
    path === 'package.json' ||
    path === 'bun.lock' ||
    path === 'tsconfig.json'
  ) {
    return 'needs_restart';
  }
  return 'unclassified';
}

/** 三分类互斥计数；无法归类 ⇒ 默认并入 needs_restart 并计入 unclassified。 */
export function classifyChanges(paths: readonly string[]): ChangeCounts {
  const counts: ChangeCounts = {
    needs_restart: 0,
    needs_build_deploy: 0,
    no_action: 0,
    unclassified: 0,
  };
  for (const path of paths) {
    const cls = classifyChangePath(path);
    if (cls === 'needs_build_deploy') counts.needs_build_deploy += 1;
    else if (cls === 'no_action') counts.no_action += 1;
    else {
      counts.needs_restart += 1;
      if (cls === 'unclassified') counts.unclassified += 1;
    }
  }
  return counts;
}

/** 组装 residue（纯函数；探针结果由调用方给）。 */
export function buildResidue(input: {
  record: GatewayPidRecord | null;
  identity?: NodeIdentity;
  reservation: SelfRestartHandoff | null;
  isAlive: (pid: number) => boolean;
  buildContent?: { dist_digest?: string; inputs_digest?: string; inputs_mismatch?: boolean } | null;
}): { state: 'none' | 'found'; items: ResidueItem[] } {
  const items: ResidueItem[] = [];
  const { record, identity, reservation, isAlive } = input;
  if (record !== null && !isAlive(record.pid)) {
    items.push({ type: 'stale_pid_record', evidence: { recorded_pid: record.pid } });
  }
  if (
    record !== null &&
    isAlive(record.pid) &&
    identity !== undefined &&
    identity.pid !== record.pid
  ) {
    items.push({
      type: 'foreign_live_process',
      evidence: { recorded_pid: record.pid, observed_pid: identity.pid },
    });
  }
  if (reservation !== null) {
    const runningSince = identity?.started_at;
    if (runningSince === undefined || reservation.requested_at > runningSince) {
      items.push({
        type: 'accepted_reservation_pending',
        evidence: {
          requested_at: reservation.requested_at,
          ...(runningSince !== undefined ? { running_started_at: runningSince } : {}),
        },
      });
    }
  }
  const build = input.buildContent;
  if (build !== null && build !== undefined) {
    if (build.inputs_mismatch === true || build.dist_digest === undefined) {
      items.push({
        type: 'build_content_mismatch',
        evidence: {
          dist_digest: build.dist_digest ?? null,
          inputs_digest: build.inputs_digest ?? null,
          inputs_mismatch: build.inputs_mismatch ?? null,
        },
      });
    }
  }
  return { state: items.length > 0 ? 'found' : 'none', items };
}

function digestOf(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

export interface FactsCommandOptions {
  /** `--json`：单行 JSON；缺省人类可读（两者都含 unclassified 字段/行）。 */
  json?: boolean;
  /** `--data-dir` 是否显式给（决定 env_hygiene.source：flag > env > config > default）。 */
  dataDirExplicit?: boolean;
  /**
   * 显式部署锚（architect 亲核：GatewayPidRecord 与 health.get node 都不携带运行中节点
   * 的 dataDir ⇒ 生产根只能作为**显式锚**传入，不能从进程猜）。
   */
  productionDataDir?: string;
  productionAnchorSource?: 'flag' | 'config';
  /** 测试 seam：锚可信判定（默认看路径存在且像 data 根：含 gateway.pid/node.json）。 */
  anchorTrusted?: (path: string) => boolean;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  config?: VesselConfig;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  now?: () => number;
  // 测试 seam（注入后零进程/零端口）。
  probeNodeIdentity?: (candidate?: {
    host: string;
    port: number;
  }) => Promise<NodeIdentity | undefined>;
  readNodeRecord?: () => Promise<GatewayPidRecord | null>;
  readReservation?: () => Promise<SelfRestartHandoff | null>;
  isAlive?: (pid: number) => boolean;
  checkoutCommit?: string;
  checkoutCommitAt?: number;
  mainCommit?: string;
  diffNames?: (from: string, to: string) => string[] | undefined;
  readAudit?: () => { raw: string; mtimeMs: number; size: number } | undefined;
  readBuildContent?: () => {
    dist_digest?: string;
    inputs_digest?: string;
    inputs_mismatch?: boolean;
  } | null;
}

/** 只读采集 + 组装（导出供测试注入）。 */
export async function collectFacts(
  options: FactsCommandOptions & {
    dataDir: string;
    config: VesselConfig;
    env: Record<string, string | undefined>;
  },
): Promise<{ report: FactsReport; incomplete: string[] }> {
  const now = options.now?.() ?? Date.now();
  const incomplete: string[] = [];
  const report: FactsReport = {
    facts: 1,
    as_of: now,
    basis: 'observational',
    residue_probe_coverage: [...RESIDUE_PROBE_COVERAGE],
    env_hygiene: {
      effective_data_dir: options.dataDir,
      source: 'default',
      is_production_data_dir: 'unknown',
      production_anchor_source: 'none',
      production_anchor_path: null,
      production_anchor_reason: 'anchor_missing',
      vessel_vars_seen: [],
      credentials_visible: [],
      isolation: 'unknown',
    },
    sources: {
      running: 'health.get:node',
      pid_record: 'gateway.pid',
      checkout: 'git rev-parse HEAD',
      main: 'git rev-parse refs/heads/main',
      audit: join(options.dataDir, LAST_UPGRADE_AUDIT_RELATIVE),
      residue: 'probe:pid+process+reservation+build_content',
      build: { path: buildManifestPath(), dist_digest: 'unavailable', read_at: now },
    },
  };

  // seam 语义：注入即权威——`undefined` 是「探针不可达」的**有意义返回值**，不得回落到真探针。
  const identity =
    options.probeNodeIdentity !== undefined
      ? await options.probeNodeIdentity(undefined)
      : await createIdentityProbe({
          config: options.config,
          dataDir: options.dataDir,
          env: options.env,
        })(undefined);

  const checkoutCommit = options.checkoutCommit ?? readGitCommit();
  const checkoutCommitAt = options.checkoutCommitAt ?? readCheckoutCommitAt();
  const predates =
    identity !== undefined && checkoutCommitAt !== undefined
      ? identity.started_at < checkoutCommitAt
      : undefined;

  if (identity !== undefined && predates !== undefined) {
    report.running = {
      version: readPackageVersion(),
      pid: identity.pid,
      started_at: identity.started_at,
      boot_commit: identity.boot_commit ?? 'unavailable',
      checkout_commit: checkoutCommit ?? 'unavailable',
      predates_checkout: predates,
    };
    report.basis = identity.boot_commit !== undefined ? 'structural' : 'observational';
  } else {
    // running 段不可渲染（身份探针不可达 / commit 时刻不可知）⇒ fail-closed，其余段照常。
    incomplete.push('running');
  }

  const mainCommit = options.mainCommit ?? readGitRef('refs/heads/main');
  if (mainCommit !== undefined) report.main_commit = mainCommit;

  const boot = identity?.boot_commit;
  if (boot !== undefined && mainCommit !== undefined) {
    const files = (options.diffNames ?? readGitDiffNames)(boot, mainCommit);
    if (files !== undefined) {
      report.changes = { range: { from: boot, to: mainCommit }, ...classifyChanges(files) };
      // PM 裁定：有「猜的部分」（未归类>0）就不能声称结构性。
      if (report.changes.unclassified > 0) report.basis = 'observational';
    } else {
      incomplete.push('changes');
    }
  } else {
    // boot_commit 未报 / main 不可读 ⇒ changes 不可算（不得印 0）。
    incomplete.push('changes');
  }

  // env 面判据②（q-env-datadir-leak）：只输出名字/来源/是否生产，**值永不出现**。
  {
    const names = Object.keys(options.env)
      .filter((key) => key.startsWith('VESSEL_'))
      .sort();
    const credentials = names.filter((key) => /TOKEN|SECRET|KEY|PASSWORD/i.test(key));
    const source: EnvHygiene['source'] =
      options.dataDirExplicit === true
        ? 'flag'
        : options.env.VESSEL_DATA_DIR !== undefined
          ? 'env'
          : options.config.dataDir !== undefined && options.config.dataDir.trim() !== ''
            ? 'config'
            : 'default';
    // 生产锚（PM/architect）：**只能显式传**——pid record 与 health.get node 都不带 dataDir。
    // 锚不可信（缺失/路径不存在/不像 data 根）⇒ unknown＋reason，**绝不 false**（陈旧锚会
    // 造出「假隔离」结论，比没有结论更危险）。
    const anchor = options.productionDataDir;
    const anchorSource: EnvHygiene['production_anchor_source'] =
      anchor === undefined ? 'none' : (options.productionAnchorSource ?? 'flag');
    let anchorTrusted = false;
    let anchorReason: string | null = null;
    if (anchor === undefined) {
      anchorReason = 'anchor_missing';
    } else {
      try {
        const looksLikeDataRoot =
          options.anchorTrusted !== undefined ? options.anchorTrusted(anchor) : isDataRoot(anchor);
        if (looksLikeDataRoot) {
          anchorTrusted = true;
        } else {
          anchorReason = pathExists(anchor) ? 'anchor_not_data_root' : 'anchor_path_not_found';
        }
      } catch {
        anchorReason = 'anchor_not_data_root';
      }
    }
    // 输出保留真实路径；比较时才做大小写/分隔符归一（Windows 路径大小写不敏感）。
    const effective = options.dataDir;
    const isProduction: EnvHygiene['is_production_data_dir'] =
      !anchorTrusted || anchor === undefined
        ? 'unknown'
        : resolveEffectivePath(effective) === resolveEffectivePath(anchor);
    const isolation: EnvHygiene['isolation'] =
      credentials.length > 0 || source === 'env' ? 'inherited' : 'isolated';
    report.env_hygiene = {
      effective_data_dir: effective,
      source,
      is_production_data_dir: isProduction,
      production_anchor_source: anchorSource,
      production_anchor_path: anchor ?? null,
      production_anchor_reason: anchorReason,
      vessel_vars_seen: names,
      credentials_visible: credentials,
      isolation,
    };
  }

  // 第四源（PM 追加）：dist 产物读取面——path + dist_digest|unavailable + read_at。
  const buildReadAt = now;
  const buildContent =
    options.readBuildContent !== undefined ? options.readBuildContent() : readBuildContent();
  report.sources.build = {
    path: buildManifestPath(),
    dist_digest:
      buildContent !== null && buildContent.dist_digest !== undefined
        ? buildContent.dist_digest
        : 'unavailable',
    read_at: buildReadAt,
  };

  let auditStat: { mtimeMs: number; size: number; hash: string } | undefined;
  try {
    const raw =
      options.readAudit !== undefined ? options.readAudit() : readAuditFile(options.dataDir);
    if (raw === undefined) {
      report.last_upgrade = { state: 'none' };
      auditStat = { mtimeMs: 0, size: 0, hash: 'absent' };
    } else {
      const parsed = JSON.parse(raw.raw) as LastUpgradeRecord;
      // 唯一接口必须带版本（PM 裁定）：缺 schema_version ⇒ 不当作可读审计（fail-closed）。
      if (parsed.schema_version === undefined || parsed.schema_version === null) {
        throw new Error('audit missing schema_version');
      }
      report.last_upgrade = { state: 'present', ...parsed };
      auditStat = {
        mtimeMs: raw.mtimeMs,
        size: raw.size,
        hash: createHash('sha256').update(raw.raw).digest('hex'),
      };
    }
  } catch {
    incomplete.push('last_upgrade'); // 审计在读但解析失败 ⇒ 不可算（不当作 none）
  }

  try {
    // seam 语义：**注入即权威**——`null` 是「无记录/无 web 产物」的有意义返回值，
    // 不得回落到真实读盘（否则测试非 hermetic：跑过构建、树里留着旧 dist 就会红）。
    const record =
      options.readNodeRecord !== undefined
        ? await options.readNodeRecord()
        : await readGatewayPidRecord(options.dataDir);
    const reservation =
      options.readReservation !== undefined
        ? await options.readReservation()
        : await readSelfRestartHandoff(options.dataDir);
    const residue = buildResidue({
      record,
      ...(identity !== undefined ? { identity } : {}),
      reservation,
      isAlive: options.isAlive ?? isProcessAlive,
      buildContent,
    });
    report.residue = residue;
  } catch {
    // 探针不可达 ⇒ unknown（绝不 none）。
    report.residue = { state: 'unknown', items: [] };
  }

  // inputs_digest **只哈希内容面**（PM 判定：含 `as_of`/`mtimeMs`/`size` 会让它每次调用都变，
  // 变成「含时间戳的自证戳」⇒ 与 build-provenance 的 inputs_digest 同名不同义＝两套真相）。
  // 判据：同状态连续调用必须同值；状态变（如 main_commit 变）必须变。`as_of` 只放在报告里，
  // 不参与指纹；审计只取**内容 hash**，不取 mtime/size；`sources.build` 只取 path/disgest，
  // 不取 read_at。
  report.inputs_digest = digestOf({
    running: report.running ?? null,
    main_commit: report.main_commit ?? null,
    changes: report.changes ?? null,
    last_upgrade: report.last_upgrade ?? null,
    residue: report.residue ?? null,
    sources_build: {
      path: report.sources.build.path,
      dist_digest: report.sources.build.dist_digest,
    },
    audit: auditStat !== undefined ? { hash: auditStat.hash } : null,
  });

  if (incomplete.length > 0) report.incomplete = incomplete;
  return { report, incomplete };
}

function readAuditFile(
  dataDir: string,
): { raw: string; mtimeMs: number; size: number } | undefined {
  const path = join(dataDir, LAST_UPGRADE_AUDIT_RELATIVE);
  try {
    const stat = statSync(path);
    return { raw: readFileSync(path, 'utf8'), mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined; // 未落审计 ⇒ state=none（不是 failed，也不是不可算）
  }
}

function resolveEffectivePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 锚是否像一个 data 根：目录存在且含 `gateway.pid`／`node.json` 一类标识。 */
function isDataRoot(dir: string): boolean {
  if (!pathExists(dir)) return false;
  return (
    existsSync(join(dir, 'gateway.pid')) ||
    existsSync(join(dir, 'node.json')) ||
    existsSync(join(dir, 'node.pid'))
  );
}

function pathExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** `<repo>/apps/web/dist/build.json` 绝对路径（输出里必须带，供读者核对读的是哪份 dist）。 */
function buildManifestPath(): string {
  return join(
    fileURLToPath(new URL('../../../../', import.meta.url)),
    'apps',
    'web',
    'dist',
    'build.json',
  );
}

function readBuildContent(): {
  dist_digest?: string;
  inputs_digest?: string;
  inputs_mismatch?: boolean;
} | null {
  try {
    const path = join(
      fileURLToPath(new URL('../../../../', import.meta.url)),
      'apps',
      'web',
      'dist',
      'build.json',
    );
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    return {
      ...(typeof parsed.dist_digest === 'string' ? { dist_digest: parsed.dist_digest } : {}),
      ...(typeof parsed.inputs_digest === 'string' ? { inputs_digest: parsed.inputs_digest } : {}),
      ...(typeof parsed.inputs_mismatch === 'boolean'
        ? { inputs_mismatch: parsed.inputs_mismatch }
        : {}),
    };
  } catch {
    return null; // 无 web 产物 ⇒ 无可比对（非「不符」）
  }
}

/** `vessel fleet facts` 入口：单行 JSON；exit 0 ⇔ 四段全渲染。 */
export async function factsCommand(options: FactsCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  let config: VesselConfig;
  if (options.config !== undefined) {
    config = options.config;
  } else {
    try {
      const loaded = await loadConfig({ env });
      config = loaded.config;
      if (loaded.validation.errors.length > 0) {
        for (const error of loaded.validation.errors) printErr(error.message);
        return 2;
      }
    } catch (error) {
      printErr(`config_load_failed: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  const dataDir = options.dataDir ?? resolveDataDir(config, env);
  const { report, incomplete } = await collectFacts({ ...options, config, env, dataDir });
  if (options.json === true) {
    print(JSON.stringify(report));
  } else {
    for (const line of renderFacts(report)) print(line);
  }
  return incomplete.length > 0 ? 1 : 0;
}

/**
 * 人类可读渲染（PM 裁定：`unclassified` 必须同时出现在 `--json` **与**人类可读输出）。
 * 数值语义写死：未归类＝猜的部分；`residue.state=none`＝覆盖范围内未检出。
 */
export function renderFacts(report: FactsReport): string[] {
  const lines: string[] = [];
  if (report.running !== undefined) {
    lines.push(
      `运行版本 ${report.running.version} ｜ pid ${report.running.pid} ｜ started_at ${new Date(report.running.started_at).toISOString()}`,
    );
    lines.push(
      `运行代码 boot_commit=${report.running.boot_commit} ｜ checkout=${report.running.checkout_commit} ｜ predates_checkout=${report.running.predates_checkout}（true 只证旧，不证新）`,
    );
  } else {
    lines.push('运行身份：不可核（probe 不可达或 checkout 时刻不可知）——已列入 incomplete');
  }
  lines.push(`main_commit=${report.main_commit ?? 'unavailable'}（to 端）｜ basis=${report.basis}`);
  if (report.changes !== undefined) {
    lines.push(
      `待生效改动 ${report.changes.range.from}..${report.changes.range.to}：需重启=${report.changes.needs_restart} ｜ 需构建部署=${report.changes.needs_build_deploy} ｜ 无需动作=${report.changes.no_action} ｜ 未归类=${report.changes.unclassified}`,
    );
  } else {
    lines.push('待生效改动：不可算（boot_commit 未报或 main 不可读）——已列入 incomplete，未印 0');
  }
  if (report.last_upgrade !== undefined) {
    lines.push(
      report.last_upgrade.state === 'present'
        ? `上次升级=${String(report.last_upgrade.status ?? 'unknown')}${report.last_upgrade.failed_step ? `（failed_step=${String(report.last_upgrade.failed_step)}）` : ''}`
        : '上次升级=none（从未升级；不等于 failed）',
    );
  }
  if (report.residue !== undefined) {
    const stateText =
      report.residue.state === 'none'
        ? `未检出（覆盖范围内：${report.residue_probe_coverage.join(',')}；不是「不存在」断言）`
        : report.residue.state === 'unknown'
          ? '探针不可达（unknown·fail-closed）'
          : `检出 ${report.residue.items.length} 项：${report.residue.items.map((item) => item.type).join(',')}`;
    lines.push(`半生效残留=${stateText}`);
  }
  const hygiene = report.env_hygiene;
  lines.push(
    `env 卫生：dataDir=${hygiene.effective_data_dir}（来源 ${hygiene.source}）｜生产锚=${hygiene.production_anchor_path ?? 'none'}（来源 ${hygiene.production_anchor_source}${hygiene.production_anchor_reason ? `·不可信:${hygiene.production_anchor_reason}` : ''}）｜是否生产=${String(hygiene.is_production_data_dir)}｜隔离=${hygiene.isolation}｜可见 VESSEL_*=${hygiene.vessel_vars_seen.length} 个（凭证类 ${hygiene.credentials_visible.length} 个，仅名字）`,
  );
  lines.push(
    `dist 产物=${report.sources.build.path} ｜ dist_digest=${report.sources.build.dist_digest}（第四源：没对上看这里）`,
  );
  if (report.incomplete !== undefined && report.incomplete.length > 0) {
    lines.push(`incomplete=[${report.incomplete.join(',')}]（exit 1·其余段已照常渲染）`);
  }
  lines.push(`as_of=${report.as_of} ｜ inputs_digest=${report.inputs_digest}`);
  return lines;
}
