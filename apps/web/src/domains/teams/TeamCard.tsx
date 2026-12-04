/**
 * 单个 Team 卡片：名称 / 成员 / 在线 / 归档标记 + 右侧 ActionMenu。
 *
 * id 与描述不进卡片（DESIGN-0.33.0 §4 step 3）：
 * - `team_id` 属 Detail 槽 —— 需要时走 ActionMenu「复制团队 ID」，不再常显占一行；
 * - 可选描述会让卡高在 2/4 行之间跳动，破坏列表的等高扫描。
 */
import { useState } from 'react';
import { ActionMenu, type ActionMenuItem } from '../../components/ActionMenu';
import { Badge, useLongPress } from '../../components/ui';
import type { NodeView } from '../../gateway/NodeProvider';
import type { TeamSummary } from '../../gateway/types';
import { t } from '../../i18n';
import { isArchivedTeam, pendingRemovalBadgeKey } from '../../state/archive-visibility';

interface TeamCardProps {
  node: NodeView;
  team: TeamSummary;
  /** 当前详情路由就是这张卡片：`accent-soft` 高亮 + `aria-current`。 */
  active: boolean;
  /**
   * 「有成员在跑」= 该 Team 任一成员的 `agent_id` 在 `health.get.runtime.scheduler.running`
   * 里（`state/team-order.ts#teamsWithRunningMember`）。
   *
   * 文案刻意不写「运行中」：一个 Team 本身不是执行单位，跑起来的是它的某个成员 ——
   * 写「有成员在跑」才是这件事的真话（会话卡那边才该说「运行中」）。
   */
  running: boolean;
  menuItems: (node: NodeView, team: TeamSummary) => ActionMenuItem[];
  onOpen: (node: NodeView, team: TeamSummary) => void;
  /** ≤680 移动（M5）：长按开菜单（⋯ 触发器隐藏）；桌面 hover ⋯ 保留。 */
  mobile?: boolean;
}

export function TeamCard({ node, team, active, menuItems, onOpen, mobile = false }: TeamCardProps) {
  // M5 长按上下文菜单：移动长按卡片 → 受控 open ActionMenu（items≡⋯ 集既有）。
  const [menuOpen, setMenuOpen] = useState(false);
  const longPress = useLongPress(() => setMenuOpen(true), mobile);
  // 归档 Team 只在开关打开时出现（默认被列表裁掉），所以它必须与正常卡片**一眼可分**：
  // 降透明度 + 「已归档 · 待移除」标记，而不是和活着的 Team 长得一模一样。
  const archived = isArchivedTeam(team);
  return (
    // 选中态与会话侧 `.session-row.active` 同一套信号（accent-soft），
    // 类与 aria 只加在既有节点上，DOM 结构不动。
    <li
      className={`teams-card ${active ? 'active' : ''} ${archived ? 'opacity-70' : ''}`.trim()}
      onPointerDown={longPress.onPointerDown}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClickCapture={longPress.onClickCapture}
    >
      <button
        type="button"
        className="teams-card-open"
        title={t('teams.card.open')}
        aria-current={active ? 'true' : undefined}
        onClick={() => onOpen(node, team)}
      >
        <span className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate font-semibold">{team.name || team.team_id}</span>
          <span className="flex flex-none items-center gap-2">
            {/* 0.55.1：删掉「有成员在跑」文字徽标（用户判定为多余设计，与会话卡同一处理）。
                位置本身已经表达这件事；徽标消失时反而会误导。 */}
            {archived && (
              <Badge tone="warn" className="flex-none">
                {t(pendingRemovalBadgeKey('team'))}
              </Badge>
            )}
          </span>
        </span>
        <span className="flex flex-wrap gap-3 text-sm text-muted">
          <span>{t('teams.card.members', { members: team.member_count })}</span>
          <span>
            {team.online_count !== undefined
              ? t('teams.card.online', { online: team.online_count })
              : '—'}
          </span>
        </span>
      </button>
      <ActionMenu
        className="teams-card-menu"
        label={`${t('common.moreActions')}: ${team.name || team.team_id}`}
        items={menuItems(node, team)}
        {...(mobile ? { open: menuOpen, onOpenChange: setMenuOpen } : {})}
      />
    </li>
  );
}
