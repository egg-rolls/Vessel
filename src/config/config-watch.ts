/**
 * 用户配置监听 → 自动热应用（CONTRACT-hot-apply §2）。
 *
 * `fs.watch` 用户配置（通常 `~/.vessel/config.yaml`），写入抖动按 debounce 合并
 * （缺省 300ms，可注入 0 供测试），之后用 `loadConfig()` 重新读取：
 *
 * - **只有 `validation.valid === true` 且无 errors 才应用**：调 `gateway.reload(...)`；
 * - 成功 notice 按差异行行首 scope token 拆组、每组独立一条（§3.3 单 scope 不变量，
 *   无前缀行归 config 兜底组不丢行）；
 * - 语法 / 语义错误 → **不应用**，只记日志 + 广播一条失败 notice；
 * - 连续失败后一旦校验通过必须能正常应用（每次变更独立判定，不锁死）；
 * - `close()` 取消监听与未到期的 debounce，不泄漏句柄 / 定时器。
 *
 * ## O7：直写路径 fs.watch 竞态加固（平台级，全 scope 受益）
 *
 * Windows 上 fs.watch 事件可能**先于写盘完成**触发（编辑器延迟落盘），且写盘完成后
 * 的第二事件可能**丢失**（rename 语义 / 事件合并）：debounce 到点读到旧值 → 空 diff，
 * 新值永远没人应用（canary 实测逐笔丢变更）。两道根治：
 *
 * 1. **重读至内容稳定**：debounce 到点后先轮询原始文件内容，连续两次一致才进
 *    validate/apply（治「先于写盘读」；写还在进行就继续等，有上限兜底）。
 * 2. **写后强制重读**：每趟跑完排一个一次性验证定时器，到点重读文件 —— 与本次
 *    应用时捕获的内容不同就再走一趟管线（治「第二事件丢」：即使 fs 永远不再通知，
 *    终值也会被读到并应用）。验证基于**实际应用的捕获值**，读旧值不算settled。
 *
 * ## O6：写后双应用回声去重（与 O7 正交叠加）
 *
 * config.set 写盘 → 同步 trigger 已应用一遍，同一次写入迟到的 fs.watch 事件又排
 * 第二趟：diff 必空，其「reloaded」notice 盖掉第一趟的 hot-applied 摘要（观测面
 * 谎报 fallback）。装配层经 `ConfigReloadOutcome.fingerprint` 喂内容指纹，与上一次
 * 成功应用的指纹一致 ⇒ 跳过 apply 与 notice。叠加序：稳定闸 → 捕获 raw → validate
 * → 指纹去重 → apply → 双基准（指纹 / raw）同步推进 → 写后验证。
 *
 * ## S2：写前快照兜底层（q-config-backup-protection，与 O6/O7 正交叠加）
 *
 * 外部直写（编辑器/脚本/绕过 writer 的 init）不经 S1 writer 单源，watch 侧兜底：
 * 启动落基线快照（护重启后第一笔外部写）+ 每趟 apply 成功 / 回声消费推进 lastRaw
 * 前落内存前版。**watcher 读到的已是写后字节**，备份的是 lastRaw 前版与启动基线；
 * 同 sha8 去重（O6 指纹同精神）。落盘单源 = packages/config config-backup helper。
 *
 * 本模块不 import 具体 applier：`apply` 由装配层注入 `gateway.reload` 的调用方，
 * 保证「唯一热应用入口」不被绕过。
 *
 * @module vessel/config-watch
 */

import { type FSWatcher, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { backupConfigBytes, type ConfigBackupAttribution } from '../../packages/config/src/index';
import type { Logger } from '../../packages/core/src/index';
import type { RuntimeNotice } from '../runtime/runtime-notice';

/** debounce 缺省值（契约 §2：常量集中一处）。 */
export const CONFIG_WATCH_DEBOUNCE_MS = 300;
/** O7 稳定轮询间隔缺省（连续两次原始内容一致 = 写盘稳定）。 */
export const CONFIG_WATCH_STABILIZE_POLL_MS = 60;
/** O7 稳定轮询总上限缺省（超时兜底：用最后读到的值进 validate，不无限等）。 */
export const CONFIG_WATCH_STABILIZE_MAX_WAIT_MS = 2000;
/** O7 写后强制重读延迟缺省（治第二 fs 事件丢失：到点重读，不同就再应用一趟）。 */
export const CONFIG_WATCH_VERIFY_DELAY_MS = 1000;

/** 配置重新读取的结果（与 `loadConfig()` 对齐的最小形状）。 */
export interface ConfigReloadOutcome {
  valid: boolean;
  /** 校验错误的可读描述；`valid === true` 时为空 */
  errors: string[];
  /**
   * O6 additive：本次读到的配置内容指纹（装配层用 stableValue 一类稳定序列化）。
   * 提供时启用「同内容去重」：与上一次**成功应用**的内容相同 ⇒ 跳过 apply 与 notice。
   * 治的是写后双应用：config.set 写盘 → 同步 trigger 已应用一遍，同一次写入迟到的
   * fs.watch 事件又排第二趟 —— 第二趟 diff 必空，其「reloaded」notice 反而盖掉第一趟
   * 的 hot-applied 摘要（观测面谎报 fallback）。缺省（旧装配层）行为逐字不变。
   */
  fingerprint?: string;
}

/**
 * R-33 additive：apply 的「拒阻」结果（非抛错）。
 *
 * 与抛错的区别：拒阻表示「校验通过但按治理规则不应用」（如 core-disable 第一闸）。
 * 拒阻仍**消费本趟内容基准**（推进 fingerprint / lastRaw）——否则写后验证会因内容
 * 与基准不同而每秒重试同一趟，形成拒绝风暴。发 `ok:false` 显式 notice（非静默）。
 */
export interface ConfigApplyRejection {
  rejected: true;
  summary: string;
  details?: string[];
  /**
   * R-34 additive（缺省 = R-33 旧行为逐字不变）：拒阻趟**不推进** O6 指纹基准——
   * 用于「同一内容可被二步确认（显式确证写径）再次消费」（R7-high 未归因变更）。
   * 原始内容基准（lastRaw）仍推进（防写后验证对同一内容反复重试/风暴）。
   */
  keepFingerprintBaseline?: boolean;
  /**
   * R-34 additive：装配层已用 publishSafety 自行投递安全通告（豁免静音/不可被
   * 同批 config 变更静默）时，声明层不再重复投递普通 notice。
   */
  suppressNotice?: boolean;
}

/**
 * 应用结果（config-trust C2 additive；与 `string[]` 等价，但可附带**本趟消费的新基准**）。
 *
 * 用途：安全键暂存面在 apply 趟里会改写被监听文件（把暂存键回退成生效值）。此时
 * 「本趟消费的内容」不再是校验时读到的 `raw`，而是应用侧写回后的字节；若不告知 watch，
 * 写后验证会因 `raw ≠ lastRaw` 立刻再跑一趟同一内容（notice 噪声 + 二次回退写）。
 *
 * 缺省（不提供 `consumedRaw`）⇒ 行为与旧的 `string[]` 完全一致。
 */
export interface ConfigApplyResult {
  /** 差异行（线格式 `scope: <detail>`），语义同 `string[]` 返回值。 */
  summaries: string[];
  /** 应用侧改写后的文件内容（本趟**新**基准）；不提供 ⇒ 沿用本趟 `raw`。 */
  consumedRaw?: string;
  /** 与 `consumedRaw` 配套的内容指纹；不提供 ⇒ 沿用本趟 validate 的指纹。 */
  fingerprint?: string;
}

/** 应用结果是否是「拒阻」。 */
function isConfigApplyRejection(value: unknown): value is ConfigApplyRejection {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { rejected?: unknown }).rejected === true
  );
}

/** 应用结果是否是「结果对象」（区别于拒阻与旧式 `string[]`）。 */
function isConfigApplyResult(value: unknown): value is ConfigApplyResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { summaries?: unknown }).summaries)
  );
}

export interface ConfigWatchOptions {
  /** 被监听的文件路径（`getUserConfigPath()`） */
  configPath: string;
  /**
   * 重新读取并校验配置。抛错等价于校验失败（不应用）。
   * 返回 `valid: true` 时才会触发 `apply`。
   */
  validate: () => Promise<ConfigReloadOutcome>;
  /**
   * 校验通过后应用。返回值 = 差异行（线格式 `scope: <detail>`），按行首 scope token
   * 分组、每组各自发一条成功 notice（§3.3 单 scope 不变量）；无前缀行归 config 组。
   * 抛错时视为应用失败（发失败 notice，不吞掉日志）。
   * R-33 additive：返回 `ConfigApplyRejection` 表示「校验通过但拒阻不应用」——
   * 消费本趟基准 + 发 ok:false notice（防写后验证重试风暴）。
   * config-trust C2 additive：返回 `ConfigApplyResult` 可附带应用侧改写后的新基准
   * （缺省行为与 `string[]` 完全一致）。
   */
  apply: () => Promise<string[] | ConfigApplyResult | ConfigApplyRejection>;
  /** 失败 / 成功的通知出口（形状见契约 §3）；成功时按 scope 组逐条调用 */
  notify: (notice: RuntimeNotice) => void;
  logger?: Logger;
  /** debounce 毫秒；缺省 300，测试可传 0 */
  debounceMs?: number;
  /** 失败 notice 的 scope 字段 + 成功时无前缀差异行的兜底组；缺省 'config' */
  scope?: string;
  /** 测试注入：替代 `fs.watch` */
  watchFactory?: (
    filePath: string,
    listener: () => void,
  ) => { close(): void } | FSWatcher | undefined;
  /** 测试注入：替代 setTimeout */
  schedule?: (fn: () => void, ms: number) => unknown;
  /** 测试注入：替代 clearTimeout */
  cancelSchedule?: (handle: unknown) => void;
  /** O7：稳定轮询间隔毫秒；缺省 60（连续两次原始内容一致才进 validate/apply）。 */
  stabilizePollMs?: number;
  /** O7：稳定轮询总上限毫秒；缺省 2000（超时用最后读到的值兜底，不无限等）。 */
  stabilizeMaxWaitMs?: number;
  /** O7：写后强制重读延迟毫秒；缺省 1000（到点重读，与应用捕获值不同就再走一趟）。 */
  verifyDelayMs?: number;
  /**
   * ③-e additive：写归属解析器（装配层注入，与 validate/apply/notify 同风格）。
   * 变更消费备份（pre-apply / pre-echo）前调用，结果透传 backupConfigBytes 的
   * options.attribution；启动基线（startup-baseline）不调用（非变更事件）。
   *
   * **watch 模块纯 fs 语义不动**（②-b 裁）：本模块零事件流依赖、零关联逻辑——
   * 事件回看 / mtime 读取 / RPC 自写标记全在装配层解析器内。
   *
   * **失败语义分层**（main 硬约束 b，architect ①-d 裁同精神）：解析失败 = 增强层
   * 缺口 ⇒ logger.warn + 无 attribution 备份（有界降级）；快照保护核心失败仍
   * fail-loud（backupRaw 既有口径），绝不因归属解析失败拒写/拒备份。
   */
  attribution?: (info: {
    configPath: string;
    detectedAt: number;
    note: string;
  }) => Promise<ConfigBackupAttribution | undefined> | ConfigBackupAttribution | undefined;
}

export interface ConfigWatchHandle {
  /** 停止监听并取消未到期的 debounce；幂等 */
  close(): void;
  /** 手动触发一次「变更」（测试 / `SIGHUP` 用） */
  trigger(): Promise<void>;
  /** 当前是否在监听 */
  readonly watching: boolean;
}

function defaultWatchFactory(
  filePath: string,
  listener: () => void,
): { close(): void } | undefined {
  try {
    // persistent: true —— 进程生命周期内保持监听（gateway 常驻）。
    return watch(filePath, { persistent: true }, () => listener());
  } catch {
    // 文件不存在 / 平台不支持：返回 undefined，装配层按「未监听」处理。
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** watcher 的 close 可能不存在（测试 fake），统一兜底。 */
function closeWatcher(watcher: { close(): void } | undefined): void {
  if (watcher === undefined) return;
  try {
    watcher.close();
  } catch {
    // 关闭失败不影响进程退出
  }
}

/**
 * 差异行的行首 scope token：applier 的线格式是 `scope: <detail>`
 * （`permission: …` / `config: …`，见 `hot-apply-appliers.ts`；注册面摘要冠 `config:`，
 * 工具面变更事实归 EU tools 卡专职）。
 * 只认字母起头的词 + `: `——不带该前缀的行不是 scope 行，归兜底组。
 */
const SUMMARY_SCOPE_TOKEN = /^([a-z][a-z0-9_-]*): /i;

/**
 * 差异行按行首 scope token 分组（设计 §3.3，D4 裁定：P1，混 scope 消息即刻消灭）。
 *
 * - `permission: …` → permission 组，`tools: …` → tools 组……组键 = token 小写；
 * - 无 scope 前缀的行归 `fallbackScope` 组（缺省 config）——兜底不丢行；
 * - 组序 = 行首次出现序（Map 插入序），组内保持原序。注入侧还会按
 *   `NOTICE_SCOPE_PRIORITY` 重排，这里只保证稳定、不丢。
 *
 * 纯函数，导出是为了让「组怎么拆」可被单独读到（与 `formatNotices` 同口径）。
 */
export function splitSummariesByScope(
  summaries: readonly string[],
  fallbackScope: string,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const line of summaries) {
    const token = SUMMARY_SCOPE_TOKEN.exec(line)?.[1]?.toLowerCase() ?? fallbackScope;
    const bucket = groups.get(token);
    if (bucket === undefined) groups.set(token, [line]);
    else bucket.push(line);
  }
  return groups;
}

/**
 * 启动监听。
 *
 * 返回 `undefined` 表示未能监听（文件不存在 / 平台不支持）——调用方只记日志，
 * 不影响 gateway 本身。
 */
export function startConfigWatch(options: ConfigWatchOptions): ConfigWatchHandle | undefined {
  const debounceMs = options.debounceMs ?? CONFIG_WATCH_DEBOUNCE_MS;
  const schedule =
    options.schedule ??
    ((fn: () => void, ms: number): unknown => {
      const timer = setTimeout(fn, ms);
      // 监听器不阻断进程退出（gateway 自己保持存活）。
      (timer as { unref?: () => void }).unref?.();
      return timer;
    });
  const cancelSchedule =
    options.cancelSchedule ??
    ((handle: unknown): void => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });

  const watchFactory = options.watchFactory ?? defaultWatchFactory;
  const stabilizePollMs = options.stabilizePollMs ?? CONFIG_WATCH_STABILIZE_POLL_MS;
  const stabilizeMaxWaitMs = options.stabilizeMaxWaitMs ?? CONFIG_WATCH_STABILIZE_MAX_WAIT_MS;
  const verifyDelayMs = options.verifyDelayMs ?? CONFIG_WATCH_VERIFY_DELAY_MS;
  let closed = false;
  let pending: unknown;
  /** O7：写后强制重读的一次性定时器（每趟跑完重排，close 取消）。 */
  let verifyTimer: unknown;
  /** 串行化应用：连续变更不叠加并发 reload。 */
  let chain: Promise<void> = Promise.resolve();
  const scope = options.scope ?? 'config';
  const target = path.resolve(options.configPath);
  /** O6：上一次成功应用的配置内容指纹（同内容去重，见 ConfigReloadOutcome.fingerprint）。 */
  let lastAppliedFingerprint: string | undefined;
  /**
   * O7：最近一趟**消费**的原始内容（写后验证基准：文件与它一致才算 settled）。
   * O6+O7 合流不变量：两个基准（指纹 / 原始内容）**同步推进** —— 只在内容真正被
   * 消费时（apply 成功，或指纹去重判定回声）推进；validate/apply 失败一律不推进，
   * 验证到点发现文件与基准不同就再走一趟（终值 / 重试必有人收口）。
   */
  let lastRaw: string | undefined;

  /** 读原始文件内容；读不出（文件被删 / 占用）返回 undefined，交给 validate 报错。 */
  const readRaw = async (): Promise<string | undefined> => {
    try {
      return await readFile(target, 'utf8');
    } catch {
      return undefined;
    }
  };

  /**
   * S2 兜底备份出口（q-config-backup-protection）：watcher 读到的已是写后字节，
   * 这里落的是**内存前版**（lastRaw）或启动基线，护外部直写（编辑器/脚本/绕过
   * writer 的 init）。同 sha8 去重由 helper 承担（O6 指纹同精神）。
   *
   * fail-loud 口径（③-a 在 watch 侧的等价形）：外部写已发生、apply 已成事实，
   * 无从「拒写」——备份失败 = logger.error + 失败 notice 响亮可观测，绝不静默
   * 吞掉（DECISION-020 同精神）；不阻断热应用管线（有界降级：保护缺口被广播，
   * 不是被隐藏）。
   */
  const backupRaw = async (bytes: string, note: string): Promise<void> => {
    try {
      // ③-e：变更消费趟解析写归属（装配层注入；基线趟非变更事件不解析）。
      // 失败语义分层：解析失败 = 增强层缺口，warn + 无归属备份（有界降级），
      // 绝不阻断快照保护核心（下方 catch 的 fail-loud 口径只护备份本身）。
      let attribution: ConfigBackupAttribution | undefined;
      if (note !== 'startup-baseline' && options.attribution !== undefined) {
        try {
          attribution = await options.attribution({
            configPath: target,
            detectedAt: Date.now(),
            note,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          options.logger?.warn('config.watch.attribution_failed', {
            path: target,
            note,
            error: detail,
          });
        }
      }
      await backupConfigBytes(target, bytes, 'watch', {
        note,
        ...(attribution !== undefined ? { attribution } : {}),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      options.logger?.error('config.watch.backup_failed', { path: target, note, error: detail });
      options.notify({ scope, summary: `config backup failed: ${detail}`, ok: false });
    }
  };

  /**
   * O7① 重读至内容稳定：连续两次原始内容一致 = 写盘完成，才进 validate/apply。
   * 治「fs 事件先于写盘完成」：写还在进行就继续等；超上限用最后读到的值兜底
   * （残余竞态由②的写后强制重读收口）。
   */
  const waitForStableContent = async (): Promise<void> => {
    const deadline = Date.now() + stabilizeMaxWaitMs;
    let prev: string | undefined;
    for (;;) {
      const cur = await readRaw();
      if (cur === undefined) return;
      if (prev !== undefined && cur === prev) return;
      prev = cur;
      if (Date.now() >= deadline) return;
      await new Promise<void>((resolve) => setTimeout(resolve, stabilizePollMs));
      if (closed) return;
    }
  };

  /**
   * O7② 写后强制重读：每趟跑完排一次性验证，到点重读文件 —— 与最近一趟消费的
   * 内容不同就再走一趟管线。治「第二 fs 事件丢失」：即使 fs 永远不再通知，终值
   * 也会被读到并应用。基准是实际消费的捕获值（读旧值不算 settled）；内容已一致
   * 则静默收口，不发空 notice。
   */
  const scheduleVerification = (): void => {
    if (closed || lastRaw === undefined) return;
    if (verifyTimer !== undefined) cancelSchedule(verifyTimer);
    verifyTimer = schedule(() => {
      verifyTimer = undefined;
      if (closed) return;
      void (async () => {
        const current = await readRaw();
        if (closed || current === undefined) return;
        if (current !== lastRaw) {
          options.logger?.info('config.watch.verify_changed', { path: target });
          await trigger();
        }
      })().catch(() => {}); // benign: verify 复查防未处理拒绝；trigger 管线（runOnce）自报失败。
    }, verifyDelayMs);
  };

  /**
   * 一趟管线（O6+O7 叠加序）：稳定闸 → 捕获原始内容 → validate → 指纹去重 →
   * apply → 推进双基准 → 写后验证。
   */
  const runOnce = async (): Promise<void> => {
    if (closed) return;
    await waitForStableContent();
    if (closed) return;
    // 捕获本次将要消费的原始内容（验证基准）；validate/apply 随后读盘。
    const raw = await readRaw();
    try {
      let outcome: ConfigReloadOutcome;
      try {
        outcome = await options.validate();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        options.logger?.warn('config.watch.invalid', { path: target, error: detail });
        options.notify({
          scope,
          summary: `config not applied: ${detail}`,
          ok: false,
        });
        return;
      }

      if (!outcome.valid || outcome.errors.length > 0) {
        // 不应用，也不推进任何基准：下一次校验通过就能正常应用；写盘若还在进行，
        // 写后验证会发现文件与基准不同再走一趟。
        options.logger?.warn('config.watch.invalid', {
          path: target,
          errors: outcome.errors.length,
        });
        options.notify({
          scope,
          summary:
            outcome.errors.length > 0
              ? `config not applied: ${outcome.errors[0]}`
              : 'config not applied: validation failed',
          ...(outcome.errors.length > 0 ? { details: outcome.errors.slice(0, 10) } : {}),
          ok: false,
        });
        return;
      }

      // O6 同内容去重：本次读到的内容与上一次成功应用的一致 ⇒ 这趟是同一笔写入的
      // 迟到回声（写后 trigger 已应用过），跳过 apply 与 notice —— 不跑第二遍管线，
      // 也不让空 diff 的「reloaded」notice 盖掉真正的 hot-applied 摘要。
      // 真变更内容指纹必不同，绝不会被吞；apply 失败不推进指纹，下一趟照常重试。
      if (outcome.fingerprint !== undefined && outcome.fingerprint === lastAppliedFingerprint) {
        // 回声趟也推进原始内容基准：解析同构的原始差异（注释 / 空白）视为已消费，
        // 否则写后验证会因 raw ≠ lastRaw 反复触发同一回声（每秒一趟的死循环）。
        // S2：推进前落内存前版——解析同构但字节不同（注释/空白级外部编辑）时
        // 旧字节仍被快照保护；同 sha8 去重保证常规回声零落盘。
        if (lastRaw !== undefined && lastRaw !== raw) await backupRaw(lastRaw, 'pre-echo');
        lastRaw = raw;
        options.logger?.debug('config.watch.unchanged', { path: target });
        return;
      }

      let applied: string[] | ConfigApplyResult | ConfigApplyRejection;
      try {
        applied = await options.apply();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        options.logger?.error('config.watch.apply_failed', { path: target, error: detail });
        options.notify({ scope, summary: `config apply failed: ${detail}`, ok: false });
        return;
      }
      if (isConfigApplyRejection(applied)) {
        // R-33：校验通过但治理规则拒阻（如 core-disable 第一闸）——不应用，显式 loud。
        options.logger?.warn('config.watch.rejected', { path: target, summary: applied.summary });
        if (applied.suppressNotice !== true) {
          options.notify({
            scope,
            summary: applied.summary,
            ...(applied.details !== undefined ? { details: applied.details } : {}),
            ok: false,
          });
        }
        // 消费本趟内容基准：拒的是「这次内容」，写后验证不得对同一内容反复重试。
        // R-34：keepFingerprintBaseline=true 的拒阻（R7-high 候确认）不推进 O6 指纹，
        // 让「显式确证写径」对同一内容的下一次消费仍能进 apply（确认径）；原始内容
        // 基准照常推进，写后验证不会对同一内容空转（防拒绝风暴）。
        if (applied.keepFingerprintBaseline !== true && outcome.fingerprint !== undefined) {
          lastAppliedFingerprint = outcome.fingerprint;
        }
        lastRaw = raw;
        return;
      }
      if (!Array.isArray(applied) && !isConfigApplyResult(applied)) {
        // 契约外的返回值（装配层 bug）：显式报失败，不静默当成「无差异」。
        options.logger?.error('config.watch.apply_invalid_result', { path: target });
        options.notify({ scope, summary: 'config apply failed: invalid apply result', ok: false });
        return;
      }
      const result: ConfigApplyResult = Array.isArray(applied) ? { summaries: applied } : applied;
      const summaries: string[] = result.summaries;
      if (closed) return;
      // config-trust C2：应用侧若改写了被监听文件（安全键回退），本趟消费的新基准是它
      // 写回的字节，而不是校验时读到的 raw —— 否则写后验证会把同一内容再跑一趟。
      const consumedRaw = result.consumedRaw ?? raw;
      const consumedFingerprint = result.fingerprint ?? outcome.fingerprint;
      // S2 前版快照：apply 成功后、推进 lastRaw 前落内存前版（护重启后第一笔
      // 外部写之外的每趟消费；首趟 lastRaw=undefined 由启动基线快照覆盖）。
      if (lastRaw !== undefined && lastRaw !== consumedRaw) await backupRaw(lastRaw, 'pre-apply');
      // 双基准同步推进（只在真正应用成功时）。
      if (consumedFingerprint !== undefined) lastAppliedFingerprint = consumedFingerprint;
      lastRaw = consumedRaw;
      options.logger?.info('config.watch.applied', {
        path: target,
        scopes: summaries.length,
      });
      // 单 scope 不变量（env-info P1，设计 §3.3）：差异行按行首 scope token 分组，每组各自
      // publish 一条 notice（summary = 组首行，details = 组余行）——混合消息在产地消灭。
      const groups = splitSummariesByScope(summaries, scope);
      if (groups.size === 0) {
        // apply 返回空（无差异行）：保留旧兜底，仍发一条 config notice。
        options.notify({ scope, summary: 'config applied', ok: true });
      } else {
        for (const [groupScope, lines] of groups) {
          options.notify({
            scope: groupScope,
            summary: lines[0] ?? 'config applied',
            ...(lines.length > 1 ? { details: lines.slice(1) } : {}),
            ok: true,
          });
        }
      }
    } finally {
      // 成功 / 校验失败 / 应用失败都排验证：写盘可能还在进行，终值必须有人收口。
      scheduleVerification();
    }
  };

  /**
   * 立即应用一次。
   *
   * 0.50：先作废 pending debounce——config.set 写成功后同步调用它做「写后读自己
   * 的写」，若不作废，同一次写入会先被 trigger 应用一遍、300ms 后又被 debounce
   * 应用一遍（两次 apply / 两条 runtime.notice）。
   */
  const trigger = (): Promise<void> => {
    if (pending !== undefined) {
      cancelSchedule(pending);
      pending = undefined;
    }
    chain = chain.then(runOnce, runOnce);
    return chain;
  };

  const scheduleRun = (): void => {
    if (closed) return;
    if (pending !== undefined) cancelSchedule(pending);
    pending = schedule(() => {
      pending = undefined;
      if (closed) return;
      void trigger();
    }, debounceMs);
  };

  // S2 启动基线快照（q-config-backup-protection）：lastRaw 仅内存基准，进程重启
  // 即失——启动即落当前文件一份，护重启后第一笔外部直写的前版。异步发射不阻塞
  // 装配（首事件有 debounce 窗，基线读盘先行）；失败经 backupRaw 响亮上报。
  // 诚实边界：只护启动后的写；机制部署前已丢失的字节不可恢复。
  void (async () => {
    const raw = await readRaw();
    if (closed || raw === undefined) return;
    await backupRaw(raw, 'startup-baseline');
  })();

  const watcher = watchFactory(target, scheduleRun);
  if (watcher === undefined) {
    if (pending !== undefined) cancelSchedule(pending);
    return undefined;
  }

  return {
    close() {
      if (closed) return;
      closed = true;
      if (pending !== undefined) {
        cancelSchedule(pending);
        pending = undefined;
      }
      if (verifyTimer !== undefined) {
        cancelSchedule(verifyTimer);
        verifyTimer = undefined;
      }
      closeWatcher(watcher);
    },
    trigger,
    get watching(): boolean {
      return !closed;
    },
  };
}

/** 把 `loadConfig()` 的结果转成 `ConfigReloadOutcome`（装配层用，便于测试）。 */
export function toConfigReloadOutcome(loaded: {
  validation?: { valid?: boolean; errors?: Array<{ path?: string; message?: string }> };
}): ConfigReloadOutcome {
  const validation = isRecord(loaded.validation) ? loaded.validation : undefined;
  const errors = Array.isArray(validation?.errors) ? validation.errors : [];
  const described = errors.map((error) =>
    isRecord(error)
      ? `${typeof error.path === 'string' ? error.path : 'config'}: ${
          typeof error.message === 'string' ? error.message : 'invalid'
        }`
      : String(error),
  );
  return {
    valid: validation?.valid === true && described.length === 0,
    errors: described,
  };
}
