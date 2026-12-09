/**
 * 地址解析：`<agent>`、`<agent>@<team>`、`<agent>@<node_id>:<team_id>`（DECISION-037 §2）。
 *
 * - **段数定义语义**，不看「有没有 `@`」：1 段 = 本机 agent，2 段 = 本机 Team 内的
 *   agent（node 恒为本机）**或** peers 别名（q-federation-peer-alias），3 段 = 跨节点
 *   （走 federation）。段数判定见 `addressSegmentCount()`。
 * - 三段形态按**最后一个** `@` 切分，再按 `node:team` 的**恰好一个** `:` 切分；
 *   三段字符集互斥，解析无歧义。
 * - **node 段没有默认值**：裸 `<agent>` 与 `<agent>@<team>` 都只在本机，跨节点必须写
 *   `<agent>@<node>:<team>`。`human` 是 principal 的保留值（形状相同，是否存在由
 *   接收侧 / 本地 roster 判定）。
 * - **q-federation-peer-alias**（规格 docs/dev/design/address-resolution.md §2）：
 *   `federation.peers[].name` 是可选的**对端别名**，`p@canary` 展开成
 *   `p@<canary 的 node_id>:<canary 登记的 team_id>` 再上 wire（wire 恒走全 node_id）。
 *   两条硬底线：别名只在已登记 peers 内**唯一**匹配（重复 fail-loud，不按序取第一）；
 *   2 段「本机 team」与「peers 别名」都命中时 fail-loud（`ambiguous_segment`）。
 *   别名表为空时**全部行为与今日一致**。
 * - 纯函数，无 I/O；错误消息不回显未校验的原文（避免超长 / 控制字符进入 stderr）。
 *
 * @module vessel/federation-address
 */

import {
  type AddressSegmentCount,
  addressSegmentCount,
  HUMAN_PRINCIPAL,
  MAX_ADDRESS_LENGTH,
  parseTeamBroadcastTarget,
} from '@vessel-agent/agent';
import {
  NODE_ID_RE as FEDERATION_NODE_ID_RE,
  TEAM_ID_RE as FEDERATION_TEAM_ID_RE,
} from '@vessel-agent/core';

/** principal：present 成员名或 `human`；1..64 位字母 / 数字 / `_` / `-` */
export const FEDERATION_PRINCIPAL_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** node_id / team_id：派生 core 契约叶（L3-04 单源）；导出名保留零 breaking。 */
export { FEDERATION_NODE_ID_RE, FEDERATION_TEAM_ID_RE };

/**
 * 三段最长情形；超过此长度直接拒绝，不进入逐段正则。
 *
 * 与 `packages/agent` 的 `MAX_ADDRESS_LENGTH` 同一个值 —— 段数判定在两处共用，
 * 长度上限也必须一致，否则会出现「能数出段数却解析失败」的裂缝。
 */
const MAX_RAW_LENGTH = MAX_ADDRESS_LENGTH;

/** 稳定错误码：所有非法地址共用（发送侧 CLI 映射为 exit 2）。 */
export const FEDERATION_INVALID_ADDRESS = 'federation_invalid_address' as const;

// ── q-federation-peer-alias：新增错误码（全部 additive，不改上面那个码的含义）──
//
// 每个码都对应一种「用户能自己改对」的情形，消息里必须带**抄这里就能用**的全形地址
// （规格 §3 / §5）。四个码互不重叠，且**都不取其一地静默择一**：
// 歧义就是歧义，猜错的投递比报错更坏。

/** 2 段既是本机 team 又是 peers 别名（规格 §2.1-3 / §4.2）。 */
export const FEDERATION_AMBIGUOUS_SEGMENT = 'ambiguous_segment' as const;
/** 别名命中但对端没有唯一 team（未登记 / 多 team）⇒ 必须写 3 段（规格 §2.1）。 */
export const FEDERATION_AMBIGUOUS_TEAM = 'ambiguous_team' as const;
/** 2 段既不是本机 team 也不是已登记别名（规格 §2.2-④ / §4.3）。 */
export const FEDERATION_UNKNOWN_TEAM = 'unknown_team' as const;
/** `@<node>:<team>` 缺 principal —— team 没有 inbox，不发生任何投递（规格 §2.3-1）。 */
export const FEDERATION_UNSUPPORTED_TEAM_BROADCAST = 'unsupported_team_broadcast' as const;
/**
 * peers 别名不唯一（同一别名登记多条 peer）⇒ fail-loud，不按序取第一（规格 §4.6）。
 *
 * 规格 §3 的四个码里没有专门一支，这里是 additive 新增：语义是「别名重复」，
 * 与 `ambiguous_segment`（team/别名撞车）不是一件事，分开报才好排查。
 */
export const FEDERATION_AMBIGUOUS_PEER_ALIAS = 'ambiguous_peer_alias' as const;

/**
 * peers 别名形状（`federation.peers[].name`）：字母 / 数字 / `_` / `-`，首位非符号。
 *
 * 上限 64 与 node_id / principal 同族；同时必须落在 `FEDERATION_NODE_ID_RE` 内，
 * 否则 3 段形态（别名当 node 段）走不通，等于给用户一条死路。
 */
export const FEDERATION_PEER_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface FederationAddress {
  principal: string;
  node_id: string;
  team_id: string;
}

export interface FederationAddressError {
  code: typeof FEDERATION_INVALID_ADDRESS;
  message: string;
}

export type FederationAddressParseResult =
  | { ok: true; address: FederationAddress }
  | ({ ok: false } & FederationAddressError);

const INVALID_SHAPE = 'federation address must be <principal>@<node_id>:<team_id>';

function invalid(message: string): { ok: false } & FederationAddressError {
  return { ok: false, code: FEDERATION_INVALID_ADDRESS, message };
}

/**
 * 解析地址；任何结构 / 字符集 / 长度问题都返回同一个错误码。
 *
 * 错误 message 是固定文案，不包含输入原文。
 */
export function parseFederationAddress(raw: string): FederationAddressParseResult {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW_LENGTH) {
    return invalid(INVALID_SHAPE);
  }

  const at = raw.lastIndexOf('@');
  if (at <= 0 || at === raw.length - 1) return invalid(INVALID_SHAPE);

  const principal = raw.slice(0, at);
  const rest = raw.slice(at + 1);

  const colon = rest.indexOf(':');
  if (colon <= 0 || colon === rest.length - 1 || colon !== rest.lastIndexOf(':')) {
    return invalid(INVALID_SHAPE);
  }

  const nodeId = rest.slice(0, colon);
  const teamId = rest.slice(colon + 1);

  if (!FEDERATION_PRINCIPAL_RE.test(principal)) {
    return invalid('federation address principal must match ^[A-Za-z0-9_-]{1,64}$');
  }
  if (!FEDERATION_NODE_ID_RE.test(nodeId)) {
    return invalid('federation address node_id must match ^[A-Za-z0-9_-]{1,64}$');
  }
  if (!FEDERATION_TEAM_ID_RE.test(teamId)) {
    return invalid('federation address team_id must match ^[a-z0-9][a-z0-9-]{0,63}$');
  }

  return { ok: true, address: { principal, node_id: nodeId, team_id: teamId } };
}

/** 是否是可解析地址；非法输入不抛错。 */
export function isFederationAddress(raw: string): boolean {
  return parseFederationAddress(raw).ok;
}

/** 格式化地址（不做校验；调用方负责保证三段已通过 parser）。 */
export function formatFederationAddress(address: FederationAddress): string {
  return `${address.principal}@${address.node_id}:${address.team_id}`;
}

// ── 本机地址（0.27）──────────────────────────────────

/**
 * 人类 principal 的保留值。**值由 `@vessel-agent/agent` 的 `HUMAN_PRINCIPAL` 定义**
 * —— 那是保留名词典的唯一归属地，这里 re-export 只为保留本模块的既有调用方。
 *
 * 本机形态有三种写法都合法：`human`（无 team，退回发送者自己的 Team）、
 * `human@<team_id>`、`human@<node>:<team_id>`（node 段命中本机）。
 */
export const LOCAL_HUMAN_PRINCIPAL = HUMAN_PRINCIPAL;

/** 地址解析结果：`local_*` 都不需要出网，`remote` 才走 federation。 */
export type LocalAddressResolution =
  /** 本机人类；`team_id` 缺失表示调用方要用自己的 Team。 */
  | { kind: 'local_human'; team_id?: string }
  /**
   * 裸 agent（1 段，非 `human`）：按 name / id **在调用者本队**解析，**不是**可投递
   * 地址。调用方不再升级到本机其它 Team / 可访问节点（q-send-bare-name-own-team，
   * 用户裁定 2026-12-07）；本函数只判定形态，不做成员查找。
   */
  | { kind: 'local_agent'; principal: string }
  /**
   * 本机成员（2 段，或 3 段且 node 段指向本机）。
   * 三段时 node 段已归一化为 canonical nodeId；两段恒为本机。
   */
  | { kind: 'local_member'; principal: string; node_id: string; team_id: string }
  /** 跨节点（或未知节点）：`address` **已是 canonical 全形**（别名已展开，可直接上 wire）。 */
  | { kind: 'remote'; address: FederationAddress }
  | {
      kind: 'invalid';
      code: string;
      message: string;
      /**
       * `unsupported_team_broadcast` 专用：`@<node>:<team>` 里那个 team 段（已过
       * 字符集校验）。调用方可用它附该 team 的 roster 等可操作信息。
       */
      team_id?: string;
    };

export interface ResolveNodeAliases {
  /** 本机 canonical node_id */
  nodeId: string;
  /** 本机展示名（hostname 派生 / 配置 / node.json）；未配置时缺省 */
  name?: string;
  /**
   * 本机已存在的 team id 列表（`TeamStore.list()`）。**q-federation-peer-alias**。
   *
   * 只用于 2 段的歧义判定：「本机有这个 team」与「peers 里登记了这个别名」同时成立
   * ⇒ `ambiguous_segment`（不取其一）。**缺省 = 调用方不知情**，2 段按今日「node 恒
   * 为本机」处理 —— 这是向后兼容的关键：旧调用方不传，行为逐字不变。
   */
  localTeamIds?: readonly string[];
  /**
   * `federation.peers[]` 里登记了 `name` 的对端（q-federation-peer-alias）。
   *
   * **空 / 缺省 ⇒ 别名寻址未启用**：所有地址形态走今日逻辑（§4.7 向后兼容）。
   * 同一 `name` 出现多条 = 重复登记，解析侧 fail-loud（不按序取第一）。
   */
  peerAliases?: readonly FederationPeerAlias[];
}

/**
 * 一个已登记的对端别名（`federation.peers[]` 的一条，只取寻址需要的三段）。
 *
 * `node_id` / `team_id` 是**对端自己登记的身份**，别名只是它们的短名，绝不反过来
 * 用别名猜 node —— 展开后上 wire 的永远是全 `node_id`。
 */
export interface FederationPeerAlias {
  name: string;
  node_id: string;
  team_id: string;
}

/**
 * 解析一个 `send` 目标地址，判断它指向哪里。
 *
 * **这是「是不是本机」的唯一判断点**：调用方不得自己比对 node 段字符串。
 * `nodeId` 与 `name` 都只代表本机 —— `name` 不是一台节点的全局唯一标识，不能用来
 * 指向别人；指向远端必须用对端的 `node_id`。
 *
 * 按段数分派（`addressSegmentCount`），**从大到小、顺序不可交换**（规格 §2.2）：
 * - 1 段：`human` → 本机人类；其它 → `local_agent`（裸 name / id，仍需本地查找）；
 * - 2 段 `p@team`：①本机 team 命中 → 本机（今日行为，不动）；②本机无该 team 且命中
 *   peers 别名 → `remote(peer.node_id, peer.team_id)`；③两者都命中 → `ambiguous_segment`
 *   （不取其一）；④都不命中 → `unknown_team`（列本机 team + 别名候选）；
 * - 3 段 `p@node:team`：node 段**先**判本机（`isLocalNodeSegment`，id / name / ≥8 位
 *   hex 前缀）→ 本机；**再**看 peers 别名（唯一）→ `remote(peer.node_id, 段内 team)`；
 *   否则按全 `node_id` 透传（对端 id 前缀不放开，现行裁定不动）。
 *
 * `@<node>:<team>`（无 principal）不是地址：team 没有 inbox，直接报
 * `unsupported_team_broadcast`，**不发生任何投递**（规格 §2.3-1）。
 *
 * **别名寻址是门控的**：`local.peerAliases` 为空 / 缺省 ⇒ 全部走今日逻辑，行为逐字
 * 不变（规格 §4.7 向后兼容）。2 段的歧义判定另需 `local.localTeamIds`（谁有本机
 * team 清单谁才知道「撞车」），缺省同样退回今日口径。
 *
 * 纯函数，无 I/O。
 */
export function resolveAddress(raw: string, local: ResolveNodeAliases): LocalAddressResolution {
  // 无 principal 的 team 广播：先于段数判定拦下来（它不是地址，段数也数不出来）。
  const broadcast = parseTeamBroadcastTarget(raw);
  if (broadcast !== undefined) {
    const safe =
      FEDERATION_NODE_ID_RE.test(broadcast.node) && FEDERATION_TEAM_ID_RE.test(broadcast.team);
    const target = safe ? `${broadcast.node}:${broadcast.team}` : '<node_id>:<team_id>';
    return {
      kind: 'invalid',
      code: FEDERATION_UNSUPPORTED_TEAM_BROADCAST,
      message:
        `unsupported_team_broadcast: ${target} has no principal; a team has no inbox, so ` +
        `nothing is delivered. Name a member: <principal>@${target}`,
      ...(FEDERATION_TEAM_ID_RE.test(broadcast.team) ? { team_id: broadcast.team } : {}),
    };
  }

  const segments: AddressSegmentCount | undefined = addressSegmentCount(raw);
  if (segments === undefined) {
    return { kind: 'invalid', code: FEDERATION_INVALID_ADDRESS, message: INVALID_SHAPE };
  }

  // 1 段：`human` 是本机人类；其它是裸 agent，交回调用方做本机查找。
  if (segments === 1) {
    if (raw === LOCAL_HUMAN_PRINCIPAL) return { kind: 'local_human' };
    if (!FEDERATION_PRINCIPAL_RE.test(raw)) {
      return {
        kind: 'invalid',
        code: FEDERATION_INVALID_ADDRESS,
        message: `agent name must match ${FEDERATION_PRINCIPAL_RE}`,
      };
    }
    return { kind: 'local_agent', principal: raw };
  }

  // 2 段：team 段（node 恒为本机）**或** peers 别名。
  if (segments === 2) {
    const at = raw.indexOf('@');
    return resolveTwoSegment(raw.slice(0, at), raw.slice(at + 1), local);
  }

  // 3 段：解析后先看 node 段是否指向本机，再试 peers 别名。
  const parsed = parseFederationAddress(raw);
  if (!parsed.ok) {
    return { kind: 'invalid', code: parsed.code, message: parsed.message };
  }
  const address = parsed.address;
  if (isLocalNodeSegment(address.node_id, local)) {
    // 归一化：node 段归一到本机之后对路由不再有意义 —— 无论是 `human@<本机>:<team>`
    // 还是两段形态，都是同一件「发给本机」的事。
    return localPlacement(address.principal, address.team_id, local.nodeId);
  }
  const matches = matchPeerAliases(address.node_id, local);
  if (matches.length > 1) {
    return {
      kind: 'invalid',
      code: FEDERATION_AMBIGUOUS_PEER_ALIAS,
      message:
        `ambiguous_peer_alias: "${address.node_id}" matches ${matches.length} registered peers ` +
        `(${describeAliasMatches(matches)}); write the full form ` +
        `${address.principal}@<node_id>:${address.team_id}`,
    };
  }
  if (matches.length === 1) {
    // 段内 team 为准（规格 §2.2-②）：不拿对端登记的 team 覆盖用户明写的 team。
    const peer = matches[0] as FederationPeerAlias;
    return {
      kind: 'remote',
      address: { principal: address.principal, node_id: peer.node_id, team_id: address.team_id },
    };
  }
  return { kind: 'remote', address };
}

/** 本机投递判定：`human` 只写日志，其它是成员（两处共用一份）。 */
function localPlacement(
  principal: string,
  teamId: string,
  localNodeId: string,
): LocalAddressResolution {
  if (principal === LOCAL_HUMAN_PRINCIPAL) return { kind: 'local_human', team_id: teamId };
  return { kind: 'local_member', principal, node_id: localNodeId, team_id: teamId };
}

/**
 * 2 段地址：`<principal>@<第二段>`，第二段**先本机 team、再 peers 别名**。
 *
 * 顺序是规格钉死的（§2.1）：本机 team 的既有行为**绝不改变**；只有本机没这个 team
 * 才轮到别名；两者都命中时 fail-loud，绝不静默择一。
 */
function resolveTwoSegment(
  principal: string,
  segment: string,
  local: ResolveNodeAliases,
): LocalAddressResolution {
  const aliases = local.peerAliases ?? [];

  // 别名表为空 ⇒ 逐字今日口径（§4.7）：2 段恒本机，不做任何新判定。
  if (aliases.length === 0) return legacyTwoSegment(principal, segment, local);

  const teamShaped = FEDERATION_TEAM_ID_RE.test(segment);
  const aliasShaped = FEDERATION_PEER_ALIAS_RE.test(segment);
  // 形状先于语义（与今日报错顺序一致）：team 段字符集 → principal 字符集。
  if (!teamShaped && !aliasShaped) {
    return {
      kind: 'invalid',
      code: FEDERATION_INVALID_ADDRESS,
      message: `local address team must match ${FEDERATION_TEAM_ID_RE}`,
    };
  }
  if (!FEDERATION_PRINCIPAL_RE.test(principal)) {
    return {
      kind: 'invalid',
      code: FEDERATION_INVALID_ADDRESS,
      message: `agent name must match ${FEDERATION_PRINCIPAL_RE}`,
    };
  }

  const matches = matchPeerAliases(segment, local);
  // 本机 team 命中判定。
  // - 给了本机 team 清单（Team 层，唯一能做撞车判定的调用方）：按清单精确判。
  // - **没给**（如只有 peers 知识的解析面）：别名命中即视为「不是本机 team」——
  //   否则每个 team 形状的别名都会变成 `ambiguous_segment`，别名永远用不了。
  //   这个退化口径仍是 fail-safe 的：真本机 team 的另一半解释由 Team 层带清单再判。
  const localTeamHit =
    teamShaped &&
    (local.localTeamIds === undefined
      ? matches.length === 0
      : local.localTeamIds.some((id) => id.toLowerCase() === segment.toLowerCase()));

  // ③ 两种解释都成立 ⇒ fail-loud（§4.2 负控必红），列出两种解释与可抄的全形地址。
  if (localTeamHit && matches.length > 0) {
    const peer = matches[0] as FederationPeerAlias;
    return {
      kind: 'invalid',
      code: FEDERATION_AMBIGUOUS_SEGMENT,
      message:
        `ambiguous_segment: "${segment}" is both a team on this node and a registered peer alias ` +
        `(${peer.name} → ${peer.node_id}:${peer.team_id}); write the full form ` +
        `${principal}@${local.nodeId}:${segment} (this node) or ` +
        `${principal}@${peer.node_id}:${peer.team_id} (peer)`,
    };
  }
  if (matches.length > 1) {
    return {
      kind: 'invalid',
      code: FEDERATION_AMBIGUOUS_PEER_ALIAS,
      message:
        `ambiguous_peer_alias: "${segment}" matches ${matches.length} registered peers ` +
        `(${describeAliasMatches(matches)}); write the full form ` +
        `${principal}@<node_id>:<team_id>`,
    };
  }
  if (matches.length === 1) {
    const peer = matches[0] as FederationPeerAlias;
    if (peer.team_id === '') {
      // 对端没有唯一 team ⇒ 别名不足以定位，必须写 3 段（§2.1）。
      return {
        kind: 'invalid',
        code: FEDERATION_AMBIGUOUS_TEAM,
        message:
          `ambiguous_team: peer alias "${peer.name}" has no registered team_id; write the ` +
          `full form ${principal}@${peer.node_id}:<team_id>`,
      };
    }
    // 展开成对端登记的全 node_id + team_id；上 wire 的永远是这两个全值。
    return {
      kind: 'remote',
      address: { principal, node_id: peer.node_id, team_id: peer.team_id },
    };
  }
  // ① 本机 team 命中（今日行为原样）。
  if (localTeamHit) return legacyTwoSegment(principal, segment, local);

  // ④ 都不命中 ⇒ unknown_team，候选**非空**（本机 team + 已登记别名），不是干巴巴的报错。
  return {
    kind: 'invalid',
    code: FEDERATION_UNKNOWN_TEAM,
    message:
      `unknown_team: "${segment}" is neither a team on this node nor a registered peer alias; ` +
      `teams: [${describeLocalTeams(local)}] aliases: [${describeAliasMatches(aliases)}]; ` +
      `write the full form ${principal}@<node_id>:<team_id>`,
  };
}

/**
 * 今日的 2 段语义（node 恒为本机）：`human` → 本机人类，其它 → 本机成员。
 *
 * 别名表为空时这是**唯一**路径；别名表非空时它是「本机 team 命中」的落点 ——
 * 两条都必须是同一份实现，避免「有没有配别名」改变本机行为。
 */
function legacyTwoSegment(
  principal: string,
  segment: string,
  local: ResolveNodeAliases,
): LocalAddressResolution {
  if (!FEDERATION_TEAM_ID_RE.test(segment)) {
    return {
      kind: 'invalid',
      code: FEDERATION_INVALID_ADDRESS,
      message: `local address team must match ${FEDERATION_TEAM_ID_RE}`,
    };
  }
  if (!FEDERATION_PRINCIPAL_RE.test(principal)) {
    return {
      kind: 'invalid',
      code: FEDERATION_INVALID_ADDRESS,
      message: `agent name must match ${FEDERATION_PRINCIPAL_RE}`,
    };
  }
  return localPlacement(principal, segment, local.nodeId);
}

/** 别名匹配（大小写不敏感）；返回**全部**命中 —— 调用方据此判断唯一性。 */
function matchPeerAliases(segment: string, local: ResolveNodeAliases): FederationPeerAlias[] {
  const needle = segment.toLowerCase();
  return (local.peerAliases ?? []).filter((alias) => alias.name.toLowerCase() === needle);
}

/** 别名列表的可读串（`name → node:team`，去重；**全量列出**，歧义候选不截断）。 */
function describeAliasMatches(aliases: readonly FederationPeerAlias[]): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const alias of aliases) {
    const text = `${alias.name} → ${alias.node_id}:${alias.team_id}`;
    if (seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  return parts.join(', ');
}

/** 本机 team 候选（`unknown_team` 的可操作信息；只列已登记项，不猜、不截断）。 */
function describeLocalTeams(local: ResolveNodeAliases): string {
  return (local.localTeamIds ?? []).join(', ');
}

/**
 * node 段是否指向本机。
 *
 * 大小写不敏感：`name` 常来自 hostname（Windows 全大写）或用户配置（混合大小写），
 * 两者不同源。`nodeId` 也一并比较，因为它才是 canonical 值。
 * q-addr-display 起还认本机 nodeId 的 ≥8 位 hex 短前缀（compact 档来源行可回信）。
 *
 * **只认本机的 id 与展示名**，对端**不在这里**判定 —— 这是刻意的，不是遗漏：
 * - `federation.peers[]` 现在有可选的 `name`（q-federation-peer-alias），但它是**对端
 *   别名**，走 `resolveAddress` 的别名分支（`matchPeerAliases`），**不进本函数**；
 *   一旦这里比较对端的别名，「别名命中就算本机」会把发往对端的地址误判成本机并就地
 *   投递 —— 这是本模块最危险的失效模式。
 * - 别名也解决不了「对端展示名」的问题：对端名字应当由配对流程登记，不是人手抄。
 *
 * 因此跨节点必须写 `node_id`（或已登记别名）。名字只在本机有意义。
 *
 * 已知限制：展示名每次启动现算（`config.host.nodeName` > `node.json` > hostname），
 * 而 `node.json` **不存 name**，所以历史来源行里的旧名字匹配不上。这时行为是
 * 明确报错（远端分支 → `federation_unknown_node`），不是错误投递。修法是让名字
 * 稳定（`node.json` 落 name，或配对登记），属独立立项，不在这里兜底。
 */
export function isLocalNodeSegment(segment: string, local: ResolveNodeAliases): boolean {
  const needle = segment.toLowerCase();
  const localId = local.nodeId.toLowerCase();
  if (localId === needle) return true;
  if (local.name !== undefined && local.name !== '' && local.name.toLowerCase() === needle) {
    return true;
  }
  // q-addr-display：本机 nodeId 的短前缀（≥8 位 hex）也算本机 —— compact 档来源行
  // 渲染 `main@7181ed6c:vessel`，模型抄回去必须可解析。**只对本机这一个 id 做前缀**：
  // 前缀要么命中本机 uuid 要么不命中，没有第二个候选，零误路由风险；远端不放开
  // （peers 的 id 前缀可能歧义，且对端寻址必须写全形，见上方裁定）。
  // 形状闸与 uuid 首段一致：8 位 hex 起步，最长不超过完整 id（上面已精确匹配）。
  if (
    needle.length >= 8 &&
    needle.length < localId.length &&
    /^[0-9a-f]+$/.test(needle) &&
    localId.startsWith(needle)
  ) {
    return true;
  }
  return false;
}
