/**
 * capability-approval M2：B 档写路径装配端口（设计 §2.1/§8；两表面共消费同一工厂）。
 *
 * - **write**：备份成功才写（fail-closed）——复用 S1 writer 单缝
 *   （setConfigValueByPath → writeUserConfigRoot → backupConfigFile，密文落盘失败
 *   抛 config_backup_failed 拒写）；订阅脚本声明值经 parseScriptSpecs 单源 fail-loud
 *   校验（整块非法/单条非法 ⇒ 拒写，不静默丢条）。
 * - **initiator**：§2.1 发起者限 main/域 lead。运行时角色只有 member/temporary
 *   （无显式 lead 角色）⇒ 结构派生：depth 0 = main；有子成员（parent_id 反查）= 域 lead；
 *   其余 = member（forge 一律经其 lead）。解析失败 ⇒ unknown（fail-closed 拒）。
 * - **audit**：capability-audit JSONL（0600）＋台账摘要行（同源派生）。
 *
 * 注入点：local-rpc-surface（本地面）＋ gateway-wiring（网络面）——与
 * createGatewayConfigSet 同一装配缝口径。未注入 ⇒ serve 方法表越键表写 not_supported。
 *
 * @module vessel/capability-approval-port
 */

import { parseScriptSpecs } from '@vessel-agent/doc-subscription';
import {
  getUserConfigPath,
  removeConfigValueByPath,
  SUBSCRIPTION_SCRIPTS_KEY,
  setConfigValueByPath,
} from '../../packages/config/src/index';
import type {
  AgentControlLike,
  ConfigBTierPort,
  ConfigBTierWriteRequest,
} from '../../packages/serve/src/index';
import { createCapabilityAudit } from '../../packages/serve/src/index';

export interface CapabilityApprovalPortOptions {
  /** 用户配置路径；缺省 `~/.vessel/config.yaml`（隔离舰队随各自 configPath）。 */
  configPath?: string;
  /** 项目配置路径（scope=project）；缺省 ⇒ project 写 not_supported。 */
  projectConfigPath?: string;
  /** 发起者解析（AgentService 适配器）；缺省 ⇒ unknown（fail-closed）。 */
  agent?: AgentControlLike;
  /** 审计 JSONL 落盘文件（`<dataDir>/audit/capability-approval.jsonl`）；缺省 = 仅日志摘要。 */
  auditFile?: string;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** 构造 B 档写路径端口（config.set 越键表 / plugins.config.set 值域越界共消费）。 */
export function createCapabilityApprovalPort(
  options: CapabilityApprovalPortOptions = {},
): ConfigBTierPort {
  const configPath = options.configPath ?? getUserConfigPath();
  const audit = createCapabilityAudit({ file: options.auditFile });
  return {
    async write(request: ConfigBTierWriteRequest) {
      const targetPath = request.scope === 'project' ? options.projectConfigPath : configPath;
      if (targetPath === undefined) {
        throw codedError('not_supported', 'Project config write is not available');
      }
      const attribution = {
        kind: 'rpc' as const,
        confidence: 'authoritative' as const,
        ...(request.agent_id !== undefined ? { agent: request.agent_id } : {}),
        ...(request.session_id !== undefined ? { session: request.session_id } : {}),
      };
      const note = 'capability-approval B-tier';
      if (request.remove === true) {
        await removeConfigValueByPath(targetPath, request.key, { attribution, note });
        return { previous: undefined, existed: false, written: undefined };
      }
      // 订阅脚本声明（§2.1③）：ScriptSpec[] 语义校验单源（parseScriptSpecs）。
      // 防御解析会静默跳过非法条/重名 ⇒ 这里 fail-loud：条数/名字必须逐条对齐，
      // 否则拒写（不写半份 allowlist）。归一化后的 specs 是实际落盘值（复核预期）。
      let value = request.value;
      if (request.key === SUBSCRIPTION_SCRIPTS_KEY) {
        if (!Array.isArray(value)) {
          throw codedError('invalid_params', 'scripts must be an array of script specs');
        }
        const parsed = parseScriptSpecs(value);
        const names = value.map((item) =>
          typeof item === 'object' && item !== null
            ? (item as Record<string, unknown>).name
            : undefined,
        );
        if (
          parsed.length !== value.length ||
          parsed.some((spec, index) => spec.name !== names[index])
        ) {
          throw codedError(
            'invalid_params',
            'scripts allowlist contains invalid/duplicate entries (fail-loud; no partial write)',
          );
        }
        value = parsed;
      }
      const result = await setConfigValueByPath(targetPath, request.key, value, {
        attribution,
        note,
      });
      return {
        previous: result.previous,
        existed: result.existed,
        ...(result.backup !== undefined ? { backupSha8: result.backup.sha8 } : {}),
        written: value,
      };
    },
    async initiator(agentId: string) {
      const agent = options.agent;
      if (agent === undefined) return 'unknown';
      try {
        const member = await agent.get(agentId);
        if (member === undefined) return 'unknown';
        // 角色过滤（闸2 必修）：只有 role==='member' 才有资格被派生为 main/lead。
        // contractor/temporary 的 parent 可显式指定（见 M5-0b：结构派生不可信），
        // 故一律降为 'member'，不得因「有子成员」被派生为 lead；main 判定亦须 member。
        if (member.role !== 'member') return 'member';
        if ((member.depth ?? 0) === 0) return 'main';
        // 域 lead 结构派生：有子成员即 lead（自己的 contractor 对自己可见）。
        const children = await agent.list({ parent_id: agentId, viewer: agentId });
        return children.length > 0 ? 'lead' : 'member';
      } catch {
        return 'unknown';
      }
    },
    audit(entry) {
      audit.record(entry);
    },
  };
}
