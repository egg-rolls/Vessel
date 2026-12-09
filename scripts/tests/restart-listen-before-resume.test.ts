/**
 * 回归测试：恢复链方向①（listen 先于 auto-resume）＋方向②启动闸（startup_in_progress）。
 * 改坏即红：把恢复链移回 listen 之前 ⇒ 顺序断言红；删启动闸 ⇒ 红；闸放到 cancel 之前 ⇒ 红。
 * 行为级（一次意图⇒至多一轮 drain+spawn·启动期二次 restart 被明拒）归 canary 窗。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isStartupRecoveryInFlight,
  markStartupRecoveryDone,
  markStartupRecoveryInFlight,
} from '../../src/runtime/startup-recovery-gate';

const cliSource = readFileSync(join(import.meta.dir, '../../src/cli.ts'), 'utf8');
const restartSource = readFileSync(
  join(import.meta.dir, '../../src/runtime/node-restart.ts'),
  'utf8',
);

describe('方向① · listen＋pid 先于 auto-resume', () => {
  it('startGateway(listen) 与 gateway.pid 写都在 runStartupRecovery 之前', () => {
    const listenIdx = cliSource.indexOf('gateway = startGateway(');
    const pidIdx = cliSource.indexOf('await writeForegroundGatewayPid({');
    const recoveryIdx = cliSource.indexOf('await result.agent.runStartupRecovery?.();');
    const readyIdx = cliSource.indexOf("markStartup('ready');");
    expect(listenIdx).toBeGreaterThan(-1);
    expect(pidIdx).toBeGreaterThan(-1);
    expect(recoveryIdx).toBeGreaterThan(-1);
    expect(readyIdx).toBeGreaterThan(-1);
    // 端口先可达、pid 先写，恢复链在其后、ready 收口之前。
    expect(listenIdx).toBeLessThan(recoveryIdx);
    expect(pidIdx).toBeLessThan(recoveryIdx);
    expect(recoveryIdx).toBeLessThan(readyIdx);
  });
  it('恢复链只出现一次（旧位置已移除，无重复执行）', () => {
    const occurrences = cliSource.split('await result.agent.runStartupRecovery?.();').length - 1;
    expect(occurrences).toBe(1);
  });
  it('恢复链被启动闸包裹：in-flight 前置、finally 置 done（失败不永久闸死）', () => {
    const inFlightIdx = cliSource.indexOf('markStartupRecoveryInFlight();');
    const recoveryIdx = cliSource.indexOf('await result.agent.runStartupRecovery?.();');
    const doneIdx = cliSource.indexOf('markStartupRecoveryDone();');
    expect(inFlightIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeGreaterThan(-1);
    expect(inFlightIdx).toBeLessThan(recoveryIdx);
    expect(recoveryIdx).toBeLessThan(doneIdx);
    // finally 块内置 done（恢复失败也复位）。
    const finallyIdx = cliSource.lastIndexOf('} finally {', doneIdx);
    expect(finallyIdx).toBeGreaterThan(-1);
    expect(finallyIdx).toBeLessThan(doneIdx);
  });
});

describe('方向② · 启动期 restart 预约明拒（不排队）', () => {
  it('startup_in_progress 闸在受理路径上、already_draining 之前', () => {
    const gateIdx = restartSource.indexOf("'startup_in_progress'");
    const drainingIdx = restartSource.indexOf("'already_draining'");
    const acceptIdx = restartSource.indexOf('node.self_restart.accepted');
    expect(gateIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeLessThan(drainingIdx);
    expect(gateIdx).toBeLessThan(acceptIdx);
  });
  it('闸在 cancel 分支之后（fail-safe 撤销恒通，不被启动闸拦）', () => {
    const cancelIdx = restartSource.indexOf('if (input.cancel === true) {');
    const gateIdx = restartSource.indexOf('isStartupRecoveryInFlight()');
    expect(cancelIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeGreaterThan(-1);
    expect(cancelIdx).toBeLessThan(gateIdx);
  });
  it('拒因显式可观测：startup_in_progress＋retry after ready（同步 RPC 响应，非静默）', () => {
    expect(restartSource.includes('isStartupRecoveryInFlight()')).toBe(true);
    expect(restartSource.includes('retry after the node reports ready')).toBe(true);
  });
});

describe('startup-recovery-gate 三态', () => {
  it('缺省 not-in-flight（headless/REPL/memory 不跑恢复链 ⇒ 永不置闸）', () => {
    markStartupRecoveryDone();
    expect(isStartupRecoveryInFlight()).toBe(false);
  });
  it('in-flight ⇒ true；done ⇒ false（finally 复位语义）', () => {
    markStartupRecoveryInFlight();
    expect(isStartupRecoveryInFlight()).toBe(true);
    markStartupRecoveryDone();
    expect(isStartupRecoveryInFlight()).toBe(false);
  });
});
