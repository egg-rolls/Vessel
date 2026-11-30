/**
 * 「消息」汇集页：permission 审批 + ask 提问 + notify 通知按 agent / 会话聚簇，
 * **统一列表 + 优先级排序**（q-message-card-priority-sort P1：废「需确认/不需确认」
 * 硬分区，D1=A 动作阻塞度 tier / D2 同 tier ts 升序 / D3 notify 混入同簇）。
 * 分区语义转卡类型徽标（permission/ask 卡形本已不同，notify 带「通知」徽标），信息不丢。
 *
 * 数据源：useConnection().permissions / .asks / .notices（interactionStore 的集合，
 * 实时事件 + 既有 interactions.list(status=pending) 补回）。不新开 store、不新增 RPC。
 *
 * 三条展示面各管一段，互不替代：
 * - 会话：Composer 槽位的 PermissionPrompt / AskCard（原同步等待行为不变，排序口径
 *   不跟改，D7）+ 会话栏「待批」入口；
 * - 团队：TeamPendingBar（成员会话的请求）；
 * - 本页：所有来源的总汇集（含当前会话，与 ask 同），permission **逐条裁决**、
 *   ask **逐题回复**（每题独立勾选，可只回复其中几题）、notify 查看 + 确认已读。
 */
import { useMemo, useState } from 'react';
import { EmptyState, ErrorState } from '../../components/States';
import { CountBadge } from '../../components/ui';
import { Button } from '../../components/ui/Button';
import { useConnection } from '../../gateway/ConnectionProvider';
import { t, useLocale } from '../../i18n';
import { resourceData } from '../../state/useResource';
import { useAgentStore } from '../../stores/agentStore';
import { PageFrame } from '../settings/PageFrame';
import { useAskDraftPrune } from './ask-draft-store';
import { rosterAttributionIndex } from './attribution';
import { groupPending, itemsForSession } from './cluster';
import { PendingClusterCard } from './PendingClusterCard';

/** 空串表示「用户手动收起了默认展开项」，与「未操作」区分开。 */
const COLLAPSED = '';

export function PendingView({ sessionId }: { sessionId?: string }) {
  useLocale();
  const {
    permissions,
    asks,
    notices,
    ackNotify,
    responding,
    connectionState,
    hasToken,
    pendingFetch,
    hydrateInteractions,
    relogin,
  } = useConnection();
  // 请求一旦落定（本端或别的端答的）就从 pending 集合里消失 ⇒ 它的草稿一起清，
  // 否则草稿会跟着这个标签页一直留在 sessionStorage 里。
  // 断线期间不算「消失」（reset 会清空集合，重连后 hydration 还没回来时也是空的）。
  const connected = connectionState === 'open' && hasToken;
  const askIds = useMemo(() => asks.map((item) => item.requestId), [asks]);
  useAskDraftPrune(askIds, connected);
  const [override, setOverride] = useState<string | null>(null);
  // 归属兑底要 roster：`parent_session_id` 里装着 agent id 的历史记录，只有 roster
  // 能认出「这是 agent」并上溯到它当前的 primary body。index 为空 = 兑底不可用
  // （旧 gateway / 还没加载），此时聚类退化为旧行为，绝不因此少显示一张卡。
  const rosterState = useAgentStore((state) => state.roster);
  const rosters = useMemo(() => resourceData(rosterState) ?? [], [rosterState]);
  const attribution = useMemo(() => rosterAttributionIndex(rosters), [rosters]);

  const clusters = useMemo(
    () => groupPending(permissions, asks, notices, attribution),
    [permissions, asks, notices, attribution],
  );

  // 「全部标记已读」从废掉的 NotifySection 区头迁到页级工具行（信息不丢）：
  // ack 纯人类侧记账，不回流模型；在途的跳过，与旧区头同一口径。
  const ackAll = () => {
    for (const request of notices) {
      if (!responding.has(request.requestId)) void ackNotify(request.requestId);
    }
  };

  // 从某个会话的「待批」入口进来时，默认展开那一簇；不做过滤（待批显示总的）。
  const focusKey = useMemo(() => {
    if (sessionId === undefined || sessionId === '') return null;
    const hit = clusters.find(
      (cluster) =>
        cluster.homeSessionId === sessionId ||
        cluster.sessionId === sessionId ||
        itemsForSession(cluster.items, sessionId, attribution).length > 0,
    );
    return hit?.key ?? null;
  }, [clusters, sessionId, attribution]);

  const expandedKey = override ?? focusKey;

  /**
   * 0.59：拉不到 ≠ 没有。
   *
   * 原先失败静默 —— 待批页显示「没有待批的提问」，用户以为没人找他，实际上请求全在
   * 服务端排着（rotate 的权限卡就这样永远到不了界面）。现在失败单独一条可见状态，
   * 并且**不会**在黑屏上假装空态。
   */
  const fetchFailed = pendingFetch.status === 'failed';
  const failureText =
    pendingFetch.kind === 'session' || pendingFetch.kind === 'origin'
      ? t('pending.fetch.blocked', { detail: pendingFetch.message ?? '' })
      : t('pending.fetch.failed', { detail: pendingFetch.message ?? '' });

  return (
    <PageFrame title={t('pending.title')} subtitle={t('pending.subtitle')}>
      {fetchFailed && (
        <div className="mb-3">
          <ErrorState
            message={failureText}
            onRetry={() => {
              void hydrateInteractions();
            }}
            retryLabel={t('pending.fetch.retry')}
            action={
              pendingFetch.kind === 'session' ? (
                // 会话失效只有一条出路：走既有通道重新登录（AuthProvider 会重新探测）。
                <Button onClick={relogin}>{t('gateway.rpc.relogin')}</Button>
              ) : undefined
            }
          />
        </div>
      )}
      {clusters.length === 0 && !fetchFailed ? (
        // 空态：水平居中由 EmptyState 自身提供（居中空态，用户裁定）；
        // 外壳只负责页内垂直居中，`min-h-60` 给出高度基准
        // （与 `NotEnabledState variant="page"` 同一口径）。
        // notify 已混入聚簇（废分区）：clusters 空 = 三类消息都空，口径不变。
        <div className="flex min-h-60 flex-col justify-center">
          <EmptyState title={t('pending.empty')} description={t('pending.empty.hint')} />
        </div>
      ) : (
        <>
          {/* 页级通知工具行：未读计数 + 全部标记已读（原 NotifySection 区头语义转此，
              不是分区——不承载条目，条目都在下面的统一聚簇列表里）。 */}
          {notices.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <CountBadge
                count={notices.length}
                label={t('pending.notice.count', { count: notices.length })}
              />
              <Button size="small" onClick={ackAll}>
                {t('pending.notice.ackAll')}
              </Button>
            </div>
          )}
          {/* 统一列表：permission + ask + notify 混聚，簇间序 = 单源优先级
              （compareMessagePriority），簇内序与槽位同源；裁决/逐题回复/确认已读不变。 */}
          {clusters.map((cluster) => (
            <PendingClusterCard
              key={cluster.key}
              cluster={cluster}
              expanded={cluster.key === expandedKey}
              onToggle={() => setOverride(expandedKey === cluster.key ? COLLAPSED : cluster.key)}
            />
          ))}
        </>
      )}
    </PageFrame>
  );
}
