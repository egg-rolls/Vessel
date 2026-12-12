/**
 * agentInbox 端口（q-subscription-wake-wiring）。
 *
 * 目的：给 `doc-subscription` 插件一条**in-process** 的 inbox 投递＋run 态读取通道，
 * **复用既有 `agents.send` 同一条准入**（`AgentService.admit`，`strict:true` 即 agents.send 语义），
 * **不新增 RPC 方法／权限档／错误码语义**，不 spawn CLI（真 run 已抓过 Windows `bun.exe` 下
 * `/mnt/d/…` ENOENT 的坑）。
 *
 * 缺省不注入到插件配置 ⇒ 插件侧没有 `WakeInbox` ⇒ 与今天逐字一致（零回归）。
 * 端口里留一份 `recent()` **只读**快照 `{at,target,body,message_id,status}`（W3 对账用），
 * **不**改 `WakeInbox.deliver` 签名。
 *
 * @module vessel/agent-inbox-port
 */
import type { ExecutionUnitStatus } from '../../packages/agent/src/types/member';
import { currentAgentService } from './agent-events-bridge';

/**
 * run 态（PM 硬线）：**只允许闸门既有词表里的四值**，不给 `WakeTargetState` 加新枚举
 * （× `unknown`）。读不到 ⇒ `undefined`，由探针映射成 `'running'`（busy fail-closed）。
 */
export type AgentInboxState =
  | 'idle'
  | 'running'
  | 'waiting_permission'
  | 'closed'
  /** 有 body 且 state 落在四值之外 ⇒ 确实结束过（会话休眠） */
  | 'completed'
  /** `bodies()` 为空 ⇒ 没有 body（成员没跑过/body 已回收） */
  | 'gone'
  /** 端口未绑定／`bodies()` 抛错 ⇒ 未知；**由映射层落 busy，`unknown` 不进 `WakeTargetState`** */
  | 'unknown';

export interface AgentInboxDelivery {
  at: number;
  target: string;
  body: string;
  message_id?: string;
  status?: string;
  ok: boolean;
  code?: string;
}

export interface AgentInboxPort {
  send(
    target: string,
    body: string,
    meta?: unknown,
  ): Promise<{ ok: boolean; message_id?: string; status?: string; code?: string }>;
  /**
   * run 态（F3 表）：只把**确实结束过**的判 `completed`；`bodies()` 空 ⇒ `gone`；
   * 未绑定/抛错 ⇒ `unknown`。`unknown` 由装配层映射成 `'running'`（busy），
   * **不把 `'unknown'` 泄进 `WakeTargetState`**。
   */
  stateOf(target: string): Promise<AgentInboxState>;
  /** 只读：最近一次投递快照。 */
  recent(): AgentInboxDelivery | undefined;
}

let lastDelivery: AgentInboxDelivery | undefined;

export const agentInboxPort: AgentInboxPort = {
  async send(target, body) {
    const service = currentAgentService();
    if (service === undefined) {
      lastDelivery = { at: Date.now(), target, body, ok: false, code: 'agent_inbox_unbound' };
      return { ok: false, code: 'agent_inbox_unbound' };
    }
    try {
      // 与 `agents.send` 同一条准入（strict:true = 不自动恢复 gone 成员）
      const res = await service.admit({
        content: body,
        agent_id: target,
        from: 'doc-subscription',
        channel: 'direct',
        strict: true,
      });
      const ok = res.status !== 'deferred' && res.status !== 'failed' && res.status !== 'cancelled';
      lastDelivery = {
        at: Date.now(),
        target,
        body,
        ...(res.message_id !== undefined ? { message_id: res.message_id } : {}),
        status: res.status,
        ok,
      };
      return {
        ok,
        ...(res.message_id !== undefined ? { message_id: res.message_id } : {}),
        status: res.status,
      };
    } catch (error) {
      lastDelivery = {
        at: Date.now(),
        target,
        body,
        ok: false,
        code: (error as Error).message.slice(0, 120),
      };
      return { ok: false, code: (error as Error).message.slice(0, 120) };
    }
  },

  async stateOf(target) {
    const service = currentAgentService();
    if (service === undefined) return 'unknown';
    try {
      const bodies: ExecutionUnitStatus[] = await service.bodies(target);
      const body = bodies.find((b) => b.primary) ?? bodies[0];
      if (body === undefined) return 'gone'; // 没 body ⇒ 不是「跑完了」
      switch (body.state) {
        case 'idle':
        case 'running':
        case 'waiting_permission':
        case 'closed':
          return body.state;
        default:
          return 'completed'; // 四值之外 ⇒ 确实结束过
      }
    } catch {
      return 'unknown'; // 读不到 ⇒ 未知（映射层落 busy）
    }
  },

  recent() {
    return lastDelivery;
  },
};

/** 形状守卫（插件侧用；端口缺省不注入 ⇒ false）。 */
export function isAgentInboxPort(value: unknown): value is AgentInboxPort {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { send?: unknown }).send === 'function' &&
    typeof (value as { stateOf?: unknown }).stateOf === 'function'
  );
}
