/**
 * 未连引擎中央提示（q-mobile-ui-restructure M6）——移动聊天/列表根页 additive 空态。
 *
 * 人话标题「连上你电脑上的 Vessel」+ 一行说明 + 字形（复用 EmptyState 吉祥物槽），
 * 零引擎术语（two-faces 稿 §1.2 话术同轨）；点击「去连接」→ GatewayView 引导态
 * （ConnectionForm 唯一入口，勿第二套配置面）。已配已连永不见。
 *
 * 触发复用既有连接事实（不另立状态机）：无 token（未配）/ stale（断连越过 2s 宽限，
 * link-status 既有轨）/ error / closed（终态）。connecting/reconnecting 宽限窗内不提示
 * （additive 空态非首屏墙，宪 0 启动即连守）；重连/backoff ambient 仍 MessageBar 既有轨。
 * 薄组件复用 EmptyState/Button（零新容器/组件面）。
 */
import { EmptyState } from '../../components/States';
import { Button } from '../../components/ui';
import { useConnection } from '../../gateway/ConnectionProvider';
import { t } from '../../i18n';

/** 移动根页是否该显示未连中央提示（已配已连永 false）。 */
export function useConnectPromptVisible(): boolean {
  const { hasToken, connectionState, stale } = useConnection();
  return !hasToken || stale || connectionState === 'error' || connectionState === 'closed';
}

export function ConnectPrompt({ onOpen }: { onOpen: () => void }) {
  return (
    <EmptyState
      title={t('mobile.connect.title')}
      description={t('mobile.connect.desc')}
      action={
        <Button type="button" variant="primary" onClick={onOpen}>
          {t('mobile.connect.action')}
        </Button>
      }
    />
  );
}
