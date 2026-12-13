/**
 * 平台不变量守卫：**in-process 插件的导出 `name` 必须等于它清单声明的 `id`**（R2/A3）。
 *
 * 为什么这条是平台不变量（锚 `src/plugin/plugin-loader.ts:150-158` 的 `PluginDescriptor.name`
 * 注释）：装配层是**按 `plugin.name` 取安装配置**的
 * （`src/runtime/tenant-runtime-factory.ts:1213`、`src/config/hot-apply-assembly.ts:213`、
 * `src/plugin/plugin-install.ts:56`），而配置键与描述符名用的是**清单 id**
 * （`PluginDescriptor.name = capabilityManifest.id ?? 包短名`）。两者一旦不等，
 * 配置就是静默零命中 —— RAG 的窗口 #1／#2 两次阴性正是这条被破坏（导出名
 * `'@vessel-agent/rag'` vs 清单 id `'rag'`）。
 *
 * 判别力（每条断言都能被单独杀掉）：
 * - `rag` 改回 `'@vessel-agent/rag'` ⇒ ROW 断言红（`exportName !== manifestId`）；
 * - 把**别的**插件导出名改坏 ⇒ 同样红，且失败信息里给的是那个插件的目录＋两个值，
 *   证明断言不是硬编码 rag（A4②）；
 * - 枚举数 > 0 且含 `rag` ⇒ 防「空集合恒绿」；
 * - 导出名两两不同 ⇒ 防「一个清单 id 对应多个导出名／同 id 双注册」（main 追加条）。
 *
 * 枚举面（architect 复核指定，**不是 grep 文件**）：走 `PluginLoader.list()` 的 descriptors，
 * 只取 `mode === 'in-process' && capabilityManifest !== undefined`。理由：
 * - 平台认的 id 只有 `package.json.vessel.id`（`plugin-loader.ts:456-530`，无清单时回退包短名），
 *   grep 源文件会把「无 `vessel.id`」的包误判成违例（PM 早先的扫描假象就是这么来的）；
 * - **factory 插件**（`FACTORY_PLUGINS`：mcp-client／evals／feishu／engine-client）没有 `vessel.id`，
 *   descriptor.name＝包短名，不在「name === 清单 id」不变量内 ⇒ 不枚举；将来若给它们加清单 id，
 *   本守卫无需改代码即自动纳入（枚举条件就是「有清单」）；
 * - **child／体验插件**（usage／compose／marketplace／feishu 等）没有 `Plugin.name`，同样跳过。
 *
 * 版本面：本卡**只对 `rag`** 断言「导出 version === 清单 version」（A1，在
 * `rag-plugin-name-config-key.test.ts`）。其余 in-process 插件的导出 version 与清单
 * version 长期不一致（skills `0.1.0`、thinking-intensity `0.1.0`、web-tools `0.3.0`、
 * file-refs `2.1.23`，清单均为 `3.1.0`），属**既存平台面**、不在本卡放行范围
 * （`plugins/context/rag/**` 之外一行不许动）——已作为停手点报 PM，等裁定后再补断言，
 * 这里**不写成「版本也对齐」的假绿**。
 */
import { describe, expect, it } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { type PluginDescriptor, PluginLoader } from '../../src/plugin/plugin-loader';

interface Row {
  dir: string;
  manifestId: string;
  manifestVersion: string;
  exportName: string | undefined;
  exportVersion: string | undefined;
}

/** 枚举面＝清单声明了 `vessel.id` 的 in-process 插件（loader 是单源，不另抄名单）。 */
function manifestIdDescriptors(): PluginDescriptor[] {
  return new PluginLoader()
    .list()
    .filter((d) => d.mode === 'in-process' && d.capabilityManifest !== undefined);
}

async function readRow(descriptor: PluginDescriptor): Promise<Row> {
  const mod = (await import(pathToFileURL(descriptor.entry).href)) as {
    default?: { name?: unknown; version?: unknown };
  };
  const plugin = mod.default;
  return {
    dir: descriptor.dir,
    manifestId: descriptor.capabilityManifest?.id as string,
    manifestVersion: descriptor.capabilityManifest?.version as string,
    exportName: typeof plugin?.name === 'string' ? plugin.name : undefined,
    exportVersion: typeof plugin?.version === 'string' ? plugin.version : undefined,
  };
}

describe('平台守卫：in-process 插件导出 name === 清单 id', () => {
  it('逐条断言 + 枚举数>0 + 含 rag + 导出名两两不同（禁同 id 双注册）', async () => {
    const descriptors = manifestIdDescriptors();
    const rows: Row[] = [];
    for (const descriptor of descriptors) rows.push(await readRow(descriptor));

    // ① 防空集合假绿：枚举面必须有内容，且必须真的覆盖到本卡的靶点 `rag`。
    expect(rows.length).toBeGreaterThan(0);
    const ids = rows.map((row) => row.manifestId);
    expect(ids).toContain('rag');

    // ② 主断言：导出 name === 清单 id。失败信息带目录＋两个值（便于定位，A3 要求）。
    for (const row of rows) {
      expect({ dir: row.dir, manifestId: row.manifestId, exportName: row.exportName }).toEqual({
        dir: row.dir,
        manifestId: row.manifestId,
        exportName: row.manifestId,
      });
    }

    // ③ 一个清单 id ↔ 一个导出名：导出名两两不同（同 id 双注册／一 id 两名都在这里炸）。
    const names = rows.map((row) => row.exportName);
    expect(names.length).toBe(new Set(names).size);
    expect(new Set(ids).size).toBe(ids.length);
  }, 120_000);
});
