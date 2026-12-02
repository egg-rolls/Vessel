/**
 * 连接摘要 view（vscode-settings-design §6）：gateway 连接状态 / 节点 / 版本
 * 只读诊断面 + [打开 Gateway 页]。旧 ConfigView 与 gateway 入口能力不丢。
 *
 * q-mobile-ux-p1 D4：同节追加「安装到主屏幕」常驻小节——安装是接入方式的一种，
 * 住在连接工作流里（设计稿 §3 容器论证）。诚实兜底链：Android 一键 prompt →
 * 不可用时手动步骤文案；iOS 恒手动 3 步（系统限制，无假按钮）；已安装态只展示
 * 状态。文案不承诺 P2/P3 能力（推送/离线不在本批）。
 */
import { useState, useSyncExternalStore } from 'react';
import { Badge, Button } from '../../../components/ui';
import { Icon } from '../../../components/ui/Icon';
import { useConnection } from '../../../gateway/ConnectionProvider';
import { t } from '../../../i18n';
import {
  getInstallPrompt,
  isIOS,
  isStandalone,
  promptInstall,
  subscribeInstallPrompt,
} from '../../../pwa-install';
import { resourceData } from '../../../state/useResource';
import { useConfigStoreApi } from '../../../stores/useConfigStoreApi';

export function ConnectionSection({ onOpenGateway }: { onOpenGateway: () => void }) {
  const { connectionState, hasToken, nodeLabel } = useConnection();
  const { config } = useConfigStoreApi();
  const data = resourceData(config);
  const stateLabel = hasToken ? connectionState : 'no-token';
  const tone = connectionState === 'open' && hasToken ? 'success' : 'warn';

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 rounded-sm border border-line bg-transparent p-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge tone={tone}>{stateLabel}</Badge>
          {nodeLabel && <span className="text-muted">{nodeLabel}</span>}
          {data?.config?.schema_version !== undefined && (
            <span className="font-mono text-xs text-faint">
              schema v{String(data.config.schema_version)}
            </span>
          )}
        </div>
        <Button variant="link" className="self-start text-sm" onClick={onOpenGateway}>
          {t('settings.dialog.openGateway')} →
        </Button>
      </div>
      <InstallSubsection />
    </div>
  );
}

/** 安装小节：已安装 / Android 一键 / iOS 手动三态，事实单源 src/pwa-install.ts。 */
function InstallSubsection() {
  // prompt 可用性订阅（beforeinstallprompt / appinstalled 事件驱动）。
  const promptAvailable = useSyncExternalStore(
    subscribeInstallPrompt,
    () => getInstallPrompt() !== null,
  );
  // 原生弹窗被接受后浏览器标签页本身仍非 standalone——用 userChoice 事实补状态，
  // 不伪造 display-mode 检测。
  const [accepted, setAccepted] = useState(false);
  const installed = isStandalone() || accepted;

  const install = (): void => {
    void promptInstall()
      .then((outcome) => {
        if (outcome === 'accepted') setAccepted(true);
        // dismissed / unavailable ⇒ promptAvailable 已翻 false（或本就不可用），
        // 渲染自动落手动步骤文案（诚实兜底链）。
      })
      .catch((error: unknown) => {
        // benign: 原生弹窗调用失败（事件已被浏览器消费等竞态）⇒ 保持未安装态，
        // 手动步骤文案仍在，用户有等价路径；只记可诊断日志。
        console.warn('[vessel] install prompt failed', error);
      });
  };

  return (
    <div className="flex flex-col gap-2 rounded-sm border border-line bg-transparent p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{t('pwa.install.title')}</span>
        {installed && <Badge tone="success">{t('pwa.install.installed')}</Badge>}
      </div>
      {installed ? (
        accepted && !isStandalone() ? (
          <p className="text-sm text-muted">{t('pwa.install.accepted')}</p>
        ) : null
      ) : (
        <>
          <p className="text-sm text-muted">{t('pwa.install.benefit')}</p>
          {promptAvailable ? (
            <Button variant="primary" className="self-start" onClick={install}>
              {t('pwa.install.button')}
            </Button>
          ) : isIOS() ? (
            <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm text-muted">
              <li className="flex items-center gap-1.5">
                {t('pwa.install.ios.step1')}
                <Icon name="share" className="text-ink" />
              </li>
              <li>{t('pwa.install.ios.step2')}</li>
              <li>{t('pwa.install.ios.step3')}</li>
            </ol>
          ) : (
            <p className="text-sm text-muted">{t('pwa.install.manual')}</p>
          )}
        </>
      )}
    </div>
  );
}
