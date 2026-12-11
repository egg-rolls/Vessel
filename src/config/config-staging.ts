/**
 * 安全键暂存待批（config-trust C3）。
 *
 * 语义（product-manager 2026-12-11 裁定）：
 * - 暂存家族：`permission.*` / `auth.*` / `plugins.<name>.config(…)` / `plugins.<name>` 增删；
 *   **不含** `plugins.<name>.enabled`。
 * - 命中者**不随文件热应用**：记录暂存项、把该路径在文件里回退成生效值、本趟只应用其余键。
 * - 人批后才生效：批准 = 写回文件（非敏感值）+ 授予一次性放行权（path+digest）；敏感路径
 *   值不落库（零凭证），故批准只给放行权，人重新落值后由放行权一次性放行。
 * - 暂存项 30min 到期即丢弃（惰性裁剪）。
 * - `VESSEL_CONFIG_TRUST_STAGING=off` ⇒ 整套关闭，回到「先应用后提醒」（notice 明示）。
 *
 * 能证伪的不变量：
 * - 未批准前，`config.yaml` 的暂存路径 == 生效值（回退写成功才应用任何键）；
 * - 回退写失败 ⇒ **本趟零应用**（fail-closed），并把失败如实记录（`revert_failed`）。
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import {
  addPendingAllow,
  CONFIG_PENDING_TTL_MS,
  type ConfigKeyChange,
  type ConfigPathMutation,
  type ConfigPendingActor,
  type ConfigPendingItem,
  type ConfigPendingStore,
  type ConfigPendingValueRef,
  consumePendingAllow,
  createPendingItem,
  diffConfigKeyPaths,
  digestOfValue,
  getConfigValueAtPath,
  isStagedKeyPath,
  pendingStorePath,
  prunePendingStore,
  readPendingStoreSafe,
  revertPathsInConfig,
  upsertPendingItem,
  type VesselConfig,
  writeConfigPathBatch,
  writePendingStore,
} from '@vessel-agent/config';

/** 暂存面总开关（缺省开；`off` 即回到「先应用后提醒」）。 */
export function configStagingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VESSEL_CONFIG_TRUST_STAGING !== 'off';
}

/** 一趟暂存判定的产物。 */
export interface ConfigStagingPass {
  /** 本趟真正要应用的配置（暂存路径已回退成生效值）。 */
  masked: VesselConfig;
  /** 需要暂存的键。 */
  staged: ConfigKeyChange[];
  /** 命中一次性放行权、按已批准处理的键。 */
  allowed: ConfigKeyChange[];
  /** 普通键（照常热应用）。 */
  ordinary: ConfigKeyChange[];
  /** 新建/更新的暂存项（notice 与审计用）。 */
  items: ConfigPendingItem[];
  /** 暂存写入后文件被改写 ⇒ 本趟消费的新基准字节。 */
  consumedRaw?: string;
  /** 暂存库读失败降级（库坏 ⇒ 放行权信息丢失，但回退写仍是安全底线）。 */
  storeDegraded: boolean;
}

/** 提议值摘要（与 `makePendingValueRef` 同口径：不存在的值按 null 摘要）。 */
function proposedDigest(after: unknown, segments: readonly string[]): string {
  const target = getConfigValueAtPath(after, segments);
  return digestOfValue(target.existed ? target.value : null);
}

/**
 * 纯判定：把 diff 拆成 普通 / 暂存 / 已放行 三段（消费命中放行权后的库一并返回）。
 */
export function planConfigStaging(input: {
  before: unknown;
  after: unknown;
  store: ConfigPendingStore;
  now: number;
}): {
  changes: ConfigKeyChange[];
  ordinary: ConfigKeyChange[];
  staged: ConfigKeyChange[];
  allowed: ConfigKeyChange[];
  store: ConfigPendingStore;
} {
  const changes = diffConfigKeyPaths(input.before, input.after);
  const ordinary: ConfigKeyChange[] = [];
  const staged: ConfigKeyChange[] = [];
  const allowed: ConfigKeyChange[] = [];
  let store = input.store;
  for (const change of changes) {
    if (!isStagedKeyPath(change.segments)) {
      ordinary.push(change);
      continue;
    }
    const consumed = consumePendingAllow(store, {
      segments: change.segments,
      digest: proposedDigest(input.after, change.segments),
      now: input.now,
    });
    store = consumed.store;
    if (consumed.consumed) allowed.push(change);
    else staged.push(change);
  }
  return { changes, ordinary, staged, allowed, store };
}

/** 回退写指令：把 staged 路径在文件里写回 `before` 的生效值（before 无 ⇒ 删除）。 */
function revertMutations(
  before: unknown,
  staged: readonly ConfigKeyChange[],
): ConfigPathMutation[] {
  const mutations: ConfigPathMutation[] = [];
  for (const change of staged) {
    const target = getConfigValueAtPath(before, change.segments);
    if (!target.existed) {
      mutations.push({ segments: change.segments, action: 'remove' });
      continue;
    }
    const parent = getConfigValueAtPath(before, change.segments.slice(0, -1));
    const name = change.segments[change.segments.length - 1];
    const insertAt =
      Array.isArray(parent.value) && name !== undefined
        ? parent.value.findIndex(
            (item) =>
              item !== null &&
              typeof item === 'object' &&
              (item as { name?: unknown }).name === name,
          )
        : -1;
    mutations.push({
      segments: change.segments,
      action: 'set',
      value: structuredClone(target.value),
      ...(insertAt >= 0 ? { insertAt } : {}),
    });
  }
  return mutations;
}

/** 值引用是否可用于单步写回（敏感路径只留摘要 ⇒ 不可）。 */
export function pendingValueWritable(ref: ConfigPendingValueRef): boolean {
  return ref.present && ref.value !== undefined;
}

/**
 * 执行一趟暂存：读库 → 判定 → 落暂存项 → **回退文件** → 返回遮蔽后的配置。
 *
 * @throws `config_staging_revert_failed`：回退写失败（调用方必须 fail-closed，本趟零应用）。
 */
export async function runConfigStagingPass(input: {
  configPath: string;
  before: VesselConfig;
  next: VesselConfig;
  actor: ConfigPendingActor;
  now: number;
  enabled?: boolean;
  ttlMs?: number;
}): Promise<ConfigStagingPass> {
  const enabled = input.enabled ?? configStagingEnabled();
  const storePath = pendingStorePath(input.configPath);
  const read = await readPendingStoreSafe(storePath, {
    configPath: input.configPath,
    now: input.now,
  });
  const pruned = prunePendingStore(read.store, input.now);
  const plan = planConfigStaging({
    before: input.before,
    after: input.next,
    store: pruned.store,
    now: input.now,
  });
  if (!enabled || plan.staged.length === 0) {
    // 关闭态/无暂存键：文件保持用户原样，本趟照旧应用（库有变化则顺手落盘）。
    if (pruned.expired.length > 0 || plan.store !== read.store) {
      await writePendingStore(storePath, plan.store);
    }
    return {
      masked: input.next,
      staged: [],
      allowed: plan.allowed,
      ordinary: plan.ordinary,
      items: [],
      storeDegraded: read.degraded,
    };
  }

  // ① 先落暂存项（记下用户意图 ⇒ 即便回退写失败也不丢数据）
  let store = plan.store;
  const items: ConfigPendingItem[] = [];
  for (const change of plan.staged) {
    const base = getConfigValueAtPath(input.before, change.segments);
    const proposed = getConfigValueAtPath(input.next, change.segments);
    const item = createPendingItem({
      segments: change.segments,
      change: change.change,
      base: { present: base.existed, value: base.value },
      proposed: { present: proposed.existed, value: proposed.value },
      actor: input.actor,
      now: input.now,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    });
    const upserted = upsertPendingItem(store, item);
    store = upserted.store;
    items.push(item);
  }
  await writePendingStore(storePath, store);

  // ② 回退文件（只改暂存路径；一次加锁 + 一次快照 + 一次 rename）
  try {
    await writeConfigPathBatch(input.configPath, revertMutations(input.before, plan.staged), {
      attribution: { kind: 'staging', confidence: 'authoritative' },
      note: `config-trust staging: ${plan.staged.length} safety key(s) reverted pending approval`,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`config_staging_revert_failed: ${detail}`);
  }

  // ③ 遮蔽后的配置 = next 里暂存路径换回生效值
  const masked = revertPathsInConfig(
    input.next,
    input.before,
    plan.staged.map((change) => change.segments),
  );
  const consumedRaw = await readFile(input.configPath, 'utf-8');
  return {
    masked,
    staged: plan.staged,
    allowed: plan.allowed,
    ordinary: plan.ordinary,
    items,
    consumedRaw,
    storeDegraded: read.degraded,
  };
}

/** 批准用的可写回指令（供 CLI approve 复用；敏感项返回 undefined）。 */
export function approveMutationsForItem(item: ConfigPendingItem): ConfigPathMutation[] | undefined {
  if (!pendingValueWritable(item.proposed)) return undefined;
  return item.proposed.present
    ? [{ segments: item.segments, action: 'set', value: structuredClone(item.proposed.value) }]
    : [{ segments: item.segments, action: 'remove' }];
}

export { addPendingAllow as grantPendingAllow, CONFIG_PENDING_TTL_MS };
