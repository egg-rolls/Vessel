/**
 * 名册树行（q-roster-depth2-visibility，纯展示 + caret 唯一行内交互件）。
 *
 * 整行点击 = 打开成员（与旧卡 onOpen 同动作）；caret = 折叠/展开（E4：行内
 * 唯一可交互件）。缩进 / 导轨 / 行高 48 由 styles/domains/agents.css 表达；
 * 本文件只出结构与 aria（APG treeitem：level / expanded / posinset / setsize）。
 * 折叠态让位角色徽标、留「N 下属 · M 活跃」摘要（计数 muted，G4）。
 */
import type { CSSProperties, ReactNode } from 'react';
import { StatusChip } from '../../components/StatusChip';
import { Badge } from '../../components/ui';
import type { RosterAgent } from '../../gateway/team-roster';
import { t } from '../../i18n';
import { isClosedAgent, pendingRemovalBadgeKey } from '../../state/archive-visibility';
import { roleLabelKey, roleOf } from '../team/role';
import { agentDisplayName } from './agent-search';

export interface AgentListRowProps {
  agent: RosterAgent;
  nodeName: string;
  /** 缩进深度（平铺态 = 0；树态 = 服务端 depth）。 */
  depth: number;
  /** 行 key（roving tabindex / 键盘导航定位用）。 */
  rowKey: string;
  tabIndex: number;
  /** 平铺（深度≥2 筛选 / fallback）：无 caret、无导轨。 */
  flat?: boolean;
  /** 筛选态行内 L 徽标（A8 保留；fallback 段头已表达 depth ⇒ 不加）。 */
  lchip?: boolean;
  hasChildren?: boolean;
  collapsed?: boolean;
  stats?: { total: number; active: number };
  /** 跨 team / 全 team 视图根行显示「节点·团队」。 */
  showWhere?: boolean;
  posinset: number;
  setsize: number;
  onOpen: () => void;
  onToggle?: () => void;
  /** 嵌套 ul[role=group]（树态由调用方递归传入）。 */
  children?: ReactNode;
}

export function AgentListRow({
  agent,
  nodeName,
  depth,
  rowKey,
  tabIndex,
  flat = false,
  lchip = false,
  hasChildren = false,
  collapsed = false,
  stats,
  showWhere = false,
  posinset,
  setsize,
  onOpen,
  onToggle,
  children,
}: AgentListRowProps) {
  const member = agent.member;
  const name = agentDisplayName(member);
  const presence =
    member.presence === 'live' ? t('agents.presence.live') : t('agents.presence.gone');
  const closed = isClosedAgent(member);
  // 活跃强调（v2）：depth≥2 且 running ⇒ 名称 600 + 既有 chip；不改 chip 语义。
  const active = depth >= 2 && member.state === 'running';
  const branch = !flat && hasChildren;
  const summary =
    branch && collapsed && stats
      ? stats.active > 0
        ? t('agents.tree.subordinatesActive', { total: stats.total, active: stats.active })
        : t('agents.tree.subordinates', { total: stats.total })
      : undefined;
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: 键盘走 APG Tree 委托（ul[role=tree] onKeyDown，Enter/Space 同动作）
    <li
      role="treeitem"
      aria-level={depth + 1}
      aria-posinset={posinset}
      aria-setsize={setsize}
      {...(branch ? { 'aria-expanded': !collapsed } : {})}
      data-row-key={rowKey}
      tabIndex={tabIndex}
      className="roster-item min-w-0"
      style={{ '--depth': flat ? 0 : Math.min(depth, 4) } as CSSProperties}
      onClick={(event) => {
        // 嵌套 group 在 li 内：阻止冒泡，点子行不触发父行 onOpen。
        event.stopPropagation();
        onOpen();
      }}
    >
      <div className={`roster-row${flat ? ' is-flat' : ''}${active ? ' is-active' : ''}`}>
        {flat ? null : branch ? (
          <button
            type="button"
            className="roster-caret"
            aria-label={collapsed ? t('agents.tree.expand') : t('agents.tree.collapse')}
            tabIndex={-1}
            onClick={(event) => {
              event.stopPropagation();
              onToggle?.();
            }}
          >
            <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
          </button>
        ) : (
          <span className="roster-caret is-leaf" aria-hidden="true" />
        )}
        <span
          className={`roster-dot${member.presence === 'live' ? ' is-live' : ''}`}
          role="img"
          aria-label={presence}
        />
        <span className="roster-name">{name}</span>
        {lchip && <span className="roster-lchip">L{depth}</span>}
        {/* 折叠让位徽标（S1：勿挤掉名称）；摘要计数 muted 由样式表达。 */}
        {!collapsed && <Badge>{t(roleLabelKey(roleOf(member)))}</Badge>}
        {closed && (
          <Badge tone="warn" className="flex-none">
            {t(pendingRemovalBadgeKey('agent'))}
          </Badge>
        )}
        {showWhere && (
          <span className="roster-where">
            {nodeName}
            {agent.team ? ` · ${agent.team.name || agent.team.team_id}` : ''}
          </span>
        )}
        {summary && <span className="roster-subcount">{summary}</span>}
        {/* model pin：仅显式 pin（空 pin 不出字，行内从简）。 */}
        {member.model && <span className="roster-model">{member.model}</span>}
        <StatusChip status={member.state} />
      </div>
      {children}
    </li>
  );
}

/**
 * 父占位行（B1/A9 现形态）：父 released / private fail-closed 不在窗口 ⇒
 * 「不可见成员（已退役或私有）」，aria「父成员不可见」。非成员：无点 / chip /
 * caret，子常显不可折叠；muted 成员行形，零静默丢。
 */
export function RosterPlaceholderRow({
  depth,
  rowKey,
  tabIndex,
  posinset,
  setsize,
  children,
}: {
  depth: number;
  rowKey: string;
  tabIndex: number;
  posinset: number;
  setsize: number;
  children?: ReactNode;
}) {
  return (
    <li
      role="treeitem"
      aria-level={depth + 1}
      aria-posinset={posinset}
      aria-setsize={setsize}
      aria-label={t('agents.tree.placeholderAria')}
      data-row-key={rowKey}
      tabIndex={tabIndex}
      className="roster-item min-w-0"
      style={{ '--depth': Math.min(Math.max(depth, 0), 4) } as CSSProperties}
    >
      <div className="roster-row is-placeholder">
        <span className="roster-caret is-leaf" aria-hidden="true" />
        <span className="roster-dot is-hidden" aria-hidden="true" />
        <span className="roster-name">{t('agents.tree.placeholder')}</span>
      </div>
      {children}
    </li>
  );
}
