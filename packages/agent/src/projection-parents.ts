/**
 * 父会话判据的成员侧适配（ADR-104 §8.3.1 规则 1/2/3，2026-12-09 用户裁）。
 *
 * 会话投影模式的父子规则需要一个**判断「这个 id 是不是真实父会话」的词典**：
 * core 不认识成员 registry（依赖方向），所以由这里把 `MemberRegistry` + 进程内投射
 * 声明表包装成 `ProjectionSessionProbe`，再交给 core 的
 * `collectProjectionParentSessions` / `resolveSessionProjection` 裁决。
 *
 * 为什么必须分开「是不是会话」与「模式读不读得到」（用户裁原话要点）：
 *
 * - `spawnedBy:'human'` / `system` 这类 **owner principal 不是会话**：旧实现只看
 *   「模式读不到」一个维度，于是把根会话当成「父 mode 未知」而拒掉显式 `passthrough`；
 * - 真正的「父会话存在但 mode 未知」（跨进程 / 未声明的旧会话）才走规则3 保守 `placeholder`。
 *
 * 单独成模块而不是塞进 service.ts：判据要用**真实 MemberRegistry** 做回归
 * （`scripts/tests/adr104-projection-rules.test.ts`），而 `AgentService` 的构造面
 * 太宽，不该为了一个纯判据把测试拖进整套装配。
 *
 * @module @vessel-agent/agent
 */

import {
  knownProjectionDeclaration,
  knownProjectionMode,
  type ProjectionSessionProbe,
} from '@vessel-agent/core';
import type { MemberRegistry } from './registry.js';
import { isReservedPrincipal } from './team-address.js';

/**
 * 构造「真实会话」探测器。
 *
 * 判据（任一成立即**是会话**）：
 *
 * 1. `registry.getBySession(id)` 命中 —— 本机某成员的 live body session；
 * 2. `registry.isRetiredSession(id)` 命中 —— 已退役的 body session（rotate 换下的旧会话）；
 * 3. `knownProjectionDeclaration(id) !== undefined` —— 本进程登记过投射声明的会话
 *    （覆盖「会话不在 registry 里但声明表认识」的窗口）。
 *
 * 保留 principal（`human` / `system` 及其寻址形态）一律**不是**会话：它们在寻址 /
 * 消息来源判定里有固定含义，`spawnedBy:'human'` 表达的是「人类发起的根」，不是
 * 「父会话叫 human」。
 */
export function memberProjectionSessionProbe(registry: MemberRegistry): ProjectionSessionProbe {
  return {
    isSession: (sessionId: string): boolean => {
      if (isReservedPrincipal(sessionId)) return false;
      if (registry.getBySession(sessionId) !== undefined) return true;
      if (registry.isRetiredSession(sessionId)) return true;
      return knownProjectionDeclaration(sessionId) !== undefined;
    },
    modeOf: (sessionId: string) => knownProjectionMode(sessionId),
  };
}
