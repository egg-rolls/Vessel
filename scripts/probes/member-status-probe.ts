#!/usr/bin/env bun
/**
 * member-status-probe —— 真实投影探针（模板·只读）
 *
 * 唯一投影入口＝`toMemberStatus(record: MemberRecord)`（packages/agent/src/registry.ts）。
 * **fixture 只构造 MemberRecord（camelCase 记录形状），绝不直设 MemberStatus 投影字段。**
 *
 * ⚠️ 反例（8/8 假绿的根因）：曾有人把 `{cwd: '...'}` 直接当作 `control.list` 的返回值去断言
 * `cwd` 存在——那测的是**自己写进去的常量**，而不是 `toMemberStatus` 的投影逻辑；注入任何
 * 投影 bug（漏字段、错蛇形名、把缺省写成 null）都照样「全绿」。本文件的每条断言都必须先经
 * `toMemberStatus(record)` 产出，再与 fixture 输入做**因果断言**。
 *
 * 形状口径（backend-steward 定）：
 *   - 生产形状：成员 `cwd = <内仓根>`（本机为 `D:\Application\APP\Vessel\Vessel`）、
 *     `activeWorkspace` 缺省 ⇒ 投影须出 `cwd`、**不出现** `active_workspace` 键；
 *   - main 形状：`cwd` 缺省（「cwd=null」）⇒ 投影**不出现** `cwd` 键（不是 `null`、不是 `''`），
 *     且 `checkActiveWorkspace(<主 checkout 根>)` 必须 fail-closed 拒绝（自绑必拒）。
 *
 * 用法：`bun scripts/probes/member-status-probe.ts [--json]`
 * 退出码：0 全过；1 有断言失败；2 环境错误（git 枚举失败等）。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { checkActiveWorkspace } from '../../packages/agent/src/active-workspace';
import { type MemberRecord, toMemberStatus } from '../../packages/agent/src/registry';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const NOW = 1_700_000_000_000;

/**
 * L-057 环境适配（与 `scripts/gates-verify.ts#resolveGitEnv` 同口径）：
 * WSL 建的 worktree 的 `.git` 指针是 `/mnt/<盘>/...` 形态，**Windows 原生 git 不认**；
 * win32 下用 `GIT_DIR`/`GIT_WORK_TREE` 显式覆盖（零文件改动）；主 checkout 的 `.git` 是目录 ⇒ 无需覆盖。
 */
function gitEnv(): Record<string, string> {
  if (process.platform !== 'win32') return {};
  let content = '';
  try {
    content = readFileSync(path.join(REPO_ROOT, '.git'), 'utf8');
  } catch {
    return {};
  }
  const m = /^gitdir: \/mnt\/([a-z])\/(.+)$/m.exec(content.trim());
  if (m === null) return {};
  return { GIT_DIR: `${(m[1] ?? 'd').toUpperCase()}:/${m[2] ?? ''}`, GIT_WORK_TREE: REPO_ROOT };
}

function gitText(...args: string[]): string | undefined {
  const r = spawnSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...gitEnv() },
  });
  if (r.status !== 0) return undefined;
  return r.stdout ?? '';
}

type Rec = MemberRecord;

/** 生产形状：显式 cwd＝仓根、无 activeWorkspace（成员 `create` 选中 Team workspace 后的样子）。 */
function productionShaped(overrides: Partial<Rec> = {}): Rec {
  return {
    id: 'probe-member',
    sessionId: 'session-probe-1',
    binding: {
      bindingId: 'session-probe-1',
      epoch: 3,
      createdAt: NOW - 1000,
      lastActiveAt: NOW,
      primary: true,
    },
    bindingHistory: [],
    name: 'probe',
    role: 'member',
    owner: 'human',
    visibility: 'team',
    state: 'idle',
    presence: 'live',
    membership: 'present',
    rotation: 'stable',
    teamId: 'vessel',
    cwd: REPO_ROOT,
    ...overrides,
  };
}

/** synthetic：只在字段组合上成立的合成形状（用于 additive 分支回归）。 */
function syntheticShaped(overrides: Partial<Rec> = {}): Rec {
  return {
    id: 'probe-synthetic',
    sessionId: 'session-probe-2',
    binding: {
      bindingId: 'session-probe-2',
      epoch: 1,
      createdAt: NOW,
      lastActiveAt: NOW,
      primary: true,
    },
    bindingHistory: [],
    role: 'temporary',
    owner: 'backend-impl-03',
    visibility: 'private',
    state: 'running',
    presence: 'live',
    membership: 'present',
    rotation: 'stable',
    currentTool: 'bash',
    lastSeen: NOW,
    model: 'minimax/MiniMax-M4',
    thinkingLevel: 'high',
    ...overrides,
  };
}

/** main 形状：无 cwd / 无 activeWorkspace（「cwd=null」）。 */
function mainLike(overrides: Partial<Rec> = {}): Rec {
  return productionShaped({ id: 'main', name: 'main', cwd: undefined, ...overrides });
}

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail = ''): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
}
function hasKey(obj: object, key: string): boolean {
  return Object.hasOwn(obj, key);
}

// ── 1. 生产形状：cwd 因果出、active_workspace 不出现 ─────────────────────────
{
  const view = toMemberStatus(productionShaped());
  check('production.cwd 透传＝输入 cwd', view.cwd === REPO_ROOT, `got=${String(view.cwd)}`);
  check('production.active_workspace 键缺省（不是 null/空串）', !hasKey(view, 'active_workspace'));
  check('production.session_id＝primary binding id', view.session_id === 'session-probe-1');
  check('production.epoch＝primary binding epoch', view.epoch === 3);
  check('production.bodies[0].primary＝true', view.bodies?.[0]?.primary === true);
  check('production.body_history 空⇒不上键', !hasKey(view, 'body_history'));
}

// ── 2. main 形状：无 cwd ⇒ 投影不上键（fail-closed 的数据面）─────────────────
{
  const view = toMemberStatus(mainLike());
  check('main.cwd 键缺省（不得回落成 null/空串）', !hasKey(view, 'cwd'));
  check('main.active_workspace 键缺省', !hasKey(view, 'active_workspace'));
}

// ── 3. 合成形状：additive 字段逐个因果 ──────────────────────────────────────
{
  const input = syntheticShaped();
  const view = toMemberStatus(input);
  check(
    'synthetic.role/owner/visibility 透传',
    view.role === 'temporary' && view.owner === input.owner && view.visibility === 'private',
  );
  check('synthetic.model 显式 pin 透传', view.model === 'minimax/MiniMax-M4');
  check('synthetic.thinking_level 显式档透传', view.thinking_level === 'high');
  check('synthetic.current_tool 透传', view.current_tool === 'bash');
  check('synthetic.active_workspace 缺省不上键', !hasKey(view, 'active_workspace'));
}

// ── 4. activeWorkspace 显式绑定：与 cwd 并存且互不覆盖 ─────────────────────
{
  const ws = path.join(REPO_ROOT, '..', 'worktrees', 'probe-ws');
  const view = toMemberStatus(productionShaped({ activeWorkspace: ws }));
  check(
    'explicit.active_workspace 透传且与 cwd 并存',
    view.active_workspace === ws && view.cwd === REPO_ROOT,
  );
}

// ── 5. 投影字段白名单：注入未在 MemberStatus 声明的键必须被丢弃 ──────────────
{
  const input = productionShaped() as Rec & { __bogus?: string };
  input.__bogus = 'must-not-leak';
  const view = toMemberStatus(input);
  check('投影不夹带未声明键（__bogus 被丢弃）', !hasKey(view, '__bogus'));
}

// ── 6. 自绑 fail-closed：主 checkout 根不可作为 active_workspace ─────────────
{
  const listed = gitText('worktree', 'list', '--porcelain');
  const mainRoot = (listed ?? '')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim())[0];
  if (mainRoot === undefined) {
    console.log('SKIP  自绑 fail-closed（git worktree 枚举失败，环境异常）');
    failures += 1;
  } else {
    const result = checkActiveWorkspace(mainRoot);
    check(
      '自绑必拒：主 checkout 根 ⇒ active_workspace_is_main_checkout',
      result.ok === false && result.code === 'active_workspace_is_main_checkout',
      result.ok === false ? result.code : 'ok=true（fail-open！）',
    );
  }
}

console.log(`\nprobe: checks=${checks} failures=${failures} repo_root=${REPO_ROOT}`);
process.exit(failures === 0 ? 0 : 1);
