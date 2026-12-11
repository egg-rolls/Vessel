/**
 * config-trust C3：安全键暂存待批（B1–B8）与可查询面（explain pending / approval / audit）。
 *
 * 断言锁住（改坏即红）：
 * B1 普通键照常热应用、暂存键未批准前仍是旧值（apply 收到的配置里是旧值）。
 * B2 暂存项落库（path/base/proposed/expires/actor），且**文件里该路径已回退为旧值**。
 * B3 `config explain <暂存键>` 在批准前返回**旧值** + pending 提示。
 * B4 `approve <id>` 后：文件出现新值、暂存项消失、explain 变新值、下一趟**不再暂存**（放行权生效）。
 * B5 `reject <id>`：文件不变（仍旧值）、条目消失。
 * B6 TTL：过期即丢弃（裁剪后不在库），文件仍是旧值。
 * B7 回退写失败 ⇒ 抛 `config_staging_revert_failed`（调用方 fail-closed），文件一个字节不动。
 * B8 kill-switch：`enabled:false` ⇒ 回到「先应用后提醒」（masked === next，无暂存项）。
 * B9 敏感路径**零凭证**：auth.apiKey 的 proposed 不落值；批准只给放行权，人重新落值后一次性放行。
 * B10 审计面：暂存/批准事件落 JSONL，且记录里不含配置值。
 *
 * 全部在 os.tmpdir() 私有目录，且把 dataDir 指进临时树（不触生产 data 根）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  emptyPendingStore,
  pendingStorePath,
  readConfigChangeAudit,
  readPendingStore,
} from '../../packages/config/src/index';
import {
  configApprovalCommand,
  configAuditCommand,
  configExplainCommand,
} from '../../src/cli/commands/config-command';
import { planConfigStaging, runConfigStagingPass } from '../../src/config/config-staging';

// 用真实当前时刻：CLI 侧（explain/approval）内部读 Date.now()，若这里用固定的过去时刻，
// 暂存项会被判成「早已过期」而裁掉（第一版测试就踩了这个坑）。
const NOW = Date.now();
const actor = {
  kind: 'external-manual' as const,
  confidence: 'unknown' as const,
  evidence: ['no-fleet-tool-event'],
};

const BASE_YAML = `permission:
  auto_approve: [read]
ui:
  language: zh
auth:
  enabled: true
`;

interface Fixture {
  dir: string;
  configPath: string;
  projectPath: string;
  env: Record<string, string>;
  restoreEnv: () => void;
  dispose: () => void;
}

function fixture(initial = BASE_YAML): Fixture {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-trust-staging-'));
  const configPath = path.join(dir, 'config.yaml');
  writeFileSync(configPath, initial, 'utf8');
  const previous = process.env.VESSEL_DATA_DIR;
  const dataDir = path.join(dir, 'data');
  process.env.VESSEL_DATA_DIR = dataDir;
  const restoreEnv = (): void => {
    if (previous === undefined) delete process.env.VESSEL_DATA_DIR;
    else process.env.VESSEL_DATA_DIR = previous;
  };
  return {
    dir,
    configPath,
    projectPath: path.join(dir, 'vessel.yaml'),
    env: { VESSEL_DATA_DIR: dataDir },
    restoreEnv,
    dispose: () => {
      restoreEnv();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // 临时目录交给系统回收
      }
    },
  };
}

const before = { permission: { autoApprove: ['read'] }, ui: { language: 'zh' } } as never;
const edited = {
  permission: { autoApprove: ['read', 'write'] },
  ui: { language: 'en' },
} as never;

function yamlOf(configPath: string): string {
  return readFileSync(configPath, 'utf8');
}

describe('planConfigStaging（纯判定）', () => {
  it('普通键 / 暂存键 / 已放行三段拆分；plugins.<name>.enabled 仍走普通', () => {
    const store = emptyPendingStore('/tmp/config.yaml', NOW);
    const plan = planConfigStaging({
      before: { permission: { autoApprove: ['read'] }, plugins: [{ name: 'p', enabled: true }] },
      after: {
        permission: { autoApprove: ['read', 'write'] },
        plugins: [{ name: 'p', enabled: false }],
      },
      store,
      now: NOW,
    });
    expect(plan.changes.map((change) => change.path)).toEqual([
      'permission.autoApprove',
      'plugins.p.enabled',
    ]);
    expect(plan.staged.map((change) => change.path)).toEqual(['permission.autoApprove']);
    expect(plan.ordinary.map((change) => change.path)).toEqual(['plugins.p.enabled']);
    expect(plan.allowed).toEqual([]);
  });
});

describe('runConfigStagingPass（B1/B2/B6/B7/B8）', () => {
  it('B1+B2 普通键应用、暂存键保持旧值且文件被回退、暂存项落库', async () => {
    const f = fixture(
      `permission:\n  auto_approve: [read, write]\nui:\n  language: en\nauth:\n  enabled: true\n`,
    );
    try {
      const pass = await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: NOW,
      });
      // B1：遮蔽后的配置 = 普通键新值 + 暂存键旧值
      expect(
        (pass.masked as { permission: { autoApprove: string[] } }).permission.autoApprove,
      ).toEqual(['read']);
      expect((pass.masked as { ui: { language: string } }).ui.language).toBe('en');
      expect(pass.staged.map((change) => change.path)).toEqual(['permission.autoApprove']);
      expect(pass.ordinary.map((change) => change.path)).toEqual(['ui.language']);

      // B2：文件里暂存路径已回退，普通键保持用户新值
      const body = yamlOf(f.configPath);
      expect(body).toContain('auto_approve');
      expect(body).not.toContain('write');
      expect(body).toContain('en');

      const store = await readPendingStore(pendingStorePath(f.configPath), {
        configPath: f.configPath,
        now: NOW,
      });
      expect(store.items).toHaveLength(1);
      const item = store.items[0];
      expect(item?.segments).toEqual(['permission', 'autoApprove']);
      expect(item?.proposed.digest).toBe(pass.items[0]?.proposed.digest as string);
      expect(item?.base.value).toEqual(['read']);
      expect(item?.actor.kind).toBe('external-manual');
      expect(item?.expires_at).toBe(NOW + 30 * 60_000);
      expect(pass.consumedRaw).toContain('auto_approve');
    } finally {
      f.dispose();
    }
  });

  it('B6 TTL 过期即丢弃（文件仍是旧值）', async () => {
    const f = fixture(`permission:\n  auto_approve: [read, write]\nui:\n  language: zh\n`);
    try {
      await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: NOW,
      });
      // 过期后：以「用户再次保存同样内容」跑一趟（store 里那条已过期）
      const later = NOW + 31 * 60_000;
      const pass = await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: later,
      });
      const store = await readPendingStore(pendingStorePath(f.configPath), {
        configPath: f.configPath,
        now: later,
      });
      // 旧的已过期被裁掉；这次重新暂存一条（同一内容不该「死而复生」应用，只能再走一次审批）
      expect(store.items).toHaveLength(1);
      expect(store.items[0]?.expires_at).toBe(later + 30 * 60_000);
      expect(pass.staged).toHaveLength(1);
      expect(yamlOf(f.configPath)).not.toContain('write');
    } finally {
      f.dispose();
    }
  });

  it('B7 回退写失败 ⇒ 抛 config_staging_revert_failed，文件不动（fail-closed）', async () => {
    const f = fixture();
    const original = yamlOf(f.configPath);
    try {
      // before 里的 base 值本身会让全文件校验失败（plugin config 非对象）⇒ 回退写被
      // validator 增量闸拒绝 ⇒ 暂存面必须 fail-closed。
      await expect(
        runConfigStagingPass({
          configPath: f.configPath,
          before: { plugins: [{ name: 'x', config: 'not-an-object' }] } as never,
          next: { plugins: [{ name: 'x', config: { a: 1 } }] } as never,
          actor,
          now: NOW,
        }),
      ).rejects.toThrow('config_staging_revert_failed');
      expect(yamlOf(f.configPath)).toBe(original);
    } finally {
      f.dispose();
    }
  });

  it('B8 kill-switch：关闭暂存 ⇒ 照旧整体应用、不产生暂存项', async () => {
    const f = fixture(`permission:\n  auto_approve: [read, write]\nui:\n  language: zh\n`);
    try {
      const pass = await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: NOW,
        enabled: false,
      });
      expect(pass.masked).toEqual(edited);
      expect(pass.items).toHaveLength(0);
      expect(pass.staged).toHaveLength(0);
      // 文件保持用户原样（未被回退）
      expect(yamlOf(f.configPath)).toContain('write');
    } finally {
      f.dispose();
    }
  });

  it('B9 敏感路径零凭证：plugins.<name>.config.apiKey 不落值，批准只给放行权（两步）', async () => {
    const f = fixture(
      `permission:\n  auto_approve: [read]\nui:\n  language: zh\nplugins:\n  - name: web-search\n    config:\n      apiKey: sk-old-000\n`,
    );
    // 用 plugins.<name>.config.apiKey：插件 config 是自由形状（不会被 validator 当未知键），
    // 而叶名 apiKey 命中 isSensitiveKey ⇒ 走「只落摘要」的零凭证分支。
    const secretBefore = {
      plugins: [{ name: 'web-search', config: { apiKey: 'sk-old-000' } }],
    } as never;
    const secretNext = {
      plugins: [{ name: 'web-search', config: { apiKey: 'sk-new-111' } }],
    } as never;
    try {
      const pass = await runConfigStagingPass({
        configPath: f.configPath,
        before: secretBefore,
        next: secretNext,
        actor,
        now: NOW,
      });
      const storePath = pendingStorePath(f.configPath);
      const raw = readFileSync(storePath, 'utf8');
      expect(raw).not.toContain('sk-new-111');
      expect(raw).not.toContain('sk-old-000');
      const item = pass.items[0];
      expect(item?.proposed.value).toBeUndefined();
      expect(item?.proposed.digest.length).toBeGreaterThan(0);

      // 批准：只授放行权（不写文件、值未留存）
      const approved = await configApprovalCommand({
        action: 'approve',
        id: item?.id ?? '',
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
      });
      expect(approved.exitCode).toBe(0);
      expect(approved.stdout).toContain('re-save');
      expect(yamlOf(f.configPath)).not.toContain('sk-new-111');

      // 人重新落值（模拟真实两步）：把值写回文件，再跑一趟 ⇒ 放行权命中、不再暂存
      writeFileSync(
        f.configPath,
        `permission:\n  auto_approve: [read]\nui:\n  language: zh\nplugins:\n  - name: web-search\n    config:\n      apiKey: sk-new-111\n`,
        'utf8',
      );
      await runConfigStagingPass({
        configPath: f.configPath,
        before: secretBefore,
        next: secretNext,
        actor,
        now: NOW + 1000,
      });
      const store = await readPendingStore(storePath, {
        configPath: f.configPath,
        now: NOW + 1000,
      });
      expect(store.items).toHaveLength(0);
      expect(store.allows).toHaveLength(0); // 一次性放行权已被消费
    } finally {
      f.dispose();
    }
  });
});

describe('B3/B4/B5 可查询面：explain / approval / audit', () => {
  it('explain 批准前返旧值（含 pending 提示）→ approve 后变新值 → 再跑不暂存', async () => {
    const f = fixture(`permission:\n  auto_approve: [read, write]\nui:\n  language: zh\n`);
    try {
      const pass = await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: NOW,
      });
      const itemId = pass.items[0]?.id ?? '';

      // B3：explain 是文件口径 ⇒ 文件已被回退 ⇒ 旧值；并带 pending 提示
      const explained = await configExplainCommand('permission.auto_approve', {
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
      });
      expect(explained.exitCode).toBe(0);
      expect(explained.stdout).toContain('effective: ["read"]');
      expect(explained.stdout).toContain('pending approval');
      expect(explained.stdout).toContain(itemId);

      // list
      const listed = await configApprovalCommand({
        action: 'list',
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
      });
      expect(listed.stdout).toContain('permission.autoApprove');
      expect(listed.stdout).toContain('external-manual');

      // B4：approve ⇒ 文件写入新值 + 暂存项消失
      const approved = await configApprovalCommand({
        action: 'approve',
        id: itemId,
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
      });
      expect(approved.exitCode).toBe(0);
      expect(yamlOf(f.configPath)).toContain('write');
      const afterApprove = await readPendingStore(pendingStorePath(f.configPath), {
        configPath: f.configPath,
        now: NOW + 1,
      });
      expect(afterApprove.items).toHaveLength(0);
      expect(afterApprove.allows).toHaveLength(1);

      const explainedAfter = await configExplainCommand('permission.auto_approve', {
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
      });
      expect(explainedAfter.stdout).toContain('write');
      expect(explainedAfter.stdout).not.toContain('pending approval');

      // 下一趟：放行权命中 ⇒ 不再暂存（churn 终止）
      const nextPass = await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: NOW + 2,
      });
      expect(nextPass.staged).toHaveLength(0);
      expect(nextPass.allowed.map((change) => change.path)).toContain('permission.autoApprove');
    } finally {
      f.dispose();
    }
  });

  it('B5 reject：文件不变（仍旧值）、条目消失', async () => {
    const f = fixture(`permission:\n  auto_approve: [read, write]\nui:\n  language: zh\n`);
    try {
      const pass = await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: NOW,
      });
      const itemId = pass.items[0]?.id ?? '';
      const reverted = yamlOf(f.configPath);
      const rejected = await configApprovalCommand({
        action: 'reject',
        id: itemId,
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
      });
      expect(rejected.exitCode).toBe(0);
      expect(yamlOf(f.configPath)).toBe(reverted);
      const store = await readPendingStore(pendingStorePath(f.configPath), {
        configPath: f.configPath,
        now: NOW + 1,
      });
      expect(store.items).toHaveLength(0);
    } finally {
      f.dispose();
    }
  });

  it('B10 审计面：staged/approved 事件可读回且零配置值', async () => {
    const f = fixture(`permission:\n  auto_approve: [read, write]\nui:\n  language: zh\n`);
    try {
      const pass = await runConfigStagingPass({
        configPath: f.configPath,
        before,
        next: edited,
        actor,
        now: NOW,
      });
      const itemId = pass.items[0]?.id ?? '';
      await configApprovalCommand({
        action: 'approve',
        id: itemId,
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
      });
      const audit = await configAuditCommand({
        env: f.env,
        userConfigPath: f.configPath,
        configPath: f.projectPath,
        limit: 50,
      });
      expect(audit.exitCode).toBe(0);
      expect(audit.stdout).toContain('approved');
      const file = path.join(f.dir, 'data', 'audit', 'config-changes.jsonl');
      const records = await readConfigChangeAudit(file, { limit: 50 });
      expect(records.length).toBeGreaterThanOrEqual(1);
      const raw = JSON.stringify(records);
      expect(raw).not.toContain('"value"');
      expect(raw).toContain('permission.autoApprove');
    } finally {
      f.dispose();
    }
  });
});
