/**
 * 账号浮层的数据：**先问汇总接口，拿不到就交给调用方降级**。
 *
 * 取数时机刻意放在「第一次打开浮层」——头部栏每页都在，启动时不该多打一路 RPC；
 * `/auth/status` 也只在汇总接口确实回了策略列表时才读写（否则用 `useAuth()` 的
 * 首个后端当唯一登录动作）。
 *
 * 失败一律吞掉（不 toast、不 console.error）：降级是**预期路径**，不是错误。
 * 唯一例外：数据面连上（open）后仍处于降级时做有界补取（≤3 次、退避递增），
 * 覆盖书签/刷新直入时首取早于连接建立的竞态。
 *
 * @module web/domains/auth/useAccountData
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAuthStatus } from '../../auth/auth-client';
import { useConnection } from '../../gateway/ConnectionProvider';
import { loadedManifest } from '../../state/capabilities';
import { useConfigStore } from '../../stores/configStore';
import {
  type AuthSummary,
  fetchAuthSummary,
  joinLoginStrategies,
  type LoginStrategy,
  type StatusBackend,
  type SummaryFailure,
} from './auth-summary';

export type AccountDataStatus = 'idle' | 'loading' | 'ok' | 'degraded';

export interface AccountData {
  status: AccountDataStatus;
  /** 只有 `status === 'ok'` 时才可能非空；原因仅用于本地判断，不呈现给用户。 */
  failure: SummaryFailure | null;
  summary: AuthSummary | null;
  /** 汇总接口给出的策略（已补齐起步地址）；`status !== 'ok'` 时恒为空。 */
  strategies: LoginStrategy[];
  retry: () => void;
}

/** `/auth/status` 的后端清单；失败就是空数组（不重试，浮层不需要这块也能用）。 */
async function readStatusBackends(): Promise<StatusBackend[]> {
  try {
    const status = await fetchAuthStatus();
    return status.loginBackends.map((backend) => ({
      id: backend.id,
      kind: backend.kind,
      label: backend.label,
      startPath: backend.startPath,
    }));
  } catch {
    return [];
  }
}

export function useAccountData(open: boolean): AccountData {
  const { client, hasToken, connectionState } = useConnection();
  const [status, setStatus] = useState<AccountDataStatus>('idle');
  const [failure, setFailure] = useState<SummaryFailure | null>(null);
  const [summary, setSummary] = useState<AuthSummary | null>(null);
  const [strategies, setStrategies] = useState<LoginStrategy[]>([]);
  const [attempt, setAttempt] = useState(0);
  /** 每次打开只取一次：关掉再开不重打（`retry` 是唯一的强制重取）。 */
  const requested = useRef(false);
  /** 世代号：切页 / 重试 / 卸载时旧请求不许落地。 */
  const generation = useRef(0);
  /** 有界重取预算：数据面连上后仍降级时最多补取 3 次（1s/2s/4s），非常驻轮询。 */
  const reconnectRetries = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt 是 retry() 的显式重取触发器（effect 内部不读它）
  useEffect(() => {
    if (!open || requested.current) return;
    requested.current = true;
    const mine = generation.current + 1;
    generation.current = mine;
    setStatus('loading');

    void (async () => {
      // 没有数据面就不可能问出汇总：直接降级，不发注定失败的请求。
      // q-manifest-wave2 P1-2：取数时读 configStore 单缓存 manifest（连接时已拉，
      // P1-1）；可得且无 auth.whoami ⇒ fetchAuthSummary 预检免 RPC，不可得 ⇒ 错误码回退。
      const result = hasToken
        ? await fetchAuthSummary(
            (method, params) => client.rpc(method, params),
            loadedManifest(useConfigStore.getState().capabilities),
          )
        : ({ kind: 'degraded', failure: 'unreachable' } as const);
      if (generation.current !== mine) return;

      if (result.kind === 'degraded') {
        setFailure(result.failure);
        setSummary(null);
        setStrategies([]);
        setStatus('degraded');
        return;
      }

      const backends: StatusBackend[] =
        result.summary.backends.length === 0 ? [] : await readStatusBackends();
      if (generation.current !== mine) return;
      setFailure(null);
      setSummary(result.summary);
      setStrategies(joinLoginStrategies(result.summary.backends, backends));
      setStatus('ok');
    })();
  }, [open, hasToken, client, attempt]);

  useEffect(() => {
    return () => {
      // 卸载后落地就是「在已消失的组件上 setState」。
      generation.current += 1;
    };
  }, []);

  const retry = useCallback(() => {
    requested.current = false;
    setAttempt((value) => value + 1);
  }, []);

  // 书签/刷新直入「我的」页：首取时数据面未连 ⇒ 降级，而一次性语义不再重取。
  // 浮层仍打开、连接建立（connectionState==='open'）且仍降级时有界补取：
  // ≤3 次、指数退避 1s/2s/4s；成功（离开 degraded）即停；依赖变化/卸载清理
  // 定时器。预算耗尽即止，不是常驻轮询。
  useEffect(() => {
    if (!open || connectionState !== 'open' || status !== 'degraded') return;
    if (reconnectRetries.current >= 3) return;
    const delayMs = 1000 * 2 ** reconnectRetries.current;
    reconnectRetries.current += 1;
    reconnectTimer.current = setTimeout(() => {
      reconnectTimer.current = null;
      retry();
    }, delayMs);
    return () => {
      if (reconnectTimer.current !== null) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
    };
  }, [open, connectionState, status, retry]);

  return { status, failure, summary, strategies, retry };
}
