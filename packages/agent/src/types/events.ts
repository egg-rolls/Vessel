/**
 * 成员事件 / 事件监听 / peer-stop 与 human-distress 信号契约。
 * W1-4 纯移动自 types.ts（L1518-1631），零行为变更。
 */

import type { Usage } from '@vessel-agent/core';
import type { MemberPresence, MemberState, MemberVisibility } from './member.js';
import type { CreateSeed } from './session.js';

/** 一轮的结局；缺省 completed */
/** q-restart-p2a：'interrupted' = 安全点暂停（run.paused；重启后 auto-resume 续同一 run）。 */
export type TurnOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** 成员事件（开放字符串；字段 snake_case） */
export interface AgentEvent {
  type: string;
  agent_id: string;
  session_id?: string;
  parent_id?: string;
  /** 成员可见性（/agents Self Card 用；spawned 等身份事件必带） */
  visibility?: MemberVisibility;
  /** 成员名（可选） */
  name?: string;
  /** 所属 Team（0.19 S3；unbound / system 事件可能缺省） */
  team_id?: string;
  /** 调用者 id（仅 `agent.spawned`；不持久化） */
  spawned_by?: string;
  /** CREATE-0.39：`agent.spawned` 带来源时的源 agent id（wire snake_case） */
  source_agent_id?: string;
  /** CREATE-0.39：种子方式（有来源创建） */
  seed?: CreateSeed;
  /** CREATE-0.39：请求的保留边界 / 实际复制条数 */
  keep_messages?: number;
  copied_messages?: number;
  keep_projected?: number;
  /** CREATE-0.39：`session.created` 的 new / source 两侧 */
  side?: 'new' | 'source';
  /** CREATE-0.39：文件回滚入口（仅 sessions.create mode=both） */
  mode?: 'conversation' | 'both';
  files_restored?: number;
  files_skipped?: number;
  /** 会话分组（0.19 S4；system 事件可能缺省） */
  conversation_id?: string;
  /** 本轮 usage（run.* 终态由 core 事件携带，AgentEvent 不再填） */
  usage?: Usage;
  /** 已废弃：0.27 删除 `agent.reply.posted`，AgentEvent 不再携带正文 */
  content?: string;
  state?: MemberState;
  /** 进程内 presence（agent.stale / agent.resumed 等生命周期事件） */
  presence?: MemberPresence;
  /** 当前 ExecutionUnit epoch（agent.resumed） */
  epoch?: number;
  /** rotate：旧 / 新 Binding 的 session */
  from_session_id?: string;
  to_session_id?: string;
  /** 事件所属 ExecutionUnit（旧轮终态 / retired / reply.stale） */
  body_id?: string;
  /** 旧 ExecutionUnit 轮末终态标记 */
  stale?: boolean;
  /**
   * B′（0.52）：退役时仍在 in-flight 的那一轮 run id（rotate 交棒轮）。
   *
   * 只在 `reason === 'rotation'` 的 `agent.retired` 上携带：交棒轮是合法收尾，
   * 消费方（TeamService）据此把「自己交棒的那一轮」与「真迟到的旧轮」区分开，
   * 只 fence 后者。
   */
  retired_during_run_id?: string;
  /**
   * q-rotate-auto-follow：rotation 档 `agent.retired` additive 携带的新 primary session id。
   *
   * 只在 `reason === 'rotation'` 且退役时刻能取到 primary binding 时携带（取不到不带，
   * fail-closed 不猜）；close / TTL 回收等其它 reason 一律不带。retired 本就投递到旧会话
   * 订阅者（会话等值过滤天然满足），补这个字段让「正在看旧会话的人」拿到新会话事实，
   * 前端据此做自动跟随（apps/web/src/app/rotate-follow.ts）。过滤契约零改动。
   */
  new_session_id?: string;
  message_id?: string;
  /** 消息来源（queued 事件） */
  from?: string;
  /** 事件目标（`agent.create.failed` / `agent.session.activated` 等；与 from 成对） */
  to?: string;
  tool?: string;
  outcome?: TurnOutcome;
  reason?: string;
  request_id?: string;
  decision?: 'allow' | 'deny';
  ts: number;
}

/** 事件监听器；抛错会被隔离，不影响服务行为 */
export type AgentEventListener = (event: AgentEvent) => void;

/**
 * 成员停下 / 被关闭的四种结局（装配层 peerStops 端口的载荷）。
 */
export type PeerStopKind = 'completed' | 'failed' | 'cancelled' | 'closed';

/**
 * 一条「成员真的停了」的变更。
 *
 * 由 AgentService 产出（它判「真的停了」：终态后没有新消息 / 新 run / rotate 窗口），
 * 由装配层的 peer-notice router 转成一条定向到父 session 的 runtime.notice
 * （scope agent，★D5 统一 agent 词）：合并、延迟窗口、每轮一条都在 router 里。
 *
 * peer 成员（owner=self、无 parent）没有父级，不产生变更。
 */
export interface PeerStopChange {
  /** 注入目标：父成员当前 primary body 的 session id */
  parent_session_id: string;
  agent_id: string;
  /** 展示名（有就用，否则用 id） */
  name?: string;
  kind: PeerStopKind;
  /** 失败原因（一行原文；展示时优先取稳定 code） */
  error?: string;
}

/** 装配层注入的成员停下通知端口；缺省不报（纯内存 / 测试）。 */
export type PeerStopSink = (change: PeerStopChange) => void;

/**
 * 装配层注入的人类求救投递端口（q-distress-message 顶层 fallback）。
 *
 * 把遇难求救写进面向人类的本机 Team 日志（`to:['human']`、零 dispatch）。
 * `from` = 遇难 agent id（自身身份）；`teamId` = 遇难者所在 Team，缺省由装配层
 * 解析默认 Team。投递失败抛错（service 记日志，不覆盖原始 run 错误）。
 */
export type HumanDistressSink = (input: {
  from: string;
  content: string;
  teamId?: string;
}) => Promise<void>;
