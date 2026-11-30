/**
 * fleet feature（q-fleet-registry P2，F1 修）：机器级舰队聚合热读面
 * （canonical platform.fleet.list|status，read）。
 *
 * 收集器单源（ADR-107 决策 1/2）：网络面（cli.ts gatewayOptions 展开）与
 * 本地面（local-rpc-surface.ts collectedDispatcher 展开，vessel op=rpc 主路径）
 * 共消费同一份 deps——首版手写 cli 单面注入致本地面 not_supported（R-1/R-6
 * 同款「忘接一路」），feature 化后结构上不可能漏接。
 *
 * 复用第一：inventory 直注 P1 fleetInventory 聚合函数（索引定位 +
 * collectGatewayState 权威核态，不重写）；隔离 seam VESSEL_FLEETS_INDEX
 * 经进程 env 生效。serve 侧未注入时方法仍进 manifest，handler fail-closed
 * 返回 not_supported（kanban/teams 先例）。
 */

import { fleetInventory } from '../../cli/commands/fleet/fleet-inventory';
import type { AssemblyFeature } from '../feature';

export const fleetFeature: AssemblyFeature = {
  id: 'fleet',
  phase: 'dispatcher',
  register() {
    return {
      dispatcher: {
        fleet: {
          inventory: () => fleetInventory(),
        },
      },
    };
  },
};
