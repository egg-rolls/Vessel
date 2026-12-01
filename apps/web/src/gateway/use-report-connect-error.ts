import { type Dispatch, type SetStateAction, useCallback } from 'react';
import { t } from '../i18n';
import { type ConnectionState, type GatewayClient, GatewayHttpError } from './client';
import { errorMessage } from './connection-utils';
import { classifyProbeError, connectErrorText } from './reconnect';

/**
 * 宽限闸门（q-webui-connection-grace D4）：connection 类（retryable）错误在启动宽限
 * 窗内只暂存、不落 lastError、不置 'error'；terminal 类绕过闸门立即报。
 * 实现归 ConnectionProvider（deferredErrorRef + startupGrace），这里只消费谓词。
 */
export interface ConnectErrorGate {
  /** true = 窗内暂存；false = 立即 surface（已 surface 过 / hello 后 / 无连接意图）。 */
  shouldDefer: () => boolean;
  /** 暂存槽写入（同一所有者的延迟落盘，非第二份状态副本，L-030）。 */
  defer: (error: unknown) => void;
}

/** probe / connect 失败统一落到 UI 错误：鉴权 / 来源 / 网络分别给可诊断文案。 */
export function useReportConnectError(
  client: GatewayClient,
  setConnectionState: Dispatch<SetStateAction<ConnectionState>>,
  setTokenError: Dispatch<SetStateAction<string | null>>,
  setLastError: Dispatch<SetStateAction<string | null>>,
  gate?: ConnectErrorGate,
): (error: unknown) => void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: useState setters 与 React 保证稳定
  return useCallback(
    (error: unknown) => {
      // terminal/retryable 判据单源 = classifyProbeError（Q10：消手写 401/403 副本）。
      const classification = classifyProbeError(error);
      // connection 类经宽限闸门：窗内只暂存（state 由重试排程保持 connecting/reconnecting）；
      // 不传 gate = 旧行为逐字不变（全部立即落）。
      if (classification.kind === 'retryable' && gate?.shouldDefer()) {
        gate.defer(error);
        return;
      }
      // probe/connect 失败可能发生在 WS close 之前；显式落到 error，
      // 避免 UI 一直停在「正在连接」。
      setConnectionState('error');
      if (client.closedWithCode === 4401) {
        setTokenError(t('gateway.connection.authFailed'));
        return;
      }
      if (error instanceof GatewayHttpError) {
        if (classification.kind === 'terminal' && classification.reason === 'origin') {
          setLastError(t('gateway.connection.originRejected', { detail: error.message }));
          return;
        }
        if (classification.kind === 'terminal' && classification.reason === 'auth') {
          setTokenError(t('gateway.connection.authFailed'));
          return;
        }
        setLastError(connectErrorText(error));
        return;
      }
      setLastError(errorMessage(error));
    },
    [client, gate],
  );
}
