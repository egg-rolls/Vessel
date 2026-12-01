/**
 * PII 规则的判定与脱敏（0.52 pii-guard；q-pii-redaction-unify P1 起**委托 core 单源**）。
 * @module @vessel-agent/guardrail-pii
 *
 * 宪法 15（单源）：检测规则的唯一真相源是 core 的 `pii/rules.ts`（整串分类 +
 * 校验位 + 形态规则 + 熵启发）。本文件不再持有平行的手机号/身份证/银行卡/邮箱
 * 规则副本——此前 `CN_MOBILE` / `CARD_SHAPES` / `scanDigitRuns` / `classifyRun`
 * 与 core 各自演化即漂移风险（probe §1.1 实证的三副本之一）。
 *
 * 保留在本插件的只有**扩展点**，不是副本：
 * 1. 配置开关（detectEmail/detectPhone/detectIdCard/detectCreditCard）⇒ 翻译成
 *    core detect 的 `excludeCategories`（显式 false 才关，缺省全开）；
 * 2. 美国式 SSN（带分隔符 `123-45-6789`）：core 无此类别，插件专属扩展；
 * 3. `customPatterns` 自定义正则扩展点；
 * 4. 脱敏策略（full/partial/hash）——core 句柄化之后的补充打码形状。
 *
 * 覆盖面（secret 只增不减；phone/email 按用户政策放宽）：core 规则集是原插件
 * 副本的超集——银行卡（15-19 位任意 Luhn ⊇ 原四卡组织形状）、身份证（粗日期
 * 校验 ⊇ 原严格日期校验）、手机号（11 位 + 86 国家码 13 位，后者已收敛进 core）。
 * **用户安全政策（2026-12-01，main 转权威决策）**：保护重心 = API KEY/secret/
 * credential/token（高优先强保护，全通道遮蔽 + 禁落盘，绝不削弱）；phone 低置信
 * 形状命中与 email 默认放行（泄露风险低），高置信 phone（关键字窗口）仍遮；
 * ID/card 维持现态（校验位误报低）。secret 优先级恒高于 phone/email 形状匹配
 * （重叠消解 secret 整段先遮，防 secret 中数字串被 phone 形状误判放行）。
 */

import { detectPiiHits, type PiiCategory } from '@vessel-agent/core';

/** 校验位工具与 core 同源（re-export，不再另写一份）。 */
export { isValidCnIdCard, passesLuhn } from '@vessel-agent/core';

/** PII 类型（自定义规则的名字也落在这个位置） */
export type PiiType = 'email' | 'phone' | 'ssn' | 'id_card' | 'credit_card' | (string & {});

/** 一条命中：[start, end) 用原文下标，value 即原文切片 */
export interface PiiDetection {
  type: PiiType;
  value: string;
  start: number;
  end: number;
}

/** 判定开关（缺省全开；显式 false 才关） */
export interface PiiRuleOptions {
  detectEmail?: boolean;
  detectPhone?: boolean;
  /** 美国式 SSN：要求带分隔符，避免把长数串咬成 9 位 */
  detectSSN?: boolean;
  /** 大陆 18 位身份证（校验位） */
  detectIdCard?: boolean;
  detectCreditCard?: boolean;
  customPatterns?: Array<{ name: string; pattern: RegExp }>;
  maskingStrategy?: 'full' | 'partial' | 'hash';
}

/** core 类别 → 插件类型名（历史命名 credit_card；其余类别原样透传）。 */
function typeOfCategory(category: PiiCategory): PiiType {
  return category === 'bank_card' ? 'credit_card' : category;
}

/** 重叠区间消解：先出现的优先，后出现的重叠片段丢弃（宁少遮也不遮错位置） */
export function resolveOverlaps(detections: readonly PiiDetection[]): PiiDetection[] {
  const sorted = [...detections].sort((a, b) => a.start - b.start || b.end - a.end);
  const result: PiiDetection[] = [];
  for (const detection of sorted) {
    const previous = result[result.length - 1];
    if (previous !== undefined && detection.start < previous.end) continue;
    result.push(detection);
  }
  return result;
}

/** 检测文本中的 PII（结果已排序、无重叠）。规则判定委托 core 单源。 */
export function detectPii(text: string, options: PiiRuleOptions = {}): PiiDetection[] {
  const detections: PiiDetection[] = [];

  // 1) core 全规则（整串数字分类 + 校验位 + 形态规则）。开关语义保持：
  //    显式 false ⇒ 排除对应类别；缺省全开。熵启发不在此启用（vault 专属开关）。
  //    email 按用户安全政策（2026-12-01）默认放行：detectEmail 显式 true 才
  //    opt-in 回遮（core maskEmail）；phone 低置信放行由 core 政策缺省生效。
  const excludeCategories = new Set<PiiCategory>();
  if (options.detectEmail === false) excludeCategories.add('email');
  if (options.detectPhone === false) excludeCategories.add('phone');
  if (options.detectIdCard === false) excludeCategories.add('id_card');
  if (options.detectCreditCard === false) excludeCategories.add('bank_card');
  for (const hit of detectPiiHits(text, {
    excludeCategories,
    ...(options.detectEmail === true ? { maskEmail: true } : {}),
  })) {
    detections.push({
      type: typeOfCategory(hit.category),
      value: hit.text,
      start: hit.start,
      end: hit.end,
    });
  }

  // 2) 美国式 SSN（插件专属扩展，core 无此类别）：必须带分隔符 `123-45-6789`，
  //    裸 9 位数字不判——它会咬长数串。
  if (options.detectSSN !== false) {
    const pattern = /(?<![0-9])[0-9]{3}-[0-9]{2}-[0-9]{4}(?![0-9])/g;
    let match = pattern.exec(text);
    while (match !== null) {
      detections.push({
        type: 'ssn',
        value: match[0],
        start: match.index,
        end: match.index + match[0].length,
      });
      match = pattern.exec(text);
    }
  }

  // 3) 自定义正则扩展点（原样保留）。
  for (const custom of options.customPatterns ?? []) {
    const flags = custom.pattern.flags.includes('g')
      ? custom.pattern.flags
      : `${custom.pattern.flags}g`;
    const pattern = new RegExp(custom.pattern.source, flags);
    let match = pattern.exec(text);
    while (match !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
      } else {
        detections.push({
          type: custom.name,
          value: match[0],
          start: match.index,
          end: match.index + match[0].length,
        });
      }
      match = pattern.exec(text);
    }
  }

  return resolveOverlaps(detections);
}

/** 脱敏单个值 */
export function maskPiiValue(
  value: string,
  type: PiiType,
  strategy: PiiRuleOptions['maskingStrategy'] = 'partial',
): string {
  switch (strategy) {
    case 'full':
      return '*'.repeat(value.length);
    case 'hash':
      return `[REDACTED_${String(type).toUpperCase()}]`;
    case 'partial':
    default: {
      if (type === 'email') {
        const at = value.indexOf('@');
        if (at <= 0) return `${value[0] ?? ''}***`;
        return `${value.slice(0, 1)}***${value.slice(at)}`;
      }
      if (type === 'phone') {
        // 保留后 4 位，其余数字打码（`13800138000` → `*******8000`）
        const total = value.replace(/[^0-9]/g, '').length;
        let seen = 0;
        return value.replace(/[0-9]/g, (char) => {
          seen += 1;
          return seen > total - 4 ? char : '*';
        });
      }
      if (value.length <= 4) return '*'.repeat(value.length);
      return `${value.slice(0, 2)}${'*'.repeat(value.length - 4)}${value.slice(value.length - 2)}`;
    }
  }
}

/** 按命中位置脱敏整段文本（从后往前替换，避免下标漂移） */
export function maskWithDetections(
  text: string,
  detections: readonly PiiDetection[],
  strategy: PiiRuleOptions['maskingStrategy'] = 'partial',
): string {
  if (detections.length === 0) return text;
  let result = text;
  for (let i = detections.length - 1; i >= 0; i -= 1) {
    const detection = detections[i];
    if (detection === undefined) continue;
    result =
      result.slice(0, detection.start) +
      maskPiiValue(detection.value, detection.type, strategy) +
      result.slice(detection.end);
  }
  return result;
}

/**
 * 读侧脱敏：检测 + 打码一步到位。
 * 只在请求构造 / 展示投影里调用；落盘原文一个字都不许改。
 */
export function maskText(text: string, options: PiiRuleOptions = {}): string {
  return maskWithDetections(text, detectPii(text, options), options.maskingStrategy);
}
