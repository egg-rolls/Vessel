/**
 * 服务操作结果契约（send/reply/close/batch/snapshot）。
 * W1-4 纯移动自 types.ts（L1460-1516），零行为变更。
 */

import type { AdmitDeferredReason } from './lifecycle.js';
import type { MemberState } from './member.js';

/**
 * 发送结果：入队即返回，不等待一轮结束。
 *
 * 0.41 起是联合：work / urgent 为 queued；wake 投递（wire `notify:true`）为 notified。notified 分支不带
 * run / session；`state` 为让通用 send 消费方保持类型兼容而保留（wire additive）。
 *
 * q-drain-presence-strict-reject（D4，additive）：admit 回 deferred（draining / rotate /
 * stopped）时不再谎报 `queued: true` —— 消息已落盘但**没有 run、未接单**，回 deferred
 * 分支带 `reason` / `retry_after_ms`（与 AdmitResult 同口径）。调用方不要重发（重发就是
 * 两份），按 reason 等恢复链路接管。
 */
export type SendResult =
  | {
      queued: true;
      message_id: string;
      state: MemberState;
      /** 0.27 additive：本次准入的 run / body；预算 block 留在 mailbox 时仍返回 run_id */
      run_id?: string;
      session_id?: string;
    }
  | {
      queued: false;
      notified: true;
      message_id: string;
      wake: boolean;
      resolution: 'live' | 'gone';
    }
  | {
      queued: false;
      deferred: true;
      message_id: string;
      state: MemberState;
      /** 为什么现在不能接（稳定码，与 AdmitResult.reason 同口径随带，不另立默认）。 */
      reason?: AdmitDeferredReason;
      /** 仅时间可解的 reason（draining / rotate）；stopped 缺省 = 等人工动作。 */
      retry_after_ms?: number;
      session_id?: string;
    };

/** 成员回复父级的结果 */
export interface ReplyResult {
  queued: true;
  message_id: string;
  to: string;
}

/** 关闭结果；重复 close 幂等 */
export interface CloseResult {
  state: 'closed';
}

/**
 * 批量逐条结果；成功条目放在 status。
 * 0.25：失败条目可选带稳定 `code`（AgentError.code / 其它错误对象的 code），
 * 供 canonical RPC / owner 端点共用的逐条结果使用。
 */
export type BatchItemResult<T> =
  | { ok: true; status: T }
  | { ok: false; error: string; code?: string };

/** 批量结果（与输入顺序一致；单条失败不影响其它条目） */
export interface BatchResult<T> {
  results: BatchItemResult<T>[];
}

/** 快照写入选项 */
export interface AgentSnapshotOptions {
  enabled?: boolean;
  /** 合并写入窗口；缺省 0（下一轮事件循环） */
  throttleMs?: number;
  /** POSIX 权限；缺省 0o600 */
  mode?: number;
}
