/**
 * 节点健康展示（G3c）：当前节点用 `health.get`，其它平台节点用
 * `platform.nodes.list` 的 `status`。两者都缺省时保持 pending。
 *
 * q-sse-shared-pa ⑦：当前节点的**可达性**改由 WS 连接态推导（`link` 参数，
 * 仅 current 节点传入）——open=可达；reconnecting/closed/error=不可达，翻转即时，
 * 不再等 15s health 轮询。判据成立是因为代理 fail-closed（proxy-ws：上游 node
 * 断开/判死一律让浏览器看到 1011），legacy 直连同义。version/started_at 等
 * 实例事实仍来自 health.get（entry），可达性与数据新鲜度分离：WS open 而
 * health.get 失败时 chip 仍 connected，错误在详情数据面展示。
 * idle/connecting（启动期）回落 entry/platform 投影。
 */

import type { ConnectionState } from '../../gateway/link-status';
import type { NodeView } from '../../gateway/NodeProvider';
import { t } from '../../i18n';
import type { NodeHealthEntry } from '../../stores/nodeStore';

export type NodeStatusKind = 'connected' | 'unreachable' | 'pending';

/** WS 连接态 → 可达性；idle/connecting 无结论（返回 undefined 回落既有判据）。 */
function linkReachability(link: ConnectionState | undefined): NodeStatusKind | undefined {
  if (link === 'open') return 'connected';
  if (link === 'reconnecting' || link === 'closed' || link === 'error') return 'unreachable';
  return undefined;
}

export function nodeStatusKind(
  entry: NodeHealthEntry | undefined,
  node: Pick<NodeView, 'status'>,
  link?: ConnectionState,
): NodeStatusKind {
  const fromLink = linkReachability(link);
  if (fromLink !== undefined) return fromLink;
  if (entry?.health) return 'connected';
  if (entry?.error) return 'unreachable';
  if (node.status === 'up') return 'connected';
  if (node.status === 'down') return 'unreachable';
  return 'pending';
}

export function nodeStatusLabel(
  entry: NodeHealthEntry | undefined,
  node: Pick<NodeView, 'status'>,
  link?: ConnectionState,
): string {
  const fromLink = linkReachability(link);
  if (fromLink === 'connected') return t('nodes.health.ok');
  if (fromLink === 'unreachable') return t('nodes.health.error');
  if (entry?.health) return t('nodes.health.ok');
  if (entry?.error) return t('nodes.health.error');
  if (node.status === 'up') return t('nodes.health.ok');
  if (node.status === 'down') return t('nodes.health.error');
  if (node.status === 'unknown') return t('nodes.health.unknown');
  return t('nodes.health.loading');
}
