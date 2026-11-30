/**
 * 簇内的一条通知卡（q-message-card-priority-sort P1：废 NotifySection 独立区，
 * notify 混入同 agent 簇，D3）。
 *
 * 「通知」形（无需答）：查看 + 「确认已读」（notify.ack）收口，ack 纯人类侧记账
 * 不回流模型。卡面原样继承 NotifySection 的条目渲染（标题/正文/附件/确认键），
 * 分区语义转类型徽标：「通知」弱徽标 + salience high「重要」徽标（信息不丢）。
 * 不造平行卡类型、不新开 store / RPC。
 */
import { Badge, Button } from '../../components/ui';
import { formatTimestamp } from '../../format';
import { useConnection } from '../../gateway/ConnectionProvider';
import type { NotifyRequest } from '../../gateway/types';
import { t } from '../../i18n';

function shortId(value: string): string {
  return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

export function NotifyCard({ request }: { request: NotifyRequest }) {
  const { ackNotify, responding } = useConnection();
  const busy = responding.has(request.requestId);
  return (
    <div className="flex flex-col gap-2 rounded-md bg-raised p-3 shadow-elev-1">
      {/* 元信息行与 permission/ask 卡同形：run + 时间 + 在途提示。 */}
      <div className="flex flex-wrap items-center gap-2 text-2xs text-faint">
        <span className="font-mono tabular-nums">run {shortId(request.runId)}</span>
        <span className="tabular-nums">{formatTimestamp(request.requestedAt)}</span>
        {busy && <span>{t('pending.item.responding')}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {/* 类型徽标：废分区后「这是通知（无需答）」一眼可辨。 */}
        <Badge tone="neutral">{t('pending.kind.notify')}</Badge>
        <span className="text-sm font-medium text-ink wrap-anywhere">{request.title}</span>
        {request.salience === 'high' && <Badge tone="warn">{t('pending.notice.high')}</Badge>}
      </div>
      <div className="whitespace-pre-wrap text-sm text-muted leading-relaxed wrap-anywhere">
        {request.body}
      </div>
      {request.refs !== undefined && request.refs.length > 0 && (
        <div className="flex flex-col gap-1 text-2xs text-faint">
          <span className="font-semibold uppercase tracking-widest">
            {t('pending.notice.refs')}
          </span>
          {request.refs.map((ref) => (
            <span key={ref} className="font-mono wrap-anywhere">
              {ref}
            </span>
          ))}
        </div>
      )}
      <div className="flex justify-end">
        <Button
          variant="primary"
          size="small"
          disabled={busy}
          onClick={() => void ackNotify(request.requestId)}
        >
          {t('pending.notice.ack')}
        </Button>
      </div>
    </div>
  );
}
