/**
 * 隔离 seam env 透传集（q-config-isolation-chain ①；共享常量单源，宪法 15.5）。
 *
 * 根因（canary drill config 污染事故）：插件/engine 边界 env allowlist
 * （serve buildPluginEnv / pool-supervisor buildEngineEnv）把白名单外的 VESSEL_*
 * 一律剥离，承载用户/舰队显式隔离意图的**路径形**变量被连带剥离 ⇒ bash workload
 * 内 `vessel config init` 因 VESSEL_USER_CONFIG 缺席回落生产 ~/.vessel。
 *
 * 语义：透传集成员是路径形、非秘密的隔离 seam 变量——宿主 env 有值则透传，
 * 无值不造值。token/secret 类（VESSEL_NODE_TOKEN 等）与 VESSEL_DATA_DIR
 * （Q9：dirs 权威在 host 装配，经 auth 帧 / PLUGIN_CONFIG 下发）**不在**本集，
 * 仍被 allowlist 剥离；调试变量非隔离意图，亦不入集（lead 裁①-a）。
 *
 * 消费方（同 import 本单源，勿造副本）：
 * - B 段：serve buildPluginEnv / root pool-supervisor buildEngineEnv（透传）；
 * - C 段：basic-tools spawnBash WSLENV 登记扩面 / bash-async WMI 脚本 export 行。
 *
 * 落点 core：basic-tools 依赖 core 不依赖 serve（architect coherence 会签①-c：
 * 较低层单源、多消费方派生；allowlist 基础白名单另由 serve 导出单源）。
 */

/** 隔离 seam env 键枚举（显式成员；不做 VESSEL_* 通配透传）。 */
export const ISOLATION_SEAM_ENV_KEYS = ['VESSEL_USER_CONFIG', 'VESSEL_FLEETS_INDEX'] as const;

/**
 * 摘出 env 中有值的隔离 seam 条目（有值透传、无值不造值；其余键不动）。
 * 返回新对象，不修改入参。
 */
export function isolationSeamEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ISOLATION_SEAM_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}
