#!/usr/bin/env bun
import { AGENT_SCHEMA } from '../../src/cli/command-spec/agent';
/**
 * cli-agent-hire-rotate-probe —— CLI 入口与护栏的纯函数探针（只测·不被产品码引用）
 *
 * 覆盖 `q-cli-agent-hire-rotate-entry`：
 *   1. `agent hire` → `agents.create{kind:'contractor'}`，**不带 startup_prompt**（idle），
 *      且 name/model/visibility/workspace 正确透传；
 *   2. `agent rotate` 的目标必须是 **roster 内精确 member id**：精确 id 命中；
 *      session id／名称／空串／未知 id ⇒ 不命中（不默认自身）；
 *   3. `methodParams('rotate')` 属误用（rotate 必须在 runAgentCommand 前置解析）⇒ 抛错；
 *   4. `AGENT_SCHEMA` 已包含 `agent hire` 与 `agent rotate` 两条命令。
 */
import {
  methodParams,
  rotateRestartParams,
  selectRosterMember,
} from '../../src/cli/commands/agent/agent-command';

let failures = 0;
function expect(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` (got ${JSON.stringify(actual)} want ${JSON.stringify(expected)})`}`,
  );
  if (!ok) failures += 1;
}

// 1) hire 映射：contractor + 无 startup_prompt
{
  const { method, params } = methodParams({
    kind: 'hire',
    json: false,
    name: 'helper',
    model: 'm/x',
    visibility: 'team',
    workspace: 'w1',
  } as never) as { method: string; params: Record<string, unknown> };
  expect('hire method', method, 'agents.create');
  expect('hire kind', params.kind, 'contractor');
  expect('hire name', params.name, 'helper');
  expect('hire model', params.model, 'm/x');
  expect('hire visibility', params.visibility, 'team');
  expect('hire workspace', params.workspace, 'w1');
  expect('hire no startup_prompt', 'startup_prompt' in params, false);
}

// 2) rotate 目标：精确 member id 才命中
{
  const roster = [
    { id: 'm-1', session_id: 's-1' },
    { id: 'm-2', session_id: 's-2' },
  ] as never[];
  expect('exact id hits', selectRosterMember(roster, 'm-1')?.id, 'm-1');
  expect('session id rejected', selectRosterMember(roster, 's-1'), undefined);
  expect('name rejected', selectRosterMember(roster, 'helper'), undefined);
  expect('empty rejected', selectRosterMember(roster, ''), undefined);
  expect('unknown rejected', selectRosterMember(roster, 'm-9'), undefined);
}

// 3) rotate 走 methodParams ⇒ 误用抛错（必须在 runAgentCommand 前置解析）
{
  let threw = false;
  try {
    methodParams({ kind: 'rotate', json: false, member: 'm-1' } as never);
  } catch {
    threw = true;
  }
  expect('rotate mis-use throws', threw, true);
}

// 4) CLI schema 已登记
{
  const paths = AGENT_SCHEMA.map((spec) => spec.path.join(' '));
  expect('schema has agent hire', paths.includes('agent hire'), true);
  expect('schema has agent rotate', paths.includes('agent rotate'), true);
}

// 5) rotate 只传 primary session_id（不传 member id·防 not_primary）
{
  const params = rotateRestartParams({ id: 'm-1', session_id: 's-primary' } as never);
  expect('rotate passes session_id', params.session_id, 's-primary');
  expect('rotate has no member key', 'member' in params, false);
  expect('rotate has no id key', 'id' in params, false);
  let threw = false;
  try {
    rotateRestartParams({ id: 'm-1', session_id: '' } as never);
  } catch {
    threw = true;
  }
  expect('rotate rejects empty session_id', threw, true);
}

console.log(failures === 0 ? 'PROBE: PASS' : `PROBE: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
