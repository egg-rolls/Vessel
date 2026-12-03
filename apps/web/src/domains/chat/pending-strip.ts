/**
 * 待处理条带的排序与平铺（纯函数，无 React / DOM）。
 *
 * **数据来源是服务端持久真相**：`agents.inbox{ session_id }` 的条目（服务端已按会话归属
 * 等值过滤，客户端再用 {@link ownedBySession} 断一次归属）。不再来自
 * `useChatTranscript.visibleQueued` 那份客户端内存 —— 那是「一份内存、两处渲染」，
 * 刷新 / 切会话就消失；而 agent 维度的全量 inbox 会把「父 agent 发给子成员的消息」串进
 * 这条带子。换了数据源之后，「串进子成员收件箱」和「切会话残留」两个问题一起消失。
 *
 * 来源**不过滤**（agent 源的条目也上条带）：能不能写由 UI 层按来源分档 —— human 源三颗
 * （收回编辑 / 取消排队 / 我已处理），其余源一颗「取消 hold 留档」（{@link canUnhold}）。
 * 排序与平铺不关心是谁发的。
 *
 * 口径（q-inbox-flat-hierarchy 用户裁定，覆盖旧「held 在前 + 同源折叠」口径）：
 * - **全平铺单层级 chronological**：所有消息按 `ts` 升序平铺（同 ts 用 `message_id`
 *   兜底保证稳定），零分组头、零折叠 —— 每条消息各自是一张完整的卡，不再有
 *   「同源并组 + 『N 条』线程头 + 展开嵌套层」的双层级结构。条目的先后只有 `ts`
 *   是权威的（落盘后没有队列序号），`held | unread` 不再参与排序。
 * - 条带两态（见 {@link PendingStripMode}）：收起只留 badge 计数；展开展示**全部**
 *   条目（限高 + 滚动）。没有「前 N 组预览 + 展开全部」的中间档 —— 全平铺就是全量。
 *
 * - **身份（0.51）**：卡头那格「谁」由 {@link pendingIdentityOf} 决定 —— 人类 / ask /
 *   bash / system 固定标签走 i18n 文案、有 `from_name` 走 `agent:<name>`、没有就退成
 *   短 id（{@link shortSenderId}）。
 *
 * `status` 仍按 `held | unread` 两档描述「已排进队列 / 未读」：条带只做排序与平铺，
 * 不关心条目来自哪里。
 */

/**
 * 归属过滤：只留 `session_id` **等值命中**的条目。
 *
 * 这是 0.53 换数据源时那条 `from === 'human'` 对策真正要保的东西：agent 维度的 inbox 是
 * 全量的，`from` 只说明「谁发的」，不说明「发到哪个会话」；父 agent 发给子成员的消息与
 * 这条会话的下一条输入在结构上一模一样，**只有 `session_id` 能区分归属**。所以缺
 * `session_id` 的老条目（`wake` / `quiet` 投递）一律不显示 —— 宁可隐藏，也不把别人的消息
 * 串到这条会话上。
 *
 * 按来源过滤的时代结束了（agent 源也要上条带），但归属这道防线不动：它原本就是真正的判据。
 */
export function ownedBySession<T extends { session_id?: string }>(
  entries: readonly T[],
  sessionId: string,
): T[] {
  return entries.filter((entry) => entry.session_id === sessionId);
}

/**
 * 条带的一项：只带排序 / 平铺需要的字段（结构上是 inbox 条目的子集）。
 *
 * 与 `AgentInboxEntry` 同形，所以同一套纯函数直接吃 RPC 读回来的条目（F15 门禁用例）。
 */
export interface PendingStripEntry {
  message_id: string;
  from: string;
  summary: string;
  status: 'unread' | 'held';
  ts: number;
  /**
   * 发送者显示名（additive，0.51）：排序不看它，只用来**显示身份**。
   *
   * 缺省 = 老条目 / 发送方没有本机成员名 ⇒ 身份行退化成短 id（见
   * {@link pendingIdentityOf}）。
   */
  from_name?: string;
  /**
   * 异步作业占位元数据（q-async-bash-viz additive，kind 无关）：running 占位走专属沉底卡
   * （AsyncJobCard 按 kind 分派）；done/failed 已返回 = 同步消息，走通用排队卡路径
   * （q-bash-inbox-integrate）。缺省 = 普通消息。排序不看它。
   */
  async_job?: {
    job_id: string;
    kind: string;
    status: 'running' | 'done' | 'failed';
    payload?: Record<string, unknown>;
    started_at: number;
    ended_at?: number;
    session_id?: string;
  };
}

/**
 * human 源的值（服务端 inbox 条目的 `from` / `source` 就是发送者 principal）。
 *
 * 只用于**能不能写**的判定（`agents.recall` 对 human 才是真删，其它源是 unhold 留档），
 * 以及身份行：`human` ⇒ i18n 的「你/人类」，其余 ⇒ agent 身份。
 */
export const HUMAN_SOURCE = 'human';

/**
 * 「ask 答复」的 inbox 来源（0.51）：人回答问题后投给 agent 的那条消息，`from` 是 `ask`
 * 而不是 `human` —— 它**不是**人随口说的一句话，而是对某个待批问题的结构化答复。
 * 身份行必须说人话（那个人就是他本人，名字叫不出来，所以不给短 id）。
 */
export const ASK_SOURCE = 'ask';

/**
 * 「bash 作业结果」的 inbox 来源（0.55，镜像服务端 `BASH_JOB_INBOX_SOURCE`）。
 *
 * 异步 bash 作业完成投回本会话：`from`（=服务端 source）是固定标签 `bash`，**不是**
 * 成员自己。不认它时身份行会落进 `from_name` 分支显示 `agent:<成员自己的名字>` ——
 * 看起来就是「自己发给自己」（用户反馈的正是这条）。身份行必须说人话：这是运行时
 * 送回来的作业结果，与时间线的 `tool:bash` 卡（「来自 bash」）同一口径。
 */
export const BASH_SOURCE = 'bash';

/**
 * 「系统」的 inbox 来源（镜像服务端 `SYSTEM_PRINCIPAL`）：system principal 投递的
 * 条目身份行显示系统文案，而不是退成一串短 id。
 */
export const SYSTEM_SOURCE = 'system';

/**
 * 要不要给这颗「取消 hold / 留档」键：**非 human 源**且当前是 `held`（0.53 产品裁定）。
 *
 * 判据必须与服务端 `agents.recall` 自己的分档一致（`source === 'human'` 才真删，其余源
 * 一律 unhold 留档）—— 前端照抄同一个 `HUMAN_SOURCE`，才不会出现「画成留档、实际真删」。
 *
 * 要求 `held` 的理由：`unread` 的条目本来就是「不占队列、可读」的留档态，再给它一颗
 * 「取消 hold」是假承诺（按下去什么都不会变）。只有 held 的那一下才是真动作 ——
 * 消息退回 unread（模型仍能 read），但不再随这次投递。
 *
 * 纯函数、只看两个字段：不做 IO，`scripts/check-inbox-unhold.ts` 直接断言。
 */
export function canUnhold(entry: Pick<PendingStripEntry, 'from' | 'status'>): boolean {
  return entry.from !== HUMAN_SOURCE && entry.status === 'held';
}

/** agent 身份前缀：与 A2A 卡片（`agent-sender.ts` / `AgentMessageCard`）同一形状。 */
export const AGENT_IDENTITY_PREFIX = 'agent:';

/**
 * 没有显示名时身份位保留的字符数：UUID 是 36 位，卡头那格放不下也读不出来。
 *
 * 8 位够把「这一批几条各自来自谁」区分开（UUIDv4 的前 8 位），又短到能和正文并排。
 */
export const SHORT_SENDER_ID_LENGTH = 8;

/** 显示名归一：空串 / 纯空白 = 没有名字（与 `inbox.ts` 的 `senderNameOf` 同口径）。 */
function nameOf(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * 短 id：前 8 位 + `…`；本来就不长于 8 位时原样（不补一个没有省略的省略号）。
 *
 * 这是「没有显示名」时的**唯一**降级形态：宁可显示一个要对着 roster 才能认出的短串，
 * 也不把 36 位 UUID 铺到卡头上 —— 那样卡头那格既读不出来，还会把摘要挤到换行。
 */
export function shortSenderId(from: string): string {
  const trimmed = from.trim();
  return trimmed.length <= SHORT_SENDER_ID_LENGTH
    ? trimmed
    : `${trimmed.slice(0, SHORT_SENDER_ID_LENGTH)}…`;
}

/**
 * 联邦来源前缀（跨 node 投递的 `from` / `source` 形态：`federation:principal@node:team`）。
 *
 * q-inbox-ux-fix：这个前缀在身份行是**多余还挡名字** —— 旧逻辑没有 `from_name` 就把整段
 * 地址截成 `federati…`，发送者名字整个被埋掉。地址里的 node/team 段已表明「非本 node」，
 * 前缀本身不携带额外信息。身份行剥掉它、让 principal 段（发送者名 / uuid）直接露出。
 */
export const FEDERATION_SOURCE_PREFIX = 'federation:';

/** principal 段可能是名字也可能是完整 uuid（服务端 `formatMessageSource`：名字不安全才写 uuid）。 */
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 剥掉 `federation:` 前缀（没有前缀原样返回）；node/team 地址段不动。 */
export function stripFederationSource(from: string): string {
  return from.startsWith(FEDERATION_SOURCE_PREFIX)
    ? from.slice(FEDERATION_SOURCE_PREFIX.length)
    : from;
}

/** 联邦地址 → principal 段（`@` 之前，先剥前缀）；空段返回 undefined。 */
export function federationPrincipalOf(from: string): string | undefined {
  const principal = stripFederationSource(from.trim()).split('@')[0]?.trim();
  return principal !== undefined && principal !== '' ? principal : undefined;
}

/**
 * principal → 身份字面：uuid 退短 id（绝不铺 36 位），**名字原样露出**（不截断 ——
 * 名字本身可辨识，截了反而读不出）。供无 roster 查表的读点兜底。
 */
export function senderLabelOfPrincipal(principal: string): string {
  return UUID_LIKE.test(principal) ? shortSenderId(principal) : principal;
}

/**
 * 条带卡头身份（纯函数）：`等待中　<身份>: <说的话>` 里那格「谁」。
 *
 * 身份分档（用户口径，0.51；来源 enum 见服务端 `InboxSourceLabel`）：
 * - `from === HUMAN_SOURCE` ⇒ `humanLabel`（i18n 的「你/人类」；字面由 UI 层注入，
 *   本模块保持无 i18n 依赖，门禁探针才能直接断言字符串）；
 * - `from === ASK_SOURCE` / `BASH_SOURCE` / `SYSTEM_SOURCE` ⇒ 对应固定标签文案
 *   （ask 答复 / bash 作业 / 系统）：它们不是「谁说的话」，**不走显示名分支** ——
 *   bash 作业的 `from_name` 是收件人自己，走名字分支就画成「自己发给自己」；
 * - 有显示名 ⇒ `agent:<name>`（与 AgentMessageCard / A2A 卡片同形，用户一眼能对上）；
 * - 联邦来源（`federation:principal@node:team`）⇒ 剥前缀露出 principal：名字走 `agent:<name>`、
 *   uuid 退短 id（q-inbox-ux-fix：不再把整段地址截成 `federati…` 挡掉名字）；
 * - 没有显示名 ⇒ 短 id（{@link shortSenderId}），**绝不显示完整 UUID**；
 * - 空 `from` ⇒ `undefined`（不渲染身份槽，卡头回到「胶囊 + 摘要」两段）。
 *
 * `agentLabel` 同理由 UI 层注入 i18n 模板（`chat.pending.identity.agent`），缺省就是
 * `agent:<name>` —— 本模块自己不查词典，探针断言的是「传什么模板就出什么串」。
 */
export function pendingIdentityOf(
  entry: { from: string; from_name?: string },
  options: {
    humanLabel: string;
    /** ask 答复的身份字面（缺省退回短 id，但生产调用点必须传）。 */
    askLabel?: string;
    /** bash 作业结果的身份字面（缺省退回短 id，但生产调用点必须传）。 */
    bashLabel?: string;
    /** 系统来源的身份字面（缺省退回短 id，但生产调用点必须传）。 */
    systemLabel?: string;
    /** agent 身份的字面：拿名字换一串可显示文本（缺省 `agent:<name>`）。 */
    agentLabel?: (name: string) => string;
  },
): string | undefined {
  const from = typeof entry.from === 'string' ? entry.from.trim() : '';
  if (from === '') return undefined;
  if (from === HUMAN_SOURCE) return options.humanLabel;
  if (from === ASK_SOURCE) return options.askLabel ?? shortSenderId(from);
  // 固定 runtime 标签先于显示名判定：bash 作业条目的 from_name 是收件人自己，
  // 落进名字分支就是「自己发给自己」（见 BASH_SOURCE 注释）。
  if (from === BASH_SOURCE) return options.bashLabel ?? shortSenderId(from);
  if (from === SYSTEM_SOURCE) return options.systemLabel ?? shortSenderId(from);
  const name = nameOf(entry.from_name);
  if (name !== undefined) return (options.agentLabel ?? defaultAgentLabel)(name);
  // q-inbox-ux-fix：联邦来源剥掉 `federation:` 前缀，让 principal 段（发送者名 / uuid）
  // 直接露出 —— 旧逻辑这里把整段地址截成 `federati…`，名字被前缀挡掉。名字走 agent 身份
  // 字面（与本机 A2A 同形），uuid 退短 id；node/team 地址段保留在来源行（展开可见）。
  if (from.startsWith(FEDERATION_SOURCE_PREFIX)) {
    const principal = federationPrincipalOf(from);
    if (principal !== undefined) {
      return UUID_LIKE.test(principal)
        ? shortSenderId(principal)
        : (options.agentLabel ?? defaultAgentLabel)(principal);
    }
  }
  return shortSenderId(from);
}

/** 缺省的 agent 身份字面：与 `agent-sender.ts` 的 `agent:<alias>` 同一形状。 */
function defaultAgentLabel(name: string): string {
  return `${AGENT_IDENTITY_PREFIX}${name}`;
}

/**
 * 条带的两态展示（q-inbox-flat-hierarchy 用户裁定，废「默认预览 N 组」中间档）：
 *
 * - `collapsed`：只留 badge 计数（「收件箱 · N」那一行），不画任何卡片；
 * - `expanded`（缺省）：**全部**条目平铺，高度上限 + 滚动（条带不该把输入区挤出屏幕）。
 *
 * 展示状态本身不改条目；collapsed→expanded 由宿主附加一次重读（D-5/R4）。
 */
export type PendingStripMode = 'collapsed' | 'expanded';

/**
 * chronological 时间序（q-inbox-flat-hierarchy）：纯 ts 升序，同 ts 用 message_id
 * 兜底保证稳定。`held | unread` 不参与排序 —— 全平铺单层级，消息的先后只有时间。
 */
export function orderPendingEntries(entries: readonly PendingStripEntry[]): PendingStripEntry[] {
  return [...entries].sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.message_id < b.message_id ? -1 : a.message_id > b.message_id ? 1 : 0;
  });
}

export interface PendingStripView {
  /** 时间序平铺的完整列表（零分组：每条消息各自一行）。 */
  ordered: PendingStripEntry[];
  /** 总条数（= ordered.length，供「收件箱 · N」，D-2：held+unread+客户端行同口径）。 */
  total: number;
}

/** 排序 + 平铺视图；空列表时 total = 0（调用方据此不渲染条带）。 */
export function pendingStripView(entries: readonly PendingStripEntry[]): PendingStripView {
  const ordered = orderPendingEntries(entries);
  return { ordered, total: ordered.length };
}
