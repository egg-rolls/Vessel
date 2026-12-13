/**
 * RAG 正面单测（R3/A1/A2/A5）：**按下发插件自己的 `name` 取配置**必须命中。
 *
 * 根因路径（卡面 §事实）：用户配置块写在清单 id 下（`name: rag`），装配层却按
 * **`plugin.name`** 取（`src/runtime/tenant-runtime-factory.ts:1213`、
 * `src/config/hot-apply-assembly.ts:213`、`src/plugin/plugin-install.ts:56`）。
 * 修复前 `plugin.name === '@vessel-agent/rag'` ⇒ `map[plugin.name] === undefined`
 * ⇒ `withPluginConfig` 原样返回 ⇒ 插件 `install()` 零配置 ⇒ `enabled` 缺省 false
 * ⇒ 门 1 静默 return ⇒ 零工具、无 `[rag]` 告警（窗口 #1／#2 两次阴性）。
 *
 * 判别力（每条都能被单独杀掉，不是叙事）：
 * - A2 的查找表达式**就是装配层那一行 `map[plugin.name]`**：把 `RAG_PLUGIN_NAME` 改回
 *   `'@vessel-agent/rag'`（A4①）⇒ `resolved === undefined` ⇒ 红。**用户侧配置键取清单 id**
 *   （与插件导出名无关），所以「两侧同名」这种假绿构不出来。
 * - A1 直读 `package.json.vessel` ⇒ 常量漂移立刻红。
 * - A5 给**注册表快照**读数：描述符规范名 vs 插件自报 name。修复前同一插件有两个名字
 *   （`rag` / `@vessel-agent/rag`）⇒ 任何按 `plugin.name` 索引的注册表都会出现第二条；
 *   修复后只剩一条且 id 一致 —— **不是删注册，是名字对齐后合并**（用户配置里那条
 *   `- name: @vessel-agent/rag` 变成悬空 no-op，无害）。运行期 `plugins.list` 原文在窗口 #3 补。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createRagPlugin,
  RAG_PLUGIN_NAME,
  RAG_PLUGIN_VERSION,
} from '../../plugins/context/rag/src/index';
import { buildPluginConfigMap } from '../../src/plugin/plugin-config';
import { PluginLoader } from '../../src/plugin/plugin-loader';

const REPO = join(import.meta.dir, '..', '..');
const RAG_PKG = join(REPO, 'plugins', 'context', 'rag', 'package.json');

function manifest(): { id: string; version: string } {
  const pkg = JSON.parse(readFileSync(RAG_PKG, 'utf8')) as {
    vessel?: { id?: string; version?: string };
  };
  return { id: pkg.vessel?.id as string, version: pkg.vessel?.version as string };
}

describe('A1 常量对齐清单', () => {
  it('RAG_PLUGIN_NAME === vessel.id；RAG_PLUGIN_VERSION === vessel.version', () => {
    const vessel = manifest();
    expect(vessel.id).toBe('rag');
    expect({ name: RAG_PLUGIN_NAME }).toEqual({ name: vessel.id });
    expect({ version: RAG_PLUGIN_VERSION }).toEqual({ version: vessel.version });
    // 插件实例自报的 name 也必须是清单 id（装配层真正拿到的那个值）。
    expect(createRagPlugin().name).toBe(vessel.id);
  });
});

describe('A2 按 plugin.name 取配置必须命中（旧 bug 路径的正面复现）', () => {
  it('map[plugin.name] 拿到含 enabled／embedding 的对象', async () => {
    const vessel = manifest();
    // 用户侧配置键＝清单 id（用户实际写的东西，与插件导出名无关）。
    const userEntry = {
      name: vessel.id,
      config: {
        enabled: true,
        embedding: { model: 'stub-embed', dim: 8 },
        collections: [],
        store_dir: 'rag-store',
      },
    };
    const map = buildPluginConfigMap([userEntry as never]);

    // 装进来的插件实例（host 真正 load 的那一份），不是重新构造的替身。
    const descriptor = new PluginLoader()
      .list()
      .find((candidate) => candidate.mode === 'in-process' && candidate.name === 'rag');
    expect(descriptor).toBeDefined();
    const mod = (await import(pathToFileURL(descriptor?.entry as string).href)) as {
      default?: { name?: unknown };
    };
    const plugin = mod.default as { name: string };

    // ↓↓↓ 装配层同款取值：键是插件自报的 name，不是字面量 'rag'。
    const resolved = map[plugin.name] as Record<string, unknown> | undefined;
    expect(resolved).toBeDefined();
    expect(resolved?.enabled).toBe(true);
    expect(resolved?.embedding).toBeDefined();
    // 反向对照：配置确实挂在清单 id 下（证明查找键才是被修的那一侧）。
    expect(map[vessel.id]).toBeDefined();
  }, 60_000);
});

describe('A5 注册表快照：改前 2 个名字 → 改后 1 条且 id 一致', () => {
  it('描述符规范名与插件自报 name 必须收敛成同一字符串', async () => {
    const loader = new PluginLoader();
    const ragDescriptors = loader
      .list()
      .filter(
        (candidate) =>
          candidate.capabilityManifest?.id === 'rag' ||
          candidate.name === 'rag' ||
          (candidate.aliases ?? []).includes('rag'),
      );
    const snapshot: Array<{ descriptor: string; pluginName: unknown }> = [];
    for (const descriptor of ragDescriptors) {
      const mod = (await import(pathToFileURL(descriptor.entry).href)) as {
        default?: { name?: unknown };
      };
      snapshot.push({ descriptor: descriptor.name, pluginName: mod.default?.name });
    }
    // 只允许一条注册面，且两个名字相同（`plugin.name` 是注册表索引键）。
    expect(snapshot).toEqual([{ descriptor: 'rag', pluginName: 'rag' }]);
    console.log('A5_REGISTRY_SNAPSHOT', JSON.stringify(snapshot));
  }, 60_000);
});
