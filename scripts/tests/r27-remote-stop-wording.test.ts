/**
 * q-r27-remote-stop-wording 回归：远程 stop 平台不可达 ⇒ **ui.warn（非 ui.ok 绿样式）**
 * ＋文案明示「停止未确认·以结构化 outcome=partial 为准，勿凭 exit 0 判停成」·**EXIT=0 不变**。
 *
 * PM 四断言①②（W-1211-A 卡4 表达风险修）：同现场（远程 gateway 受理 shutdown 后平台
 * 不可达）stdout 不再出现 ok/绿样式行·文案含「停止未确认」＋「以结构化 outcome=partial
 * 为准，勿凭 exit 0 判停成」；EXIT=0 不变·轮询逻辑不变（diff 只 stop-command 文案行＋i18n 两条）。
 *
 * 表达风险根因：不可达无法区分「进程真停」vs「反代/网络故障进程仍活」；旧码 ui.ok 绿样式
 * ＋EXIT=0 引操作者误判停成。修向：ui.warn（BOLD 非 GREEN）＋文案明示未确认·结构化
 * outcome=partial 为权威信号。退出码 0 保留（shutdown accepted 后不可达＝正常预期路径）。
 *
 * 隔离：127.0.0.1 本地 mock RPC（port 0）·不触生产端口/数据根·不 kill 任何真实进程·
 * mock 绝不真 LLM。spyOn(ui) 直验样式函数调用（非 TTY 无色·色辨不可靠故验调用）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { type StopFleetOptions, stopFleetCommand } from '../../src/cli/commands/fleet/stop-command';
import { ui } from '../../src/cli/output';
import { setLocale } from '../../src/i18n';

/** mock 平台 RPC：inventory 绿·gateway.shutdown 受理（stopping:true）·其后 health.get 报错⇒不可达。 */
function startMockPlatform(): { url: string; stop: () => void } {
  let shutdownAccepted = false;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname !== '/platform/rpc') return new Response('not found', { status: 404 });
      const body = (await request.json().catch(() => ({}))) as { id?: unknown; method?: unknown };
      const id = typeof body.id === 'string' ? { id: body.id } : {};
      const method = String(body.method ?? '');
      const ok = (result: unknown) => Response.json({ v: 1, ...id, ok: true, result });
      if (method === 'platform.health.get') {
        // shutdown 受理后平台不可达：错误信封⇒client.request 抛⇒unreachable 支。
        if (shutdownAccepted) {
          return Response.json({
            v: 1,
            ...id,
            ok: false,
            error: { code: 'unavailable', message: 'platform unreachable' },
          });
        }
        return ok({ status: 'ok', version: 'test', node_count: 1 });
      }
      if (method === 'platform.nodes.list') {
        return ok({
          nodes: [{ name: 'n1', node_id: 'id1', status: 'running', api_url: 'http://127.0.0.1:1' }],
        });
      }
      if (method === 'gateway.shutdown') {
        shutdownAccepted = true;
        return ok({ stopping: true, mode: 'safepoint' });
      }
      return ok({});
    },
  });
  return { url: `http://127.0.0.1:${server.port ?? 0}`, stop: () => server.stop(true) };
}

const servers: Array<{ stop: () => void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

describe('q-r27-remote-stop-wording：远程不可达 ⇒ warn 非 ok·停止未确认文案·EXIT=0', () => {
  it('同现场：shutdown 受理后不可达 ⇒ ui.warn（非 ui.ok）＋停止未确认＋outcome=partial 为准·EXIT=0', async () => {
    setLocale('zh-CN');
    const platform = startMockPlatform();
    servers.push(platform);
    const lines: string[] = [];
    const warnSpy = spyOn(ui, 'warn');
    const okSpy = spyOn(ui, 'ok');
    try {
      const options: StopFleetOptions = {
        connectUrl: platform.url,
        connectToken: 'test-token',
        yes: true,
        timeoutMs: 5_000,
        config: {} as StopFleetOptions['config'],
        env: {},
        print: (line: string) => lines.push(line),
        printErr: (line: string) => lines.push(line),
        sleep: async () => {},
        now: (() => {
          let t = 0;
          return () => (t += 100);
        })(),
      };
      const exit = await stopFleetCommand(options);
      // 断言②：EXIT=0 不变（不可达＝shutdown accepted 后正常预期路径）。
      expect(exit).toBe(0);
      // 断言①：unreachable 文案经 ui.warn（BOLD 非 GREEN ok 样式）。
      const warnTexts = warnSpy.mock.calls.map((c) => String(c[0]));
      const unreachableWarn = warnTexts.find((x) => x.includes('平台已不可达'));
      expect(unreachableWarn).toBeDefined();
      expect(unreachableWarn).toContain('停止未确认');
      expect(unreachableWarn).toContain('以结构化 outcome=partial 为准，勿凭 exit 0 判停成');
      // ui.ok 绝不承载 unreachable 文案（消绿样式 ok 行）。
      const okTexts = okSpy.mock.calls.map((c) => String(c[0]));
      expect(okTexts.some((x) => x.includes('平台已不可达'))).toBe(false);
      // stdout 实跑原文片段（PM 断言④贴台账）：unreachable 行含完整警示。
      const stdoutUnreachable = lines.find((x) => x.includes('平台已不可达'));
      expect(stdoutUnreachable).toBeDefined();
      expect(stdoutUnreachable).toContain('停止未确认');
      expect(stdoutUnreachable).toContain('outcome=partial');
      // PM 断言④：改后实跑 stdout 原文片段（贴台账证据）。
      console.log('[R27-STDOUT-FRAGMENT]', stdoutUnreachable);
      console.log('[R27-EXIT]', exit);
    } finally {
      warnSpy.mockRestore();
      okSpy.mockRestore();
    }
  });
});
