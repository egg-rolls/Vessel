/**
 * config-trust C1：多路径一次原子写（`writeConfigPathBatch`）。
 *
 * 断言锁住（改坏即红）：
 * 1. 一次写改多条路径；盘上**既有拼写**（snake_case）保留，不产生同键双拼写。
 * 2. 其它键、YAML 注释保留（S1 writer 单缝）。
 * 3. plugins entry 级删除 / 按原下标插回。
 * 4. validator 增量闸：引入新错 ⇒ 抛错且**文件一个字节都不动**（fail-closed）。
 * 5. 写前密文快照落在 `config-backups/`（可 `config restore` 取回）。
 * 6. 空指令集 ⇒ 不写盘。
 *
 * 全部在 os.tmpdir() 私有目录，绝不触生产 `~/.vessel/config.yaml`。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeConfigPathBatch } from '../../packages/config/src/index';

const FIXTURE = `# 顶部注释：保留
permission:
  auto_approve: [bash]   # 规则注释：保留
ui:
  language: zh   # 行内
plugins:
  - name: basic-tools
    config:
      timeout_ms: 1000
  - name: web-search
    config:
      enabled: true
auth:
  enabled: true
`;

function withTempConfig(
  run: (dir: string, configPath: string) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-trust-write-'));
    const configPath = path.join(dir, 'config.yaml');
    writeFileSync(configPath, FIXTURE, 'utf8');
    // 写前密文快照的包裹根按 dataDir 谱系选取：把 dataDir 指到本次临时树内，
    // 既让谱系一致（否则 config_backup_root_lineage_mismatch 拒写），也绝不触生产 dataDir。
    const previousDataDir = process.env.VESSEL_DATA_DIR;
    process.env.VESSEL_DATA_DIR = path.join(dir, 'data');
    try {
      await run(dir, configPath);
    } finally {
      if (previousDataDir === undefined) delete process.env.VESSEL_DATA_DIR;
      else process.env.VESSEL_DATA_DIR = previousDataDir;
      // Windows：备份侧的 git-history 子进程可能还持有句柄，清理失败不影响断言结论。
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // 临时目录交给系统回收
      }
    }
  };
}

describe('writeConfigPathBatch', () => {
  it(
    '多条路径一次写：保留拼写与注释，其它键不动',
    withTempConfig(async (dir, configPath) => {
      const result = await writeConfigPathBatch(
        configPath,
        [
          { segments: ['permission', 'autoApprove'], action: 'set', value: ['bash', 'write'] },
          { segments: ['ui', 'language'], action: 'set', value: 'en' },
        ],
        {
          attribution: { kind: 'staging', confidence: 'authoritative' },
          note: 'config-trust test',
        },
      );
      const body = readFileSync(configPath, 'utf8');
      // 标题注释（未变更节点）保留。
      expect(body).toContain('# 顶部注释：保留');
      // 标量改保留行尾注释（S1 writer 既有能力）。
      expect(body).toContain('# 行内');
      // 数组/对象被整体替换时行尾注释会随旧节点丢失 —— S1 writer 既有限制
      // （用既有 setConfigValueByPath 实测同现象），不是本特性的回归，见报告 §9。
      expect(body).toContain('auto_approve');
      expect(body).not.toContain('autoApprove');
      expect(body).toContain('write');
      expect(body).toMatch(/language:\s*en/);
      expect(body).toContain('timeout_ms: 1000');
      // 写前密文快照落在 config-backups/
      expect(existsSync(path.join(dir, 'config-backups'))).toBe(true);
      expect(readdirSync(path.join(dir, 'config-backups')).length).toBeGreaterThan(0);
      expect(result.backup?.sha8 ?? result.backup?.path).toBeTruthy();
    }),
  );

  it(
    'plugins entry 级删除与按原下标插回',
    withTempConfig(async (_dir, configPath) => {
      await writeConfigPathBatch(configPath, [
        { segments: ['plugins', 'basic-tools'], action: 'remove' },
      ]);
      let body = readFileSync(configPath, 'utf8');
      expect(body).not.toContain('basic-tools');
      expect(body).toContain('web-search');

      await writeConfigPathBatch(configPath, [
        {
          segments: ['plugins', 'basic-tools'],
          action: 'set',
          value: { name: 'basic-tools', config: { timeout_ms: 1000 } },
          insertAt: 0,
        },
      ]);
      body = readFileSync(configPath, 'utf8');
      expect(body.indexOf('basic-tools')).toBeLessThan(body.indexOf('web-search'));
      expect(body).toContain('timeout_ms: 1000');
    }),
  );

  it(
    'validator 增量闸：引入新错 ⇒ 拒写且文件不动',
    withTempConfig(async (_dir, configPath) => {
      const before = readFileSync(configPath, 'utf8');
      await expect(
        writeConfigPathBatch(configPath, [
          { segments: ['plugins', 'basic-tools', 'config'], action: 'set', value: 'not-an-object' },
        ]),
      ).rejects.toThrow('config_path_write_validation_failed');
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    }),
  );

  it(
    '空指令集 ⇒ 不写盘',
    withTempConfig(async (_dir, configPath) => {
      const before = readFileSync(configPath, 'utf8');
      await writeConfigPathBatch(configPath, []);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    }),
  );
});
