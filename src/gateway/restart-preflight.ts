/**
 * q-restart-preflight（R-20）：只读重启预检。
 *
 * 一条只读调用回答三件事：
 * 1. **能不能安全发起重启**（can/cannot）——pid 与真实进程一致性自检；
 * 2. **为什么不能**（结构化 reason_code＋人类可读 reason）——「pid 与进程不一致」
 *    绝不再被误报成「没有运行中的节点」（今日实况：`restart --self` 报
 *    `no running node … gateway.pid absent or dead`，但 node 实际活着 pid 103328）；
 * 3. **该用哪条命令**（recommended_command）——命令族地形不是一条路径：
 *    `gateway restart` 命中常驻主 server 时会打印豁免并**静默 return 0（假成功陷阱）**；
 *    `server restart`／`gateway restart` 分属不同族；`restart --self` 与
 *    `--keep-platform` 不可组合。
 *
 * 判据单源：pid 身份核一律派生 `gateway/pid`（`isProcessAlive`／
 * `isReusedPidForeign`／`readGatewayPidRecord`），**不造第二套 liveness**；
 * 重启预约读取复用 `gateway/self-restart`（TTL／编排者存活）。
 *
 * 只读纪律：本模块**零写**（不写 pid／handoff／审计），只读文件＋可选的
 * `health.get` 身份探针。调用方（CLI）负责渲染。
 *
 * 诚实边界（2026-12-09 实证，见 docs/dev/ops/restart-failure-leg-2026-12-09.md）：
 * - **受理 ≠ 生效**：`gateway.restart` accepted 只表示预约；node pid 变化才算重启发生
 *   （实证 pid 457680 保持到 15:03:42Z）。预检用「预约 requested_at vs node 记录
 *   started_at」暴露这段真空窗（restart_vacuum），不假设 accepted 已生效。
 * - **pid 变化 ≠ engine 已就绪**：node 重启后 tools-engine child ready 可滞后 ≈6min
 *   （15:03:42Z → 15:09:41Z）。预检对刚重启的节点给出 engine_ready_unverified 提示。
 * - **running commit 可读（ADR-110 决定3 / q-upgrade-loop）**：`health.get` node 带
 *   `boot_commit`（进程 boot 时冻结的代码 git HEAD，无 git 时字段缺失）⇒
 *   `deploy.running_commit` 由它填充；节点未报（旧节点 / 无 git）时仍为 `'unavailable'`，
 *   **不臆造确实一致的 commit**。另给「本地 checkout commit／运行 version／started_at
 *   是否早于 checkout commit」三项可核事实。
 * - **endpoint 无效必须 fail-loud**（owner 知会·R-25）：节点自报 `endpoint:0` 时
 *   预检不得据此静默放行（`endpoint_invalid` ⇒ can=false），记录面缺陷另由
 *   registry-identity 卡修。
 *
 * @module vessel/restart-preflight
 */

import type { GatewayPidRecord } from './pid';
import {
  SELF_RESTART_BOUNDARY_WAIT_MS,
  SELF_RESTART_WAIT_MS,
  type SelfRestartHandoff,
} from './self-restart';

/** 预检结论码（结构化；文案可本地化，码保持稳定，供脚本判件）。 */
export type RestartPreflightReasonCode =
  | 'ready'
  | 'pid_mismatch'
  | 'no_running_node'
  | 'endpoint_invalid';

/** 节点运行身份（health.get 可核部分）。 */
export interface NodeIdentity {
  pid: number;
  started_at: number;
  node_id?: string;
  endpoint?: string;
  status?: string;
  /**
   * 运行代码的 git HEAD（ADR-110 决定3：health.get node.boot_commit，进程 boot 时冻结）。
   * 旧节点 / 无 git checkout ⇒ 缺失（不臆造）。
   */
  boot_commit?: string;
}

/** 未消费重启预约（read-only 观测；消费方＝编排者）。 */
export interface RestartPreflightReservation {
  /** 存在未过期预约（是否「未消费」由编排者仍存活＋TTL 判定）。 */
  pending: boolean;
  /** 过期（编排者可能已崩溃；TTL 兜底，不永等）。 */
  stale: boolean;
  /** 编排者进程存活（pid 回填后才有值）。 */
  orchestrator_alive: boolean;
  /**
   * 现有 `--self` 合并判据是否必然生效（＝编排者 pid 已回填且存活）。
   * false 而 pending=true ⇒ 落在 spawn 回填前的短窗：重放**可能**spawn 第二编排者，
   * 预检如实标「先等落定、勿重放」，不假装幂等。
   */
  replay_coalesced: boolean;
  session_id: string;
  run_id: string;
  requested_at: number;
  age_ms: number;
  wait_timeout_ms: number;
  at?: 'boundary' | 'run-end';
}

/** 预检报告（CLI `--json` 直出；文本渲染见 renderRestartPreflight）。 */
export interface RestartPreflightReport {
  checked_at: string;
  data_dir: string;
  can: boolean;
  reason_code: RestartPreflightReasonCode;
  reason: string;
  pid: {
    recorded?: number;
    actual?: number;
    recorded_alive?: boolean;
    pid_reused_foreign?: boolean;
    /**
     * 命令行身份探针（isReusedPidForeign）与 health 自报身份冲突：
     * true ⇒ 探针说「非 gateway」，health 说「就是这个 pid」——以 health 为准，
     * 但记录冲突供 pid 身份核单源修（已知入口 `node start` 漏识别）。
     */
    command_line_identity_conflict?: boolean;
    /** 记录 pid 与真实进程一致（含记录缺失但 health 可核出实际 pid 的对照结果）。 */
    consistent: boolean;
  };
  running: {
    node_id?: string;
    version?: string;
    started_at?: string;
    uptime_ms?: number;
    endpoint?: string;
    /** 身份证据来源：记录+health / 仅 health / 仅记录 / 无。 */
    identity_source: 'record+health' | 'health' | 'record' | 'none';
  };
  deploy: {
    local_version: string;
    version_match?: boolean;
    checkout_commit?: string;
    /**
     * 运行中进程的代码 commit（＝health.get node.boot_commit，boot 冻结）。
     * 节点未报（旧节点 / 无 git）时保持哨兵值 `'unavailable'`——**不臆造**。
     */
    running_commit: string;
    /** 记录 started_at 早于 checkout commit 时刻 ⇒ 运行代码可证不是最新 checkout。 */
    predates_checkout?: boolean;
    note: string;
  };
  reservation: RestartPreflightReservation | null;
  restart_vacuum: {
    pending: boolean;
    since_ms?: number;
    note: string;
  };
  timeouts: {
    at: 'boundary' | 'run-end';
    wait_timeout_ms: number;
    /** 编排者 start 后复核 pid+started_at 的预算（与 restart-command 同值·判件注）。 */
    verification_budget_ms: number;
    note: string;
  };
  self_restart: {
    ok: boolean;
    reason: string;
  };
  recommended_command: string | null;
  notes: string[];
}

/** 注入 seam（CLI 绑真实实现；测试注入纯假件，零进程/零端口）。 */
export interface RestartPreflightInput {
  /** 读本舰队 node pid 记录（`<dataDir>/gateway.pid`）。 */
  readNodeRecord: () => Promise<GatewayPidRecord | null>;
  /** pid 存活（`isProcessAlive` 单源）。 */
  isAlive: (pid: number) => boolean;
  /** pid 复用身份核（`isReusedPidForeign` 单源：活但命令行可证非 gateway）。 */
  isPidReusedForeign: (pid: number) => Promise<boolean>;
  /**
   * `health.get` 身份探针。candidate 为记录地址；记录缺失时传 undefined，
   * 由绑定层回落配置监听（`nodeListenFromConfig`）。不可达 ⇒ undefined。
   */
  probeNodeIdentity: (
    candidate: { host: string; port: number } | undefined,
  ) => Promise<NodeIdentity | undefined>;
  /** 读 self-restart 交接文件（未消费预约）。 */
  readReservation: () => Promise<SelfRestartHandoff | null>;
  /** 平台实例数（`--self` 需要平台拓扑）。 */
  countPlatforms: () => Promise<number>;
  local_version: string;
  /** 本地 checkout 的 short commit（`readGitCommit`；无 git 时 undefined）。 */
  checkout_commit?: string;
  /** checkout commit 的提交时刻（epoch ms；无 git 时 undefined）。 */
  checkout_commit_at?: number;
  /** 触发者会话（bash 工具注入的 VESSEL_SESSION_ID）。 */
  session_id?: string;
  /** 断点轴（缺省 boundary）。 */
  at?: 'boundary' | 'run-end';
  /** 调用方显式预算（毫秒；数字直收）。 */
  wait_timeout_ms?: number;
  /**
   * 调用方意图（命令族地形）：`keep-platform` ⇒ 指引 `restart --keep-platform`；
   * 缺省（self/fleet）按 run 内 `--self`、其余整舰队。
   */
  intent?: 'keep-platform';
  now?: () => number;
}

const VERIFICATION_BUDGET_MS = 60_000;

/** `endpoint` 自报是否可信：必须是 `<scheme>://<host>:<port>` 且 port>0（R-25 记录面）。 */
export function isPlausibleEndpoint(endpoint: string | undefined): boolean {
  if (endpoint === undefined || endpoint.trim() === '') return false;
  try {
    const url = new URL(endpoint.trim());
    if (url.hostname === '') return false;
    const port = Number.parseInt(url.port, 10);
    return Number.isInteger(port) && port > 0;
  } catch {
    return false;
  }
}

function effectiveWaitTimeoutMs(at: 'boundary' | 'run-end', explicit?: number): number {
  if (explicit !== undefined) return explicit;
  return at === 'run-end' ? SELF_RESTART_WAIT_MS : SELF_RESTART_BOUNDARY_WAIT_MS;
}

/** 只读评估：纯判据（调用方注入全部 IO seam）。 */
export async function evaluateRestartPreflight(
  input: RestartPreflightInput,
): Promise<RestartPreflightReport> {
  const now = input.now?.() ?? Date.now();
  const record = await input.readNodeRecord();
  const candidate = record !== null ? { host: record.host, port: record.port } : undefined;
  const identity = await input.probeNodeIdentity(candidate);

  const recordedAlive = record !== null ? input.isAlive(record.pid) : undefined;
  const pidReusedForeign =
    record !== null && recordedAlive === true
      ? await input.isPidReusedForeign(record.pid)
      : undefined;

  let can = true;
  let reasonCode: RestartPreflightReasonCode = 'ready';
  let reason = 'pid 一致：gateway.pid 记录与运行节点一致，可安全发起重启';
  let consistent = true;
  // health.get 自报 pid 与记录同 pid ⇒ RPC 身份是权威证据（优先于命令行启发式）。
  const healthMatchesRecord =
    identity !== undefined && record !== null && identity.pid === record.pid;
  // 命令行身份探针与 health 身份冲突（已知：isGatewayCommandLine 对 `node start`
  // 入口漏识别 ⇒ 活节点被误判 pid 复用）。如实记录冲突，不据此判不一致。
  const commandLineIdentityConflict = pidReusedForeign === true && healthMatchesRecord;

  if (
    record !== null &&
    recordedAlive === true &&
    pidReusedForeign === true &&
    !healthMatchesRecord
  ) {
    can = false;
    reasonCode = 'pid_mismatch';
    consistent = false;
    reason =
      `pid 与进程不一致：gateway.pid 记录 pid=${record.pid} 指向非 vessel 进程（pid 复用）` +
      '——不是「没有运行中节点」（进程活着但不是 gateway）';
  } else if (identity !== undefined && record !== null && identity.pid !== record.pid) {
    can = false;
    reasonCode = 'pid_mismatch';
    consistent = false;
    reason = `pid 与进程不一致：gateway.pid 记录 pid=${record.pid}，实际运行节点 pid=${identity.pid}`;
  } else if (identity !== undefined && record === null) {
    can = false;
    reasonCode = 'pid_mismatch';
    consistent = false;
    reason = `pid 与进程不一致：gateway.pid 记录缺失，但节点实际在运行（pid=${identity.pid}）——这正是今天 restart --self 报「no running node」的假象来源`;
  } else if (record !== null && recordedAlive === false && identity === undefined) {
    can = false;
    reasonCode = 'no_running_node';
    consistent = false;
    reason = `没有运行中节点：gateway.pid 记录 pid=${record.pid} 已死，且健康探测无响应`;
  } else if (record === null && identity === undefined) {
    can = false;
    reasonCode = 'no_running_node';
    consistent = false;
    reason = '没有运行中节点：gateway.pid 记录缺失，且健康探测无响应';
  }

  // endpoint 自报不可信 ⇒ fail-loud（owner 知会：endpoint:0 在报，禁止静默）。
  if (can && identity !== undefined && !isPlausibleEndpoint(identity.endpoint)) {
    can = false;
    reasonCode = 'endpoint_invalid';
    reason =
      `运行节点自报 endpoint=${JSON.stringify(identity.endpoint ?? '')}（无效监听地址）` +
      '——身份不可信，预检不据此放行（R-25 记录面缺陷，registry-identity 卡修）';
  }

  // 健康探测不可达但 pid＋命令行身份核通过：如实降级（不假装已核 commit/版本）。
  const identitySource: RestartPreflightReport['running']['identity_source'] =
    record !== null && identity !== undefined
      ? 'record+health'
      : identity !== undefined
        ? 'health'
        : record !== null && recordedAlive === true && pidReusedForeign !== true
          ? 'record'
          : 'none';

  const startedAtIso = record?.started_at;
  const startedAtMs = startedAtIso !== undefined ? Date.parse(startedAtIso) : undefined;
  const uptimeMs =
    startedAtMs !== undefined && Number.isFinite(startedAtMs)
      ? Math.max(0, now - startedAtMs)
      : undefined;

  const versionMatch =
    record !== null && input.local_version !== ''
      ? record.version === input.local_version
      : undefined;
  const predatesCheckout =
    startedAtMs !== undefined &&
    Number.isFinite(startedAtMs) &&
    input.checkout_commit_at !== undefined
      ? startedAtMs < input.checkout_commit_at
      : undefined;

  // ── 未消费预约（幂等检测面）──────────────────────────────────────────
  const handoff = await input.readReservation();
  let reservation: RestartPreflightReservation | null = null;
  if (handoff !== null) {
    const ageMs = Math.max(0, now - handoff.requested_at);
    const stale = ageMs > Math.max(0, handoff.ttl_ms);
    const orchestratorAlive =
      handoff.orchestrator_pid !== undefined && input.isAlive(handoff.orchestrator_pid);
    reservation = {
      pending: !stale,
      stale,
      orchestrator_alive: orchestratorAlive,
      replay_coalesced: !stale && orchestratorAlive,
      session_id: handoff.session_id,
      run_id: handoff.run_id,
      requested_at: handoff.requested_at,
      age_ms: ageMs,
      wait_timeout_ms: handoff.wait_timeout_ms,
      ...(handoff.at !== undefined ? { at: handoff.at } : {}),
    };
  }

  // ── 「受理 ≠ 生效」真空窗：预约早于 node 记录 started_at ⇒ 还没换 pid ──
  const vacuumPending =
    handoff !== null &&
    (startedAtMs === undefined ||
      !Number.isFinite(startedAtMs) ||
      startedAtMs < handoff.requested_at);
  const vacuum: RestartPreflightReport['restart_vacuum'] =
    handoff !== null
      ? {
          pending: vacuumPending,
          ...(vacuumPending ? { since_ms: Math.max(0, now - handoff.requested_at) } : {}),
          note: vacuumPending
            ? '受理 ≠ 生效：预约已受理但 node 记录 started_at 仍早于预约时刻——重启尚未真正发生（pid 未换）；accepted 回执不得当 applied'
            : 'node 记录 started_at 晚于预约时刻：pid 已换，重启已发生（engine 就绪仍需另证）',
        }
      : {
          pending: false,
          note: '无未消费预约：没有「已受理未生效」的真空窗',
        };

  const at = input.at ?? 'boundary';
  const waitTimeoutMs = effectiveWaitTimeoutMs(at, input.wait_timeout_ms);

  let platformCount = 0;
  try {
    platformCount = await input.countPlatforms();
  } catch {
    platformCount = 0; // benign: 预检不因平台探针失败而崩；self_restart 判据如实为 false。
  }
  // --self 的预约要过 node RPC 写 marker ⇒ 健康探测不可达时预约必然失败（不推荐 --self）。
  const healthReachable = identity !== undefined;
  const selfRestartOk = can && platformCount > 0 && healthReachable;
  const selfRestartReason = !can
    ? '预检不通过（见 reason）：先按 recommended_command 处理'
    : !healthReachable
      ? '健康探测不可达：restart --self 的 node RPC 预约大概率失败，改用 top-all vessel restart'
      : platformCount === 0
        ? '无平台实例：restart --self 需要平台拓扑（standalone node 不可用）'
        : '可预约 restart --self（编排者等本 run 到断点后停/起舰队）';

  // ── 一句话指到正确命令（含未消费预约）───────────────────────────────
  let recommended: string | null;
  if (reservation?.pending === true) {
    recommended = reservation.replay_coalesced
      ? `已有未消费重启预约（orchestrator pid 存活，session=${reservation.session_id} run=${reservation.run_id}）——重放 vessel restart --self 会被合并，不会二次 drain，无需重发`
      : `已有未消费重启预约，但编排者 pid 尚未回填/已不可核（session=${reservation.session_id}）——先等其落定再判断，勿重放（现有合并判据不保证生效）`;
  } else if (!can && reasonCode === 'pid_mismatch') {
    recommended =
      '改用 vessel restart（top-all 冷重启，不依赖 gateway.pid 记录）或 vessel server restart（只换平台）；restart --self 会因记录不一致被拒';
  } else if (!can) {
    recommended =
      '先用 vessel status 核对并拉起节点/平台（vessel server restart 或 vessel restart）；restart --self 当前不可用';
  } else if (input.intent === 'keep-platform') {
    recommended =
      'vessel restart --keep-platform（重启 node+hub、保平台运行；validate 禁 --self 与 name）';
  } else if (healthReachable && input.session_id !== undefined && input.session_id !== '') {
    recommended =
      'vessel restart --self（在 run 内预约；本 run 到 boundary 后执行，勿与 --keep-platform 组合）';
  } else if (!healthReachable) {
    recommended =
      'vessel restart（top-all 冷重启；健康探测不可达时 restart --self 的 node RPC 预约会失败）或 vessel server restart（只换平台）';
  } else {
    recommended =
      'vessel restart --self（run 内预约）或 vessel restart（整舰队冷重启）；只换平台代码用 vessel server restart';
  }

  const notes: string[] = [
    '命令族地形：gateway restart 命中常驻主 server 时会打印「仅豁免舰队族」并静默 return 0（假成功陷阱），常驻 server 重启要用 server restart；restart --self 与 --keep-platform 不可组合（CLI validate 拒）。',
    '受理 ≠ 生效：accepted 回执只表示预约；node 记录 pid/started_at 变化才算重启发生，engine child ready 另可滞后 ≈6min（2026-12-09 实证 15:03:42Z→15:09:41Z）。',
    `wait_timeout_ms=${waitTimeoutMs}（at=${at}）等的只是触发者 run 到断点，不是 node 就绪；start 后编排者另用 pid+started_at 复核（预算 ${VERIFICATION_BUDGET_MS}ms）。`,
  ];
  if (predatesCheckout === true) {
    notes.push(
      '运行代码可证早于本地 checkout commit（started_at < commit 时刻）⇒ 合入的码尚未被当前进程拾取（合入≠生效）。',
    );
  }
  if (uptimeMs !== undefined && uptimeMs < 10 * 60_000) {
    notes.push(
      '节点刚启动（uptime < 10min）：tools-engine child ready 可能仍在滞后窗内（2026-12-09 实证 ≈6min），pid 变化 ≠ engine 已就绪。',
    );
  }
  if (versionMatch === false) {
    notes.push(
      `运行版本 ${record?.version ?? '?'} 与本地 ${input.local_version} 不同 ⇒ 代码代际不一致（重启会拾本地码）。`,
    );
  }
  if (commandLineIdentityConflict) {
    notes.push(
      '命令行身份探针与 health 自报冲突：探针判「非 gateway」但 health 自报同 pid——以 health 为准（can 不受影响）；根因是 isGatewayCommandLine 对 `node start` 入口漏识别，已随本批收紧，冲突仍现则报 pid 身份核单源（registry-identity）。',
    );
  }
  if (reasonCode === 'endpoint_invalid') {
    notes.push(
      'endpoint 自报无效＝记录面缺陷（R-25）：预检按 fail-loud 处理，registry-identity 卡修记录面；修好前不要据 endpoint 判断谁在跑。',
    );
  }
  if (identity === undefined && record !== null && recordedAlive === true) {
    notes.push(
      'health 身份探针不可达：本次只核了 pid 存活＋命令行身份（未能读 health pid/endpoint）；恢复网络后可复跑本预检。',
    );
  }

  return {
    checked_at: new Date(now).toISOString(),
    data_dir: '',
    can,
    reason_code: reasonCode,
    reason,
    pid: {
      ...(record !== null ? { recorded: record.pid } : {}),
      ...(identity !== undefined ? { actual: identity.pid } : {}),
      ...(recordedAlive !== undefined ? { recorded_alive: recordedAlive } : {}),
      ...(pidReusedForeign !== undefined ? { pid_reused_foreign: pidReusedForeign } : {}),
      ...(commandLineIdentityConflict ? { command_line_identity_conflict: true } : {}),
      consistent,
    },
    running: {
      ...(identity?.node_id !== undefined ? { node_id: identity.node_id } : {}),
      ...(record?.version !== undefined ? { version: record.version } : {}),
      ...(startedAtIso !== undefined ? { started_at: startedAtIso } : {}),
      ...(uptimeMs !== undefined ? { uptime_ms: uptimeMs } : {}),
      ...(identity?.endpoint !== undefined ? { endpoint: identity.endpoint } : {}),
      identity_source: identitySource,
    },
    deploy: {
      local_version: input.local_version,
      ...(versionMatch !== undefined ? { version_match: versionMatch } : {}),
      ...(input.checkout_commit !== undefined ? { checkout_commit: input.checkout_commit } : {}),
      running_commit: identity?.boot_commit ?? 'unavailable',
      ...(predatesCheckout !== undefined ? { predates_checkout: predatesCheckout } : {}),
      note:
        identity?.boot_commit === undefined
          ? '节点未自报 boot_commit（旧节点或无 git checkout）⇒ running commit 不可读；只能核 version／started_at（commit 面归 R-19 q-deploy-state-visibility）。'
          : input.checkout_commit === undefined
            ? 'running commit＝health.get node.boot_commit（boot 冻结）；本地无 checkout commit 可对照。'
            : input.checkout_commit === identity.boot_commit
              ? 'running commit＝health.get node.boot_commit；与 checkout_commit 相同（运行代码即当前 checkout）。'
              : 'running commit＝health.get node.boot_commit；与 checkout_commit 不同 ⇒ 运行代码不是当前 checkout，重启才会拾新码。',
    },
    reservation,
    restart_vacuum: vacuum,
    timeouts: {
      at,
      wait_timeout_ms: waitTimeoutMs,
      verification_budget_ms: VERIFICATION_BUDGET_MS,
      note: 'wait_timeout_ms 管「等触发者 run 到断点」；node 就绪与 engine ready 是另两个时刻（判件勿混）。',
    },
    self_restart: { ok: selfRestartOk, reason: selfRestartReason },
    recommended_command: recommended,
    notes,
  };
}

/** 人类可读渲染（`--json` 不经过这里）。dataDir 由调用方注入报告后再渲染。 */
export function renderRestartPreflight(report: RestartPreflightReport): string[] {
  const head = report.can
    ? `restart preflight: CAN（${report.reason_code}）`
    : `restart preflight: CANNOT（${report.reason_code}）`;
  const lines: string[] = [];
  if (report.data_dir !== '') lines.push(`dataDir: ${report.data_dir}`);
  lines.push(head, `reason: ${report.reason}`);
  const pidBits = [
    report.pid.recorded !== undefined ? `recorded=${report.pid.recorded}` : 'recorded=—',
    report.pid.actual !== undefined ? `actual=${report.pid.actual}` : 'actual=—',
    `consistent=${report.pid.consistent}`,
  ];
  lines.push(`pid: ${pidBits.join(' ')}`);
  if (report.running.version !== undefined || report.running.started_at !== undefined) {
    const running = [
      report.running.version !== undefined ? `version=${report.running.version}` : undefined,
      report.running.started_at !== undefined
        ? `started_at=${report.running.started_at}`
        : undefined,
      report.running.endpoint !== undefined ? `endpoint=${report.running.endpoint}` : undefined,
      `identity=${report.running.identity_source}`,
    ].filter((part): part is string => part !== undefined);
    lines.push(`running: ${running.join(' ')}`);
  }
  const reservation = report.reservation;
  lines.push(
    reservation === null
      ? 'reservation: none'
      : `reservation: pending=${reservation.pending} stale=${reservation.stale} orchestrator_alive=${reservation.orchestrator_alive} session=${reservation.session_id} age=${Math.round(reservation.age_ms / 1000)}s`,
  );
  lines.push(
    `restart_vacuum: pending=${report.restart_vacuum.pending}` +
      (report.restart_vacuum.since_ms !== undefined
        ? ` since=${Math.round(report.restart_vacuum.since_ms / 1000)}s`
        : ''),
  );
  lines.push(`self_restart: ok=${report.self_restart.ok}（${report.self_restart.reason}）`);
  lines.push(`recommended: ${report.recommended_command ?? '—'}`);
  for (const note of report.notes) lines.push(`note: ${note}`);
  return lines;
}
