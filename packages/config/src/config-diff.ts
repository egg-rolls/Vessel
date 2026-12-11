/**
 * 配置键路径 diff / 遮蔽（config-trust C1）。
 *
 * 用途：①审计面回答「改了哪个键」；②安全键暂存面把「暂存键」从文件/内存配置里遮蔽掉，
 * 只让普通键热应用。与 `changedConfigKeys`（顶层键，reload 摘要用）互补，不改后者。
 *
 * 寻址口径（与 `capability-approval.ts` 的 read/set 同精神）：
 * - 对象逐层点到叶子；
 * - 数组：元素都是「带 string `name` 的对象」时按 `name` 定位（`plugins.basic-tools.config`）；
 *   否则整个数组当作一个叶子（`permission.autoApprove`）。
 * - 段里可能含 `.`（插件名/键名），因此同时给出 `segments`，`path` 仅供展示与审计。
 *
 * 纯函数、零 IO。
 *
 * @module @vessel-agent/config
 */

/** 单键变更类别。 */
export type ConfigChangeKind = 'add' | 'remove' | 'modify';

/** 一条键路径变更。 */
export interface ConfigKeyChange {
  /** 展示/审计用点路径（段内含 `.` 时不可反解，反解请用 `segments`）。 */
  path: string;
  /** 反解用段数组。 */
  segments: string[];
  change: ConfigChangeKind;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 是否「带 name 的对象数组」（空数组按规范形处理，便于空↔非空也能逐 name 对账）。 */
function isNamedEntries(value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) && value.every((item) => isRecord(item) && typeof item.name === 'string')
  );
}

/**
 * 规范化 JSON 串（键排序、丢弃 `undefined` 对象成员、数组内 `undefined` → null）。
 * 同时充当「深比较」与「值摘要」的单一真源（配置是 YAML core schema 值域）。
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (kind === 'boolean' || kind === 'string') return JSON.stringify(value);
  if (kind === 'undefined') return 'undefined';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/** 段数组 → 展示路径。 */
export function pathOf(segments: readonly string[]): string {
  return segments.join('.');
}

function changeKindOf(before: unknown, after: unknown): ConfigChangeKind {
  if (before === undefined) return 'add';
  if (after === undefined) return 'remove';
  return 'modify';
}

/**
 * 两个配置对象之间的叶子级键路径 diff（`before` = 生效中，`after` = 待生效）。
 * 类型变化/标量变化/数组叶子变化 ⇒ 一条 `modify`；新增 ⇒ `add`；消失 ⇒ `remove`。
 */
export function diffConfigKeyPaths(before: unknown, after: unknown): ConfigKeyChange[] {
  const out: ConfigKeyChange[] = [];
  walkDiff(before, after, [], out);
  return out;
}

function walkDiff(
  before: unknown,
  after: unknown,
  segments: readonly string[],
  out: ConfigKeyChange[],
): void {
  const startIndex = out.length;
  const beforeRecord = isRecord(before) ? before : undefined;
  const afterRecord = isRecord(after) ? after : undefined;
  if (beforeRecord !== undefined && afterRecord !== undefined) {
    const keys = new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)]);
    for (const key of [...keys].sort()) {
      const left = beforeRecord[key];
      const right = afterRecord[key];
      if (left === undefined && right === undefined) continue;
      walkDiff(left, right, [...segments, key], out);
    }
    if (out.length > startIndex) return;
    return;
  }
  // 整块新增/删除也拆到叶子（审计要能回答「改了哪个键」）；只有拆不出叶子时
  // 才把该节点自身记成一条（如 `ui: {}`、空数组）。
  if (before === undefined && afterRecord !== undefined) {
    for (const key of Object.keys(afterRecord).sort()) {
      walkDiff(undefined, afterRecord[key], [...segments, key], out);
    }
    if (out.length > startIndex) return;
  }
  if (after === undefined && beforeRecord !== undefined) {
    for (const key of Object.keys(beforeRecord).sort()) {
      walkDiff(beforeRecord[key], undefined, [...segments, key], out);
    }
    if (out.length > startIndex) return;
  }
  const beforeNamed = isNamedEntries(before) ? before : undefined;
  const afterNamed = isNamedEntries(after) ? after : undefined;
  if (beforeNamed !== undefined && afterNamed !== undefined) {
    const names = new Set<string>();
    for (const item of beforeNamed) names.add(String(item.name));
    for (const item of afterNamed) names.add(String(item.name));
    for (const name of [...names].sort()) {
      const left = beforeNamed.find((item) => item.name === name);
      const right = afterNamed.find((item) => item.name === name);
      if (left === undefined && right === undefined) continue;
      // entry 级增删**不再拆叶子**：entry 是一个整体（`plugins.<name>` 一条），
      // 回退＝整条插回/删除；拆到 `.name`/`.enabled` 会让暂存判定与回退粒度错位。
      if (left === undefined || right === undefined) {
        out.push({
          path: pathOf([...segments, name]),
          segments: [...segments, name],
          change: changeKindOf(left, right),
        });
        continue;
      }
      walkDiff(left, right, [...segments, name], out);
    }
    if (out.length > startIndex) return;
    return;
  }
  if (before === undefined && afterNamed !== undefined) {
    for (const item of afterNamed) {
      const name = String(item.name);
      out.push({ path: pathOf([...segments, name]), segments: [...segments, name], change: 'add' });
    }
    if (out.length > startIndex) return;
  }
  if (after === undefined && beforeNamed !== undefined) {
    for (const item of beforeNamed) {
      const name = String(item.name);
      out.push({
        path: pathOf([...segments, name]),
        segments: [...segments, name],
        change: 'remove',
      });
    }
    if (out.length > startIndex) return;
  }
  if (canonicalJson(before) === canonicalJson(after)) return;
  out.push({
    path: pathOf(segments),
    segments: [...segments],
    change: changeKindOf(before, after),
  });
}

function descend(cursor: unknown, segment: string): unknown {
  if (Array.isArray(cursor)) {
    return cursor.find((item) => isRecord(item) && item.name === segment);
  }
  if (isRecord(cursor)) {
    return Object.hasOwn(cursor, segment) ? cursor[segment] : undefined;
  }
  return undefined;
}

/** 读指定段路径的值（`existed=false` 表示路径不存在；值为 undefined 的键视为存在）。 */
export function getConfigValueAtPath(
  root: unknown,
  segments: readonly string[],
): { value: unknown; existed: boolean } {
  let cursor: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(cursor)) {
      const entry = cursor.find((item) => isRecord(item) && item.name === segment);
      if (entry === undefined) return { value: undefined, existed: false };
      cursor = entry;
      continue;
    }
    if (!isRecord(cursor)) return { value: undefined, existed: false };
    if (!Object.hasOwn(cursor, segment)) return { value: undefined, existed: false };
    cursor = cursor[segment];
  }
  return { value: cursor, existed: true };
}

interface Slot {
  container: Record<string, unknown> | unknown[];
  key: string;
}

function slotAt(root: unknown, segments: readonly string[]): Slot | undefined {
  const key = segments[segments.length - 1];
  if (key === undefined) return undefined;
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (segment === undefined) return undefined;
    cursor = descend(cursor, segment);
  }
  if (Array.isArray(cursor) || isRecord(cursor)) return { container: cursor, key };
  return undefined;
}

/** base 里该 name 在数组中的原始下标（用于把删除的 entry 按原位插回）。 */
function indexInBaseArray(base: unknown, segments: readonly string[]): number | undefined {
  const name = segments[segments.length - 1];
  if (name === undefined) return undefined;
  let cursor: unknown = base;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (segment === undefined) return undefined;
    cursor = descend(cursor, segment);
  }
  if (!Array.isArray(cursor)) return undefined;
  const index = cursor.findIndex((item) => isRecord(item) && item.name === name);
  return index < 0 ? undefined : index;
}

function setConfigValueAtPath(
  root: unknown,
  segments: readonly string[],
  value: unknown,
  base: unknown,
): void {
  const slot = slotAt(root, segments);
  if (slot === undefined) return;
  const { container, key } = slot;
  if (!Array.isArray(container)) {
    container[key] = value;
    return;
  }
  const index = container.findIndex((item) => isRecord(item) && item.name === key);
  if (index >= 0) {
    container[index] = value;
    return;
  }
  // 缺失（原本被删掉的 entry 要插回来）：按 base 里的原始位置还原，避免把插件顺序改到末尾
  // （插件加载顺序有语义）。
  const baseIndex = indexInBaseArray(base, segments);
  const at = baseIndex === undefined ? container.length : Math.min(baseIndex, container.length);
  container.splice(at, 0, value);
}

function removeConfigValueAtPath(root: unknown, segments: readonly string[]): void {
  const slot = slotAt(root, segments);
  if (slot === undefined) return;
  const { container, key } = slot;
  if (!Array.isArray(container)) {
    delete container[key];
    return;
  }
  const index = container.findIndex((item) => isRecord(item) && item.name === key);
  if (index >= 0) container.splice(index, 1);
}

/**
 * 遮蔽：把 `next` 里指定段路径的值换成 `base` 里生效中的值（base 没有 ⇒ 从 next 删除）。
 * 返回新对象，不改入参。
 */
export function revertPathsInConfig<T>(
  next: T,
  base: unknown,
  paths: ReadonlyArray<readonly string[]>,
): T {
  const masked = structuredClone(next) as unknown;
  for (const segments of paths) {
    const target = getConfigValueAtPath(base, segments);
    if (target.existed) {
      setConfigValueAtPath(masked, segments, structuredClone(target.value), base);
    } else {
      removeConfigValueAtPath(masked, segments);
    }
  }
  return masked as T;
}
