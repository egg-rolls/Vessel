/**
 * bash 后台作业的「唤醒投递」（0.55）—— 补异步 bash 的唯一缺口。
 *
 * 缺口：`plugins/tools/basic-tools` 的完成通知走 BeforeLlm hook，只在该会话**下一次模型
 * 请求前**注入。回合先结束、之后没人再说话时，那份结果永远送不到；而那正是异步最该覆盖的
 * 场景（长作业 + 回合先结束）。这里补的就是那一步：作业收口时把**同一份**已过出口闸的通知
 * 正文（job id / exit / 时长 / 日志路径 / 头尾预览 ≤1200 token，全文在文件里）当一条消息投进
 * 该会话并**起一轮 run**。与 `src/ask-answer-delivery.ts` 同一条准入链
 * （`AgentService.admit` → body mailbox → scheduler），不新造 RPC。
 *
 * 二选一，绝不两个都送：插件在收口那一刻先问这个出口，返回 true 就自己标 `announced`
 * （hook 永不再注入）；返回 false 则不标，hook 兜底（结果不丢，退回「等下一次 run」）。
 * 所以这里的每一次失败都必须**返回 false**、不许抛、不许重试 —— 重试会变成第二条投递。
 *
 * 为什么 `from` 是「成员自己」，而且能投进 private 成员：
 * `admit` 第 2 步是 `registry.canView(record, from)` —— private 成员只放行 `owner`，
 * 而运行期**没有自己的 principal**：`system` / `human` 会被 `isHumanPrincipal` 认成人类，
 * 顺手解开 0.55 的硬错误闸（正是那次事故的形状），一个都不能借。
 * 0.55 的做法是给 `AdmitInput.origin` 加一个 `bash_job`（与 `ask_answer` 同级）：
 * **跳过 canView**（这不是「谁能驱动这个成员」，而是它自己的作业回报它自己），
 * 但**不是人类**（不落 `unblockBodies`、不受停机 fence 的人类分支约束），
 * 消息照常进目标 body 的 inbox / mailbox、照常走预算闸（自投递也可能成环，闸要留）。
 * 于是 `from` 可以用真正的运行期身份 —— 起这条作业的那个成员 —— 不再借归属者。
 */

import type { AgentService } from '../../packages/agent/src/index';
import type { Logger } from '../../packages/core/src/index';
import {
  type AsyncBashCompletion,
  type AsyncBashJobStart,
  getAsyncBashLimits,
  registerAsyncBashCompletionSink,
  registerAsyncBashMuteGate,
  registerAsyncBashStartSink,
} from '../../plugins/tools/basic-tools/src/index';
import { isSubscriptionMuted } from './subscription-mute-bridge';

/**
 * 同时在途的投递上限：与插件侧生效的并发上限（`getAsyncBashLimits().maxAsyncJobs`，
 * 缺省 16，可配 basic-tools max_async_jobs）同源 —— 不存第二份数值（0.58 用户裁定#8）。
 *
 * 为什么要有：admit 会起 run，run 有预算。超限时直接返回 false（交给 hook 兜底），
 * 而不是排队 —— 排队会让「作业完成」和「模型看到结果」之间的延迟无上界。
 * 拒绝档仍原位回写占位卡（quiet 留档视觉，不起 run）——卡不恒 running（q-job-inflight-reject）。
 */

/** 装配依赖：admit + identify + 占位插入 / 原位完成四个口（不把整个 AgentService 契约绑进来）。 */
export type BashJobDeliveryDeps = {
  service: Pick<AgentService, 'admit' | 'identify' | 'insertAsyncPlaceholder' | 'completeAsyncJob'>;
  logger?: Logger;
};

/**
 * 注册唤醒投递 + 起作业占位。返回注销函数（宿主收口时调；进程级单槽，重复注册后者取代前者）。
 *
 * q-inbox-admit-restore（恢复正文 admit 投递，废 synthetic wake）：
 * - **起作业**：往 inbox 插一条 running 占位回调卡（科技蓝、不可消费、沉底），jobId 为键。
 * - **完成**：`completeAsyncJob` 按 jobId **原位更新占位**（running→done/failed，卡片视觉），
 *   并把结果**另落一条正常可消费条目**走 dispatchInbox 收口链 —— idle → 队头直投成正文
 *   run；busy → 留队列 + noticeDirty，settleHandle 补投。占位卡自此只管视觉（quiet 留档）。
 *   无占位（未起过 / 已被裁 / 无 inbox）时退回既有 admit 投递（结果不丢）；
 *   占位已终态（'already_final' 幂等拒绝）视为已投递，不退回 admit（F2，防重复投递）。
 */
export function registerBashJobDelivery(deps: BashJobDeliveryDeps): () => void {
  // q-sub-unify-p2 M3d（D10）：bash-job:* 静音闸——与投递同生命周期注册/注销。
  // 镜像桥同步查询（空镜像=on fail-open）；插件侧 deliverAsyncNotice / hook 兜底同查。
  const unregisterMuteGate = registerAsyncBashMuteGate((sessionId) =>
    isSubscriptionMuted(sessionId, 'bash-job:*'),
  );
  // 起作业占位（fire-and-forget）：插入失败只记日志，完成时退回 admit 旧路径。
  const unregisterStart = registerAsyncBashStartSink(async (start: AsyncBashJobStart) => {
    try {
      // bash 是通用占位机制的首个消费者（kind='bash'）；命令/pid/日志路径放 kind 专属 payload。
      const inserted = await deps.service.insertAsyncPlaceholder({
        kind: 'bash',
        jobId: start.jobId,
        sessionId: start.sessionId,
        startedAt: start.startedAt,
        summary: `[bash job ${start.jobId}] running: ${start.command}`,
        payload: {
          command: start.command,
          log_path: start.logPath,
          ...(start.pid !== undefined ? { pid: start.pid } : {}),
        },
      });
      deps.logger?.debug('agent.bash_job.placeholder', {
        job_id: start.jobId,
        session_id: start.sessionId,
        inserted,
      });
    } catch (error) {
      deps.logger?.warn('agent.bash_job.placeholder_failed', {
        job_id: start.jobId,
        session_id: start.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  let inflight = 0;
  const unregisterCompletion = registerAsyncBashCompletionSink(
    async (completion: AsyncBashCompletion) => {
      if (inflight >= getAsyncBashLimits().maxAsyncJobs) {
        deps.logger?.warn('agent.bash_job.delivery_skipped', {
          job_id: completion.jobId,
          reason: 'inflight_limit',
        });
        // q-job-inflight-reject：拒投档卡回写——占位卡原位更新 done/failed（quiet 留档，
        // 复用静音档同款 completeAsyncJob quiet 回写：只改卡片视觉，不插结果条目、不 wake、
        // 不 dispatchInbox ⇒ 不起 run，投递并发闸的预算语义不变）。仍返回 false 交 hook
        // 兜底注入结果（宁可晚到不可不到）；此前直接 return false 占位卡恒 running，
        // 只能等下次启动 reconcileAsyncJobs 当孤儿标 lost（有疤卡）。回写失败只记日志，
        // 不改拒绝判定（出口失败绝不影响作业本身，与全链同口径）。
        try {
          const filled = await deps.service.completeAsyncJob({
            jobId: completion.jobId,
            sessionId: completion.sessionId,
            status:
              completion.timedOut || (completion.exitCode !== null && completion.exitCode !== 0)
                ? 'failed'
                : 'done',
            content: completion.content,
            endedAt: Date.now(),
            payload: { exit_code: completion.exitCode },
            quiet: true,
          });
          deps.logger?.debug('agent.bash_job.reject_card_filled', {
            job_id: completion.jobId,
            session_id: completion.sessionId,
            placeholder_filled: filled,
          });
        } catch (error) {
          deps.logger?.warn('agent.bash_job.reject_card_failed', {
            job_id: completion.jobId,
            session_id: completion.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return false;
      }
      inflight += 1;
      try {
        // q-sub-unify-p2 M3d（D10）：静音 ⇒ 占位卡照旧原位更新（quiet 留档），不 wake
        // 不 dispatch；无论有无占位都返回 true（标 announced，hook 永不注入；无占位时
        // 结果只留日志文件，不 admit）。作业本身/日志/预算闸语义零变化。
        if (completion.muted === true) {
          const filled = await deps.service.completeAsyncJob({
            jobId: completion.jobId,
            sessionId: completion.sessionId,
            status:
              completion.timedOut || (completion.exitCode !== null && completion.exitCode !== 0)
                ? 'failed'
                : 'done',
            content: completion.content,
            endedAt: Date.now(),
            payload: { exit_code: completion.exitCode },
            quiet: true,
          });
          deps.logger?.debug('agent.bash_job.muted_archived', {
            job_id: completion.jobId,
            session_id: completion.sessionId,
            placeholder_filled: filled,
          });
          return true;
        }
        // 先试原位更新占位 + 结果独立条目投递（completeAsyncJob 内收口）：
        // 成功 = 结果已落 inbox（占位卡视觉 + 可消费投递条目），标 announced。
        const filled = await deps.service.completeAsyncJob({
          jobId: completion.jobId,
          sessionId: completion.sessionId,
          status:
            completion.timedOut || (completion.exitCode !== null && completion.exitCode !== 0)
              ? 'failed'
              : 'done',
          content: completion.content,
          endedAt: Date.now(),
          // kind 专属 payload：bash 填退出码（机制层不解释，原位合并进占位 payload）。
          payload: { exit_code: completion.exitCode },
        });
        if (filled === 'already_final') {
          // 幂等拒绝（q-bash-async-duplicate-fix F2）：占位已终态（done/failed/已消费）
          // ⇒ 该作业结果已投递过。视为已投递（标 announced），绝不退回 admit 再插一条
          // UUID 消息 / 起新 run —— 此前 false 的语义歧义（「无占位」vs「已完成」）让
          // 第二源事件穿透成重复投递。「无占位→admit」兜底语义保留（下方 false 分支）。
          deps.logger?.debug('agent.bash_job.already_final', {
            job_id: completion.jobId,
            session_id: completion.sessionId,
          });
          return true;
        }
        if (filled) {
          deps.logger?.debug('agent.bash_job.placeholder_filled', {
            job_id: completion.jobId,
            session_id: completion.sessionId,
            exit_code: completion.exitCode,
            timed_out: completion.timedOut,
          });
          return true;
        }
        // 无占位：退回既有 admit 投递（新插一条 inbox input + run），结果不丢。
        return await deliver(deps, completion);
      } catch (error) {
        // 任何意外都收敛成 false：出口失败只是退回 hook，绝不影响作业本身。
        deps.logger?.warn('agent.bash_job.delivery_failed', {
          job_id: completion.jobId,
          session_id: completion.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      } finally {
        inflight -= 1;
      }
    },
  );

  return () => {
    unregisterStart();
    unregisterCompletion();
    unregisterMuteGate();
  };
}

/**
 * 真正投一次：先按「自己」投，被可见性闸门拦下时退到「归属者」。
 *
 * `member_not_visible` 是 canView 抛的、抛在**任何副作用之前**（admit 的第 2 步，早于 body /
 * mailbox），所以这一档失败后重投不会留下半条消息。其余错误（预算 / 停机 / 成员已关）
 * 直接收口返回 false —— 换一个发送者不解决这些问题，重投只会刷一堆必然失败。
 */
async function deliver(
  deps: BashJobDeliveryDeps,
  completion: AsyncBashCompletion,
): Promise<boolean> {
  const startedAt = Date.now();
  const member = await deps.service.identify(completion.sessionId);
  if (member === undefined) return false;

  // `from` = 真正起这条作业的那个成员（它就是这条会话的持有者）：
  // 「它自己的后台作业回报它自己」。不借 `human` / `system`（那会被 isHumanPrincipal
  // 认成人类，顺手解开 0.55 的硬错误闸）；也不借归属者 —— 有了 `origin: 'bash_job'`
  // 之后 admit 会跳过 canView，所以不需要谁来「代表」它。
  const from = member.id;
  try {
    deps.logger?.debug('agent.bash_job.delivering', {
      job_id: completion.jobId,
      session_id: completion.sessionId,
      from,
      waited_ms: Date.now() - startedAt,
    });
    const result = await deps.service.admit({
      content: completion.content,
      agent_id: member.id,
      session_id: completion.sessionId,
      from,
      channel: 'direct',
      origin: 'bash_job',
    });
    deps.logger?.debug('agent.bash_job.delivered', {
      job_id: completion.jobId,
      session_id: completion.sessionId,
      agent_id: member.id,
      from,
      run_id: result.run_id,
      status: result.status,
      exit_code: completion.exitCode,
      timed_out: completion.timedOut,
      elapsed_ms: completion.elapsedMs,
      waited_ms: Date.now() - startedAt,
    });
    return true;
  } catch (error) {
    // 一次投递、一次判定：不换发送者重试（重试 = 可能出现第二条投递）。
    // 失败就返回 false 交给插件侧的 notice hook 兜底（结果不丢，只是退回「等下一次 run」）。
    deps.logger?.warn('agent.bash_job.delivery_failed', {
      job_id: completion.jobId,
      session_id: completion.sessionId,
      from,
      code: errorCodeOf(error),
      waited_ms: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** `AgentError.code`（不 import 类：只读一个字符串字段，避免把错误类型绑进装配层）。 */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}
