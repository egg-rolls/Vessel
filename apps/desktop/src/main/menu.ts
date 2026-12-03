/**
 * 原生菜单。accelerator 让位 webui 已占用快捷键（Ctrl/Cmd+K 面板、Ctrl/Cmd+, 设置，
 * apps/web/src/app/shortcuts.ts:26-47）：壳菜单「设置」hash 导航到 webui 设置路由，
 * 不占 Cmd+,（probe §4.2 冲突裁定）。mac 应用菜单保留标准 Edit role——
 * 没有它远程页面里 Cmd+C/V/X 不工作（Electron 已知行为）。
 *
 * @module @vessel-agent/desktop/main/menu
 */

import {
  app,
  type BrowserWindow,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  shell,
} from 'electron';
import { focusAndNavigate } from './window';

const REPO_URL = 'https://github.com/egg-rolls/Vessel';

export interface MenuActions {
  showConnectionSettings: () => void;
  showEngineStatus: () => void;
  checkForUpdates: () => void;
}

export function buildAppMenu(win: BrowserWindow, actions: MenuActions): Menu {
  const isMac = process.platform === 'darwin';

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              {
                label: '引擎状态…',
                click: () => actions.showEngineStatus(),
              },
              {
                label: '连接设置…',
                click: () => actions.showConnectionSettings(),
              },
              {
                label: '检查更新…',
                click: () => actions.checkForUpdates(),
              },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: '文件',
      submenu: [
        {
          label: '引擎状态…',
          accelerator: 'CmdOrCtrl+Shift+E',
          click: () => actions.showEngineStatus(),
        },
        {
          label: '连接设置…',
          accelerator: 'CmdOrCtrl+Shift+C',
          click: () => actions.showConnectionSettings(),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? [{ type: 'separator' as const }, { role: 'front' as const }]
          : [{ role: 'close' as const }]),
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: 'Vessel 文档',
          click: () => void shell.openExternal(`${REPO_URL}#readme`),
        },
        {
          label: '报告问题',
          click: () => void shell.openExternal(`${REPO_URL}/issues`),
        },
        { type: 'separator' },
        {
          label: '检查更新…',
          click: () => actions.checkForUpdates(),
        },
        ...(!isMac
          ? [
              { type: 'separator' as const },
              {
                label: '关于 Vessel',
                click: () => {
                  void dialog.showMessageBox({
                    type: 'info',
                    title: '关于 Vessel',
                    message: 'Vessel 桌面版',
                    detail: `版本 ${app.getVersion()}（壳原生面；Web 控制台随 gateway 更新）\nhttps://github.com/egg-rolls/Vessel`,
                  });
                },
              },
            ]
          : []),
      ],
    },
  ];

  // 「设置」入口让位 webui：hash 导航到设置路由（不占 Cmd+,）。
  template.splice(isMac ? 2 : 1, 0, {
    label: '前往',
    submenu: [
      {
        label: '消息（待批）',
        accelerator: 'CmdOrCtrl+Shift+M',
        click: () => focusAndNavigate(win, '#/pending'),
      },
      {
        label: '设置',
        click: () => focusAndNavigate(win, '#/settings'),
      },
    ],
  });

  return Menu.buildFromTemplate(template);
}
