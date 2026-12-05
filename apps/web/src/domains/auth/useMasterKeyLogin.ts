/**
 * master key 登录状态机单源（q-mine-login-entry §3.7 / §8）。
 *
 * 移动登录面（ModalShell 底置）/ LoginPage 并列入口 / 桌面浮层 D1 **共用同一份**
 * 字段与状态机（零第二套）。实例挂在**页面级**（登录面外）：限速 / 锁定倒计时
 * 关闭重开沿用剩余时间（reviewer-b S13）。
 *
 * 安全口径（闸 1 重点）：key 只在本 hook 的内存态（useState）里存活——绝不进
 * 日志 / console / 错误上报 / localStorage / sessionStorage / URL / 剪贴板；
 * 提交走 auth-client.loginWithMasterKey（POST body），成功即清空。
 * 错误只认稳定码（invalid_key / rate_limited / locked / master_key_disabled /
 * network），文案走 i18n，不回显 key 的任何片段。
 *
 * @module web/domains/auth/useMasterKeyLogin
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { type LoginResult, loginWithMasterKey } from '../../auth/auth-client';
import { type Locale, useLocale } from '../../i18n';

/** 错误行：稳定码 + i18n 文案键（码 aria-hidden，文案 role=alert 只播一次）。 */
export interface MasterKeyError {
  code: string;
  messageKey: string;
}

/** 缺省等待（无 retryAfterSeconds 时降级；E-R5 下限，探索值，权威归 backend G-8）。 */
export const DEFAULT_WAIT_SECONDS = 30;

/**
 * 时长按语言格式化（reviewer-b S3 / lead 裁 B3：不再出现「5:00 秒」类读法）。
 * zh：<60s「N 秒」；整分「N 分钟」；否则「N 分 M 秒」。en：Ns / N min / N min M s。
 */
export function fmtDuration(sec: number, locale: Locale): string {
  const en = locale === 'en';
  if (sec < 60) return en ? `${String(sec)}s` : `${String(sec)} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (s === 0) return en ? `${String(m)} min` : `${String(m)} 分钟`;
  return en ? `${String(m)} min ${String(s)} s` : `${String(m)} 分 ${String(s)} 秒`;
}

/** 已知码 → 文案键；locked:true 与 error 双通道同现时 **locked 优先**（§3.7）。 */
const MESSAGE_KEY: Readonly<Record<string, string>> = {
  invalid_key: 'auth.error.invalid_key',
  rate_limited: 'auth.error.rate_limited',
  locked: 'auth.error.locked',
  master_key_disabled: 'auth.error.master_key_disabled',
  network: 'auth.error.network',
};

/** LoginResult → 错误行 + 等待秒数（缺省 30s 降级，按钮不回落「登录」）。 */
export function mapFailure(result: LoginResult): {
  error: MasterKeyError;
  waitSeconds: number;
} {
  const code = result.locked === true ? 'locked' : (result.error ?? 'unknown');
  const messageKey = MESSAGE_KEY[code] ?? 'auth.error.unknown';
  const isWait = code === 'locked' || code === 'rate_limited';
  const secs =
    typeof result.retryAfterSeconds === 'number' && result.retryAfterSeconds > 0
      ? Math.floor(result.retryAfterSeconds)
      : 0;
  return {
    error: { code, messageKey },
    waitSeconds: secs > 0 ? secs : isWait ? DEFAULT_WAIT_SECONDS : 0,
  };
}