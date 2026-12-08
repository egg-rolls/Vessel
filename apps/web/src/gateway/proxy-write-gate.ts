import { useConnection } from './ConnectionProvider';

/**
 * 代理模式写面门（G1 · P2 档 1）。
 *
 * 背景（见 `docs/dev/reports/q-g1-web-read-via-proxy-readiness.md` §4 G-1 / §9）：
 * - **跨节点写**在代理部署下**今天即失败**：浏览器不持 node 凭据（bootstrap 不写
 *   nodeToken），直连请求被 node 侧 `originAllowed`/`401` 拒 ⇒ 入口可安全置灰（零假阳性）。
 * - **当前节点写**今天仍可用（走 `client.rpc` → 代理）。它是否也要置灰，取决于服务端
 *   能力标 `proxy.write_denied`——该字段属**协议面变更**，须由 b1 定义后再单独过闸接入
 *   （闸1 必修 M-1：本批**不取标**）。届时在此处读该字段派生 `allWritesDisabled`。
 * - 无标/旧节点/探测失败一律 **fail-open 于 UI 门控层**（不置灰），由已落地的错误文案
 *   `error.hint.proxy_method_not_allowed` 兜底 ⇒ 失败**可见**、不静默。
 */
export interface ProxyWriteGate {
  /** 代理模式：跨节点写入口应置灰（今日必失败）。 */
  crossNodeWriteDisabled: boolean;
  /** 服务端能力标派生位。本批恒 false（b1 落定 `proxy.write_denied` 后再接入）。 */
  allWritesDisabled: boolean;
  /** 需要置灰时展示的 i18n key。 */
  reasonKey: 'proxy.write.disabled' | null;
}

export function useProxyWriteGate(): ProxyWriteGate {
  const { proxyMode } = useConnection();

  // 闸1 必修 M-1：本批不做服务端取标（`capabilities.list` 响应体新字段＝协议面）。
  const allWritesDisabled = false;
  const crossNodeWriteDisabled = proxyMode;

  return {
    crossNodeWriteDisabled,
    allWritesDisabled,
    reasonKey: crossNodeWriteDisabled || allWritesDisabled ? 'proxy.write.disabled' : null,
  };
}
