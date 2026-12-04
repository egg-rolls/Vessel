/**
 * Agents 卡片（纯展示）。
 *
 * 整卡就是一个按钮：点击进入该成员的智能体详情面板；
 * 不再单列「打开成员」按钮，卡片本身即入口。
 */
import { StatusChip } from '../../components/StatusChip';
import { Badge } from '../../components/ui';
import { CARD_SURFACE_CLASS } from '../../components/ui/card-surface';
import type { RosterAgent } from '../../gateway/team-roster';
import { t } from '../../i18n';
import { isClosedAgent, pendingRemovalBadgeKey } from '../../state/archive-visibility';
import { roleLabelKey, roleOf } from '../team/role';
import { agentDisplayName } from './agent-search';

export function AgentListRow({
  agent,
  nodeName,
  onOpen,
}: {
  agent: RosterAgent;
  nodeName: string;
  onOpen: () => void;
}) {
  const member = agent.member;
  const name = agentDisplayName(member);
  const presence =
    member.presence === 'live' ? t('agents.presence.live') : t('agents.presence.gone');
  // 停用 agent 只在开关打开时出现，因此必须一眼看出「待移除」：状态 chip 只说
  // 「已停用」，这枚 Badge 补上「· 待移除」的处置语义（tone 走既有 warn）。
  const closed = isClosedAgent(member);
  return (
    <li className="min-w-0">
      <button type="button" className={CARD_SURFACE_CLASS} onClick={onOpen}>
        <span className="flex min-w-0 items-start justify-between gap-2">
          <span className="flex min-w-0 flex-wrap items-center gap-2 wrap-anywhere text-md font-semibold text-ink">
            {name}
            <Badge>{t(roleLabelKey(roleOf(member)))}</Badge>
            {closed && (
              <Badge tone="warn" className="flex-none">
                {t(pendingRemovalBadgeKey('agent'))}
              </Badge>
            )}
          </span>
          <StatusChip status={member.state} />
        </span>
        <span className="min-w-0 wrap-anywhere text-xs text-faint">
          {nodeName}
          {agent.team ? ` · ${agent.team.name || agent.team.team_id}` : ''}
        </span>
        {/* model pin（M1 additive 只读查看）：数据源 = member.model 直读（agents.list /
            teams.get 双路透传既有），随 roster 失效事件（agent.* / run.*）重拉刷新。
            mono 截断 + 字形；空 pin = 跟随节点默认，复用 modelPicker.followDefault（faint）。
            纯派生显示，不改卡既有行为（整卡按钮入口 / role Badge / StatusChip / presence）。 */}
        <span className="flex min-w-0 items-center gap-1 text-xs">
          <span className="flex-none font-mono text-faint" aria-hidden="true">
            ✦
          </span>
          {member.model ? (
            <span className="min-w-0 truncate font-mono text-muted">{member.model}</span>
          ) : (
            <span className="truncate text-faint">{t('modelPicker.followDefault')}</span>
          )}
        </span>
        <span className="mt-auto inline-flex items-center gap-1 whitespace-nowrap text-sm text-muted">
          <span
            className={`size-1.75 rounded-full ${
              member.presence === 'live' ? 'bg-success' : 'bg-faint'
            }`}
            aria-hidden="true"
          />
          {presence}
        </span>
      </button>
    </li>
  );
}
