/**
 * Agent 详情 + Edit / Close 入口。
 *
 * Team 成员复用 `MemberDetail` 面板（嵌入模式，唯一一份成员面板）；
 * 无 Team 归属时退回键值信息。数据复用 Agents 列表已加载的 roster。
 * Close 走警告确认，并严格处理 `{results:[{ok:false}]}` 的失败。
 */
import { TableToolbar } from '@vessel-agent/plugin-ui';
import { useState } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { StatusChip } from '../../components/StatusChip';
import { useToast } from '../../components/ToastProvider';
import { Badge, Button, EntityHeader, KeyValueList, Section } from '../../components/ui';
import { useConnection, useEventSnapshot } from '../../gateway/ConnectionProvider';
import { type NodeView, useNodes } from '../../gateway/NodeProvider';
import { nodeKeyOf } from '../../gateway/nodes';
import { useProxyWriteGate } from '../../gateway/proxy-write-gate';
import type { RosterAgent } from '../../gateway/team-roster';
import { t, useLocale } from '../../i18n';
import { isClosedAgent, pendingRemovalNoticeKey } from '../../state/archive-visibility';
import { useNodeNames } from '../nodes/useNodeNames';
import { MemberDetail } from '../team/MemberDetail';
import { memberStatus } from '../team/member-status';
import { roleLabelKey, roleOf } from '../team/role';
import { SubscriptionPanel } from '../team/SubscriptionPanel';
import { agentErrorText } from './agent-errors';
import { agentDisplayName } from './agent-search';

export function AgentDetailView({
  node,
  agent,
  onBack,
  onEdit,
  onSaved,
  onOpenSession,
  onOpenBody,
}: {
  node: NodeView;
  agent: RosterAgent;
  onBack: () => void;
  onEdit: () => void;
  onSaved: () => void;
  onOpenSession: () => void;
  onOpenBody: (sessionId: string) => void;
}) {
  useLocale();
  const toast = useToast();
  const { epoch } = useConnection();
  const { teamControl, hasTokenFor } = useNodes();
  const snapshot = useEventSnapshot();
  const nodeNames = useNodeNames();
  const [closeOpen, setCloseOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const member = agent.member;
  const displayName = agentDisplayName(member);
  const alreadyLeft = member.membership === 'left';
  const status = memberStatus(member);
  // 停用 agent 默认已从列表里隐藏，但直接链接仍能到达这里 —— 必须说清它待移除，
  // 否则详情页看起来和活着的 agent 一模一样。
  const closedNoticeKey = pendingRemovalNoticeKey('agent', isClosedAgent(member));

  // 代理模式写面门（G1 · P2 档1）：关闭 agent 属写操作。
  const writeGate = useProxyWriteGate();
  const writeBlocked =
    writeGate.allWritesDisabled || (writeGate.crossNodeWriteDisabled && !node.current);

  const confirmClose = async () => {
    if (writeBlocked) return;
    setClosing(true);
    setCloseError(null);
    try {
      const saved = await teamControl(node).closeAgent(member.agent_id);
      toast.success(
        t('agents.close.success', {
          name: saved.name?.trim() || member.name?.trim() || displayName,
        }),
      );
      setCloseOpen(false);
      onSaved();
    } catch (caught) {
      setCloseError(agentErrorText(caught, 'agents.close.failed'));
    } finally {
      setClosing(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain p-6 pb-10 max-compact:px-3 max-compact:pt-4 max-compact:pb-7 [&>*]:mx-auto [&>*]:w-full [&>*]:max-w-[var(--content-max)]">
      {/* 四槽位：Identity=agent 名；Scope=team（近）· node（远）；Status=状态 chip + 角色 Badge。
          id / workspace / 计数一律不进头部（DESIGN-0.33.0 §1 I4）。 */}
      <EntityHeader
        title={displayName}
        scope={[
          ...(agent.team ? [{ label: agent.team.name || agent.team.team_id }] : []),
          { label: nodeNames.get(nodeKeyOf(node)) ?? '—' },
        ]}
        current={node.current}
        status={
          <>
            <StatusChip
              status={status.chipStatus}
              label={t(status.labelKey)}
              title={status.titleKey ? t(status.titleKey) : undefined}
            />
            <Badge>{t(roleLabelKey(roleOf(member)))}</Badge>
          </>
        }
      />
      {closedNoticeKey && (
        <p
          className="mt-3 mb-0 rounded-sm border border-line-strong bg-warn-soft px-3 py-2 text-sm text-warn"
          role="status"
        >
          {t(closedNoticeKey)}
        </p>
      )}
      <TableToolbar label={t('agents.detailActions')} className="mt-3">
        <Button onClick={onEdit} disabled={alreadyLeft}>
          {t('common.edit')}
        </Button>
        <Button
          variant="dangerGhost"
          disabled={alreadyLeft}
          onClick={() => {
            setCloseError(null);
            setCloseOpen(true);
          }}
        >
          {t('agents.close')}
        </Button>
        <Button onClick={onBack}>{t('agents.back')}</Button>
      </TableToolbar>
      <div className="mt-5 flex flex-col gap-4">
        {agent.team ? (
          <MemberDetail
            client={teamControl(node)}
            hasToken={hasTokenFor(node)}
            epoch={epoch}
            teamId={agent.team.team_id}
            memberId={member.agent_id}
            nodeKey={nodeKeyOf(node)}
            events={node.current ? snapshot.entries : []}
            onBack={onBack}
            onOpenSession={onOpenSession}
            onOpenBody={onOpenBody}
          />
        ) : (
          <>
            <Section title={t('agents.detail.title')}>
              <KeyValueList
                items={[
                  {
                    key: 'node',
                    label: t('agents.filter.node'),
                    value: nodeNames.get(nodeKeyOf(node)) ?? '—',
                  },
                  {
                    key: 'team',
                    label: t('agents.filter.team'),
                    value: '—',
                  },
                  {
                    key: 'role',
                    label: t('team.role.label'),
                    value: t(roleLabelKey(roleOf(member))),
                  },
                  {
                    key: 'state',
                    label: t('agents.filter.state'),
                    value: <StatusChip status={member.state} />,
                  },
                  {
                    key: 'presence',
                    label: t('agents.filter.presence'),
                    value: t(`agents.presence.${member.presence}`),
                  },
                  {
                    key: 'membership',
                    label: t('agents.detail.membership'),
                    value: t(`team.membership.${member.membership}`),
                  },
                  {
                    key: 'visibility',
                    label: t('agents.detail.visibility'),
                    value: <span className="font-mono">{member.visibility}</span>,
                  },
                  {
                    key: 'session',
                    label: t('agents.detail.session'),
                    value: member.session_id ? (
                      <Button variant="link" onClick={onOpenSession} disabled={!node.current}>
                        {t('team.member.currentSession')}
                      </Button>
                    ) : (
                      '—'
                    ),
                  },
                ]}
              />
              <details className="mt-3 border-t border-line pt-2">
                <summary className="cursor-pointer text-sm text-faint">
                  {t('agents.detail.advanced')}
                </summary>
                <KeyValueList
                  className="mt-2"
                  items={[
                    {
                      key: 'agentId',
                      label: t('agents.detail.agentId'),
                      value: <span className="font-mono">{member.agent_id}</span>,
                    },
                  ]}
                />
              </details>
            </Section>
            {/* 无 team 路径同覆盖（D-12）：订阅是 per-agent 私有状态，与 team 归属无关。 */}
            <SubscriptionPanel
              client={teamControl(node)}
              agentId={member.agent_id}
              hasToken={hasTokenFor(node)}
              nodeKey={nodeKeyOf(node)}
            />
          </>
        )}
      </div>

      {closeOpen && (
        <ConfirmDialog
          title={t('agents.close.title')}
          body={
            <>
              <p>{t('agents.close.body')}</p>
              <p className="font-mono">{displayName}</p>
              {closeError && (
                <p className="text-xs text-danger leading-snug" role="alert">
                  {closeError}
                </p>
              )}
            </>
          }
          confirmLabel={t('agents.close')}
          danger
          busy={closing}
          onConfirm={() => {
            void confirmClose();
          }}
          onCancel={() => {
            if (closing) return;
            setCloseOpen(false);
            setCloseError(null);
          }}
        />
      )}
    </div>
  );
}
