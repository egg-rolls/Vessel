/**
 * 一趟热加载的配置「交棒」（config-trust C2）。
 *
 * 问题（R-33 真洞）：热加载的两个阶段各自读一次盘 ——
 * `validate()` 读一次（校验的 X），`apply()` 里的每个 scope applier 又各自经
 * `reloadVesselConfig()` 读一次（生效的 Y）。两道读不同源会带来两件事：
 * 1. 校验通过的 X 与真正生效的 Y 可以不是同一版（TOCTOU）；
 * 2. core-disable 保护闸比对的是 X，而生效的是 Y —— **闸判错对象**。
 *
 * 修法：validate 把本趟校验通过的配置交棒给 apply；本趟内所有 applier（config /
 * permission / tools / log / mcp）都从交棒处取，各自**不再读盘**；apply 结束收棒。
 * 于是「一次读盘的配置 == 保护闸比对的配置 == 各 applier 生效的配置」成为可断言的不变量。
 *
 * 语义：
 * - `hand()` 只在 validate 成功后由装配层调用；
 * - `take()` 无交棒 ⇒ undefined（调用方回落到读盘，保持旧行为，例如 RPC `gateway.reload`）；
 * - `release()` 幂等，apply 的 finally 必须调用（异常也要收棒，避免下一趟捡到旧配置）。
 *
 * @module
 */

import type { VesselConfig } from '@vessel-agent/config';

export interface ConfigApplyPass {
  /** 交棒：本趟校验通过的配置（validate 成功后由装配层调用）。 */
  hand(config: VesselConfig): void;
  /** 取本趟配置；无交棒返回 undefined（＝调用方应自行读盘）。 */
  take(): VesselConfig | undefined;
  /** 收棒（幂等）。apply 的 finally 必须调用。 */
  release(): void;
  /** 当前是否仍在交棒窗口内（诊断/断言用）。 */
  active(): boolean;
}

/** 创建一个交棒槽（每次 runAgent 一个实例，避免多实例串味）。 */
export function createConfigApplyPass(): ConfigApplyPass {
  let handed: VesselConfig | undefined;
  return {
    hand(config) {
      handed = config;
    },
    take() {
      return handed;
    },
    release() {
      handed = undefined;
    },
    active() {
      return handed !== undefined;
    },
  };
}
