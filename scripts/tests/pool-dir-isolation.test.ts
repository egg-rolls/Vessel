/**
 * q-pool-sweep-isolation-breach —— 池目录必须随**配置根**（隔离 seam）而非机器 homedir。
 *
 * 事故（2026-12-10 12:49Z）：隔离 scratch gateway start 的 `sweepDisabledPool` 读**生产**
 * `~/.vessel/engine-pool`，terminate 2 个生产在活 pool engine。根因：`getUserConfigDir()`
 * 无条件 `homedir()/.vessel`（不吃 `--user-config` ⇒ `VESSEL_USER_CONFIG`），而 pool 目录
 * 四处由它派生 ⇒ L-149 隔离缝被击穿。
 *
 * 锁住（改坏即红）：
 * 1. `getEnginePoolRoot()`：`VESSEL_USER_CONFIG` 显式（trim 非空）⇒ 其 **dirname**
 *    （与 `getUserConfigPath` 同缝同源：同一 env、同一 `path.resolve` 口径）；
 * 2. **缺省逐字零回归**：未设 / 纯空白 ⇒ `getUserConfigDir()`（生产机器根）；`~` 不被
 *    额外展开（与 loader 既有语义一致，不造第二套派生）；
 * 3. `getUserConfigDir()` 本体**不**吃 `VESSEL_USER_CONFIG`（其余消费面依赖「生产机器根」
 *    语义：data-paths / config-backup / data-dir-guard / doc 迁移 / config-command）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import * as path from 'node:path';
import * as configIndex from '../../packages/config/src/index';

type RootFn = (env?: Record<string, string | undefined>) => string;

/**
 * 取 `getEnginePoolRoot`（红期该导出**尚不存在** ⇒ 每条用例给出可读红，而不是整文件
 * import 崩掉、连带掩盖下面的零回归断言）。
 */
function enginePoolRoot(env?: Record<string, string | undefined>): string {
  const fn = (configIndex as unknown as { getEnginePoolRoot?: RootFn }).getEnginePoolRoot;
  if (typeof fn !== 'function') {
    throw new Error('@vessel-agent/config 未导出 getEnginePoolRoot()（隔离 seam 缺失）');
  }
  return env === undefined ? fn() : fn(env);
}

const ORIGINAL_USER_CONFIG = process.env.VESSEL_USER_CONFIG;

afterEach(() => {
  if (ORIGINAL_USER_CONFIG === undefined) delete process.env.VESSEL_USER_CONFIG;
  else process.env.VESSEL_USER_CONFIG = ORIGINAL_USER_CONFIG;
});

describe('getEnginePoolRoot · 隔离 seam（VESSEL_USER_CONFIG ⇒ 配置根 dirname）', () => {
  it('显式 VESSEL_USER_CONFIG ⇒ 其目录（隔离配置根），与 getUserConfigPath 同缝', () => {
    const configFile = path.resolve('D:/tmp/psiso-iso/config.yaml');
    const root = enginePoolRoot({ VESSEL_USER_CONFIG: configFile });
    expect(path.resolve(root)).toBe(path.dirname(configFile));
    // 同缝自证：getUserConfigPath 的 dirname 必须与池根一致（一处改口径另一处必红）。
    const saved = process.env.VESSEL_USER_CONFIG;
    process.env.VESSEL_USER_CONFIG = configFile;
    try {
      expect(path.dirname(path.resolve(configIndex.getUserConfigPath()))).toBe(path.resolve(root));
    } finally {
      if (saved === undefined) delete process.env.VESSEL_USER_CONFIG;
      else process.env.VESSEL_USER_CONFIG = saved;
    }
  });

  it('trim 语义对齐 getUserConfigPath：前后空白不改变解析结果', () => {
    const configFile = path.resolve('D:/tmp/psiso-iso/config.yaml');
    expect(path.resolve(enginePoolRoot({ VESSEL_USER_CONFIG: `  ${configFile}  ` }))).toBe(
      path.dirname(configFile),
    );
  });

  it('缺省逐字零回归：未设 ⇒ getUserConfigDir()（生产机器根）', () => {
    expect(enginePoolRoot({})).toBe(configIndex.getUserConfigDir());
  });

  it('纯空白 ⇒ 视同未设（旧行为）', () => {
    expect(enginePoolRoot({ VESSEL_USER_CONFIG: '   ' })).toBe(configIndex.getUserConfigDir());
  });

  it('getUserConfigDir() 本体不吃 VESSEL_USER_CONFIG（其余消费面语义不变）', () => {
    const saved = process.env.VESSEL_USER_CONFIG;
    process.env.VESSEL_USER_CONFIG = path.resolve('D:/tmp/psiso-iso/config.yaml');
    try {
      expect(configIndex.getUserConfigDir()).toBe(path.join(configIndex.getUserConfigDir(), ''));
      expect(configIndex.getUserConfigDir()).not.toContain('psiso-iso');
    } finally {
      if (saved === undefined) delete process.env.VESSEL_USER_CONFIG;
      else process.env.VESSEL_USER_CONFIG = saved;
    }
  });

  it('无参调用读 process.env（daemon/node 子进程继承的 seam 一致生效）', () => {
    process.env.VESSEL_USER_CONFIG = path.resolve('D:/tmp/psiso-iso2/config.yaml');
    expect(enginePoolRoot()).toBe(path.resolve('D:/tmp/psiso-iso2'));
  });

  it('池目录派生（四处锚同口径）：配置根 + engine-pool[-instance]', () => {
    const isoRoot = enginePoolRoot({
      VESSEL_USER_CONFIG: path.resolve('D:/tmp/psiso-iso/config.yaml'),
    });
    expect(path.join(isoRoot, 'engine-pool')).toBe(path.resolve('D:/tmp/psiso-iso/engine-pool'));
    expect(path.join(isoRoot, 'engine-pool-canary')).toBe(
      path.resolve('D:/tmp/psiso-iso/engine-pool-canary'),
    );
  });
});
