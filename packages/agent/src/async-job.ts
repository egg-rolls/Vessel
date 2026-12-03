/**
 * AsyncJobCoordinator：async-job 域协作者（Wave3 首域试点，service.ts 巨类拆分）。
 *
 * 三方法 insertAsyncPlaceholder / completeAsyncJob / reconcileAsyncJobs 自 service.ts
 * 逐字搬移（段逐字节 IDENTICAL；唯一例外：RECOVER_LIST_CONCURRENCY 加 this. 限定，
 * 单源仍在 service.ts 经上下文传数值），服务脊柱留一行委托。构造期注入窄上下文 ports
 * （AgentSnapshotStore 先例同构）：ready / inbox getter / registry(resolve+all) / now /
 * logger / noticeDirty 引用（跨域共享面留服务）/ dispatchInbox 回调 / recoverListConcurrency 数值。
 * asyncJobReconcileDone 域专属幂等闸随迁（每服务实例 1:1 构造，语义不变）。
 * RECOVER_LIST_CONCURRENCY 单源在 service.ts（recovery 域同消费），经上下文传数值；
 * 字段保留原常量名，保搬移段逐字节一致。接口/类型面零变更（types/service.ts 三签名不动）。
 *
 * @module @vessel-agent/agent
 */

import { forEachBounded, type Logger } from '@vessel-agent/core';
import { errorText } from './error-text.js';
import type { AgentInboxStore } from './inbox.js';
import type { MemberRegistry } from './registry.js';
import type { AgentAsyncJobReconcileResult } from './types.js';

/** 窄上下文 ports：跨域共享面（noticeDirty / dispatchInbox）留服务，经引用/回调注入。 */
export interface AsyncJobContext {
  ready: Promise<void>;
  /** inbox getter：与 service 同点读（构造期 inbox 可能尚未赋值，读时取现值）。 */
  inbox: () => AgentInboxStore | undefined;
  registry: Pick<MemberRegistry, 'resolve' | 'all'>;
  now: () => number;
  logger: Logger;
  /** 跨域共享面（retire/dispatch/recovery/send 同消费）：留服务单源，注入引用。 */
  noticeDirty: Set<string>;
  dispatchInbox: (agentId: string) => Promise<boolean>;
  /** RECOVER_LIST_CONCURRENCY 单源在 service.ts（recovery 域同消费），经上下文传数值。 */
  recoverListConcurrency: number;
}

/** async-job 域协作者：占位插入 / 完成投递 / 启动对账（行为与搬移前逐字一致）。 */
export class AsyncJobCoordinator {
  private readonly ready: Promise<void>;
  private readonly inboxOf: () => AgentInboxStore | undefined;
  private readonly registry: Pick<MemberRegistry, 'resolve' | 'all'>;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly noticeDirty: Set<string>;
  private readonly dispatchInbox: (agentId: string) => Promise<boolean>;
  /** 原常量名保留（单源 service.ts 经上下文传数值）；搬移段唯一差异 = 此名加 this. 限定（裸常量名类内不解析）。 */
  private readonly RECOVER_LIST_CONCURRENCY: number;
  /**
   * q-async-job-reconcile：启动对账孤儿 running 占位卡每进程只跑一次
   * （与 startupRecoveryDone 同款幂等闸：本地 dispatcher 与 gateway 共存时各自都会调）。
   */
  private asyncJobReconcileDone = false;

  constructor(context: AsyncJobContext) {
    this.ready = context.ready;
    this.inboxOf = context.inbox;
    this.registry = context.registry;
    this.now = context.now;
    this.logger = context.logger;
    this.noticeDirty = context.noticeDirty;
    this.dispatchInbox = context.dispatchInbox;
    this.RECOVER_LIST_CONCURRENCY = context.recoverListConcurrency;
  }

  /** inbox 经 getter 同点读（与 service 的 this.inbox 读点同构）。 */
  private get inbox(): AgentInboxStore | undefined {
    return this.inboxOf();
  }

  /**
   * q-async-bash-viz：起异步作业时往 inbox 插一条 **running 占位回调卡**（灵魂出窍复原，
   * **kind 无关通用机制**）。bash 首个消费者（kind='bash'），ask 未来消费者复用同机制。
   *
   * 会话绑定：经 sessionId resolve 成员，inbox 按 agentId。占位 `quiet`（永不当 run input）、
   * running 态不可被 read 消费 / 弹出（readable 排除）、list 沉底。完成时
   * {@link completeAsyncJob} 按 jobId **原位更新占位**（卡片视觉），结果另落独立正常
   * 条目投递（q-inbox-admit-restore：占位卡与结果投递解耦）。
   *
   * kind 专属细节放 `payload`（机制层不解释）：bash={command,pid,log_path}；ask={question,...}。
   * 占位的 `session_id` 只放进 `async_job` 元数据（展示 / 归属关联），**不**写条目级
   * `session_id`（quiet 条目带归属会被重启恢复重投，见 trackInbox 的分界）。
   * 返回是否插入成功（无 inbox / 无成员 = false ⇒ 完成退回旧 admit 投递路径，不丢结果）。
   */
  async insertAsyncPlaceholder(meta: {
    kind: string;
    jobId: string;
    sessionId: string;
    startedAt: number;
    payload?: Record<string, unknown>;
    summary?: string;
  }): Promise<boolean> {
    await this.ready;
    const inbox = this.inbox;
    if (inbox === undefined) return false;
    const record = this.registry.resolve(meta.sessionId);
    if (record === undefined) return false;
    const result = inbox.append(
      record.id,
      {
        id: `async-job-${meta.jobId}`,
        ts: meta.startedAt,
        // source 用 kind（bash→'bash'、ask→'ask'），与 InboxSourceLabel 口径一致。
        source: meta.kind,
        text: meta.summary ?? `[${meta.kind} job ${meta.jobId}] running`,
        async_job: {
          job_id: meta.jobId,
          kind: meta.kind,
          status: 'running',
          started_at: meta.startedAt,
          session_id: meta.sessionId,
          ...(meta.payload !== undefined ? { payload: meta.payload } : {}),
        },
      },
      { delivery: 'quiet' },
    );
    return result.accepted;
  }

  /**
   * q-inbox-admit-restore（用户裁示：恢复正文 admit 投递，废 synthetic wake）：
   * 异步作业完成 —— 按 jobId **原位更新占位**（running→done/failed + 填结果正文 +
   * 合并 kind 专属 payload），再另落一条正常可消费的结果条目（wake 模式，origin 随
   * 条目落盘），走 {@link dispatchInbox} 收口链 —— idle → 队头直投成正文 run（正文 =
   * 作业结果，不是「去 inbox 读」的 synthetic 唤醒）；busy → 留队列 + noticeDirty，
   * run 收口由 settleHandle 补投（既有链条，无上界延迟）。预算拒绝同样留队列
   * （dispatchInbox 不再点火兜底），预算允许时再投。
   *
   * q-bash-job-dup-notify（单路单卡）：结果条目 append 成功后，占位卡即 markConsumed
   * 退场（consumed 留档于 history）—— 可见通知只剩结果条目这一条「来自 bash」。
   * 此前占位 done/failed 后仍 quiet 可读，与结果条目同文双现（list/read 各两条、Web
   * 一张 AsyncJobCard + 一条普通消息），即用户实证的重复通知。静音（quiet=true）与
   * inbox 满（append 被拒）两档不投结果条目，占位仍是唯一记录，保持可读、不退场。
   *
   * 返回三态（q-bash-async-duplicate-fix F2）：true = 更新成功（结果已落 inbox）；
   * 'already_final' = 占位已终态的幂等拒绝（结果已投递过，调用方视为已投递，**不得**退回
   * admit 重投）；false = 无占位（未起过 / 已被裁 / 无 inbox）⇒ 调用方退回 admit 旧路径。
   */
  async completeAsyncJob(meta: {
    jobId: string;
    sessionId: string;
    status: 'done' | 'failed';
    content: string;
    endedAt?: number;
    payload?: Record<string, unknown>;
    /**
     * 静音留档（q-sub-unify-p2 M3d，D10，additive）：true ⇒ 只原位更新占位卡
     * （running→done/failed 视觉照旧），不插结果条目、不 wake、不 dispatchInbox
     * （结果只留日志文件）。缺省 false ⇒ 现态逐字节。
     */
    quiet?: boolean;
  }): Promise<boolean | 'already_final'> {
    await this.ready;
    const inbox = this.inbox;
    if (inbox === undefined) return false;
    const record = this.registry.resolve(meta.sessionId);
    if (record === undefined) return false;
    const updated = inbox.updateAsyncJob(record.id, meta.jobId, {
      status: meta.status,
      text: meta.content,
      ...(meta.payload !== undefined ? { payload: meta.payload } : {}),
      ...(meta.endedAt !== undefined ? { ended_at: meta.endedAt } : {}),
    });
    // 幂等拒绝透传（F2）：占位已终态 ⇒ 结果已投递过，与「无占位」严格区分。
    if (updated === 'already_final') return 'already_final';
    if (updated === 'absent') return false;
    // q-sub-unify-p2 M3d（D10）：静音留档——占位卡已原位更新（视觉照旧），
    // 不插结果条目、不 wake、不 dispatch（结果只留日志文件）。缺省 false 走现态全链。
    if (meta.quiet === true) return true;
    // kind 取自占位卡（机制层 kind 无关）：source 用 kind 标签（与占位同口径），
    // origin 按 kind 映射（bash → bash_job；未来消费者在此扩展映射）。
    const card = inbox.findByIds(record.id, [`async-job-${meta.jobId}`])[0];
    const kind = card?.async_job?.kind ?? 'bash';
    const appended = inbox.append(
      record.id,
      {
        // 独立 id：占位卡（quiet）与结果投递条目（可消费、可成 run input）是两条，
        // 同 id 幂等会吞掉这次 append。jobId 派生 ⇒ 重复完成调用不产生第二条。
        id: `async-job-${meta.jobId}-result`,
        ts: meta.endedAt ?? this.now(),
        source: kind,
        text: meta.content,
        ...(kind === 'bash' ? { origin: 'bash_job' as const } : {}),
      },
      // piiScope：结果条目不带归属字段（wake），落盘遮蔽用起作业的会话 ⇒
      // 与 hook 注入路 / 同步工具结果同值同 handle（q-pii-redaction-unify）。
      { delivery: 'wake', piiScope: meta.sessionId },
    );
    if (!appended.accepted) {
      // inbox 满：结果仍在占位卡里（可 read），不丢；只记日志，不点火。
      this.logger.warn('agent.async_job.result_enqueue_failed', {
        agent_id: record.id,
        job_id: meta.jobId,
        reason: appended.reason,
      });
      return true;
    }
    // q-bash-job-dup-notify：结果条目已是唯一可见通知 —— 占位卡退场（consumed 留档）。
    // 否则 done/failed 占位（quiet 但可读）与结果条目同文双现：list / read 各两条、
    // Web 条带一张 AsyncJobCard + 一条普通 bash 消息（用户实证的「同一件事通知两遍」）。
    // 复用既有消费口 markConsumed（不另造去重）；静音 / inbox 满档不走这里 —— 占位仍是
    // 唯一记录，保持可读。占位正文已含完整结果，consumed 后仍在 history 留档，不丢信息。
    await inbox.markConsumed(record.id, [`async-job-${meta.jobId}`], meta.sessionId);
    this.noticeDirty.add(record.id);
    // benign: 补投递 fire-and-forget；投递失败内部 deliver_failed warn + redelivery 留队列重试。
    void this.dispatchInbox(record.id).catch(() => {});
    return true;
  }

  /**
   * q-async-job-reconcile：启动对账孤儿 running 占位卡（见接口注释）。
   *
   * 判据为什么干净：作业注册表（basic-tools asyncJobs）是进程内存，进程死亡即清空；
   * 占位卡随 inbox 落盘。所以**本进程启动时**盘上任何 running 占位卡都必然属于上一个
   * 进程 —— 它的子进程已被 exit sweep 停掉（killLiveAsyncJobs），结果不可能再回来。
   * 不需要 pid 探活 / 超时猜测：running 本身就是孤儿证明。
   * q-restart-pa 例外：重启退出时 detached 作业被刻意留下（a 案），启动重 attach 扫描
   * 先行，活作业的 jobId 经 adoptedJobIds 传入 ⇒ 跳过（不是孤儿）；其余仍按孤儿标 lost。
   *
   * 只改卡片视觉：updateAsyncJob 原位回写 failed（quiet 条目保持 quiet，inputHead
   * 跳过 ⇒ 不会被 startupDispatchSweep 误点火），不起 run、不另插结果条目（结果已丢，
   * 没有可投的正文）。left / closed 成员也扫：孤儿卡是留档视觉，与成员能否接活无关。
   *
   * 枚举走 registry.all() + historyMeta()（与 recover 同口径，不扫 inbox/ 目录）：
   * historyMeta 是唯一不过滤 running 占位的只读元数据口（list / read 都把 running 排除在外；
   * q-inbox-metadata-seam：对账只读 status + async_job，侧车命中即免整份读正文）。
   * 逐卡失败不阻断（保持 running，下次启动再试）；每进程一次（幂等闸）。
   */
  async reconcileAsyncJobs(options?: {
    adoptedJobIds?: ReadonlySet<string>;
  }): Promise<AgentAsyncJobReconcileResult> {
    await this.ready;
    const empty: AgentAsyncJobReconcileResult = { reconciled: 0, failed: 0 };
    const store = this.inbox;
    if (store === undefined) return empty;
    if (this.asyncJobReconcileDone) return empty;
    this.asyncJobReconcileDone = true;
    const result: AgentAsyncJobReconcileResult = { ...empty };
    // V4（q-read-metadata-b）：reconcile 在装配期 await（agent-assembly.ts），先于
    // recoverPendingInputs 的 warm（runStartupRecovery）。原串行 history() 逐成员
    // readFileSync 全扫（含 left/closed），把 c+P2 / recover 的有界并发事实架空
    // （warm 到达时 state.loaded 全 true ⇒ no-op）。复用同款 forEachBounded 预热：
    // reconcile 自己把全部成员 inbox 异步读盘重叠等待，下面判据循环命中内存。
    // **left/closed 也预热**（孤儿卡是留档视觉，与能否接活无关，判据循环不滤 closed）。
    // 只加速读盘，不改判据/顺序；warm 绝不抛（缺失/损坏同 loadSync 口径）。
    // q-inbox-metadata-seam：warm 预热 meta 水位，判据循环走 historyMeta（元数据视图，正文仅真需升级）。
    const records = this.registry.all();
    await forEachBounded(records, this.RECOVER_LIST_CONCURRENCY, async (record) => {
      await store.warm(record.id);
    });
    for (const record of records) {
      let orphans: ReturnType<typeof store.historyMeta>;
      try {
        orphans = store
          .historyMeta(record.id)
          .filter(
            (message) => message.status === 'unread' && message.async_job?.status === 'running',
          );
      } catch (error) {
        result.failed += 1;
        this.logger.warn('agent.async_job.reconcile_scan_failed', {
          agent_id: record.id,
          error: errorText(error),
        });
        continue;
      }
      for (const message of orphans) {
        const meta = message.async_job;
        if (meta === undefined) continue;
        // q-restart-pa：重 attach 成功的作业占位卡保持 running（完成时经唤醒投递链收口）。
        if (options?.adoptedJobIds?.has(meta.job_id) === true) {
          result.adopted = (result.adopted ?? 0) + 1;
          continue;
        }
        const logPath =
          typeof meta.payload?.log_path === 'string' ? meta.payload.log_path : undefined;
        // kind 无关措辞（机制层不解释 kind）：进程退出 ⇒ 作业没活下来、结果丢失（lost）。
        const text =
          `[${meta.kind} job ${meta.job_id}] lost — the host process exited before this job finished; ` +
          `the job process did not survive the exit (stopped by the exit sweep or died with the host) and its result is lost.` +
          (logPath !== undefined ? ` Partial log: ${logPath}` : '');
        try {
          const updated = store.updateAsyncJob(record.id, meta.job_id, {
            status: 'failed',
            text,
            // 真实退出时刻不可知（上一进程没留）：ended_at 记对账时刻，payload 标明成因。
            ended_at: this.now(),
            payload: { swept_by: 'exit', outcome: 'lost', reconciled_at: this.now() },
          });
          if (updated !== 'updated') continue;
          result.reconciled += 1;
          this.logger.info('agent.async_job.reconciled', {
            agent_id: record.id,
            job_id: meta.job_id,
            kind: meta.kind,
            session_id: meta.session_id,
          });
        } catch (error) {
          result.failed += 1;
          this.logger.warn('agent.async_job.reconcile_failed', {
            agent_id: record.id,
            job_id: meta.job_id,
            error: errorText(error),
          });
        }
      }
    }
    return result;
  }
}
