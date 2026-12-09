/**
 * 回归测试：假生产守卫（fleet-userconfig-guard · **main 修订目标 v2：来源无关·目标判定**）。
 *
 * 锁住（改坏即红）：
 * 1. **目标判据**：拒 ⇔ 目标端口落生产段（8640–8649）且目标 data root 不属生产；
 *    **来源无关**（flag / env / config / 缺省 先合并成目标，再判）。
 * 2. **E2 取消**：有 `--user-config` / `VESSEL_USER_CONFIG` / `node --config` 但端口仍生产
 *    且 data root 隔离 ⇒ **仍拒**（v1 的 FALSE GREEN·canary 急件实证臂）。
 * 3. **E6 反转**：裸 env `VESSEL_DATA_DIR`（无 CLI 标记）把 data root 挪到隔离处 ⇒ 计入目标。
 * 4. **生产零影响**：data root 属生产（生产缺省布局／生产内部 spawn 链 hub 子进程 argv 形态、
 *    node 子进程 env 形态／生产 user config 声明的树外 data_dir）⇒ 放行。
 * 5. **目标明确非生产 ⇒ 放行**：隔离 data root ＋ 端口在生产段之外。
 * 6. **接线**：`src/cli.ts` 在分派与任何绑端口分支之前判，`--help` 不拦，拒走 exit 2。
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_DATA_DIR, type VesselConfig } from '../../packages/config/src/index';
import {
  evaluateProductionTargetGuard,
  isPortBindingInvocation,
  isProductionPort,
  PORT_BINDING_COMMANDS,
  PRODUCTION_PORT_SEGMENT,
  type ProductionOwnership,
  resolveProductionOwnership,
  resolveTargetDataRoot,
  resolveTargetPort,
} from '../../src/cli/data-dir-config-guard';
import { expandHome } from '../../src/data/data-paths';

/** 生产配置根替身（等价 `~/.vessel`）。 */
const PROD_ROOT = path.resolve(os.tmpdir(), 'vessel-guard-home', '.vessel');
/** 生产 data root（缺省布局 `~/.vessel/data`）。 */
const PROD_DATA = path.join(PROD_ROOT, 'data');
/** 生产内部 spawn 链：platform gateway → hub 子进程的 data dir。 */
const PROD_HUB_DATA = path.join(PROD_DATA, 'hub');
/** 隔离 / drill data root（树外）。 */
const SCRATCH_DATA = path.resolve(os.tmpdir(), 'vessel-guard-scratch', 'drill-data');
const PRODUCTION: ProductionOwnership = {
  roots: [PROD_ROOT],
  portSegment: PRODUCTION_PORT_SEGMENT,
};
/** 真实 `~/.vessel`（缺省 data dir 展开用；不是本测试的替身根）。 */
const REAL_CONFIG_ROOT = path.resolve(expandHome('~/.vessel'));
/** 缺省 data root（`~/.vessel/data`）展开后的绝对路径。 */
const REAL_DEFAULT_DATA = path.resolve(expandHome(DEFAULT_DATA_DIR));

function cfg(partial: Record<string, unknown>): VesselConfig {
  return partial as unknown as VesselConfig;
}

function verdict(
  commandPath: readonly string[],
  target: { dataRoot: string; port: number | null },
  options: { servePort?: number | null; production?: ProductionOwnership } = {},
) {
  return evaluateProductionTargetGuard({
    commandPath,
    servePort: options.servePort ?? null,
    target,
    production: options.production ?? PRODUCTION,
  });
}

describe('假生产守卫 v2 · 触发面（目标端口生产段 ＋ data root 非生产 ⇒ 拒）', () => {
  it('hub start：隔离 data root ＋ 缺省 hub 端口 8643 ⇒ 拒，文案含风险与补救', () => {
    const result = verdict(['hub', 'start'], { dataRoot: SCRATCH_DATA, port: 8643 });
    expect(result.refuse).toBe(true);
    if (!result.refuse) return;
    expect(result.command).toBe('hub start');
    expect(result.port).toBe(8643);
    expect(result.dataRoot).toBe(path.resolve(SCRATCH_DATA));
    expect(result.message).toContain('the resolved runtime target points at the production fleet');
    expect(result.message).toContain('8640-8649');
    expect(result.message).toContain('--port <n>');
    expect(result.message).toContain('--user-config <p>');
    // 目标判据（来源无关）必须写明
    expect(result.message).toContain('source-independent');
  });

  it('gateway start：隔离 data root ＋ 平台端口 8642 ⇒ 拒', () => {
    expect(verdict(['gateway', 'start'], { dataRoot: SCRATCH_DATA, port: 8642 }).refuse).toBe(true);
  });

  it('生产段边界：8640 / 8649 拒；8639 / 8650 放行', () => {
    for (const port of [8640, 8649]) {
      expect(verdict(['hub', 'start'], { dataRoot: SCRATCH_DATA, port }).refuse).toBe(true);
    }
    for (const port of [8639, 8650]) {
      const result = verdict(['hub', 'start'], { dataRoot: SCRATCH_DATA, port });
      expect([port, result.refuse]).toEqual([port, false]);
      expect(result.reason).toBe('port-outside-production-segment');
    }
  });

  it('port-binding 命令全覆盖（10 条）：隔离 data root ＋ 生产端口 ⇒ 拒', () => {
    for (const commandPath of [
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
    ]) {
      const result = verdict(commandPath, { dataRoot: SCRATCH_DATA, port: 8643 });
      expect(result.refuse).toBe(true);
    }
  });

  it('legacy --serve：隔离 data root ＋ 8642 ⇒ 拒（command 记为 --serve）', () => {
    const result = verdict([], { dataRoot: SCRATCH_DATA, port: 8642 }, { servePort: 8642 });
    expect(result.refuse).toBe(true);
    if (!result.refuse) return;
    expect(result.command).toBe('--serve');
  });

  it('`..` 逃出生产根同样判非生产（不是字符串前缀匹配）', () => {
    const escaped = path.join(PROD_DATA, '..', '..', 'drill');
    expect(verdict(['hub', 'start'], { dataRoot: escaped, port: 8643 }).refuse).toBe(true);
  });

  it('生产 user config 声明的树外 data root 不算隔离（自建布局不误拒）', () => {
    const external = path.resolve(os.tmpdir(), 'vessel-external-prod-data');
    const result = verdict(
      ['gateway', 'start'],
      { dataRoot: external, port: 8642 },
      {
        production: { roots: [PROD_ROOT, external], portSegment: PRODUCTION_PORT_SEGMENT },
      },
    );
    expect(result.refuse).toBe(false);
    expect(result.reason).toBe('data-root-production-owned');
  });
});

describe('假生产守卫 v2 · E2 取消（显式配置源不再豁免·canary FALSE GREEN 实证臂）', () => {
  it('隔离 data root ＋ 生产端口 + 显式 --user-config ⇒ **仍拒**（v1 会放行）', () => {
    // v1 的豁免「有显式配置源」与端口无关 ⇒ 这个组合在 v1 里是 FALSE GREEN。
    // v2 目标判据只看端口与 data root：配置源存在不改变目标 ⇒ 仍拒。
    const result = verdict(['hub', 'start'], { dataRoot: SCRATCH_DATA, port: 8643 });
    expect(result.refuse).toBe(true);
  });

  it('E2 反证：配置源存在且端口非生产段 ⇒ 放行（目标明确非生产）', () => {
    const result = verdict(['hub', 'start'], { dataRoot: SCRATCH_DATA, port: 18643 });
    expect(result.refuse).toBe(false);
    expect(result.reason).toBe('port-outside-production-segment');
  });

  it('E6 反转：裸 env VESSEL_DATA_DIR（无 CLI 标记）挪成隔离 data root ⇒ 计入目标 ⇒ 拒', () => {
    const config = cfg({});
    const dataRoot = resolveTargetDataRoot({
      config,
      env: { VESSEL_DATA_DIR: SCRATCH_DATA },
    });
    expect(dataRoot).toBe(path.resolve(SCRATCH_DATA));
    expect(verdict(['hub', 'start'], { dataRoot, port: 8643 }).refuse).toBe(true);
  });
});

describe('假生产守卫 v2 · 豁免面（生产零影响 ＋ 目标明确非生产）', () => {
  it('生产默认启动：无 --data-dir（data root = ~/.vessel/data）⇒ 放行（生产本体）', () => {
    const dataRoot = resolveTargetDataRoot({ config: cfg({}), env: {} });
    expect(dataRoot).toBe(REAL_DEFAULT_DATA);
    const result = verdict(
      ['gateway', 'start'],
      { dataRoot, port: 8642 },
      {
        production: { roots: [REAL_CONFIG_ROOT], portSegment: PRODUCTION_PORT_SEGMENT },
      },
    );
    expect(result.refuse).toBe(false);
    expect(result.reason).toBe('data-root-production-owned');
  });

  it('生产内部 spawn 形态：platform gateway → hub 子进程 `--data-dir <root>/data/hub` ⇒ 放行', () => {
    const result = verdict(['hub', 'start'], { dataRoot: PROD_HUB_DATA, port: 8643 });
    expect(result.refuse).toBe(false);
    expect(result.reason).toBe('data-root-production-owned');
  });

  it('生产内部 spawn 形态：platform gateway → node 子进程（env VESSEL_DATA_DIR ＋ 标记）⇒ 放行', () => {
    const dataRoot = resolveTargetDataRoot({
      config: cfg({}),
      env: { VESSEL_DATA_DIR: path.join(PROD_DATA, 'nodes', 'n1'), VESSEL_DATA_DIR_CLI: '1' },
    });
    const result = verdict(['node', 'start'], { dataRoot, port: 8644 });
    expect(result.refuse).toBe(false);
    expect(result.reason).toBe('data-root-production-owned');
  });

  it('数据根生产 ＋ 非生产端口 ⇒ 放行（生产换端口不是假生产）', () => {
    const result = verdict(['gateway', 'start'], { dataRoot: PROD_DATA, port: 18642 });
    expect(result.refuse).toBe(false);
    expect(result.reason).toBe('data-root-production-owned');
  });

  it('目标明确非生产：隔离 data root ＋ 端口 18643 ⇒ 放行', () => {
    expect(verdict(['hub', 'start'], { dataRoot: SCRATCH_DATA, port: 18643 }).reason).toBe(
      'port-outside-production-segment',
    );
  });

  it('端口不可解析（配置读失败兜底）⇒ 不判，不新增失败面', () => {
    expect(verdict(['hub', 'start'], { dataRoot: SCRATCH_DATA, port: null }).reason).toBe(
      'port-unresolved',
    );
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
      const result = verdict(commandPath, { dataRoot: SCRATCH_DATA, port: 8643 });
      expect(result.refuse).toBe(false);
      expect(result.reason).toBe('not-port-binding');
    }
  });

  it('demo 不触发（内部 dataDirSubdir，非 --data-dir 语义）', () => {
    expect(verdict(['demo'], { dataRoot: SCRATCH_DATA, port: 8643 }).reason).toBe(
      'not-port-binding',
    );
  });

  it('entry 模式：--serve 端口 null ⇒ 非绑端口；8642 ⇒ 绑端口', () => {
    expect(isPortBindingInvocation([], null)).toBe(false);
    expect(isPortBindingInvocation([], 8642)).toBe(true);
  });
});

describe('假生产守卫 v2 · 目标解析（来源无关）', () => {
  it('端口解析：--port 显式优先；hub / node / gateway / fleet / --serve 各族缺省', () => {
    const config = cfg({});
    expect(
      resolveTargetPort({
        commandPath: ['hub', 'start'],
        servePort: null,
        flagPort: 18643,
        config,
      }),
    ).toBe(18643);
    expect(resolveTargetPort({ commandPath: ['hub', 'start'], servePort: null, config })).toBe(
      8643,
    );
    expect(resolveTargetPort({ commandPath: ['node', 'start'], servePort: null, config })).toBe(
      8644,
    );
    expect(
      resolveTargetPort({ commandPath: ['node', 'start'], servePort: null, config, env: {} }),
    ).toBe(8644);
    expect(
      resolveTargetPort({ commandPath: ['gateway', 'start'], servePort: null, config, env: {} }),
    ).toBe(8642);
    expect(resolveTargetPort({ commandPath: ['start'], servePort: null, config, env: {} })).toBe(
      8642,
    );
    expect(resolveTargetPort({ commandPath: [], servePort: 18642, config })).toBe(18642);
  });

  it('端口解析：配置声明值胜过族缺省；legacy 模式走 node.port', () => {
    const config = cfg({
      hub: { listen: { port: 18643 } },
      gateway: { port: 18642 },
      node: { port: 18644 },
    });
    expect(resolveTargetPort({ commandPath: ['hub', 'start'], servePort: null, config })).toBe(
      18643,
    );
    expect(
      resolveTargetPort({ commandPath: ['gateway', 'start'], servePort: null, config, env: {} }),
    ).toBe(18642);
    expect(
      resolveTargetPort({
        commandPath: ['gateway', 'start'],
        servePort: null,
        config,
        env: { VESSEL_LEGACY_SERVE: '1' },
      }),
    ).toBe(18644);
    expect(resolveTargetPort({ commandPath: ['node', 'start'], servePort: null, config })).toBe(
      18644,
    );
  });

  it('端口段判定（isProductionPort）', () => {
    expect(isProductionPort(8640)).toBe(true);
    expect(isProductionPort(8649)).toBe(true);
    expect(isProductionPort(8639)).toBe(false);
    expect(isProductionPort(8650)).toBe(false);
    expect(isProductionPort(null)).toBe(false);
  });

  it('data root 解析优先级：命令级 --data-dir > 全局 --data-dir > 配置 > env > 缺省', () => {
    const config = cfg({ dataDir: 'D:/from-config' });
    expect(
      resolveTargetDataRoot({
        commandDataDir: 'D:/command-local',
        dataDirArg: 'D:/global',
        config,
        env: { VESSEL_DATA_DIR: 'D:/from-env' },
      }),
    ).toBe(path.resolve('D:/command-local'));
    expect(
      resolveTargetDataRoot({ dataDirArg: 'D:/global', config, env: { VESSEL_DATA_DIR: 'D:/e' } }),
    ).toBe(path.resolve('D:/global'));
    expect(resolveTargetDataRoot({ config, env: { VESSEL_DATA_DIR: 'D:/e' } })).toBe(
      path.resolve('D:/from-config'),
    );
    expect(resolveTargetDataRoot({ config: cfg({}), env: { VESSEL_DATA_DIR: 'D:/e' } })).toBe(
      path.resolve('D:/e'),
    );
    expect(resolveTargetDataRoot({ config: cfg({}), env: {} })).toBe(REAL_DEFAULT_DATA);
  });

  it('生产归属解析：配置根树 ＋ 生产 user config 声明的树外 data_dir（只读·best-effort）', async () => {
    const configRoot = path.resolve(os.tmpdir(), 'vessel-guard-ownership', '.vessel');
    const externalData = path.resolve(os.tmpdir(), 'vessel-guard-ownership', 'prod-data-outside');
    rmSync(path.dirname(configRoot), { recursive: true, force: true });
    mkdirSync(configRoot, { recursive: true });
    writeFileSync(
      path.join(configRoot, 'config.yaml'),
      ['data_dir: ' + externalData.replaceAll('\\', '/'), 'providers: {}', ''].join('\n'),
      'utf8',
    );
    const ownership = await resolveProductionOwnership({ configRoot, env: {} });
    expect(ownership.roots.map((root) => path.resolve(root))).toContain(path.resolve(configRoot));
    expect(ownership.roots.map((root) => path.resolve(root))).toContain(path.resolve(externalData));
    expect(ownership.portSegment).toEqual(PRODUCTION_PORT_SEGMENT);
    // 树外但被生产配置声明 ⇒ 属生产 ⇒ 放行
    const result = verdict(
      ['gateway', 'start'],
      { dataRoot: externalData, port: 8642 },
      {
        production: { roots: ownership.roots, portSegment: ownership.portSegment },
      },
    );
    expect(result.refuse).toBe(false);
    rmSync(path.dirname(configRoot), { recursive: true, force: true });
  });

  it('生产归属解析：生产配置不存在 ⇒ 只有配置根树（不读就拒不做）', async () => {
    const configRoot = path.resolve(os.tmpdir(), 'vessel-guard-ownership-missing', '.vessel');
    rmSync(path.dirname(configRoot), { recursive: true, force: true });
    const ownership = await resolveProductionOwnership({ configRoot, env: {} });
    expect(ownership.roots).toEqual([path.resolve(configRoot)]);
  });
});

describe('假生产守卫 v2 · 接线源码锁', () => {
  const cliSource = Bun.file(path.resolve(import.meta.dir, '../../src/cli.ts')).text();

  it('cli.ts 在分派 / 前台绑端口分支之前调用守卫（目标解析版）', async () => {
    const source = await cliSource;
    const guardCall = source.indexOf('evaluateProductionTargetGuard({');
    expect(guardCall).toBeGreaterThan(0);
    expect(source).toContain('resolveTargetPort({');
    expect(source).toContain('resolveProductionOwnership()');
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
    const guardCall = source.indexOf('evaluateProductionTargetGuard({');
    const helpGate = source.lastIndexOf('if (!args.help', guardCall);
    expect(helpGate).toBeGreaterThan(0);
  });

  it('拒启动走 exit 2（用法错误码，与运行期失败 exit 1 区分）', async () => {
    const source = await cliSource;
    const guardCall = source.indexOf('evaluateProductionTargetGuard({');
    const tail = source.slice(guardCall, guardCall + 1200);
    expect(tail).toContain('guardVerdict.refuse');
    expect(tail).toContain('process.exit(2)');
  });

  it('E2 取消：守卫不再读 explicitUserConfig 做豁免（源码锁）', async () => {
    const source = await cliSource;
    const guardCall = source.indexOf('evaluateProductionTargetGuard({');
    const guardBlock = source.slice(guardCall, guardCall + 1200);
    expect(guardBlock).not.toContain('explicitUserConfig:');
  });

  it('PORT_BINDING_COMMANDS 覆盖 hub / gateway / server / node / fleet 面，且不含只读命令', () => {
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
    expect(PORT_BINDING_COMMANDS).not.toContain('gateway status');
    expect(PORT_BINDING_COMMANDS).not.toContain('hub ps');
  });
});

describe('假生产守卫 v2 · 真实子进程行为面（拒＝绑端口前退出，绝不触生产）', () => {
  const cliPath = path.resolve(import.meta.dir, '../../src/cli.ts');
  const scratchHome = path.resolve(os.tmpdir(), 'vessel-guard-cli-home');
  const isolatedData = path.resolve(os.tmpdir(), 'vessel-guard-cli-drill');
  const drillConfigWithProdPort = path.join(scratchHome, 'drill-with-prod-port.yaml');
  const drillConfigNodeZeroPort = path.join(scratchHome, 'drill-node-port0.yaml');
  mkdirSync(scratchHome, { recursive: true });
  mkdirSync(isolatedData, { recursive: true });
  // v1 的 FALSE GREEN 形态：有显式配置源（E2）但配置**不声明** hub 端口 ⇒ 端口仍 8643。
  writeFileSync(drillConfigWithProdPort, ['providers: {}', ''].join('\n'), 'utf8');
  // 目标明确非生产：配置声明 node.port = 0（拆分模式拒绝 0 ⇒ 后续自有闸在 bind 前拦下）。
  writeFileSync(drillConfigNodeZeroPort, ['node:', '  port: 0', ''].join('\n'), 'utf8');

  const GUARD_MARK = 'the resolved runtime target points at the production fleet';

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
      'VESSEL_LEGACY_SERVE',
    ]) {
      delete env[key];
    }
    return env;
  }

  function runCli(
    args: readonly string[],
    extraEnv: Record<string, string> = {},
  ): { code: number; stderr: string; stdout: string } {
    const result = Bun.spawnSync({
      cmd: [process.execPath, cliPath, ...args],
      cwd: scratchHome,
      env: { ...isolationEnv(), ...extraEnv },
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

  it('`hub start --data-dir <隔离>`（端口缺省 8643）⇒ exit 2 ＋ fail-loud 文案', () => {
    const run = runCli(['hub', 'start', '--data-dir', isolatedData]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(GUARD_MARK);
    expect(run.stderr).toContain('8640-8649');
    expect(run.stdout).not.toContain('listening on');
  }, 30_000);

  it('**E2 洞实证**：`hub start --data-dir <隔离> --user-config <无端口配置>` ⇒ exit 2（v1 会放行）', () => {
    const run = runCli([
      'hub',
      'start',
      '--data-dir',
      isolatedData,
      '--user-config',
      drillConfigWithProdPort,
    ]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(GUARD_MARK);
  }, 30_000);

  it('**ambient env 形态（canary 急件原形）**：env VESSEL_USER_CONFIG ＋ 隔离 data ⇒ exit 2', () => {
    // 继承的 ambient env 让 v1 的来源判据误判「有显式配置源 ⇒ 安全」，实际端口仍 8643。
    const run = runCli(['hub', 'start', '--data-dir', isolatedData], {
      VESSEL_USER_CONFIG: drillConfigWithProdPort,
    });
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(GUARD_MARK);
  }, 30_000);

  it('`hub start --data-dir <隔离> --port 8643` ⇒ exit 2（显式 flag 同判·来源无关）', () => {
    const run = runCli(['hub', 'start', '--data-dir', isolatedData, '--port', '8643']);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(GUARD_MARK);
  }, 30_000);

  it('`--serve 8642 --data-dir <隔离>`（legacy 入口）⇒ exit 2', () => {
    const run = runCli(['--serve', '8642', '--data-dir', isolatedData]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(GUARD_MARK);
  }, 30_000);

  it('`gateway start --data-dir <隔离>` ⇒ exit 2（父进程拒，拦在派生 daemon 之前）', () => {
    const run = runCli(['gateway', 'start', '--data-dir', isolatedData]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain(GUARD_MARK);
  }, 30_000);

  it('生产 data root ＋ 生产端口 ⇒ 守卫放行（止于 hub 自有闸 exit 1 ≠ 2·零 bind）', () => {
    const insideData = path.join(scratchHome, '.vessel', 'data');
    const run = runCli(['hub', 'start', '--daemon', '--data-dir', insideData]);
    expect(run.code).toBe(1);
    expect(run.stdout + run.stderr).toContain('hub.dataDir must differ from the gateway dataDir');
    expect(run.stderr).not.toContain(GUARD_MARK);
  }, 30_000);

  it('目标明确非生产（隔离 data root ＋ 配置端口 0）⇒ 守卫放行，止于拆分模式自有闸', () => {
    const run = runCli([
      'node',
      'start',
      '--data-dir',
      isolatedData,
      '--config',
      drillConfigNodeZeroPort,
    ]);
    expect(run.stderr).not.toContain(GUARD_MARK);
    expect(run.stderr + run.stdout).toContain('is not allowed in split mode');
  }, 30_000);

  it('`--help` 不被守卫拦截（help 早退优先，隔离 data root 照常出帮助）', () => {
    const run = runCli(['hub', 'start', '--data-dir', isolatedData, '--help']);
    expect(run.code).toBe(0);
    expect(run.stdout + run.stderr).not.toContain(GUARD_MARK);
  }, 30_000);
});
