/**
 * OS 通知桥：壳主进程订阅 gateway 交互事件 → 系统通知。
 *
 * webui 无 Notification API 依赖（probe §2.5）——这是桌面相对浏览器的真实增量
 * （浏览器后台标签没有系统通知）。点击通知 ⇒ 聚焦窗口 + hash 深链到待批页
 * （webui hash 路由单源，零 webui 改动）。窗口已聚焦时不打扰（用户正在看 webui）。
 *
 * 与 mobile Web Push 是平台层两路消费端，不合并（architect 会签）。
 *
 * @module @vessel-agent/desktop/main/notifications
 */

import { type BrowserWindow, Notification } from 'electron';
import type { PendingInteraction, ShellGateway } from './gateway';
import { focusAndNavigate } from './window';

function notificationText(interaction: PendingInteraction): { title: string; body: string } {
  switch (interaction.kind) {
    case 'permission':
      return {
        title: 'Vessel — 权限请求',
        body: `${interaction.tool ?? '工具'} 需要你的确认`,
      };
    case 'ask':
      return { title: 'Vessel — 询问待回答', body: '有一条询问等待回复' };
    case 'notify':
      return {
        title: interaction.title ?? 'Vessel 通知',
        body: interaction.body ?? '',
      };
  }
}

export function attachNotificationBridge(
  gateway: ShellGateway,
  getWindow: () => BrowserWindow | undefined,
): void {
  gateway.on('interaction', (interaction: PendingInteraction) => {
    if (!Notification.isSupported()) return;
    const win = getWindow();
    // 窗口在前台 ⇒ 用户已能看到 webui 内的卡片，不重复打扰。
    if (win?.isVisible() && win.isFocused()) return;
    const { title, body } = notificationText(interaction);
    const notification = new Notification({
      title,
      body,
      silent: interaction.salience !== 'high',
    });
    notification.on('click', () => {
      const target = getWindow();
      if (target === undefined) return;
      const hash =
        interaction.sessionId !== undefined
          ? `#/pending?session=${encodeURIComponent(interaction.sessionId)}`
          : '#/pending';
      focusAndNavigate(target, hash);
    });
    notification.show();
  });
}
