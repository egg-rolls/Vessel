/**
 * 生命周期重启完成判据（q-lifecycle-restart brief §2 / 闸2 裁点②）。
 *
 * 主判据＝目标进程 **pid＋started_at 变更**（复用 collectGatewayState 的 pid 记录
 * 与 hub.lock）；health 仅附加证据。**禁 health-only**：health 绿但 pid/started_at
 * 未变 ⇒ unknown（不得 complete）。不可判定 ⇒ unknown/skipped（additive 回报）。
 *
 * 本叶是判据单源：自重启编排者（restartOrchestrateCommand）与顶层 vessel restart
 * 同消费；skipped/partial 结构化 JSON 亦在此格式化（脚本可判）。
 *
 * @module vessel/restart-criteria
 */

import path from 'node:path';
import { readSpawnedChildren } from '../../../gateway/node-supervisor';
import { collectGatewayState, isProcessAlive, readGatewayPidRecord } from '../../../gateway/pid';
import { readHubLockFile } from '../../../hub/runtime';

/** 一个组件的 pid＋started_at 观测（停前基线 / 启后复核同形）。 */
export interface LifecycleComponentState {
  kind: 'platform' | 'node' | 'hub';
  /** platform 实例名 / node 名 / hub 恒 'hub'。 */
  name: string;
  pid?: number;
  /** 统一字符串（node/platform ISO；hub epoch 毫秒字符串化）。 */
  started_at?: string;
  /** node/hub 是否在本舰队 spawn manifest（所有权）；platform 恒 true。 */
  owned: boolean;
}

/** 单组件判定结果（additive JSON 回报的元素）。 */
export interface LifecycleComponentVerdict {
  kind: LifecycleComponentState['kind'];
  name: string;
  verdict: 'verified' | 'unknown' | 'skipped';
  reason?: string;
  pid_before?: number;
  pid_after?: number;
  started_at_before?: string;
  started_at_after?: string;
  /** 附加证据（非判据）：up/down/unchecked。 */
  health?: 'up' | 'down' | 'unchecked';
}

export interface CaptureLifecycleOptions {
  dataDir: string;
  /** 目标 platform 实例（缺省全量）。 */
  instances?: readonly string[];
  /** hub 数据根（缺省 dataDir/hub，与 collectGatewayState 同口径）。 */
  hubDataDir?: string;
  /** 额外 node 记录（自重启触发者 node；manifest 之外的显式目标）。 */
  extraNodes?: readonly { name: string; dataDir: string }[];
}

/**
 * 目标集全覆盖观测（brief §2：platform＋node＋hub，不止 kind:'platform'）。
 * platform＝platform.pid 族；node＝manifest 子进程＋显式 extraNodes 的 gateway.pid；
 * hub＝manifest hub 条目优先，否则 hub.lock（不在 manifest ⇒ owned:false＝外部）。
 */
export async function captureLifecycleState(
  options: CaptureLifecycleOptions,
): Promise<LifecycleComponentState[]> {
  const { dataDir } = options;
  const out: LifecycleComponentState[] = [];
  const snapshot = await collectGatewayState(dataDir, { kind: 'platform' });
  for (const entry of snapshot.entries) {
    if (options.instances !== undefined && !options.instances.includes(entry.instance)) continue;
    out.push({
      kind: 'platform',
      name: entry.instance,
      owned: true,
      ...(entry.record?.pid !== undefined ? { pid: entry.record.pid } : {}),
      ...(entry.record?.started_at !== undefined ? { started_at: entry.record.started_at } : {}),
    });
  }
  const instances = options.instances ?? snapshot.entries.map((entry) => entry.instance);
  const manifestNodes = new Set<string>();
  let hubOwned = false;
  for (const instance of instances) {
    const children = await readSpawnedChildren(
      dataDir,
      instance === 'default' ? undefined : instance,
    );
    for (const child of children) {
      if (child.kind === 'hub') {
        hubOwned = true;
        continue;
      }
      manifestNodes.add(child.node_id);
      out.push({
        kind: 'node',
        name: child.name,
        owned: true,
        pid: child.pid,
        ...(child.started_at !== '' ? { started_at: child.started_at } : {}),
      });
    }
  }
  for (const extra of options.extraNodes ?? []) {
    const record = await readGatewayPidRecord(extra.dataDir);
    if (record === null) continue;
    // 隐式拓扑触发者 node 已在 manifest（同 pid）⇒ 去重，不重复回报。
    if (out.some((item) => item.kind === 'node' && item.pid === record.pid)) continue;
    out.push({
      kind: 'node',
      name: extra.name,
      owned: true,
      pid: record.pid,
      started_at: record.started_at,
    });
  }
  const hubDir = options.hubDataDir ?? path.join(dataDir, 'hub');
  const hubLock = await readHubLockFile(hubDir);
  if (hubLock !== null) {
    out.push({
      kind: 'hub',
      name: 'hub',
      owned: hubOwned,
      pid: hubLock.pid,
      started_at: String(hubLock.started_at),
    });
  }
  return out;
}

/** 观测集里找同组件（kind＋name 唯一）。 */
export function findLifecycleComponent(
  states: readonly LifecycleComponentState[],
  kind: LifecycleComponentState['kind'],
  name: string,
): LifecycleComponentState | undefined {
  return states.find((item) => item.kind === kind && item.name === name);
}

/** 显式 skipped 判定（非目标组件 / 保留组件 / 未运行；additive 回报，exit 0 口径）。 */
export function skippedLifecycleVerdict(
  kind: LifecycleComponentState['kind'],
  name: string,
  reason: string,
): LifecycleComponentVerdict {
  return { kind, name, verdict: 'skipped', reason };
}

/**
 * 单组件完成判定（主判据＝pid＋started_at 变更；health 仅附加）：
 * - 外部组件（owned:false，不在本舰队 stop 所有权面）⇒ skipped:external；
 * - 前后皆无 ⇒ skipped:not-running；前无后有 ⇒ verified（新起）；
 * - 前有后无 ⇒ unknown（停了没起）；
 * - pid 或 started_at 变更 ⇒ verified；**两者皆未变 ⇒ unknown（health 绿也不得 complete）**；
 * - 证据缺失不可判定 ⇒ unknown。
 */
export function judgeLifecycleComponent(
  before: LifecycleComponentState | undefined,
  after: LifecycleComponentState | undefined,
  health: 'up' | 'down' | 'unchecked' = 'unchecked',
): LifecycleComponentVerdict {
  const base = {
    kind: (before ?? after)?.kind ?? 'platform',
    name: (before ?? after)?.name ?? 'unknown',
    ...(before?.pid !== undefined ? { pid_before: before.pid } : {}),
    ...(after?.pid !== undefined ? { pid_after: after.pid } : {}),
    ...(before?.started_at !== undefined ? { started_at_before: before.started_at } : {}),
    ...(after?.started_at !== undefined ? { started_at_after: after.started_at } : {}),
    health,
  };
  if (before !== undefined && before.owned === false) {
    return { ...base, verdict: 'skipped', reason: 'external (not owned by this fleet stop seam)' };
  }
  if (before === undefined && after === undefined) {
    return { ...base, verdict: 'skipped', reason: 'not-running' };
  }
  if (before === undefined) {
    return { ...base, verdict: 'verified', reason: 'started (was not running)' };
  }
  if (after === undefined) {
    return {
      ...base,
      verdict: 'unknown',
      reason: 'stopped but not started (no record after start)',
    };
  }
  const pidChanged =
    before.pid !== undefined && after.pid !== undefined && before.pid !== after.pid;
  const startedChanged =
    before.started_at !== undefined &&
    before.started_at !== '' &&
    after.started_at !== undefined &&
    after.started_at !== '' &&
    before.started_at !== after.started_at;
  if (pidChanged || startedChanged) {
    return { ...base, verdict: 'verified' };
  }
  if (before.pid !== undefined && before.pid === after.pid) {
    return {
      ...base,
      verdict: 'unknown',
      reason:
        health === 'up'
          ? 'pid+started_at unchanged (health green is not completion evidence)'
          : 'pid+started_at unchanged',
    };
  }
  return { ...base, verdict: 'unknown', reason: 'indeterminate (pid/started_at evidence missing)' };
}

/** 停段复核：基线进程是否已死（归属复核由停止接缝自身负责；此处只观测 pid 存活）。 */
export function checkStoppedComponents(
  before: readonly LifecycleComponentState[],
): { kind: LifecycleComponentState['kind']; name: string; stopped: boolean; pid?: number }[] {
  return before.map((component) => ({
    kind: component.kind,
    name: component.name,
    stopped: component.pid === undefined ? true : !isProcessAlive(component.pid),
    ...(component.pid !== undefined ? { pid: component.pid } : {}),
  }));
}

/**
 * P0-stop-restart-failloud：停段收尾的**残留集**（基线组件 pid 仍存活）。
 *
 * 为什么需要独立叶：`stop` 报成功 ≠ 进程真的退出 —— drain blocked＋force=false 时
 * 停止方**不强杀**（用户裁定 #5），而平台/CLI 曾把「子进程没停成」吞成 exit 0。
 * restart 各入口在 start 前用本叶硬闸：非空 ⇒ fail-loud 且**不 start**
 * （旧口径会盲启新 node，撞端口 ⇒ 平台新 / node 旧 版本永久错配）。
 * 判据单源仍是 pid 存活（checkStoppedComponents → isProcessAlive）。
 */
export function stuckStoppedComponents(
  before: readonly LifecycleComponentState[],
): { kind: LifecycleComponentState['kind']; name: string; pid: number }[] {
  const out: { kind: LifecycleComponentState['kind']; name: string; pid: number }[] = [];
  for (const item of checkStoppedComponents(before)) {
    if (item.stopped) continue;
    if (item.pid === undefined) continue;
    out.push({ kind: item.kind, name: item.name, pid: item.pid });
  }
  return out;
}

/**
 * q-hub-stop-confirm-timeout-partial：**hub 单独一类**停止未确认的判据（判件单源）。
 *
 * 为什么需要：hub 的停止确认预算（node-supervisor `SUPERVISOR_STOP_TIMEOUT_MS`＝5s）到点
 * 未确认，会被停止接缝如实报成 `failedChildren kind:'hub'`（`not confirmed stopped within
 * 5000ms`），而 restart 曾把它等价成「整个 stop 失败」⇒ 否决 platform/node 的 start
 * （ops 11:07Z 失败腿·同日两条腿同点复现）。
 *
 * 解耦前提（no-double-run 不变）：hub 仍活 ⇒ start 段 `beginHub` 见活 `hub.lock` 走
 * **adopt**（不 spawn 第二个 hub），故「hub 未确认停止」不等于「不能 start」。含
 * platform/node 残留 ⇒ 仍必须 fail-loud（旧 node 占端口 ⇒ 平台新/node 旧永久版本错配，
 * P0-stop-restart-failloud 的红线）。
 *
 * 窄窗不放宽：hub **真死**且端口被占（可能另一舰队 hub）⇒ `hub_port_in_use` 闸照旧拒绝
 * 整平台 start（P1 语义），本判据只覆盖「hub 仍活·确认超时」。
 */
export function deferredHubOnlyStuck(
  stuck: readonly { kind: LifecycleComponentState['kind']; name: string; pid?: number }[],
): boolean {
  return stuck.length > 0 && stuck.every((item) => item.kind === 'hub');
}

/** deferred hub 的 skipped 原因（受控文案；lifecycle.result 脚本可判）。 */
export const HUB_DEFERRED_REASON =
  'deferred (hub stop unconfirmed in the stop budget; live hub kept — adopted, not restarted)';

/**
 * q-hub-stop-confirm-timeout-partial：把**延后 adopt** 的 hub 判据降级成 skipped(deferred)。
 *
 * 只改一种情形：hub 的启后判定是 `unknown`（pid＋started_at 未变＝没重启）**且**同一个
 * hub 进程此刻仍活。这正是「停段确认超时 ⇒ hub 交给 adopt」的形态 —— 对 hub 而言本次动作
 * 是**有意不重启**（与 `--keep-platform` 的 `platform skipped:keep-platform` 同词汇），
 * 不是「重启未验证」；若继续报 unknown，调用方会拿到 exit 1 的**假失败**（可能诱发第二轮
 * 重启）。hub 真死／真重启（verified）／无基线 ⇒ 一律原样返回，不掩盖失败。
 */
export function deferredHubVerdicts(
  verdicts: readonly LifecycleComponentVerdict[],
  hubBefore: LifecycleComponentState | undefined,
): LifecycleComponentVerdict[] {
  if (hubBefore === undefined || hubBefore.kind !== 'hub' || hubBefore.pid === undefined) {
    return [...verdicts];
  }
  if (!isProcessAlive(hubBefore.pid)) return [...verdicts];
  return verdicts.map((verdict) =>
    verdict.kind === 'hub' && verdict.verdict === 'unknown'
      ? skippedLifecycleVerdict('hub', verdict.name, HUB_DEFERRED_REASON)
      : verdict,
  );
}

/** 结构化结果（additive JSON 单行；脚本可判）。 */
export interface LifecycleResultReport {
  command: string;
  status: 'complete' | 'partial' | 'unknown' | 'skipped';
  components: LifecycleComponentVerdict[];
  skipped: { kind: string; name: string; reason: string }[];
  failed_step?: string;
}

/** 汇总状态：显式失败步 ⇒ partial；有 unknown ⇒ unknown；有 verified ⇒ complete；全 skipped ⇒ skipped。 */
export function overallLifecycleStatus(
  verdicts: readonly LifecycleComponentVerdict[],
  failedStep?: string,
): LifecycleResultReport['status'] {
  if (failedStep !== undefined) return 'partial';
  if (verdicts.some((item) => item.verdict === 'unknown')) return 'unknown';
  if (verdicts.some((item) => item.verdict === 'verified')) return 'complete';
  return 'skipped';
}

/** 单行 JSON（additive；人类输出另行渲染，本行供脚本判定）。 */
export function formatLifecycleResult(report: LifecycleResultReport): string {
  return JSON.stringify({ event: 'lifecycle.result', ...report });
}

/**
 * 启后复核环（编排者／顶层 restart 单源）：有界等基线组件可观测（新进程写 pid 记录），
 * 再逐组件判定。health 附加证据经 probeHealth 在等待结束后采集（非判据）。
 * 瞬态＝基线组件尚不可观测；其余判定即时成立（pid 未变 ⇒ unknown，不等）。
 */
export async function verifyLifecycleRestart(options: {
  before: readonly LifecycleComponentState[];
  capture: () => Promise<LifecycleComponentState[]>;
  probeHealth?: () => Promise<ReadonlyMap<string, 'up' | 'down'>>;
  sleep?: (ms: number) => Promise<void>;
  budgetMs?: number;
  pollMs?: number;
}): Promise<LifecycleComponentVerdict[]> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (options.budgetMs ?? 60_000);
  let after = await options.capture();
  for (;;) {
    const starting = options.before.some(
      (component) =>
        component.pid !== undefined &&
        findLifecycleComponent(after, component.kind, component.name) === undefined,
    );
    if (!starting || Date.now() >= deadline) break;
    await sleep(options.pollMs ?? 2_000);
    after = await options.capture();
  }
  const healthByKey = options.probeHealth !== undefined ? await options.probeHealth() : undefined;
  return options.before.map((component) =>
    judgeLifecycleComponent(
      component,
      findLifecycleComponent(after, component.kind, component.name),
      healthByKey?.get(`${component.kind}:${component.name}`) ?? 'unchecked',
    ),
  );
}

/** verdicts → additive 结果报告（skipped 单列；failedStep 显式 ⇒ partial）。 */
export function buildLifecycleResult(
  command: string,
  verdicts: readonly LifecycleComponentVerdict[],
  failedStep?: string,
): LifecycleResultReport {
  return {
    command,
    status: overallLifecycleStatus(verdicts, failedStep),
    components: [...verdicts],
    skipped: verdicts
      .filter((item) => item.verdict === 'skipped')
      .map((item) => ({ kind: item.kind, name: item.name, reason: item.reason ?? 'unknown' })),
    ...(failedStep !== undefined ? { failed_step: failedStep } : {}),
  };
}
