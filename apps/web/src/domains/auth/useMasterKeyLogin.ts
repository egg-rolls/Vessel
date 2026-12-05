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
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { type LoginResult, loginWithMasterKey } from '../../auth/auth-client';
import { type Locale, t, useLocale } from '../../i18n';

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
export interface MasterKeyLoginOptions {
  /** 成功：调用方关闭登录面 + refresh() + 焦点落头像卡（raw 动作纪律）。 */
  onSuccess?: () => void;
  /** master_key_disabled 竞态：文案呈现后关闭登录面 + 重探 /auth/status。 */
  onDisabled?: () => void;
}

/** 状态机视图（表单载体只消费，不另立状态）。 */
export interface MasterKeyLoginView {
  value: string;
  shown: boolean;
  busy: boolean;
  error: MasterKeyError | null;
  /** >0 = 等待期（主钮独占倒计时；输入框保持可编辑，lead 裁 B2）。 */
  retryAfter: number;
  ready: boolean;
  shake: boolean;
  /** 视觉隐藏 aria-live=polite 区的文本（只在 30/10/0 里程碑原地更新）。 */
  liveText: string;
  inputRef: RefObject<HTMLInputElement | null>;
  setValue: (value: string) => void;
  toggleShown: () => void;
  clearShake: () => void;
  focusInput: () => void;
  submit: () => Promise<void>;
  /** 关闭登录面：清输入值（隐私）；倒计时未归零则保留等待态（S13）。 */
  reset: () => void;
}

export function useMasterKeyLogin(options: MasterKeyLoginOptions = {}): MasterKeyLoginView {
  const locale = useLocale();
  const [value, setValue] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MasterKeyError | null>(null);
  const [retryAfter, setRetryAfter] = useState(0);
  const [ready, setReady] = useState(false);
  const [shake, setShake] = useState(false);
  const [liveText, setLiveText] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const disabledTimer = useRef<number | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const focusInput = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    try {
      input.setSelectionRange(input.value.length, input.value.length);
    } catch {
      // benign: 部分浏览器 password 域不支持选区——聚焦本身已达成。
    }
  }, []);

  const submit = useCallback(async () => {
    const trimmed = value.trim();
    if (trimmed === '' || busy || retryAfter > 0) return;
    setValue(trimmed); // Q16 裁：trim 作用于提交值（失败后「显示」展示 trim 后的值）。
    setBusy(true);
    setError(null);
    setReady(false);
    setShown(false);
    let result: LoginResult;
    try {
      result = await loginWithMasterKey(trimmed);
    } catch {
      // 网络失败 / 8s 超时 / abort 同落 network（withTimeout 口径），不停在「验证中…」。
      setBusy(false);
      setError({ code: 'network', messageKey: 'auth.error.network' });
      focusInput();
      return;
    }
    setBusy(false);
    if (result.ok) {
      setValue(''); // 成功即清内存态；身份变化本身是证据（不发 toast）。
      setShown(false);
      setError(null);
      setRetryAfter(0);
      setReady(false);
      optionsRef.current.onSuccess?.();
      return;
    }
    const failure = mapFailure(result);
    setError(failure.error);
    setShake(failure.error.code === 'invalid_key');
    setRetryAfter(failure.waitSeconds);
    if (failure.waitSeconds > 0) {
      setLiveText(t('auth.masterKey.wait', { duration: fmtDuration(failure.waitSeconds, locale) }));
    }
    focusInput();
    if (failure.error.code === 'master_key_disabled') {
      // S13：文案呈现后关闭登录面 + 重探 status（入口随 available 消失）。
      disabledTimer.current = window.setTimeout(() => {
        optionsRef.current.onDisabled?.();
      }, 1600);
    }
  }, [value, busy, retryAfter, locale, focusInput]);

  // 倒计时 1s tick（页面级：关闭重开沿用剩余时间，S13）。秒数走视觉隐藏
  // aria-live=polite 区，只在 30/10/0 里程碑原地更新（B5①/S9）；归零清错误行、
  // 换「现在可以重试。」（B5③），焦点回输入框。归零后立即提交仍 locked ⇒
  // 按新返回重新进入等待态（mapFailure，不归咎 key）。
  useEffect(() => {
    if (retryAfter <= 0) return;
    const timer = window.setTimeout(() => {
      const next = retryAfter - 1;
      setRetryAfter(next);
      if (next === 30 || next === 10) {
        setLiveText(t('auth.masterKey.wait', { duration: fmtDuration(next, locale) }));
      }
      if (next <= 0) {
        setError(null);
        setReady(true);
        setLiveText(t('auth.masterKey.ready'));
        focusInput();
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [retryAfter, locale, focusInput]);

  // A（canary 闸 3）：submit 异步续体里的 focusInput() 落在 busy=true 渲染尚未
  // 提交时——输入框 DOM 仍 disabled，focus() 空操作 ⇒ 主钮禁用后焦点丢到 BODY。
  // 等待/错误落地且 busy=false 提交后再聚焦（focusInput 内 preventScroll:true）；
  // 归零回焦仍走 tick 既有路径。三载体（移动面/LoginPage/浮层）同享此语义。
  useEffect(() => {
    if (!busy && (retryAfter > 0 || error !== null)) focusInput();
  }, [busy, retryAfter, error, focusInput]);

  const toggleShown = useCallback(() => {
    setShown((current) => !current);
    focusInput();
  }, [focusInput]);

  const clearShake = useCallback(() => setShake(false), []);

  const reset = useCallback(() => {
    setValue('');
    setShown(false);
    setShake(false);
    if (retryAfter <= 0) {
      setError(null);
      setReady(false);
      setLiveText('');
    }
  }, [retryAfter]);

  useEffect(
    () => () => {
      if (disabledTimer.current !== null) window.clearTimeout(disabledTimer.current);
    },
    [],
  );

  return {
    value,
    shown,
    busy,
    error,
    retryAfter,
    ready,
    shake,
    liveText,
    inputRef,
    setValue,
    toggleShown,
    clearShake,
    focusInput,
    submit,
    reset,
  };
}
