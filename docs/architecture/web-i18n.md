---
title: Web i18n（locale 解析与翻译机制）
kind: current
triggers: [i18n, locale, 语言, 本地化, 翻译, t, hasMessage, useLocale, setLocale, zh-CN, en, catalog, 文案, language]
paths: [apps/web/src/i18n/**]
---

# Web i18n（`apps/web/src/i18n`）

> 轻量 i18n：无依赖、无 RPC，两份 catalog（`messages/zh-CN.ts` / `messages/en.ts`）。本叶是 **locale 与翻译机制**的事实家；「新增文案双 catalog 同进 + 评审对账」的约定在 [agents/web.md](../agents/web.md)；插件文案（`pluginT`）归插件域（见 [plugins.md](plugins.md) / [WEB-UI.md](../WEB-UI.md)）。

## locale 解析与切换（`i18n/index.ts`）

- `Locale = 'zh-CN' | 'en'`；存储键 `LOCALE_STORAGE_KEY = 'vessel.ui.language'`（localStorage）；缺省 `DEFAULT_LOCALE = 'zh-CN'`。
- `parseLocale`：只接受受支持标签——`en` / `en-*` / `en_*` → en，`zh` / `zh-*` / `zh_*` → zh-CN，其余 null。
- `resolveLocale`（纯函数）：stored 优先，其次 `navigator.language`，非法 / 缺失回退 zh-CN。`getLocale` 首次调用才 detect（懒初始化）。
- `hydrateLocaleFromConfig`（q-settings-lang-persist）：config 快照到达后补充 hydrate——本地存储已有有效偏好则不覆盖；否则应用服务端 `ui.language`（`setLocale(parsed, { persist: false })`，**不写存储**，服务端值不固化成本地偏好）。**生效优先级（q-webui-locale-default 显式声明）：持久化选择（localStorage）> config.ui.language 显式值 > config 默认 zh-CN（注册表 `ui.language` 条目 `fallback: 'zh-CN'`，经 `readDisplayValue` 未配置回落喂给 hydrate）> navigator.language（仅快照到达前 / 离线兜底，降权非删除）> `DEFAULT_LOCALE` 末位**。config.get 下发原始用户配置不填默认（服务端无 ui.language 物化），「config 默认」的真相源是前端注册表条目（`state/settings-registry.ts`，default 与 fallback 同值单源，同喂设置弹窗显示链与 hydrate 链）。调用点在 `main.tsx`（照 depth-color 同款 configStore 订阅：首帧 + 每次快照变化）。残留：首帧在快照到达前仍按 navigator 渲染（英文浏览器可能闪一下 en 再切 zh-CN），与 depth-color 同款时序，接受。历史：此前服务端 `ui.language` 从不被读回；q-settings-lang-persist 补了 hydrate 但注册表缺 fallback，未配置时 `readDisplayValue` 返回 '' → hydrate no-op，空存储的英文浏览器仍默认英文（q-webui-locale-default 补 fallback 修复）。
- `setLocale`：只接受两个受支持值；持久化 best-effort（隐私模式 / 配额满仍在本会话生效；`{ persist: false }` 跳过写存储，供 config hydrate 用）；同步 `<html lang>`（用结构化最小形状访问 document，不依赖 DOM lib——根 tsconfig 的 typecheck 也编译本文件）；值变化才通知订阅者。
- `subscribeLocale` + `useLocale`（`useSyncExternalStore`）：locale 变化触发所在组件重渲染。
- `ui.language` 同时是服务端配置键（agent 侧也消费）：设置写成功后同步 `setLocale`（写路径见 [WEB-UI.md](../WEB-UI.md)「写路径」）。

## 翻译（`t` / `hasMessage`）

- `t(key, params)`：当前 locale catalog → zh-CN 回退 → key 本身；`{name}` 插值（undefined 参数保留原占位）；**永不抛错**。未收录 key 回退中文不等于「已本地化」（约定见 agents/web.md）。
- `hasMessage(key)`：键在当前 locale 或回退目录中存在与否——可选描述行的渲染判定（如设置项 desc 缺失不渲染描述行）。