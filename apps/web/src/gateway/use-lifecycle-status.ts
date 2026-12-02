import { useCallback, useEffect, useRef, useState } from 'react';
import { browserSessionStorage } from '../domains/chat/session-selection';
import {
  createLifecycleStatusMachine,
  LIFECYCLE_STORAGE_KEY,
  type LifecycleSnapshot,
  parsePersistedLifecycle,
  serializeLifecycle,
} from './lifecycle-status';
import type { GatewayClient } from './node';
import { classifyCloseCode } from './reconnect';

/**
 * 把「生命周期 overlay 状态机」接到 React 上（q-restart-notice-design §3.1）。
 *
 * 只做接线，语义全在纯模块 `lifecycle-status`（bun -e inline 断言驱动那份）：
 * 1. 建**一次**状态机（startedAt 等内部状态不能每次渲染新建）；
 * 2. 订阅 `client.onEvent` 喂 gateway.stop/restart/error 三帧（node 过滤在纯模块）；
 * 3. 连接级 hello 清除 —— 用 Provider 的 `epoch`（**只有连接级 hello 递增**，
 *    connection-handlers.ts 的 setEpoch 分支；订阅 epoch hello 不动它），等价
 *    §3.2「connection-handlers.ts:228-253 同挂点」，不重复消费 subscription.consumeHello；
 * 4. sessionStorage 读写（每次迁移落盘 / none removeItem；刷新恢复按 node origin + TTL）；
 * 5. 按 `noticeAt()` 排 watchdog 定时器（link-status 的 noticeAt 模式）。
 *
 * 后端发射面未落地前事件不存在 ⇒ overlay 永不激活（预期 dormant 态，零行为变化）。
 */
export interface LifecycleStatusBinding {
  client: GatewayClient;
  /** 当前连接目标 origin（持久化隔离 / 恢复校验）；空串 = 同源 legacy。 */
  nodeUrl: string;
  /** 当前连接 node（hello 优先，平台选择兜底）；null = 未知（宽松进）。 */
  currentNodeId: string | null;
  /** 有连接意图（canConnect）；false = 显式断开 / 无 token ⇒ 清态。 */
  active: boolean;
  /** 连接级 hello 计数（Provider epoch）；递增 = 真正连上/重连成功。 */
  epoch: number;
}

export interface LifecycleStatusApi {
  snapshot: LifecycleSnapshot;
  /** error chip 用户 dismiss（§3.5；关后网络类提示恢复既有口径）。 */
  dismiss: () => void;
}

const LIFECYCLE_EVENT_TYPES = new Set(['gateway.stop', 'gateway.restart', 'gateway.error']);

export function useLifecycleStatus(binding: LifecycleStatusBinding): LifecycleStatusApi {
  const { client, nodeUrl, currentNodeId, active, epoch } = binding;
  const [machine] = useState(() => createLifecycleStatusMachine());
  const [snapshot, setSnapshot] = useState<LifecycleSnapshot>(() => machine.snapshot());

  // 事件喂送 / 恢复校验读最新 node，不随 hello 重建订阅。
  const nodeIdRef = useRef(currentNodeId);
  nodeIdRef.current = currentNodeId;

  // 换连接上下文（client 身份变 = 换 node / 代理模式切换）⇒ 清态（§3.2）。
  // 声明在恢复 effect 之前：同一 commit 里先清后恢复，恢复的 origin 校验兜住跨 node 串读。
  // biome-ignore lint/correctness/useExhaustiveDependencies: client 是连接上下文切换的显式触发器
  useEffect(() => {
    setSnapshot(machine.reset());
  }, [machine, client]);

  // 显式断开 / 无连接意图 ⇒ 清态（overlay 按 node 隔离，不泄漏到下一次连接）。
  useEffect(() => {
    if (!active) setSnapshot(machine.reset());
  }, [machine, active]);

  // 刷新恢复（§3.4）：每个连接上下文一次；TTL / node origin 校验在纯模块 parse 层。
  // 只在 none 态接受（machine.restore）；活页面已收到事件时不会被存储覆盖。
  // biome-ignore lint/correctness/useExhaustiveDependencies: client 是连接上下文切换的显式触发器
  useEffect(() => {
    if (!active) return;
    let raw: string | null = null;
    try {
      raw = browserSessionStorage()?.getItem(LIFECYCLE_STORAGE_KEY) ?? null;
    } catch {
      // benign: 隐私模式 / 策略禁用读不到 ⇒ 等价刷新前无生命周期（纯内存降级）。
      return;
    }
    const restored = parsePersistedLifecycle(
      raw,
      { nodeUrl, nodeId: nodeIdRef.current },
      Date.now(),
    );
    if (restored !== null) setSnapshot(machine.restore(restored));
  }, [machine, client, nodeUrl, active]);

  // 事件订阅：只认三个生命周期事件名；node_id 缺省时兜底取事件顶层（events.list 形态）。
  useEffect(() => {
    return client.onEvent((event) => {
      if (!LIFECYCLE_EVENT_TYPES.has(event.type)) return;
      const data =
        event.data.node_id === undefined && event.node_id !== undefined
          ? { ...event.data, node_id: event.node_id }
          : event.data;
      setSnapshot(machine.onNotice(event.type, data, nodeIdRef.current));
    });
  }, [machine, client]);

  // 4001 平台停止关码（§4.3 P3 前端面）：分类单源 classifyCloseCode；关码是平台真发
  // 的信号（非前端推断），映射 stopping 走与事件同一迁移路径。退避重连不受影响
  // （connection-handlers 只判 terminal）。后端未发 4001 前本分支 dormant。
  useEffect(() => {
    return client.onClose((code) => {
      if (classifyCloseCode(code).kind !== 'lifecycle-stopping') return;
      setSnapshot(
        machine.onNotice(
          'gateway.stop',
          { kind: 'stop', phase: 'accepted', node_id: nodeIdRef.current, started_at: Date.now() },
          nodeIdRef.current,
        ),
      );
    });
  }, [machine, client]);

  // 连接级 hello 清除（epoch 只在连接级 hello 递增）；跳过首次挂载，避免清掉刷新恢复。
  const prevEpochRef = useRef(epoch);
  useEffect(() => {
    if (prevEpochRef.current === epoch) return;
    prevEpochRef.current = epoch;
    setSnapshot(machine.onHello());
  }, [machine, epoch]);

  // 每次迁移落盘（none removeItem）；写失败静默降级纯内存（ask-cursor-store 同口径）。
  useEffect(() => {
    try {
      const storage = browserSessionStorage();
      if (storage === null) return;
      const raw = serializeLifecycle(snapshot, nodeUrl, Date.now());
      if (raw === null) storage.removeItem(LIFECYCLE_STORAGE_KEY);
      else storage.setItem(LIFECYCLE_STORAGE_KEY, raw);
    } catch {
      // benign: 隐私模式 / 配额满 ⇒ 生命周期只在当前页面生命周期内生效。
    }
  }, [snapshot, nodeUrl]);

  // watchdog 排程（noticeAt 模式，use-link-status 同款）：到点 onWake 收口。
  // 依赖里带 snapshot 是故意的：只有它变化才重算 noticeAt 重排定时器。
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshot 是输出，但必须触发重排
  useEffect(() => {
    const at = machine.noticeAt();
    if (at === null) return;
    const timer = setTimeout(
      () => {
        setSnapshot(machine.onWake());
      },
      Math.max(0, at - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [machine, snapshot]);

  const dismiss = useCallback(() => {
    setSnapshot(machine.dismiss());
  }, [machine]);

  return { snapshot, dismiss };
}
