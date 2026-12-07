/**
 * 会话信息页取数（q-session-detail-card S5）：`sessions.get`（元数据小窗口）
 * 与 `sessions.composition`（limit 100 尾窗）两路**独立**请求，各自失败互不阻塞。
 *
 * 口径（设计稿 D9 / §2.4）：
 * - 头部 + 基础信息先用内存 `SessionInfo` 立即渲染；get 未回时隐藏②模型⑦最近运行⑧最近错误。
 * - composition：null（方法级信号/not_supported）= 降级态；[] = 空态；其余错误 = 可重试。
 * - 缺省 ≠ 0：所有可选字段缺省就不画该行，不写 0 / — 充数。
 */

import { useCallback, useEffect, useState } from 'react';
import type { GatewayClient } from '../../gateway/client';
import { projectionEnvelopeOf } from '../../gateway/node/sessions';
import type {
  SessionCompositionSnapshot,
  SessionDetail,
  SessionProjectionEnvelope,
  SessionViewExtra,
} from '../../gateway/types';
import { errorMessage } from './errors';

/** composition 回看上限 = 服务端硬顶（无 cursor，更早请求无续读路径）。 */
const COMPOSITION_LIMIT = 100;

export type DetailLoadState = 'pending' | 'ready' | 'error';
export type CompositionLoadState = 'pending' | 'ready' | 'empty' | 'unsupported' | 'error';

export interface SessionInfoData {
  /** M1a：intersection 附加 body.session additive 只读字段（projection_mode/last_message 等）。 */
  detail: (SessionDetail & SessionViewExtra) | null;
  detailState: DetailLoadState;
  detailError: string | null;
  /**
   * ADR-108 批 1：`sessions.get` 信封顶层只读通道（能力位/存储值/锁定态）。
   * 字段不在 SessionDetail 内（避 43 callers）；缺省 = 不支持/未设置/未锁定。
   * 只读提取，不改既有 detail 取数语义；写成功后的重读仍走 retryDetail。
   */
  projection: SessionProjectionEnvelope;
  snapshots: SessionCompositionSnapshot[];
  compState: CompositionLoadState;
  compError: string | null;
  retryDetail: () => void;
  retryComposition: () => void;
}

export function useSessionInfo(
  client: Pick<GatewayClient, 'getSession' | 'getSessionComposition'>,
  sessionId: string | null,
  epoch: number,
): SessionInfoData {
  const [detail, setDetail] = useState<(SessionDetail & SessionViewExtra) | null>(null);
  const [detailState, setDetailState] = useState<DetailLoadState>('pending');
  const [detailError, setDetailError] = useState<string | null>(null);
  const [projection, setProjection] = useState<SessionProjectionEnvelope>({});
  const [detailTick, setDetailTick] = useState(0);
  const [snapshots, setSnapshots] = useState<SessionCompositionSnapshot[]>([]);
  const [compState, setCompState] = useState<CompositionLoadState>('pending');
  const [compError, setCompError] = useState<string | null>(null);
  const [compTick, setCompTick] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch/detailTick 是重连/重试的显式刷新触发器
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setDetailState('pending');
    setDetailError(null);
    // message_limit: 1 = 只读元数据的最小合法窗口（serve schema minimum 1）；
    // 旧 gateway 忽略未知参数时回全量，本页只消费元数据字段，行为不变。
    client
      .getSession(sessionId, { message_limit: 1 })
      .then((value) => {
        if (cancelled) return;
        setDetail(value);
        setProjection(projectionEnvelopeOf(value));
        setDetailState('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setDetail(null);
        setProjection({});
        setDetailState('error');
        setDetailError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, epoch, detailTick]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch/compTick 是重连/重试的显式刷新触发器
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    setCompState('pending');
    setCompError(null);
    client
      .getSessionComposition(sessionId, COMPOSITION_LIMIT)
      .then((value) => {
        if (cancelled) return;
        if (value === null) {
          setSnapshots([]);
          setCompState('unsupported');
          return;
        }
        setSnapshots(value);
        setCompState(value.length === 0 ? 'empty' : 'ready');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSnapshots([]);
        setCompState('error');
        setCompError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, epoch, compTick]);

  const retryDetail = useCallback(() => setDetailTick((value) => value + 1), []);
  const retryComposition = useCallback(() => setCompTick((value) => value + 1), []);

  return {
    detail,
    detailState,
    detailError,
    projection,
    snapshots,
    compState,
    compError,
    retryDetail,
    retryComposition,
  };
}
