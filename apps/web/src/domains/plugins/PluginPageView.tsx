/**
 * plugin 页面宿主（CONTRACT-0.43 §2.1 / §7）：`#/plugins/<id>/<entry>`。
 *
 * 页面来源只有 `plugins.list` 的 contributions；未安装 / 禁用 / 旧 gateway
 * 时显示空态，不猜测目录。
 */

import { PageScaffold } from '@vessel-agent/plugin-ui';
import { useRef } from 'react';
import type { Route } from '../../app/router';
import { EmptyState, ErrorState, LoadingState, NotEnabledState } from '../../components/States';
import { useConnection } from '../../gateway/ConnectionProvider';
import { t, useLocale } from '../../i18n';
import { PluginEmbed } from './PluginEmbed';
import { PluginFrame } from './PluginFrame';
import { usePluginContributions } from './usePluginContributions';

type PluginsRoute = Extract<Route, { domain: 'plugins' }>;

const EMPTY_METHODS: ReadonlySet<string> = new Set();

export function PluginPageView({ route }: { route: PluginsRoute }) {
  useLocale();
  const { hasToken } = useConnection();
  const { plugins, pages, methodsByPlugin, state, reload } = usePluginContributions();

  // 淡入显式触发：key 仅在「首次加载态 → 非首次加载态」这一跳翻转一次（新挂载播放
  // motion-appear），不再依赖两分支 className 差异。后续刷新（loading 但 plugins
  // 非空）时 isFirstLoad 恒 false ⇒ key 不变 ⇒ 插件挂载（iframe/embedded）不重挂。
  const isFirstLoad = state.status === 'loading' && plugins.length === 0;
  const wasFirstLoadRef = useRef(false);
  const appearKeyRef = useRef(0);
  if (isFirstLoad) {
    wasFirstLoadRef.current = true;
  } else if (wasFirstLoadRef.current) {
    wasFirstLoadRef.current = false;
    appearKeyRef.current += 1;
  }

  const pluginId = route.pluginId ?? '';
  const plugin = plugins.find((item) => item.name === pluginId && item.enabled);
  const page = pages.find(
    (item) =>
      item.pluginId === pluginId && (route.entry === undefined || item.entry === route.entry),
  );

  // plugin-embed 契约 §8：component && ui_trust === 'embedded' && ui_embed →
  // PluginEmbed；否则 PluginFrame（现状不变）。信任档服务端计算，前端只消费。
  const renderMount = (className: string) => {
    if (plugin === undefined || page === undefined) return null;
    const methods = methodsByPlugin.get(plugin.name) ?? EMPTY_METHODS;
    if (
      page.component !== undefined &&
      plugin.ui_trust === 'embedded' &&
      plugin.ui_embed !== undefined &&
      plugin.ui_bundle_hash !== undefined
    ) {
      return <PluginEmbed plugin={plugin} page={page} methods={methods} className={className} />;
    }
    return (
      <PluginFrame
        pluginId={plugin.name}
        entry={page.entry}
        title={page.title}
        methods={methods}
        className={className}
      />
    );
  };

  const body = (() => {
    if (!hasToken) {
      return (
        <NotEnabledState
          title={t('plugins.page.notConnected')}
          reason={t('plugins.page.notConnectedReason')}
        />
      );
    }
    if (pluginId === '') {
      return <EmptyState title={t('plugins.page.notFound')} />;
    }
    if (state.status === 'loading' && plugins.length === 0) {
      return <LoadingState label={t('plugins.page.loading')} />;
    }
    if (state.status === 'error' && plugins.length === 0) {
      return <ErrorState message={state.error} onRetry={reload} />;
    }
    if (plugin === undefined || page === undefined) {
      return <EmptyState title={t('plugins.page.notFound')} />;
    }
    return renderMount('flex-1 min-h-0');
  })();

  // 有可用插件页面时，整块内容区交给插件挂载（embedded 组件或 iframe）：宿主不加
  // padding / max-width / PageHeader，插件自己决定布局与滚动。空态 / 错误态才用
  // 带 padding 的容器。
  if (plugin !== undefined && page !== undefined) {
    return (
      <div
        key={appearKeyRef.current}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden focus:outline-none motion-appear"
      >
        {renderMount('min-h-0 w-full flex-1')}
      </div>
    );
  }

  // 空态才解释「为什么没有页面」；加载 / 错误态由 body 自己说明。
  const loadingOrError =
    (state.status === 'loading' || state.status === 'error') && plugins.length === 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
      <PageScaffold
        title={page?.title ?? t('nav.domain.plugins')}
        subtitle={hasToken && !loadingOrError ? t('plugins.page.notFoundReason') : undefined}
      >
        {body}
      </PageScaffold>
    </div>
  );
}
