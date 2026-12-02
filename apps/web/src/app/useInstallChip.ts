/**
 * 安装引导一次性 chip（q-mobile-ux-p1 D3）：MessageBar 既有 transient 轨承载，
 * 零新容器（L-051）。资格 = 触摸设备 + 第 2 次访问 + 连接 open + 未安装 +
 * 未「不再提示」+ 本会话未出过（事实单源 src/pwa-install.ts）。
 *
 * 频控：每次会话至多 1 条；× 关闭只关本次会话，「不再提示」永久记忆。
 * 鉴权/错误类 chip 优先由 AppShell 组合顺序保证（shellItems 恒在前）。
 */
import { useEffect, useState } from 'react';
import { t } from '../i18n';
import {
  dismissInstallForever,
  installChipEligible,
  markChipShown,
  recordVisit,
} from '../pwa-install';
import type { ShellNoticeItem } from './shellNoticeItems';

export interface InstallChipOptions {
  /** 连接 open 的实时事实（ConnectionProvider 单源）。 */
  connectionOpen: boolean;
  /** 「查看方法」落点：设置弹窗连接分类的安装小节（AppShell 注入 navigate）。 */
  onOpenInstall: () => void;
}

export function useInstallChip({
  connectionOpen,
  onOpenInstall,
}: InstallChipOptions): ShellNoticeItem | null {
  const [visible, setVisible] = useState(false);

  // 访问计数每会话一次（pwa-install 内部 sessionStorage 闸）；挂载即记。
  useEffect(() => {
    recordVisit();
  }, []);

  // 连接 open 到达时核一次资格；出过即 markChipShown（会话闸）。
  useEffect(() => {
    if (!connectionOpen) return;
    if (!installChipEligible()) return;
    markChipShown();
    setVisible(true);
  }, [connectionOpen]);

  if (!visible) return null;
  return {
    id: 'pwa-install',
    tone: 'info',
    text: t('pwa.installChip'),
    actions: [
      {
        label: t('pwa.installChip.how'),
        onClick: () => {
          setVisible(false);
          onOpenInstall();
        },
      },
      {
        label: t('pwa.installChip.never'),
        onClick: () => {
          dismissInstallForever();
          setVisible(false);
        },
      },
    ],
    onDismiss: () => setVisible(false),
  };
}
