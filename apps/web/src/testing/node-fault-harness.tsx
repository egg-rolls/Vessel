/**
 * R-26 node 故障域 · 回归测试 harness（q-node-fault-domain）。
 *
 * 与 R-29 harness 同范式：真实生产代码挂进 happy-dom（同一份 React 实例·apps/web
 * node_modules），驱动**真实的** D4 抑制径（useInteractionResponses 的 catch 路径），
 * toast 用间谍记录 ⇒ G1「node 级错误不进全局 toast」在仓内即可行为级判真。
 *
 * 负控素材：`legacyToastPath`＝修复前旧径（直 toast.error(errorMessage(error))），
 * 与真实抑制径同一套断言跑，证分辨力（node-fault 喂旧径 ⇒ G1 FAIL）。
 *
 * 不进 app 构建图（无入口引用；与 *.preview.tsx 同范式）。
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ToastApi } from '../components/ToastProvider';
import { errorMessage } from '../gateway/connection-utils';
import { SubmitGuard } from '../gateway/interactions';
import type { GatewayClient } from '../gateway/node';
import {
  type InteractionResponsesDeps,
  useInteractionResponses,
} from '../gateway/use-interaction-responses';

export interface ToastSpy extends ToastApi {
  errors: string[];
  infos: string[];
  successes: string[];
}

export function makeToastSpy(): ToastSpy {
  const errors: string[] = [];
  const infos: string[] = [];
  const successes: string[] = [];
  return {
    errors,
    infos,
    successes,
    error: (m) => {
      errors.push(m);
    },
    info: (m) => {
      infos.push(m);
    },
    success: (m) => {
      successes.push(m);
    },
    dismiss: () => {},
  };
}

/** 抛指定错误的 mock client（只覆盖应答三方法；其余用不到）。 */
export function throwingClient(error: unknown): GatewayClient {
  const thrower = async () => {
    throw error;
  };
  return {
    respondPermission: thrower,
    respondAsk: thrower,
    ackNotify: thrower,
  } as unknown as GatewayClient;
}

export interface InteractionProbeHandle {
  respondPermission: (requestId: string, decision: 'allow' | 'deny') => Promise<void>;
  respondAsk: (requestId: string, answers: []) => Promise<void>;
  unmount: () => void;
}

/** 挂真实 useInteractionResponses（D4 抑制径在生产代码里，不在复制品里）。 */
export function renderInteractionProbe(error: unknown, toast: ToastSpy): InteractionProbeHandle {
  const deps: InteractionResponsesDeps = {
    client: throwingClient(error),
    hydrateInteractions: async () => {},
    recordSettled: () => {},
    toast,
    submitGuard: { current: new SubmitGuard() },
  };
  const apiRef: { current: ReturnType<typeof useInteractionResponses> | null } = { current: null };
  function Probe() {
    apiRef.current = useInteractionResponses(deps);
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<Probe />);
  });
  const api = () => {
    const current = apiRef.current;
    if (current === null) throw new Error('interaction probe not mounted');
    return current;
  };
  return {
    respondPermission: (requestId, decision) => api().respondPermission(requestId, decision),
    respondAsk: (requestId, answers) => api().respondAsk(requestId, answers),
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/**
 * 负控素材：修复前旧径（node-fault 也直进全局 toast）。
 * 与真实抑制径同一套 G1 断言跑 ⇒ 必须 FAIL（证判据分辨力，ADR §3）。
 */
export function legacyToastPath(error: unknown, toast: ToastApi): void {
  toast.error(errorMessage(error));
}
