import { DomainIcon } from '../components/DomainIcon';
import { cn } from '../components/ui/cn';
import { t, useLocale } from '../i18n';
import {
  mobileTabIcon,
  mobileTabLabel,
  mobileTabRoute,
  useMobileBottomNavTabs,
} from './mobile-nav';
import { isDomainActive } from './nav';
import type { Route } from './router';

const itemClass =
  'flex min-h-14 flex-1 flex-col items-center justify-center gap-1 border-0 bg-transparent text-xs text-muted';
const activeClass = 'rounded-sm bg-accent-soft text-accent-ink';

/**
 * 移动底导（q-mobile-ui-restructure M3 配置化）。
 *
 * tab 列表 = mobile.bottomNav config 单源（useMobileBottomNavTabs：configStore 快照 +
 * uiStore overlay，镜像 validator；缺省 [chat, teams, mine]）。mine 常驻末位（不可移除
 * 不可移动，picker 硬约束）。cap≤5 含 mine。
 *
 * **More sheet 移动退役**（M3④）：⋯ 钮 + ModalShell More 面 ≤680 移除——系统面
 * （observe/settings）已由我的页系统分区承接（designLab 已入能力组 grid，
 * q-design-lab-nav-move）；桌面 More 无涉（本组件仅
 * max-compact 渲染）。读 config 零 backend 写。
 */
export function BottomNav({ route, navigate }: { route: Route; navigate: (route: Route) => void }) {
  useLocale();
  const tabs = useMobileBottomNavTabs();
  return (
    <nav
      // 顶缘一条线：暗色档 elev-1 是空阴影，底导与页面同底色 —— 没有这条线时
      // 滚到折线处的行像被「盖住」而不是「滚到栏下面」（用户反馈：我的页能力
      // 第二排文字被盖）。线只标出栏的上缘，栏本身仍在流内（不压内容）。
      className="hidden flex-none items-stretch justify-around border-t border-line bg-surface shadow-elev-1 [padding-bottom:env(safe-area-inset-bottom)] forced-colors:border max-compact:flex"
      aria-label={t('nav.bottomLabel')}
    >
      {tabs.map((id) => {
        const icon = mobileTabIcon(id);
        const active = isDomainActive(route, icon);
        return (
          <button
            key={id}
            type="button"
            className={cn(itemClass, active && activeClass)}
            aria-current={active ? 'page' : undefined}
            onClick={() => navigate(mobileTabRoute(id))}
          >
            <DomainIcon domain={icon} />
            {/* M1 type scale：底导 label 11.5px（text-sm=--size-sm，勘误：scale 无 11px 值）；
                rebase 语义并集：F2 M3 配置化新结构承接，More 面已退役（M3④）旧改动作废 */}
            <span className="text-sm">{mobileTabLabel(id)}</span>
          </button>
        );
      })}
    </nav>
  );
}
