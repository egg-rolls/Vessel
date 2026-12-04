/**
 * 移动底导定制 picker（q-mobile-ui-restructure M3，设置 → 底部菜单栏节）。
 *
 * 已选列表：拖序（HTML5 DnD）+ 上/下移（触控/键盘可达）+ 移除——**mine 除外**（常驻
 * 末位硬约束，不可移除不可移动，证伪面③）。可添加 grid：17 方形块（NavGridBlock 变体
 * 复用，NAV_GROUPS 14 + designLab/observe/settings；mine 不在集；插件页 v1 不入）。
 * cap≤5 含 mine：达上限禁添加。
 *
 * 写路径：每次变更经镜像 validator（parseMobileBottomNav）fail-loud 预校 → 合法才
 * writer.save(mobile.bottomNav string def, JSON, 'user')（config.set 既有写面，backend
 * validator 已落 ff6d52ba）；非法拒 + toast，不静默截断。读 config 零 backend 写。
 */
import { useState } from 'react';
import {
  MOBILE_ADDABLE_TABS,
  MOBILE_BOTTOM_NAV_DEFAULT,
  MOBILE_BOTTOM_NAV_KEY,
  MOBILE_BOTTOM_NAV_MAX,
  MOBILE_BOTTOM_NAV_PINNED,
  mobileTabIcon,
  mobileTabLabel,
  parseMobileBottomNav,
} from '../../../app/mobile-nav';
import { NavGridBlock } from '../../../app/NavGridBlock';
import { DomainIcon } from '../../../components/DomainIcon';
import { useToast } from '../../../components/ToastProvider';
import { cn } from '../../../components/ui/cn';
import { t } from '../../../i18n';
import { readDisplayValue } from '../../../state/display-settings';
import { CORE_SETTINGS } from '../../../state/settings-registry';
import { resourceData } from '../../../state/useResource';
import { useConfigStore } from '../../../stores/configStore';
import { useUiStore } from '../../../stores/uiStore';
import { useSettingsWriter } from './useSettingsWriter';

const MOVE_BUTTON_CLASS =
  'inline-flex size-touch flex-none items-center justify-center rounded-md bg-transparent text-base text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-35';

export function BottomNavPicker() {
  const writer = useSettingsWriter();
  const toast = useToast();
  const config = useConfigStore((state) => state.config);
  const pending = useUiStore((state) => state.settingsPending);
  const data = resourceData(config);
  const [dragId, setDragId] = useState<string | null>(null);

  const raw = pending[MOBILE_BOTTOM_NAV_KEY] ?? readDisplayValue(data, MOBILE_BOTTOM_NAV_KEY);
  const parsed = parseMobileBottomNav(raw);
  const tabs = parsed.ok ? parsed.tabs : [...MOBILE_BOTTOM_NAV_DEFAULT];
  const def = CORE_SETTINGS.find((entry) => entry.key === MOBILE_BOTTOM_NAV_KEY);

  const nonMine = tabs.filter((id) => id !== MOBILE_BOTTOM_NAV_PINNED);
  const atCap = tabs.length >= MOBILE_BOTTOM_NAV_MAX;

  /** 镜像 validator fail-loud 预校 → 合法才落存（config.set scope=user）。 */
  const commit = (next: string[]) => {
    if (!def) return;
    const json = JSON.stringify(next);
    const result = parseMobileBottomNav(json);
    if (!result.ok) {
      toast.error(t('mobile.bottomNav.invalid', { reason: result.reason }));
      return;
    }
    void writer.save(def, json, 'user');
  };

  const removeTab = (id: string) => {
    if (id === MOBILE_BOTTOM_NAV_PINNED) return;
    commit(tabs.filter((entry) => entry !== id));
  };

  const addTab = (id: string) => {
    if (id === MOBILE_BOTTOM_NAV_PINNED || tabs.includes(id) || atCap) return;
    commit([...nonMine, id, MOBILE_BOTTOM_NAV_PINNED]);
  };

  const moveTab = (id: string, direction: -1 | 1) => {
    if (id === MOBILE_BOTTOM_NAV_PINNED) return;
    const index = nonMine.indexOf(id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= nonMine.length) return;
    const next = [...nonMine];
    const moved = next[index];
    const swap = next[target];
    if (moved === undefined || swap === undefined) return;
    next[index] = swap;
    next[target] = moved;
    commit([...next, MOBILE_BOTTOM_NAV_PINNED]);
  };

  const dropOn = (targetId: string) => {
    if (!dragId || dragId === targetId) return;
    if (dragId === MOBILE_BOTTOM_NAV_PINNED || targetId === MOBILE_BOTTOM_NAV_PINNED) return;
    const next = nonMine.filter((entry) => entry !== dragId);
    const index = next.indexOf(targetId);
    if (index < 0) return;
    next.splice(index, 0, dragId);
    setDragId(null);
    commit([...next, MOBILE_BOTTOM_NAV_PINNED]);
  };

  return (
    <div className="flex flex-col gap-3">
      {/* 已选列表（拖序 + 上/下移 + 移除；mine 常驻末位锁定）。 */}
      <ul className="flex flex-col gap-1" aria-label={t('mobile.bottomNav.selected')}>
        {tabs.map((id, index) => {
          const pinned = id === MOBILE_BOTTOM_NAV_PINNED;
          return (
            <li
              key={id}
              draggable={!pinned}
              onDragStart={() => setDragId(id)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={() => dropOn(id)}
              onDragEnd={() => setDragId(null)}
              className={cn(
                'flex items-center gap-2 rounded-md bg-raised px-2 py-1',
                dragId === id && 'opacity-50',
              )}
            >
              <span className="inline-flex flex-none text-muted [&_svg]:size-5" aria-hidden="true">
                <DomainIcon domain={mobileTabIcon(id)} />
              </span>
              <span className="min-w-0 flex-1 truncate text-sm text-ink">{mobileTabLabel(id)}</span>
              {pinned ? (
                <span className="flex-none text-xs text-faint">{t('mobile.bottomNav.pinned')}</span>
              ) : (
                <>
                  <button
                    type="button"
                    className={MOVE_BUTTON_CLASS}
                    disabled={index === 0}
                    aria-label={t('mobile.bottomNav.moveUp', { name: mobileTabLabel(id) })}
                    onClick={() => moveTab(id, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className={MOVE_BUTTON_CLASS}
                    disabled={index === nonMine.length - 1}
                    aria-label={t('mobile.bottomNav.moveDown', { name: mobileTabLabel(id) })}
                    onClick={() => moveTab(id, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className={cn(MOVE_BUTTON_CLASS, 'text-danger hover:bg-danger-soft')}
                    aria-label={t('mobile.bottomNav.remove', { name: mobileTabLabel(id) })}
                    onClick={() => removeTab(id)}
                  >
                    ×
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>

      {/* 可添加 grid（17 方形块；已选标记 active，达 cap 禁添加）。 */}
      <div className="flex flex-col gap-2">
        <h4 className="text-xs font-medium tracking-wider text-muted uppercase">
          {t('mobile.bottomNav.add')}
        </h4>
        <div className="grid grid-cols-3 gap-2 compact:grid-cols-4 wide:grid-cols-6">
          {MOBILE_ADDABLE_TABS.map((id) => {
            const selected = tabs.includes(id);
            return (
              <NavGridBlock
                key={id}
                icon={mobileTabIcon(id)}
                label={mobileTabLabel(id)}
                active={selected}
                disabled={selected || atCap}
                onClick={() => addTab(id)}
              />
            );
          })}
        </div>
      </div>

      <p className="text-xs text-muted">
        {t('mobile.bottomNav.hint', { max: MOBILE_BOTTOM_NAV_MAX })}
      </p>
    </div>
  );
}
