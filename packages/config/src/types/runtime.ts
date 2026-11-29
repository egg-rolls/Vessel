/**
 * 运行时域配置：host / scheduler / lease / MCP / durable / kanban / evals / feishu。
 * W1-4 纯移动自 types.ts（L415-533），零行为变更。
 */

/** Host 配置（节点身份；无开关，节点始终存在） */
export interface HostConfig {
  /** nodeId 唯一来源；缺省进程内生成 */
  nodeId?: string;
  /**
   * 节点展示名（0.25）；缺省按 hostname 派生。
   * 只影响展示，寻址 / 去重仍用 `nodeId`。
   */
  nodeName?: string;
}

/** Scheduler 配置（所有 agent/body 都经同一 scheduler，始终生效） */
export interface SchedulerConfig {
  /** 全局 FIFO 并发上限（默认 1） */
  maxConcurrency?: number;
  /** 队列上限（默认 100） */
  maxQueueSize?: number;
  /** 同一 body 串行（默认 true） */
  perBodySerial?: boolean;
}

/**
 * Lease 配置（0.34 两级租约）。
 *
 * 约束：`ttlMs > renewMs`，且 `renewMs >= 1000`、`ttlMs >= renewMs + 1000`。
 * 缺省消费 `DEFAULT_LEASE_OPTIONS`；除默认值外不硬编码。
 */
export interface LeaseConfig {
  /** 租约 TTL 毫秒（默认 30000） */
  ttlMs?: number;
  /** 续租间隔毫秒（默认 10000） */
  renewMs?: number;
}

/** MCP server 配置（0.3；`mcp_servers` map 的值，键为 server 名） */
export interface McpServerConfig {
  /** 传输方式；stdio 必填 command，http 必填 url */
  transport: 'stdio' | 'http';
  /** stdio：启动命令 */
  command?: string;
  /** stdio：命令参数 */
  args?: string[];
  /** stdio：子进程环境变量 */
  env?: Record<string, string>;
  /** http：MCP Streamable HTTP 端点 */
  url?: string;
  /** http：请求头 */
  headers?: Record<string, string>;
  /** 是否启用（默认 true）；false 时仍出现在 MCP 状态快照中 */
  enabled?: boolean;
  /** 建连超时毫秒（默认 10000） */
  connectTimeoutMs?: number;
  /** 单次工具调用超时毫秒（默认 60000） */
  toolTimeoutMs?: number;
  /** 工具名加 `mcp__<server>__` 前缀（默认 true） */
  toolPrefix?: boolean;
  /** 自动允许的工具原始名（前缀前、大小写敏感） */
  autoApproveTools?: string[];
}

/** Durable run 配置（0.3；默认关闭） */
export interface DurableConfig {
  /** true 才创建 RunStore 并写 checkpoint（默认 false） */
  enabled?: boolean;
  /** 后端（默认 file） */
  backend?: 'file' | 'memory';
  /** file 后端目录（默认 ~/.vessel/runs） */
  path?: string;
  /** checkpoint 时机；0.3 仅支持 iteration（每轮 tool-call 后） */
  checkpointEvery?: 'iteration';
}

/** q-kanban-view：任务看板查看器（kanban.* RPC；缺省板 = <cwd>/docs/dev/kanban/board.json） */
export interface KanbanConfig {
  /** board.json 路径（绝对或相对进程 cwd；支持 ~ 展开，装配层解析） */
  boardPath?: string;
}

/** Eval harness 配置（0.4；默认关闭、默认离线） */
export interface EvalsConfig {
  /** true 才允许 CLI eval（默认 false） */
  enabled?: boolean;
  /** suite 目录（默认 ./evals） */
  dir?: string;
  /** 报告输出目录（默认 ~/.vessel/evals） */
  outDir?: string;
  /** 配置层网络允许；仍需 CLI --allow-network（默认 false） */
  allowNetwork?: boolean;
}

/** 飞书渠道配置（0.4；默认关闭；凭据 env 优先） */
export interface FeishuConfig {
  enabled?: boolean;
  /** 环境变量 VESSEL_FEISHU_APP_ID 优先 */
  appId?: string;
  /** 环境变量 VESSEL_FEISHU_APP_SECRET 优先；永不打印 */
  appSecret?: string;
  /** 从该环境变量读取 appSecret；优先序 VESSEL_FEISHU_APP_SECRET > 本变量 > 显式 appSecret（与 doctor 同口径，P1-A1） */
  appSecretEnv?: string;
  /** 仅切换域名，不改变语义（默认 feishu） */
  domain?: 'feishu' | 'lark';
  /** 空 = 机器人所在全部会话 */
  allowedChatIds?: string[];
  /** 发言人 open_id 白名单（P1-A5，D3=a）；空 = 不限（向后兼容），非空仅列表内 open_id 可驱动 agent */
  allowedUserIds?: string[];
  /** 群聊 @ 策略（P1-A3，D6 breaking）：mention-only 只响应 @ 机器人（默认）；all 响应全部群消息（需 im:message.group_msg） */
  mentionPolicy?: 'mention-only' | 'all';
  /** 收到消息点 👀 reaction 回执（P1-A4，D4；默认 true；无权限静默降级） */
  ackReaction?: boolean;
  /** @deprecated P1-A6（D2=b）：无运行时消费（成员寻址由 id feishu_<chat_id> 承担）；保留校验兼容旧 yaml，下个大版本删除。 */
  sessionPrefix?: string;
  /** 单次回复超时毫秒（默认 300000；1..86400000） */
  replyTimeoutMs?: number;
  /** 单条回复最大字符数（默认 4000；1..100000） */
  maxReplyChars?: number;
  /** 专用 Host 成员上限（默认 8；1..64） */
  maxMembers?: number;
}
