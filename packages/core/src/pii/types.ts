/**
 * PII / 密钥脱敏：类型与常量（0.52）。
 *
 * 设计前提（用户已拍板，别再讨论）：
 * - **纯内存句柄，不落盘真值**。agent 与进程同用户、又有 bash / 文件工具 ⇒
 *   「临时文件存原文」等于没脱敏；任何形式的明文映射都不许写盘。
 * - 真值只经**人工审批**（现有 permission/ask 链）解锁，见 `reveal.ts`。
 *
 * 本文件只放纯类型与「形状」常量，不含逻辑，便于任意边界（请求构造层、
 * 工具参数求值、入站正文）共用同一套形状。
 */

/** PII / 密钥类别。掩码与审计都按它归类（**不落值**）。 */
export type PiiCategory =
  | 'api_key'
  | 'jwt'
  | 'email'
  | 'phone'
  | 'id_card'
  | 'bank_card'
  | 'private_key'
  | 'conn_string'
  | 'auth_header'
  /** 熵启发（默认关，见 `rules.ts` 的 `entropy` 选项） */
  | 'high_entropy';

/** 一次命中：`start`/`end` 是原文下标（左闭右开），`text` 是命中的原文子串。 */
export interface PiiHit {
  category: PiiCategory;
  start: number;
  end: number;
  text: string;
  /** 规则命中 vs 熵启发命中（后者默认关） */
  source: 'rule' | 'entropy';
  /**
   * 置信度标注（q-pii-redaction-unify P1，additive）：phone 是纯形状判据
   * （11 位 + `1[3-9]`，中国手机号段无校验位可用，信息论上不可纯形状判别）。
   * 命中前关键字窗口（同行前 40 字符，复用熵启发样板）含个人数据关键字 ⇒
   * `high`；否则 ⇒ `low`（统计值 / 编号等形状误报候选）。
   * **用户安全政策（2026-12-01）**：低置信 phone 默认**放行**（不遮），高置信
   * 仍遮；`maskLowConfidencePhone: true` 可 opt-in 恢复全遮。secret/API KEY
   * 优先级恒高于 phone 形状（重叠消解保证 secret 整段先遮）。其余类别有校验位 /
   * 高置信前缀，不写该字段。
   */
  confidence?: 'high' | 'low';
}

/** `detect()` 的选项。 */
export interface PiiDetectOptions {
  /**
   * 熵启发开关。**默认关**：阈值保守，宁可漏掉可疑随机串，
   * 也不要把 hash / base64 / diff 全打码（见 `rules.ts` 的说明）。
   */
  entropy?: boolean;
  /**
   * 排除类别（q-pii-redaction-unify P1，additive）：命中的类别在集合里 ⇒ 丢弃。
   * 给委托方（guardrail-pii 插件）保留「按配置关某类检测」的开关语义；
   * core 自身路径（vault.protect / mask）不传 ⇒ 全规则，缺省零回归。
   */
  excludeCategories?: ReadonlySet<PiiCategory>;
  /**
   * phone 低置信命中遮蔽开关（用户安全政策 2026-12-01，main 转权威决策）：
   * **缺省 false = 放行**——phone 是纯形状判据，统计值/编号误报是信息论限制；
   * 用户裁定 phone 泄露风险低，低置信（关键字窗口无个人数据关键字）不再遮。
   * 高置信（窗口含 phone/手机/电话…）仍遮。true = 恢复全遮（opt-in）。
   * **secret/API KEY 优先级恒高于 phone 形状**：重叠消解 secret 先命中整段遮，
   * 放行只作用于 phone 自身命中，绝不放宽 secret 规则。
   */
  maskLowConfidencePhone?: boolean;
  /**
   * email 遮蔽开关（用户安全政策 2026-12-01）：**缺省 false = 放行**——用户裁定
   * email 泄露风险低（「天天被泄露」），保护重心是 API KEY/secret。规则保留，
   * true = opt-in 回遮。连接串里的邮箱不受影响（conn_string 规则整段优先命中）。
   */
  maskEmail?: boolean;
}

/**
 * 占位符（内存句柄）形状：`«pii:<8 位 base32>»`。
 *
 * 选 8 位 base32（`A-Z` + `2-7`，RFC 4648 字母表）= 40 bit，两个理由：
 * 1. 足够短，不会把 prompt 撑坏，也不会被模型当成分隔符吃掉；
 * 2. 形状严格（**只有**大写下划线与 2-7），因此：
 *    - 掩码 `«pii:mask:email»`、中和 `«pii:neutralized»` 这些小写关键字
 *      **不会**被误认成句柄；
 *    - 入站文本里伪造的同样形状可以被稳定识别出来并**中和**（见 `neutralize`）。
 *
 * 正则用 `PII_HANDLE_PATTERN`（全局、带 capture group 1 = 句柄 id）。
 */
export const PII_HANDLE_PATTERN_SOURCE = '«pii:([A-Z2-7]{8})»';

/** 句柄正则（`lastIndex` 有状态，消费方每次用 `new RegExp` 或重置）。 */
export function piiHandlePattern(): RegExp {
  return new RegExp(PII_HANDLE_PATTERN_SOURCE, 'g');
}

/** base32 字母表（RFC 4648，无 padding）。 */
export const PII_HANDLE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 句柄 id 长度（字符数）。 */
export const PII_HANDLE_ID_LENGTH = 8;

/** 由句柄 id 拼出占位符正文。 */
export function piiHandleOf(handleId: string): string {
  return `«pii:${handleId}»`;
}

/**
 * 直接掩码（不生成句柄）的形状：`«pii:mask:<category>»`。
 *
 * 用在两种场合：容量超限后的降级（见 `vault.ts`），以及纯函数 `mask()`。
 * 形状刻意与句柄**不重叠**，所以掩码结果可以反复过规则而保持幂等。
 */
export function piiMaskOf(category: PiiCategory): string {
  return `«pii:mask:${category}»`;
}

/**
 * 入站文本里伪造句柄被中和后的形状。
 * 小写关键字 ⇒ 同样不会被 `PII_HANDLE_PATTERN_SOURCE` 命中，不会被二次中和。
 */
export const PII_NEUTRALIZED = '«pii:neutralized»';

/**
 * fail-closed 直掩码（通用 secret，**不猜类别**）的形状：`«pii:mask:secret»`。
 *
 * 用在 sidecar 落盘副本按值回查 + 形状扫描双 miss 的兜底（`vault.protectByValue`，
 * q-g4-sidecar-journal-mask-hole）：值按构造是已注册真值但台账已不可查（TTL 过期 /
 * 会话不在）时，宁可不可恢复也不把真值写盘。类别不猜——与错误白名单「绝不猜」
 * 同口径；属 mask 族扩展（小写关键字，不与句柄形状重叠，反复过规则幂等），
 * **不是**新 PiiCategory（审计/规则类别集不动）。
 */
export const PII_MASK_SECRET = '«pii:mask:secret»';

/**
 * bash 入参里的 PII env sidecar 键（G4）：3.5 bash 分支把真值 env map 挂在这里，
 * handler 取出后经 spawn env 通道注入子进程，**不进命令文本**。随 args 原样过
 * tools-engine 转发信封 ⇒ worker 同一份 handler 同覆盖（零协议改动）。
 * 管道注入前先剥掉调用方自带的同名键（防伪造）；handler 侧只认 `VESSEL_PII_<digits>`
 * 键 + 字符串值（防借 sidecar 注入任意 env）。
 *
 * 落点 core/pii 中性常量（q-g4-sidecar-journal-mask-hole 自 runtime/tool-pipeline.ts
 * 迁入）：vault.protectDeep 键感知消费它，避免 pii → runtime 反向依赖；
 * tool-pipeline / runtime / core 根导出面原样 re-export，消费方零改动。
 */
export const BASH_PII_ENV_ARG = '__vessel_pii_env';

/**
 * 句柄解不开的三种原因（三档渲染，见 `vault.ts` 与 `runtime/error-envelope.ts`）。
 *
 * - `unknown_handle`：本 session 认识句柄机制、但这个 id 不是它发出去的
 *   （伪造 / 跨 session 混用 / 拼错）⇒ 重试没用，换数据。
 * - `expired_handle`：这个 id 以前有效，TTL 到了 ⇒ 重新取数据。
 * - `invalidated_handle`：**broker 重启**，本进程没给这个 session 发过句柄，
 *   整批失效（面）而不是个别句柄 ⇒ 除报错外再发一张系统级提示卡（每 session 至多一次）。
 */
export type PiiHandleFailureReason = 'unknown_handle' | 'expired_handle' | 'invalidated_handle';

/** 三档对应的稳定错误码（与 `runtime/error-envelope.ts` 的 CODE_META key 一致）。 */
export const PII_HANDLE_ERROR_CODES: Record<PiiHandleFailureReason, string> = {
  unknown_handle: 'pii_unknown_handle',
  expired_handle: 'pii_expired_handle',
  invalidated_handle: 'pii_invalidated_handle',
};
