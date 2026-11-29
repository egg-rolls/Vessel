/**
 * 消息页下半区：通知（q-human-notify P1）。
 *
 * 「通知」形（无需答）：人在这里查看 + 「确认已读」（notify.ack）收口。复用待批页的
 * Section 壳 / Button / Badge / 归属口径，不造平行卡类型、不新开 store / RPC。
 *
 * 排序：salience high 置顶，其余按时间降序（最新在前）；按 agent / 会话轻量分组。
 * ack 纯人类侧记账（移出未读），不回流模型。上半区（permission/ask）逐字不变。
 */
import { useMemo } from 'react';
import { Badge, Button, CountBadge, Section } from '../../components/ui';
import { formatTimestamp } from '../../format';
import { useConnection } from '../../gateway/ConnectionProvider';
import type { NotifyRequest } from '../../gateway/types';
import { t } from '../../i18n';

function shortId(value: string): string {
  return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

/** 分组键：优先 agent，其次会话，最后 run（与上半区聚类同口径）。 */
function noticeGroupKey(request: NotifyRequest): string {
  if (request.agentId !== undefined && request.agentId !== '') return `agent:${request.agentId}`;
  if (request.sessionId !== undefined && request.sessionId !== '')
    return `session:${request.sessionId}`;
  return `run:${request.runId}`;
}

function noticeGroupLabel(request: NotifyRequest): string {
  if (request.agentId !== undefined && request.agentId !== '') {
    return t('pending.cluster.agent', { id: shortId(request.agentId) });
  }
  if (request.sessionId !== undefined && request.sessionId !== '') {
    return t('pending.cluster.session', { id: shortId(request.sessionId) });
  }
  return t('pending.cluster.run', { id: shortId(request.runId) });
}

/** high 置顶，其余按时间降序；同时刻按 requestId 稳定兜底。 */
function compareNotices(left: NotifyRequest, right: NotifyRequest): number {
  const leftHigh = left.salience === 'high' ? 0 : 1;
  const rightHigh = right.salience === 'high' ? 0 : 1;
  if (leftHigh !== rightHigh) return leftHigh - rightHigh;
  if (right.requestedAt !== left.requestedAt) return right.requestedAt - left.requestedAt;
  return left.requestId < right.requestId ? -1 : left.requestId > right.requestId ? 1 : 0;
}

export function NotifySection() {
  const { notices, ackNotify, responding } = useConnection();

  const groups = useMemo(() => {
    const sorted = [...notices].sort(compareNotices);
    const byKey = new Map<string, { label: string; items: NotifyRequest[] }>();
    for (const request of sorted) {
      const key = noticeGroupKey(request);
      const existing = byKey.get(key);
      if (existing === undefined) {
        byKey.set(key, { label: noticeGroupLabel(request), items: [request] });
      } else {
        existing.items.push(request);
      }
    }
    return [...byKey.values()];
  }, [notices]);

  if (notices.length === 0) return null;

  const ackAll = () => {
    for (const request of notices) {
      if (!responding.has(request.requestId)) void ackNotify(request.requestId);
    }
  };

  return (
    <Section
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          {t('pending.notice.section')}
          <CountBadge
            count={notices.length}
            label={t('pending.notice.count', { count: notices.length })}
          />
        </span>
      }
      description={t('pending.notice.sectionHint')}
      actions={
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button size="small" onClick={ackAll}>
            {t('pending.notice.ackAll')}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        {groups.map((group) => (
          <div key={group.label} className="flex flex-col gap-2">
            <div className="font-mono text-2xs font-semibold uppercase tracking-widest text-accent-ink">
              {group.label}
            </div>
            {group.items.map((request) => {
              const busy = responding.has(request.requestId);
              return (
                <div
                  key={request.requestId}
                  className="flex flex-col gap-2 rounded-md bg-raised p-3 shadow-elev-1"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-ink wrap-anywhere">
                      {request.title}
                    </span>
                    {request.salience === 'high' && (
                      <Badge tone="warn">{t('pending.notice.high')}</Badge>
                    )}
                    <span className="ml-auto text-2xs text-faint tabular-nums">
                      {formatTimestamp(request.requestedAt)}
                    </span>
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
            })}
          </div>
        ))}
      </div>
    </Section>
  );
}
