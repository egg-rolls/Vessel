/**
 * q-restart-preflight（R-20）回归：只读预检判据＋wait_timeout_ms 数字接受＋幂等预约检测。
 *
 * 全部进程内（零进程／零端口／零网络）：评估器 seam 注入假件；
 * RPC 面直接用 createAdminMethods 的 handler（不启 gateway）。
 * 改坏即红：pid 不一致被误报成「没有运行中节点」、预约检测丢失、
 * wait_timeout_ms 数字被拒 —— 任一都让本文件红。
 */
import { describe, expect, it } from 'bun:test';
import { createAdminMethods } from '../../packages/serve/src/gateway/methods/admin';
import { COMMAND_SCHEMA } from '../../src/cli/command-spec';
import type { GatewayPidRecord } from '../../src/gateway/pid';
import {
  evaluateRestartPreflight,
  isPlausibleEndpoint,
  type RestartPreflightInput,
  renderRestartPreflight,
} from '../../src/gateway/restart-preflight';
import type { SelfRestartHandoff } from '../../src/gateway/self-restart';

const NOW = 1_796_870_000_000;

function record(overrides: Partial<GatewayPidRecord> = {}): GatewayPidRecord {
  return {
    pid: 4242,
    started_at: new Date(NOW - 60 * 60_000).toISOString(),
    host: '127.0.0.1',
    port: 8644,
    version: '0.64.0',
    ...overrides,
  };
}

function baseInput(overrides: Partial<RestartPreflightInput> = {}): RestartPreflightInput {
  return {
    readNodeRecord: async () => record(),
    isAlive: () => true,
    isPidReusedForeign: async () => false,
    probeNodeIdentity: async () => ({
      pid: 4242,
      started_at: NOW - 60 * 60_000,
      node_id: 'n1',
      endpoint: 'http://127.0.0.1:8644',
      status: 'idle',
    }),
    readReservation: async () => null,
    countPlatforms: async () => 1,
    local_version: '0.64.0',
    now: () => NOW,
    ...overrides,
  };
}

function handoff(overrides: Partial<SelfRestartHandoff> = {}): SelfRestartHandoff {
  return {
    kind: 'self-restart',
    requested_at: NOW - 2_000,
    ttl_ms: 10 * 60_000,
    session_id: 'sess-1',
    run_id: 'run-1',
    wait_timeout_ms: 30_000,
    at: 'boundary',
    node: { data_dir: '/tmp/d', pid: 4242 },
    targets: [{ instance: 'default' }],
    orchestrator_pid: 9999,
    ...overrides,
  };
}

describe('restart preflight · pid 一致性（验收①②）', () => {
  it('pid 一致 ⇒ can=true，运行 version/started_at 可读，identity_source=record+health', async () => {
    const report = await evaluateRestartPreflight(baseInput());
    expect(report.can).toBe(true);
    expect(report.reason_code).toBe('ready');
    expect(report.pid.consistent).toBe(true);
    expect(report.pid.recorded).toBe(4242);
    expect(report.pid.actual).toBe(4242);
    expect(report.running.version).toBe('0.64.0');
    expect(report.deploy.version_match).toBe(true);
    expect(report.deploy.running_commit).toBe('unavailable');
    expect(report.running.identity_source).toBe('record+health');
  });

  it('health.get 自报 boot_commit ⇒ deploy.running_commit 同源填充（不再恒 unavailable）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        checkout_commit: 'ee50dd45',
        probeNodeIdentity: async () => ({
          pid: 4242,
          started_at: NOW - 60 * 60_000,
          node_id: 'n1',
          endpoint: 'http://127.0.0.1:8644',
          status: 'idle',
          boot_commit: '3ec224c3',
        }),
      }),
    );
    expect(report.deploy.running_commit).toBe('3ec224c3');
    expect(report.deploy.checkout_commit).toBe('ee50dd45');
    expect(report.deploy.note).toContain('boot');
  });

  it('health.get 未自报 boot_commit（旧节点/无 git）⇒ running_commit 保持 unavailable 不臆造', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        probeNodeIdentity: async () => ({
          pid: 4242,
          started_at: NOW - 60 * 60_000,
          node_id: 'n1',
          endpoint: 'http://127.0.0.1:8644',
          status: 'idle',
        }),
      }),
    );
    expect(report.deploy.running_commit).toBe('unavailable');
    expect(report.deploy.note).toContain('不可读');
  });

  it('记录 pid 已死但节点活着（health pid 不同）⇒ can=false 且原因＝「pid 与进程不一致」', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        readNodeRecord: async () => record({ pid: 1111 }),
        isAlive: (pid) => pid !== 1111,
        probeNodeIdentity: async () => ({
          pid: 103328,
          started_at: NOW - 5 * 60_000,
          endpoint: 'http://127.0.0.1:8644',
        }),
      }),
    );
    expect(report.can).toBe(false);
    expect(report.reason_code).toBe('pid_mismatch');
    expect(report.reason).toContain('pid 与进程不一致');
    expect(report.reason).not.toContain('没有运行中节点');
    expect(report.pid.actual).toBe(103328);
    // 记录不一致时 --self 不可用，命令指引必须指向不依赖记录的命令。
    expect(report.self_restart.ok).toBe(false);
    expect(report.recommended_command ?? '').toContain('vessel restart');
    expect(report.recommended_command ?? '').toContain('server restart');
  });

  it('合入≠生效：started_at 早于 checkout commit 时刻 ⇒ predates_checkout=true（可证未拾新码）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        checkout_commit: '9450845f',
        // 记录 started_at＝NOW-1h（baseInput），提交时刻＝NOW-10min ⇒ 运行代码早于提交。
        checkout_commit_at: NOW - 10 * 60_000,
      }),
    );
    expect(report.deploy.checkout_commit).toBe('9450845f');
    expect(report.deploy.predates_checkout).toBe(true);
    expect(report.notes.join('\\n')).toContain('合入≠生效');
    // 反向：提交早于启动 ⇒ 无法证明没拾新码（undefined 不写成 false）。
    const after = await evaluateRestartPreflight(
      baseInput({ checkout_commit: '9450845f', checkout_commit_at: NOW - 2 * 60 * 60_000 }),
    );
    expect(after.deploy.predates_checkout).toBe(false);
  });

  it('pid 被 OS 复用给无关进程 ⇒ can=false「pid 与进程不一致」（不是没有运行中节点）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        isPidReusedForeign: async () => true,
        probeNodeIdentity: async () => undefined,
      }),
    );
    expect(report.can).toBe(false);
    expect(report.reason_code).toBe('pid_mismatch');
    expect(report.pid.pid_reused_foreign).toBe(true);
    expect(report.reason).toContain('pid 与进程不一致');
  });

  it('记录缺失但节点活着 ⇒ can=false 且原因＝「pid 与进程不一致」（今日假象来源）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        readNodeRecord: async () => null,
        probeNodeIdentity: async () => ({
          pid: 103328,
          started_at: NOW - 5 * 60_000,
          endpoint: 'http://127.0.0.1:8644',
        }),
      }),
    );
    expect(report.can).toBe(false);
    expect(report.reason_code).toBe('pid_mismatch');
    expect(report.reason).toContain('pid 与进程不一致');
    expect(report.running.identity_source).toBe('health');
  });

  it('记录活且命令行非本家但 health 不可达 ⇒ can=true 仅记录证据，--self 判不可用（预约会失败）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({ probeNodeIdentity: async () => undefined }),
    );
    expect(report.can).toBe(true);
    expect(report.running.identity_source).toBe('record');
    expect(report.self_restart.ok).toBe(false);
    expect(report.self_restart.reason).toContain('健康探测不可达');
    expect(report.recommended_command ?? '').toContain('top-all');
  });

  it('记录缺失且探测无响应 ⇒ can=false「没有运行中节点」（此路仍保留，不吞真死）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        readNodeRecord: async () => null,
        probeNodeIdentity: async () => undefined,
      }),
    );
    expect(report.can).toBe(false);
    expect(report.reason_code).toBe('no_running_node');
    expect(report.reason).toContain('没有运行中节点');
  });

  it('endpoint:0 自报 ⇒ fail-loud（can=false endpoint_invalid，不静默放行·R-25）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        probeNodeIdentity: async () => ({
          pid: 4242,
          started_at: NOW - 60 * 60_000,
          endpoint: 'http://:0',
        }),
      }),
    );
    expect(report.can).toBe(false);
    expect(report.reason_code).toBe('endpoint_invalid');
    expect(report.reason).toContain('endpoint');
    expect(report.notes.join('\n')).toContain('R-25');
    expect(isPlausibleEndpoint('http://:0')).toBe(false);
    expect(isPlausibleEndpoint('http://127.0.0.1:8644')).toBe(true);
  });
});

describe('restart preflight · pid 身份核单源（命令行入口）', () => {
  it('生产实况命令行 `cli.ts node start` / `server start` 认作本家进程（不漏判 pid 复用）', async () => {
    const { isGatewayCommandLine } = await import('../../src/gateway/pid');
    // 生产 node 的真实命令行（2026-12-10 实测 pid 29584）——曾因只认 gateway start 被判
    // 「非 gateway」⇒ isReusedPidForeign=true（spawn 守卫/锁回收误放行的双跑风险源）。
    expect(
      isGatewayCommandLine(
        'C:\\Users\\Lirui\\AppData\\Roaming\\npm\\bun.exe D:\\Application\\APP\\Vessel\\Vessel\\src\\cli.ts node start',
      ),
    ).toBe(true);
    expect(isGatewayCommandLine('bun D:/x/src/cli.ts server start --daemon')).toBe(true);
    expect(isGatewayCommandLine('bun D:/x/src/cli.ts gateway start --daemon')).toBe(true);
    expect(isGatewayCommandLine('bun D:/x/src/cli.ts --serve')).toBe(true);
    // 非本家 / 无启动子命令仍判非 gateway（方向：只收紧「判非」这一侧）。
    expect(isGatewayCommandLine('C:\\Windows\\notepad.exe')).toBe(false);
    expect(isGatewayCommandLine('bun D:/x/src/cli.ts node stop')).toBe(false);
    expect(isGatewayCommandLine('bun D:/x/src/cli.ts restart --self')).toBe(false);
  });

  it('命令行探针说「非 gateway」但 health 自报同 pid ⇒ 以 health 为准（can 不误杀）并记冲突', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({ isPidReusedForeign: async () => true }),
    );
    expect(report.can).toBe(true);
    expect(report.reason_code).toBe('ready');
    expect(report.pid.command_line_identity_conflict).toBe(true);
    expect(report.notes.join('\n')).toContain('isGatewayCommandLine');
  });
});

describe('restart preflight · 幂等预约检测（验收④）', () => {
  it('未过期预约＋编排者存活 ⇒ pending=true 且重放会合并（不会二次 drain）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({ readReservation: async () => handoff() }),
    );
    expect(report.reservation).not.toBeNull();
    expect(report.reservation?.pending).toBe(true);
    expect(report.reservation?.replay_coalesced).toBe(true);
    expect(report.recommended_command ?? '').toContain('合并');
    expect(report.recommended_command ?? '').toContain('不会二次 drain');
  });

  it('预约在编排者 pid 回填前 ⇒ pending 但 replay_coalesced=false（如实不假装幂等）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({ readReservation: async () => handoff({ orchestrator_pid: undefined }) }),
    );
    expect(report.reservation?.pending).toBe(true);
    expect(report.reservation?.replay_coalesced).toBe(false);
    expect(report.recommended_command ?? '').toContain('勿重放');
  });

  it('过期预约 ⇒ pending=false（TTL 兜底，不永等）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({
        readReservation: async () =>
          handoff({ requested_at: NOW - 11 * 60_000, orchestrator_pid: 9999 }),
      }),
    );
    expect(report.reservation?.pending).toBe(false);
    expect(report.reservation?.stale).toBe(true);
  });

  it('受理≠生效真空窗：预约晚于 node started_at ⇒ restart_vacuum.pending=true', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({ readReservation: async () => handoff({ requested_at: NOW - 2_000 }) }),
    );
    expect(report.restart_vacuum.pending).toBe(true);
    expect(report.restart_vacuum.note).toContain('受理 ≠ 生效');
  });
});

describe('restart preflight · wait_timeout_ms 数字（验收③）', () => {
  it('缺省预算随 at：boundary=30s / run-end=120s', async () => {
    const boundary = await evaluateRestartPreflight(baseInput());
    expect(boundary.timeouts.at).toBe('boundary');
    expect(boundary.timeouts.wait_timeout_ms).toBe(30_000);
    const runEnd = await evaluateRestartPreflight(baseInput({ at: 'run-end' }));
    expect(runEnd.timeouts.wait_timeout_ms).toBe(120_000);
  });

  it('显式数字（180000）原样直收（不被当成字符串/单位）', async () => {
    const report = await evaluateRestartPreflight(
      baseInput({ at: 'run-end', wait_timeout_ms: 180_000 }),
    );
    expect(report.timeouts.wait_timeout_ms).toBe(180_000);
    expect(typeof report.timeouts.wait_timeout_ms).toBe('number');
  });

  it('RPC：gateway.restart / node.restart.self 传数字 wait_timeout_ms 必被接受并原样转交', async () => {
    const seen: Array<{ method: string; value: unknown }> = [];
    const methods = createAdminMethods({
      selfRestart: async (input) => {
        seen.push({ method: 'node.restart.self', value: input.wait_timeout_ms });
        return { accepted: true, run_id: 'run-1', session_id: input.session_id };
      },
      restart: async (input) => {
        seen.push({ method: 'gateway.restart', value: input.wait_timeout_ms });
        return {
          accepted: true,
          session_id: input.session_id,
          run_id: 'run-1',
          orchestrator_pid: 1234,
          wait_timeout_ms: input.wait_timeout_ms ?? 0,
        };
      },
    });
    const byName = new Map(methods.map((method) => [method.name, method]));

    for (const name of ['gateway.restart', 'node.restart.self']) {
      const method = byName.get(name);
      expect(method).toBeDefined();
      const schema = method?.params_schema as {
        properties?: Record<string, { type?: string; minimum?: number }>;
      };
      expect(schema.properties?.wait_timeout_ms?.type).toBe('integer');
      expect(schema.properties?.wait_timeout_ms?.minimum).toBe(1);
      const result = (await method?.handler(
        { session_id: 'sess-1', wait_timeout_ms: 180_000 },
        // handler 的 ctx 只有审计用；本测试不接 restartAudit。
        { principal: { role: 'admin' } } as never,
      )) as { wait_timeout_ms?: number };
      // 回执里带 wait_timeout_ms 的是 gateway.restart（node.restart.self 回执形状不含它）。
      if (name === 'gateway.restart') expect(result.wait_timeout_ms).toBe(180_000);
    }
    expect(seen).toEqual([
      { method: 'gateway.restart', value: 180_000 },
      { method: 'node.restart.self', value: 180_000 },
    ]);
  });

  it('--keep-platform 意图 ⇒ 指引保平台那条命令（不放 --self）', async () => {
    const report = await evaluateRestartPreflight(baseInput({ intent: 'keep-platform' }));
    expect(report.can).toBe(true);
    expect(report.recommended_command ?? '').toBe(
      'vessel restart --keep-platform（重启 node+hub、保平台运行；validate 禁 --self 与 name）',
    );
  });

  it('渲染层：CAN/CANNOT＋recommended 一行可见（第5条命令指引）', async () => {
    const okReport = await evaluateRestartPreflight(baseInput({ session_id: 'sess-1' }));
    const okLines = renderRestartPreflight(okReport).join('\n');
    expect(okLines).toContain('CAN');
    expect(okLines).toContain('vessel restart --self');
    expect(okLines).toContain('wait_timeout_ms=30000');
  });
});

describe('restart preflight · CLI 接线（只读旗标）', () => {
  const spec = COMMAND_SCHEMA.find((item) => item.path.join(' ') === 'restart');
  it('restart spec 暴露 --preflight/--json，且 --json 只服务预检', async () => {
    expect(spec).toBeDefined();
    expect(spec?.flags).toContain('--preflight');
    expect(spec?.flags).toContain('--json');
    const validate = spec?.validate;
    expect(validate).toBeDefined();
    const parsed = (flags: Record<string, unknown>) => ({ flags, positionals: [] }) as never;
    expect(await validate?.(parsed({ '--json': true }))).toContain('requires --preflight');
    expect(await validate?.(parsed({ '--preflight': true, '--orchestrate': true }))).toContain(
      'cannot be combined with --orchestrate',
    );
    expect(await validate?.(parsed({ '--preflight': true, '--json': true }))).toBeNull();
  });
});
