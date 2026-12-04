/**
 * 唤醒重连触发器（q-mobile-ux-p1 D5）：手机锁屏 / 切后台 / 网络切换后 WS 被系统
 * 掐断，退避定时器可能正卡在 8s 档——`online` / 回前台事件到达时立即调既有
 * `retry()`（probeThenConnect 即时探测），不让用户盯着「正在重连」干等。
 *
 * 语义边界（设计稿 §5.5，逐条照守）：
 * - **复用 retry 单源**（L-019）：不新写重连函数、不另立定时器。成功 ⇒ hello
 *   分支既有 attempt 归零（connection-handlers）；失败 ⇒ 既有退避循环继续。
 * - **grace 逐字保留**：本钩子不碰 link-status——2s 内恢复用户全程无感。
 * - **终态不自动重试**：鉴权（tokenError / 4401）、Origin / 会话被拒
 *   （sessionInvalid session/origin）、协议终态关码（classifyCloseCode）须用户行动。
 * - **在途闸**：connectionState==='connecting' 时跳过（client.connect 本身已有
 *   在途合并语义，protocol.ts；这里再挡一层避免重复 probe fetch）。
 * - **防抖**：online 与 visibilitychange 可能同窗到达（解锁瞬间），同一 2s 窗
 *   至多一次探测。
 * - 可见状态零新增：探测中 / 失败提示全走既有 shell-stale chip（more-meta 已随 More 退役删除）。
 */
import { useEffect, useRef } from 'react';
import type { ConnectionState } from './client';
import { classifyCloseCode } from './reconnect';
import type { GatewayRpcBlock } from './session-invalid';

/** 同一唤醒窗内至多一次探测（online + visibilitychange 解锁瞬间可能同时到达）。 */
const WAKE_DEBOUNCE_MS = 2000;

export interface WakeReconnectInput {
  connectionState: ConnectionState;
  canConnect: boolean;
  tokenError: string | null;
  sessionInvalid: GatewayRpcBlock | null;
  closeCode: number | null;
  retry: () => void;
}

export function useWakeReconnect(input: WakeReconnectInput): void {
  // 事件回调读最新事实：监听器只挂一次，不随连接状态重建。
  const inputRef = useRef(input);
  inputRef.current = input;
  const lastWakeRef = useRef(0);

  useEffect(() => {
    const wake = (): void => {
      const { connectionState, canConnect, tokenError, sessionInvalid, closeCode, retry } =
        inputRef.current;
      // 无连接意图 / 已连上 / 正在建连（在途）⇒ 不需要唤醒探测。
      if (!canConnect || connectionState === 'open' || connectionState === 'connecting') return;
      if (connectionState === 'idle') return;
      // 终态须用户行动：鉴权 / Origin / 会话 / 协议关码，不自动重试。
      if (tokenError !== null) return;
      if (sessionInvalid !== null && sessionInvalid.kind !== 'connection') return;
      if (closeCode !== null && classifyCloseCode(closeCode).kind === 'terminal') return;
      const now = Date.now();
      if (now - lastWakeRef.current < WAKE_DEBOUNCE_MS) return;
      lastWakeRef.current = now;
      retry();
    };
    const onVisibility = (): void => {
      if (!document.hidden) wake();
    };
    window.addEventListener('online', wake);
    // pageshow：iOS PWA standalone 从 bfcache 恢复（与主题自愈同款事件源，并列不合并）。
    window.addEventListener('pageshow', wake);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}
