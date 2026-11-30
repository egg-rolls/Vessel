/**
 * 消息页统一优先级比较器（q-message-card-priority-sort P1，用户裁定 D1=A / D2=升序）。
 *
 * 单源：tier 判据只吃 interactions 注册表的结构化字段（kind / mode / salience），
 * 不解析线格式文本，也不接 env-notice 模型注入面词表（DEFAULT_ENV_CADENCE /
 * ENV_INFO_SCOPES / NOTICE_SCOPE_PRIORITY 是另一域，禁跨面派生）。零服务端改动：
 * 排序是纯展示投影，投递顺序仍由服务端队头决定。
 *
 * 射程（R1，面内单源）：本切片只有消息页的**簇间序**消费它；簇内序保持与
 * Composer 槽位同源（cluster.ts compareItems ↔ pending-permissions.ts compareSeed，
 * D7 槽位不跟改）；inbox 面对齐是 P2 候（inbox-unify 时序），不在本切片接入。
 */
import type { AskUserRequest, NotifyRequest, PermissionRequest } from '../../gateway/types';

/**
 * 三类消息的最小结构化投影：比较器只看得见这些字段（Pick 收窄输入，
 * 防误消费正文 / 线格式文本；完整请求对象结构上可直接赋给它）。
 */
export type MessageLike =
  | { kind: 'permission'; request: Pick<PermissionRequest, 'requestId' | 'requestedAt'> }
  | { kind: 'ask'; request: Pick<AskUserRequest, 'requestId' | 'requestedAt' | 'mode'> }
  | { kind: 'notify'; request: Pick<NotifyRequest, 'requestId' | 'requestedAt' | 'salience'> };

/**
 * 动作阻塞度 tier（D1=A，高 → 低）：
 * permission（run 阻塞等裁决）> ask-sync（run 阻塞等答）> ask-async（run 已结束
 * 仍可答，答案起新 run）> notify-high > notify-normal。「卡着 run 的」最急。
 * ask mode 缺省 = sync、notify salience 缺省 = normal（与注册表口径一致）。
 */
export function messagePriorityTier(item: MessageLike): number {
  switch (item.kind) {
    case 'permission':
      return 0;
    case 'ask':
      return item.request.mode === 'async' ? 2 : 1;
    case 'notify':
      return item.request.salience === 'high' ? 3 : 4;
  }
}

/**
 * tier → requestedAt 升序（D2：等最久在前，防老请求饿死；通知区原「降序」废除，
 * 行为变化用户已认可）→ requestId 稳定兜底（全局唯一 ⇒ 全序，排序结果确定）。
 */
export function compareMessagePriority(left: MessageLike, right: MessageLike): number {
  const tier = messagePriorityTier(left) - messagePriorityTier(right);
  if (tier !== 0) return tier;
  const at = left.request.requestedAt - right.request.requestedAt;
  if (at !== 0) return at;
  if (left.request.requestId === right.request.requestId) return 0;
  return left.request.requestId < right.request.requestId ? -1 : 1;
}
