/**
 * 消息发送 / 派发 IO 契约。
 * W1-4 纯移动自 types.ts（L1113-1238），零行为变更。
 */

import type { MessageRef, RunTrigger } from '@vessel-agent/core';

/** 发送参数；`to` 可传成员 id 或 session id */
export interface SendInput {
  to: string;
  /** `interrupt + message_id` 时可为空：正文取自 inbox 里的既有消息。 */
  content: string;
  /** 发送者；缺省 DEFAULT_OWNER，private 成员只有 owner 能寻址 */
  from?: string;
  /** 会话分组；缺省由入口生成（0.19 S4） */
  conversation_id?: string;
  /**
   * 0.32-D：取消目标 body 当前 active run（reason `interrupt`），把本次消息
   * （或 `message_id` 指定的 inbox 消息）作为下一条输入，排在现有队列之前。
   */
  interrupt?: boolean;
  /** 指定要优先投递的 inbox 消息 id（无需重复 content；必须与 interrupt 同用）。 */
  message_id?: string;
  /**
   * 0.41 wire 别名： `notify: true` ≡ inbox 的 **wake 投递模式**（只追加 inbox unread
   * 并发一次摘要 wake；不 hold / submit / consume）。内部一律转成投递模式再走链路。
   */
  notify?: boolean;
  /**
   * q-error-e2 §3.7（仅内部装配，不暴露为 wire 参数）：RPC 触发的 run correlation。
   * 普通 send 透传进 admit → run.started；notify（wake）随 inbox 条目落盘，
   * 队头直投 / 重启恢复原样带回（q-wakedelivery-triggered-by）。interrupt 不带
   * （重投既有消息时由条目自带的 correlation 带回）。
   */
  triggered_by?: RunTrigger;
}

/** 批量发送 */
export interface SendBatchInput {
  messages: SendInput[];
}

/**
 * dispatch：统一入口。`to` 可为 id / session_id / 唯一 name。
 * 与 strict `send` 的区别：gone 成员会先 resume，rotating 成员先排队。
 */
export interface DispatchInput {
  to: string;
  /** urgent + message_id 时可省 / 为空：正文取自既有 inbox 消息。 */
  content: string;
  /**
   * 附件引用（0.52，additive；内部透传，不扩 wire）：只有路径与种类。
   * 与 `AdmitInput.refs` 同一份形状，最终都写成 core `Message.refs`。
   */
  refs?: MessageRef[];
  from?: string;
  /** 会话分组；缺省生成（0.19 S4） */
  conversation_id?: string;
  /**
   * 显式 origin team（TeamService.post 用）；与已存 conversation 的 team 不一致时拒绝。
   * 成员 send / reply / owner dispatch 不传，由发送者或目标推导。
   */
  origin_team_id?: string;
  /**
   * 来源 Team 日志条目的 message_id（仅内部装配，TeamService.post 填）。
   * 透传进 admit → inbox 条目落盘，供「编辑 / 删除 team 消息」级联消费收件箱副本。
   */
  team_message_id?: string;
  /**
   * 本次投递是否允许在 resume 失败后自动创建新 Agent。
   * 缺省看 team policy `allowAutoCreate`（默认关闭）；显式值覆盖 policy。
   */
  allow_auto_create?: boolean;
  /** 0.41：urgent（取消 active 并重投到队首）。 */
  interrupt?: boolean;
  /**
   * 0.41 wire 别名： `notify: true` ≡ inbox 的 **wake 投递模式**（只追加 inbox unread +
   * 摘要唤醒）；与 interrupt 互斥。
   */
  notify?: boolean;
  /** 0.41：与 interrupt 同用时优先投递既有 inbox 消息。 */
  message_id?: string;
  /** 0.41：内部（非 wire、非持久）调用者 session / run；tool / TeamService 填充。 */
  origin_session_id?: string;
  origin_run_id?: string;
  /** 0.41：内部（非 wire、非持久）一次 messages 数组的 wake 边计数 key。 */
  batch_key?: string;
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 由 agents.dispatch handler / TeamService.post 从 ctx.request_id + ctx.method 构建；
   * input 透传进 admit → run.started.triggered_by；wake（notify）随 inbox 条目落盘，
   * 队头直投 / 重启恢复原样带回（q-wakedelivery-triggered-by；E2 同款 additive，缺省逐字节不变）。
   */
  triggered_by?: RunTrigger;
}

/** dispatch 结果：queued 表示已入队；notified 表示 wake 投递成功；rejected 是明确拒绝 */
export type DispatchResult =
  | {
      status: 'queued';
      message_id: string;
      resolved_to: string;
      resolution: 'live' | 'resumed' | 'rotating' | 'created';
      /** 0.19 S4；实现始终返回，类型保持 additive */
      conversation_id?: string;
    }
  | {
      status: 'notified';
      message_id: string;
      resolved_to: string;
      conversation_id: string;
      wake: boolean;
      /**
       * R-02 第二阶段（additive，只有 wake/notify 投递带）：这次投递在**执行侧**的代价。
       *
       * - `'started'`：目标空闲 ⇒ 队头直投当场起了一轮 run ＝ **一次完整模型调用**；
       * - `'queued'`：目标忙 / 直投被拒 ⇒ 正文留在队列，等当前 run 收口（settle）或
       *   下一次重投时**仍会**起一轮 —— `wake:false` 不等于「零成本」，只是延后；
       * - `'none'`：队列里没有可直投条目（全是 quiet 留档 / 空正文）⇒ 不起 run。
       *
       * wire 语义一字不动（`notify` 仍是「投一条消息并按 wake 模式投递」）：本字段只把
       * 「这一次要不要烧一轮 LLM」从隐式副作用变成调用方读得到的显式事实（用户裁：
       * 成本面留给调用方决策，不设服务端闸）。
       */
      model_turn?: 'started' | 'queued' | 'none';
      resolution: 'live' | 'gone';
    }
  | {
      status: 'rejected';
      code:
        | 'agent_left'
        | 'member_stale'
        | 'invalid_input'
        | 'resume_failed'
        | 'auto_create_failed'
        | 'auto_create_not_allowed'
        | 'team_full'
        | 'team_frozen'
        | 'not_visible'
        | 'budget_exceeded'
        | 'budget_unavailable'
        | 'conversation_team_mismatch'
        /**
         * 0.52 S1a：node 正在优雅退出且没有 durable inbox 可排队 ⇒ 明确可重试，
         * 不要落到 resume_failed（那会让调用方以为 agent 有问题）。
         */
        | 'node_draining';
      reason: string;
    };
