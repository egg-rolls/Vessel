/**
 * 会话信息整页（q-session-detail-card S5 · 设计稿 D3-D6）：
 * 入口 = 会话卡 ⋯ 菜单第 3 项「查看信息」；桌面主区整页（≥1180 两栏）/ 移动整页（非弹层）。
 *
 * 数据口径（§2.4）：头部 + 基础信息先用内存 `SessionInfo` 立即渲染；
 * `sessions.get`（元数据小窗口）补②模型⑦最近运行⑧最近错误；组成区独立降级。
 * 地址副行复用会话卡四级第二行同一批事实（session.agent 主路径 + roster 反查回落），
 * 不新增第二套反查；查不到地址 ⇒ 不画副行（S8）。
 */

import type { CSSProperties } from 'react';
import { StatusGlyph } from '../../components/StatusChip';
import { useToast } from '../../components/ToastProvider';
import { formatTimestamp, relativeTime } from '../../format';
import type { GatewayClient } from '../../gateway/client';
import type { SessionInfo } from '../../gateway/types';
import { t } from '../../i18n';
import { useDepthColor } from '../../state/depth-color';
import { sessionTitle } from '../../state/sessions';
import { SessionCompositionSection } from './SessionCompositionSection';
import { useSessionInfo } from './useSessionInfo';

/** 时间行：绝对时间（本地）+ 相对时间括注（原型 fmtTimeRel 同读法，生产 helper 单源）。 */
function timeCell(ts: number | undefined): string {
  if (ts === undefined) return '';
  const rel = relativeTime(ts);
  const abs = formatTimestamp(ts);
  return rel ? `${abs}（${t(rel.key, 'params' in rel ? rel.params : {})}）` : abs;
}

/** run_id 中间截断（D6c：头 12 尾 6，title 给全值）。 */
function midTrunc(value: string, head: number, tail: number): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

export function SessionInfoPage({
  session,
  onBack,
  mobile = false,
  client,
  epoch,
  agentAddresses,
  agentAddressesById,
  agentLabels,
  agentRetiredLabels,
  agentDepths,
  agentRoles,
}: {
  session: SessionInfo;
  onBack: () => void;
  /** ≤680 移动整页（mobile-page 范式）；桌面主区整页。 */
  mobile?: boolean;
  client: GatewayClient;
  epoch: number;
  agentAddresses?: ReadonlyMap<string, string>;
  agentAddressesById?: ReadonlyMap<string, { node: string; team?: string }>;
  agentLabels?: ReadonlyMap<string, string>;
  agentRetiredLabels?: ReadonlyMap<string, string>;
  agentDepths?: ReadonlyMap<string, number>;
  agentRoles?: ReadonlyMap<string, 'member' | 'temporary'>;
}) {
  const toast = useToast();
  const { hueOf } = useDepthColor();
  const title = sessionTitle(session);
  const data = useSessionInfo(client, session.session_id, epoch);
  const { detail, detailState } = data;
  // S4 loading 两子态：get 未回 ⇒ 隐藏②模型⑦最近运行⑧最近错误（三者皆 get 来源）。
  const getPending = detailState === 'pending';
  // ②模型：最近一次有 model 的快照（RPC 序新→旧）→ system_context.model → 不显示该行。
  const model =
    data.snapshots.find((snap) => snap.model !== undefined)?.model ?? detail?.system_context?.model;
  const messageCount = detail?.messages_total ?? session.message_count;

  // 四级第二行（与 SessionList 同源口径）：节点地址 → 会话自带归属 → roster 反查 → 退役标签。
  const ownAgent = session.agent;
  const ownAgentName = ownAgent?.name?.trim();
  const agentAddress = agentAddresses?.get(session.session_id);
  const ownAgentAddress = ownAgent === undefined ? undefined : agentAddressesById?.get(ownAgent.id);
  const ownAgentScope =
    ownAgentAddress === undefined
      ? t('team.member.primaryBadge')
      : `${ownAgentAddress.node}:${ownAgentAddress.team ?? t('team.member.primaryBadge')}`;
  const ownAgentTitle =
    agentAddress || ownAgentName === undefined ? undefined : `${ownAgentName}@${ownAgentScope}`;
  const agentLabel =
    agentAddress || ownAgentName ? undefined : agentLabels?.get(session.session_id);
  const retiredLabel =
    agentAddress || ownAgentTitle || agentLabel
      ? undefined
      : agentRetiredLabels?.get(session.session_id);
  const subText = agentAddress ?? ownAgentTitle ?? agentLabel ?? retiredLabel;
  const retired =
    !agentAddress &&
    ((ownAgentTitle !== undefined && ownAgent?.primary !== true) || retiredLabel !== undefined);
  // depth 色相 / temporary opacity 只给现役地址档（退役灰档不加——状态语义优先）。
  const depth = session.agent?.depth ?? agentDepths?.get(session.session_id);
  const depthHue = retired ? undefined : hueOf(depth);
  const role = session.agent?.role ?? agentRoles?.get(session.session_id);
  const subProps = {
    ...(depthHue !== undefined
      ? { 'data-depth': depth, style: { '--depth-h': String(depthHue) } as CSSProperties }
      : {}),
    ...(!retired && role === 'temporary' ? { 'data-role': 'temporary' } : {}),
  };

  const copyId = () => {
    if (!navigator.clipboard?.writeText) {
      toast.error(t('common.clipboardUnsupported'));
      return;
    }
    void navigator.clipboard
      .writeText(session.session_id)
      .then(() => toast.success(t('chat.session.copiedId')))
      .catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error)),
      );
  };

  return (
    <div className={`session-info-page${mobile ? ' mobile-page' : ''}`}>
      <div className="si-bar">
        <button type="button" className="si-back" onClick={onBack}>
          <span aria-hidden="true">‹</span> {t('chat.sessionInfo.back')}
        </button>
        <span className="si-bar-title">{t('chat.sessionInfo.title')}</span>
      </div>
      <div className="si-body">
        <div className="si-detail">
          <header className="si-head">
            <div className="si-title-row">
              <StatusGlyph status={session.status} showCompleted />
              <h1 className="si-title" title={title}>
                {title}
              </h1>
            </div>
            {subText !== undefined && (
              <span className={`si-sub${retired ? ' is-retired' : ' is-live'}`} {...subProps}>
                {subText}
              </span>
            )}
          </header>
          {/* 基础信息（D6：字段与顺序固定；缺省 ≠ 0，缺字段不画该行） */}
          <section className="si-sec si-basic">
            <div className="si-sec-head">
              <h2 className="si-sec-title">{t('chat.sessionInfo.basic')}</h2>
            </div>
            <dl className="si-kv">
              <dt>{t('chat.sessionInfo.sessionId')}</dt>
              <dd className="is-wide">
                <span className="si-with-copy">
                  <span className="si-mono si-wrap">{session.session_id}</span>
                  <button
                    type="button"
                    className="si-copy-btn"
                    title={t('chat.session.copyId')}
                    onClick={copyId}
                  >
                    {t('common.copy')}
                  </button>
                </span>
              </dd>
              {/* session-card-title S5：「标题来源」行（title_source 缺失 ⇒ 不画，缺省≠0
                  既有口径）。会话名 h1 不变；卡面「已命名」ICON 退出后的第一承载。 */}
              {session.title_source !== undefined && (
                <>
                  <dt>{t('chat.sessionInfo.titleSource')}</dt>
                  <dd>{t(`chat.sessionInfo.titleSource.${session.title_source}`)}</dd>
                </>
              )}
              {!getPending && model !== undefined && (
                <>
                  <dt>{t('chat.sessionInfo.model')}</dt>
                  <dd>
                    <span className="si-mono si-clamp2" title={model}>
                      {model}
                    </span>
                  </dd>
                </>
              )}
              {session.started_at !== undefined && (
                <>
                  <dt>{t('chat.sessionInfo.createdAt')}</dt>
                  <dd>{timeCell(session.started_at)}</dd>
                </>
              )}
              {session.updated_at !== undefined && (
                <>
                  <dt>{t('chat.sessionInfo.updatedAt')}</dt>
                  <dd>{timeCell(session.updated_at)}</dd>
                </>
              )}
              {typeof messageCount === 'number' && (
                <>
                  <dt>{t('chat.sessionInfo.messageCount')}</dt>
                  <dd>{t('chat.sessionInfo.messageCountValue', { count: messageCount })}</dd>
                </>
              )}
              {session.branch !== undefined && session.branch !== '' && (
                <>
                  <dt>{t('chat.sessionInfo.branch')}</dt>
                  <dd>
                    <span className="si-mono si-clamp2" title={session.branch}>
                      {session.branch}
                    </span>
                  </dd>
                </>
              )}
              {!getPending && detail?.run_id !== undefined && (
                <>
                  <dt>{t('chat.sessionInfo.lastRun')}</dt>
                  <dd>
                    <span className="si-mono" title={detail.run_id}>
                      {midTrunc(detail.run_id, 12, 6)}
                    </span>
                  </dd>
                </>
              )}
              {!getPending && detail?.error !== undefined && detail.error !== '' && (
                <>
                  <dt>{t('chat.sessionInfo.lastError')}</dt>
                  <dd>
                    <span className="si-err-text" title={detail.error}>
                      {detail.error}
                    </span>
                  </dd>
                </>
              )}
            </dl>
          </section>
          {/* 上下文组成（D7-D9）：独立取数独立降级，不阻塞基础信息。 */}
          <SessionCompositionSection
            data={data}
            contextUsage={detail?.context_usage}
            mobile={mobile}
          />
        </div>
      </div>
    </div>
  );
}
