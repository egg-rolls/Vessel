/**
 * EADDRINUSE 识别（0.15）。
 *
 * gateway 在 `Bun.serve` 外再包一层 Error（`cause` 保留原始 code），
 * startGateway 的调用方需要按原始错误返回 `port_in_use`。
 *
 * @module vessel/port-in-use
 */

/** 沿 `cause` 链识别端口占用（最多 4 层）。 */
export function isAddressInUse(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (record.code === 'EADDRINUSE') return true;
    if (
      typeof record.message === 'string' &&
      (/\bEADDRINUSE\b/.test(record.message) ||
        /address already in use/i.test(record.message) ||
        /is port \d+ in use/i.test(record.message))
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/**
 * q-product-robustness-guardrails P1：端口占用 **bind 探针**——尝试短暂 listen，
 * EADDRINUSE ⇒ 占用（复用 `isAddressInUse` 同源识别，勿造第二套检测）。成功 bind
 * 立即 close（纯监听 socket 无连接 ⇒ 无 TIME_WAIT 残留）；其它错误（EACCES 等）⇒
 * false（交真实 bind 径 surfaced，不阻断）。**不向占用方发起连接**（区别于 TCP
 * connect 探针，零触占用服务）。非热路径：仅 hub autoStart 非 adopt 时 node spawn 前一次。
 */
export async function isPortBound(hostname: string, port: number): Promise<boolean> {
  const net = await import('node:net');
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const server = net.createServer();
    server.once('error', (error) => done(isAddressInUse(error)));
    server.once('listening', () => server.close(() => done(false)));
    server.listen(port, hostname);
  });
}
