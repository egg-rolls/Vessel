/**
 * 回归测试：假生产守卫（fleet-userconfig-guard · main 红线 P1）。
 *
 * 锁住（改坏即红）：
 * 1. **触发**：port-binding 命令（`gateway/server start|restart`、`node start`、
 *    `hub start|restart`、fleet 级 `start|restart`、legacy `--serve`）给了**隔离 data dir**
 *    （`--data-dir` / hub 命令级 local flag / 带 CLI 标记的 `VESSEL_DATA_DIR`）却没给
 *    **显式配置源** ⇒ 拒（exit 2 文案含 `--user-config` / `VESSEL_USER_CONFIG` 补救）。
 * 2. **豁免**（生产零影响）：生产默认启动（无显式 data dir）／带显式配置源
 *    （`--user-config` / `VESSEL_USER_CONFIG` / `node start --config`）／data dir 在
 *    `~/.vessel` 生产根树内（含 platform gateway → hub 子进程 argv 形态、→ node 子进程
 *    marker-env 形态）／一次性读命令／`demo`（非 port-binding）。
 * 3. **接线**：`src/cli.ts` 在分派与任何绑端口分支**之前**调用守卫，且 `--help` 不拦
 *    （源码锁）；真实子进程行为面只跑「拒」路径（拒＝绑端口前，绝不真绑生产端口）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type DataDirConfigGuardInput,
  evaluateDataDirConfigGuard,
  isPortBindingInvocation,
  PORT_BINDING_COMMANDS,
} from '../../src/cli/data-dir-config-guard';

/** 生产配置根替身（等价 `~/.vessel`）：守卫只做 path 判定，与真实 home 无关。 */
const PROD_ROOT = path.resolve(os.tmpdir(), 'vessel-guard-home', '.vessel');
/** 生产内部 spawn 链的典型 data dir（platform gateway → hub 子进程）。 */
const PROD_HUB_DATA = path.join(PROD_ROOT, 'data', 'hub');
/** 隔离 / drill data dir（树外）。 */
const SCRATCH_DATA = path.resolve(os.tmpdir(), 'vessel-guard-scratch', 'drill-data');

function input(overrides: Partial<DataDirConfigGuardInput> = {}): DataDirConfigGuardInput {
  return {
    path: ['hub', 'start'],
    dataDirArg: null,
    servePort: null,
    explicitUserConfig: '',
    productionConfigRoot: PROD_ROOT,
    env: {},
    ...overrides,
  };
}

describe('假生产守卫 · 触发面（隔离 data ＋ 隐式生产配置 ⇒ 拒）', () => {
  it('hub start ＋ 命令级 local --data-dir（树外）＋ 无配置源 ⇒ 拒，文案含补救', () => {
    const verdict = evaluateDataDirConfigGuard(input({ commandDataDir: SCRATCH_DATA }));
    expect(verdict.refuse).toBe(true);
    if (!verdict.refuse) return;
    expect(verdict.command).toBe('hub start');
    expect(verdict.dataDir).toBe(path.resolve(SCRATCH_DATA));
    expect(verdict.productionRoot).toBe(path.resolve(PROD_ROOT));
    expect(verdict.message).toContain('isolated data dir + implicit production config');
    expect(verdict.message).toContain('--user-config');
    expect(verdict.message).toContain('VESSEL_USER_CONFIG');
    expect(verdict.message).toContain('8643');
    expect(verdict.message).toContain('8642');
  });

  it('marker 标记的 VESSEL_DATA_DIR（树外）＋ 无配置源 ⇒ 拒（C-缝封住：只有 env 的绑端口进程）', () => {
    const verdict = evaluateDataDirConfigGuard(
      input({
        dataDirArg: null,
        env: { VESSEL_DATA_DIR: SCRATCH_DATA, VESSEL_DATA_DIR_CLI: '1' },
      }),
    );
    expect(verdict.refuse).toBe(true);
  });

  it('legacy --serve ＋ 全局 --data-dir（树外）＋ 无配置源 ⇒ 拒', () => {
    const verdict = evaluateDataDirConfigGuard(
      input({ path: [], servePort: 8642, dataDirArg: SCRATCH_DATA }),
    );
    expect(verdict.refuse).toBe(true);
    if (!verdict.refuse) return;
    expect(verdict.command).toBe('--serve');
  });

  it('port-binding 命令全覆盖：gateway/server start|restart、node start|restart、hub start|restart、start|restart', () => {
    const commands = [
      ['gateway', 'start'],
      ['gateway', 'restart'],
      ['server', 'start'],
      ['server', 'restart'],
      ['node', 'start'],
      ['node', 'restart'],
      ['hub', 'start'],
      ['hub', 'restart'],
      ['start'],
      ['restart'],
    ];
    for (const commandPath of commands) {
      const verdict = evaluateDataDirConfigGuard(
        input({ path: commandPath, dataDirArg: SCRATCH_DATA }),
      );
      expect([commandPath.join(' '), verdict.refuse]).toEqual([commandPath.join(' '), true]);
    }
  });

  it('`..` 逃出生产根同样判树外（不是字符串前缀匹配）', () => {
    const verdict = evaluateDataDirConfigGuard(
      input({ commandDataDir: path.join(PROD_ROOT, 'data', '..', '..', 'drill') }),
    );
    expect(verdict.refuse).toBe(true);
  });
});

describe('假生产守卫 · 豁免面（生产零影响）', () => {
  it('生产默认启动：无显式 data dir ⇒ 放行（生产配置＋生产 data＋生产端口，合法）', () => {
    expect(evaluateDataDirConfigGuard(input({ path: ['gateway', 'start'] })).reason).toBe(
      'no-explicit-data-dir',
    );
    expect(evaluateDataDirConfigGuard(input({ path: ['hub', 'start'] })).reason).toBe(
      'no-explicit-data-dir',
    );
    expect(evaluateDataDirConfigGuard(input({ path: [], servePort: 8642 })).reason).toBe(
      'no-explicit-data-dir',
    );
  });

  it('裸 env VESSEL_DATA_DIR（无 CLI 标记，服务化部署自设）⇒ 不算显式 ⇒ 放行', () => {
    const verdict = evaluateDataDirConfigGuard(
      input({ dataDirArg: null, env: { VESSEL_DATA_DIR: SCRATCH_DATA } }),
    );
    expect(verdict.refuse).toBe(false);
  });

  it('隔离 data ＋ --user-config ⇒ 放行', () => {
    expect(
      evaluateDataDirConfigGuard(
        input({ commandDataDir: SCRATCH_DATA, explicitUserConfig: 'C:/drill/config.yaml' }),
      ).reason,
    ).toBe('explicit-config-source');
  });

  it('隔离 data ＋ VESSEL_USER_CONFIG env（自建 data 根部署的补救）⇒ 放行', () => {
    expect(
      evaluateDataDirConfigGuard(
        input({ dataDirArg: SCRATCH_DATA, explicitUserConfig: 'C:/drill/config.yaml' }),
      ).reason,
    ).toBe('explicit-config-source');
  });

  it('node start --config ⇒ 放行', () => {
    expect(
      evaluateDataDirConfigGuard(
        input({
          path: ['node', 'start'],
          dataDirArg: SCRATCH_DATA,
          nodeConfigPath: 'C:/drill/node.yaml',
        }),
      ).reason,
    ).toBe('explicit-config-source');
  });

  it('生产内部 spawn 形态：platform gateway → hub 子进程 `hub start --data-dir <root>/data/hub` ⇒ 放行', () => {
    expect(evaluateDataDirConfigGuard(input({ commandDataDir: PROD_HUB_DATA })).reason).toBe(
      'data-dir-inside-production-root',
    );
  });

  it('生产内部 spawn 形态：platform gateway → node 子进程（marker env ＋ 树内 data dir）⇒ 放行', () => {
    expect(
      evaluateDataDirConfigGuard(
        input({
          path: ['node', 'start'],
          dataDirArg: null,
          env: {
            VESSEL_DATA_DIR: path.join(PROD_ROOT, 'data', 'nodes', 'n1'),
            VESSEL_DATA_DIR_CLI: '1',
          },
        }),
      ).reason,
    ).toBe('data-dir-inside-production-root');
  });

  it('生产 data dir 本身（`--data-dir ~/.vessel/data`，等于根子树）⇒ 放行', () => {
    expect(
      evaluateDataDirConfigGuard(input({ dataDirArg: path.join(PROD_ROOT, 'data') })).reason,
    ).toBe('data-dir-inside-production-root');
  });

  it('一次性读命令不触发（不绑端口）', () => {
    for (const commandPath of [
      ['gateway', 'status'],
      ['gateway', 'list'],
      ['gateway', 'ps'],
      ['hub', 'ps'],
      ['hub', 'directory'],
      ['fleet', 'status'],
      ['doctor'],
    ]) {
      const verdict = evaluateDataDirConfigGuard(
        input({ path: commandPath, dataDirArg: SCRATCH_DATA }),
      );
      expect([commandPath.join(' '), verdict.refuse]).toEqual([commandPath.join(' '), false]);
      expect(verdict.reason).toBe('not-port-binding');
    }
  });

  it('demo 不触发（内部 dataDirSubdir，非 --data-dir 语义）', () => {
    expect(
      evaluateDataDirConfigGuard(input({ path: ['demo'], dataDirArg: SCRATCH_DATA })).reason,
    ).toBe('not-port-binding');
  });

  it('--serve 端口为 null 的 entry 模式不触发', () => {
    expect(isPortBindingInvocation([], null)).toBe(false);
    expect(isPortBindingInvocation([], 8642)).toBe(true);
  });
});

describe('假生产守卫 · 接线源码锁', () => {
  const cliSource = (() => {
    const cliPath = path.resolve(import.meta.dir, '../../src/cli.ts');
    return Bun.file(cliPath).text();
  })();

  it('cli.ts 在分派 / 前台绑端口分支之前调用守卫', async () => {
    const source = await cliSource;
    const guardCall = source.indexOf('evaluateDataDirConfigGuard({');
    expect(guardCall).toBeGreaterThan(0);
    const dispatch = source.indexOf('DISPATCH_ENTRIES.find(');
    const foregroundGateway = source.indexOf('runPlatformGatewayForeground(');
    const foregroundNode = source.indexOf('} else if (isForegroundNode) {');
    expect(dispatch).toBeGreaterThan(0);
    expect(foregroundGateway).toBeGreaterThan(0);
    expect(foregroundNode).toBeGreaterThan(0);
    expect(guardCall).toBeLessThan(dispatch);
    expect(guardCall).toBeLessThan(foregroundGateway);
    expect(guardCall).toBeLessThan(foregroundNode);
  });

  it('守卫在 --help 面不拦（help 早退优先）', async () => {
    const source = await cliSource;
    expect(source).toContain('if (!args.help) {');
    const guardCall = source.indexOf('evaluateDataDirConfigGuard({');
    const helpGate = source.lastIndexOf('if (!args.help) {', guardCall);
    expect(helpGate).toBeGreaterThan(0);
  });

  it('拒启动走 exit 2（用法错误码，与运行期失败 exit 1 区分）', async () => {
    const source = await cliSource;
    const guardCall = source.indexOf('evaluateDataDirConfigGuard({');
    const tail = source.slice(guardCall, guardCall + 800);
    expect(tail).toContain('guardVerdict.refuse');
    expect(tail).toContain('process.exit(2)');
  });

  it('PORT_BINDING_COMMANDS 覆盖 hub / gateway / server / node / fleet / --serve 面', () => {
    for (const command of [
      'gateway start',
      'gateway restart',
      'server start',
      'server restart',
      'node start',
      'node restart',
      'hub start',
      'hub restart',
      'start',
      'restart',
    ]) {
      expect(PORT_BINDING_COMMANDS).toContain(command);
    }
    // 一次性读命令不得进表（进了就会开始拦只读操作）
    expect(PORT_BINDING_COMMANDS).not.toContain('gateway status');
    expect(PORT_BINDING_COMMANDS).not.toContain('hub ps');
  });
});

describe('假生产守卫 · 真实子进程行为面（只跑「拒」路径：绑端口前退出，绝不触生产）', () => {
  const cliPath = path.resolve(import.meta.dir, '../../src/cli.ts');
  const scratchHome = path.resolve(os.tmpdir(), 'vessel-guard-cli-home');
  const isolatedData = path.resolve(os.tmpdir(), 'vessel-guard-cli-drill');
  // cwd 必须是真目录（Bun.spawnSync 对不存在的 cwd 直接失败）；隔离 home 同理。
  mkdirSync(scratchHome, { recursive: true });
  mkdirSync(isolatedData, { recursive: true });

  /** 隔离 env：HOME/USERPROFILE 指向 scratch（生产根 = scratch/.vessel），清掉污染变量。 */
  function isolationEnv(): Record<string, string> {
    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    env.HOME = scratchHome;
    env.USERPROFILE = scratchHome;
    for (const key of [
      'VESSEL_USER_CONFIG',
      'VESSEL_DATA_DIR',
      'VESSEL_DATA_DIR_CLI',
      'VESSEL_CONNECT',
      'VESSEL_CONNECT_TOKEN',
    ]) {
      delete env[key];
    }
    return env;
  }

  function runCli(args: readonly string[]): { code: number; stderr: string; stdout: string } {
    const result = Bun.spawnSync({
      cmd: [process.execPath, cliPath, ...args],
      cwd: scratchHome,
      env: isolationEnv(),
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    });
    return {
      code: result.exitCode ?? -1,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
    };
  }

  it('`hub start --data-dir <隔离>` 无配置源 ⇒ exit 2 ＋ fail-loud 文案', () => {
    const run = runCli(['hub', 'start', '--data-dir', isolatedData]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('isolated data dir + implicit production config');
    expect(run.stderr).toContain('--user-config');
    expect(run.stderr).toContain('VESSEL_USER_CONFIG');
    // 拒启动 ⇒ 不得出现「已监听」（未进入绑端口）
    expect(run.stdout).not.toContain('listening on');
  }, 30_000);

  it('`--serve --data-dir <隔离>`（legacy 入口）同样 exit 2', () => {
    const run = runCli(['--serve', '8642', '--data-dir', isolatedData]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('--serve');
    expect(run.stderr).toContain('isolated data dir + implicit production config');
  }, 30_000);

  it('`gateway start --data-dir <隔离>` ⇒ exit 2（父进程拒，拦在派生 daemon 之前）', () => {
    const run = runCli(['gateway', 'start', '--data-dir', isolatedData]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('gateway start');
  }, 30_000);

  it('生产根树内 data dir（内部 spawn 形态）⇒ 守卫放行，止于下一个自有闸（exit 1 ≠ 2·零 bind）', () => {
    // `hub start --daemon --data-dir <scratcHome>/.vessel/data`：树内 ⇒ 守卫放行；
    // 随后 hub daemon 自有闸「hub.dataDir 必须 ≠ gateway dataDir」命中 ⇒ exit 1，
    // **不 spawn、不 bind**（故可安全在门禁里跑）。
    const insideData = path.join(scratchHome, '.vessel', 'data');
    const run = runCli(['hub', 'start', '--daemon', '--data-dir', insideData]);
    expect(run.code).toBe(1);
    // 该闸既有实现经 ui.err + console.log 走 stdout（不属本次改动）。
    expect(run.stdout + run.stderr).toContain('hub.dataDir must differ from the gateway dataDir');
    expect(run.stderr).not.toContain('isolated data dir + implicit production config');
  }, 30_000);

  it('`--help` 不被守卫拦截（help 早退优先，隔离 data dir 照常出帮助）', () => {
    const run = runCli(['hub', 'start', '--data-dir', isolatedData, '--help']);
    expect(run.code).toBe(0);
    expect(run.stdout + run.stderr).not.toContain('isolated data dir + implicit production config');
  }, 30_000);
});
