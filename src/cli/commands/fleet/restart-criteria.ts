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
import {
  collectGatewayState,
  isProcessAlive,
  readGatewayPidRecord,
} from '../../../gateway/pid';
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
  const instances =
    options.instances ?? snapshot.entries.map((entry) => entry.instance);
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
