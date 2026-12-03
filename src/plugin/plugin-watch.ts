/**
 * 插件发现根变更监听（0.43 热重载 gap，独立部分；L1-06 B2 感知收敛）。
 *
 * 只监听 project / user 插件发现根（②独立域）；事件在 300ms 窗口内去抖后
 * 回调一次 `onChange({ paths })`。**用户 config.yaml 感知单源 = config-watch**
 * （CONTRACT-hot-apply 稳定闸 / O6 指纹 / S2 备份 / 危险分类 / notice）——本模块
 * 不再监听用户 config（原 configPaths 选项已删，宪法 10.5 无显式传参方消死口子）。
 *
 * 接线点（全仓两处，均不传 configPaths）：
 * - `src/runtime/bootstrap.ts`：localPluginWatch → 共享 localPluginReloader.reload()
 *   （rescan + child 热重载 + in-process sync；getConfig=liveConfigRef）。
 * - `src/cli.ts`：serve 网络面复用 bootstrap 单 watch（L1-06 B1 合一，cli 第二
 *   watch 已删）；config.yaml 变更经 config-watch apply 闭包 plugins.* diff 驱动
 *   同一共享 reloader（单飞 + trailing 保序）。
 *
 * @module vessel/plugin-watch
 */

import { existsSync, type FSWatcher, watch } from 'node:fs';
import * as path from 'node:path';
import { defaultPluginRoots } from './plugin-loader';

export interface PluginWatchChange {
  /** 本次窗口内发生变化的具体路径（目录变更时为目录） */
  paths: string[];
}

export interface PluginWatchOptions {
  /** 覆盖监听根；缺省 project + user 插件发现根 */
  roots?: readonly string[];
  /** 去抖窗口，缺省 300ms */
  debounceMs?: number;
  onChange: (change: PluginWatchChange) => void;
}

export interface PluginWatchHandle {
  close(): void;
}

/** 默认监听根：project / user（内置 repo 不热监听） */
function defaultWatchRoots(): string[] {
  return defaultPluginRoots()
    .filter((root) => root.source === 'project' || root.source === 'user')
    .map((root) => root.dir);
}

/**
 * 启动变更监听。`onChange` 只报告路径；重新扫描 / 重载由调用方决定。
 * 单个根不可 watch（平台不支持 recursive / 路径不存在）时跳过该根。
 */
export function startPluginWatch(options: PluginWatchOptions): PluginWatchHandle {
  const debounceMs = options.debounceMs ?? 300;
  const roots = options.roots ?? defaultWatchRoots();
  const watchers: FSWatcher[] = [];
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (changed: string): void => {
    pending.add(changed);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      const paths = [...pending].sort();
      pending.clear();
      options.onChange({ paths });
    }, debounceMs);
  };

  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    try {
      const watcher = watch(dir, { recursive: true }, (_event, filename) => {
        schedule(filename === null ? dir : path.join(dir, filename.toString()));
      });
      watcher.on('error', () => {
        // 监听失效不阻断主流程；下次进程启动重新建立。
      });
      watchers.push(watcher);
    } catch {
      // 平台不支持 recursive watch：跳过该根。
    }
  }

  return {
    close(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      pending.clear();
      for (const watcher of watchers) watcher.close();
      watchers.length = 0;
    },
  };
}
