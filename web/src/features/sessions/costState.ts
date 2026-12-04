/**
 * `cost-state` 记录的解析层（Issue #422 · 成本口径分层）。
 *
 * 只回答一个问题：**产生这段会话的工具自己写下的成本总额是多少。** 它由工具
 * 写入，我们不知道它怎么算；本模块不做任何折算、不与 `estimateCost` 合并、
 * 也不跨会话相加。
 *
 * 三条口径（设计规格 §0.5，测试逐条钉死）：
 *
 * - `totalCostUSD` 必须是有限、`>= 0` 的数字。缺失 / 字符串 / `NaN` /
 *   `Infinity` / 负数都视为「这条不可用」，返回 `null`，由调用方计
 *   `unreadable`。**不可用 ≠ 0**：0 是「真的花了 0 元」。
 * - 同一文件里的多条 `cost-state` 是**累计快照**，不是增量。解析器只保留
 *   文件顺序里最后一条**有效**记录；最后一条不可用时退回更早的有效值。
 * - `modelUsage` **不解析、不保留**。它是模型 id 与调用明细（会话内容），
 *   不得进入任何 UI 模型、DOM、`title`、`aria-label` 或导出。
 */

export type CostStateRecord = {
  /** 文件顺序里**最后一条有效快照**的 totalCostUSD（USD）。不是求和。 */
  totalCostUSD: number;
  /**
   * 这条 `cost-state` 记录**被写下**的事件时刻（ms）；缺失 / 非法为 null。
   *
   * 它与 `startTime` 是两个不同的东西：`startTime` 是这段用量的起点，本字段
   * 是写入快照的那一刻。界面的「写入于 {HH:mm}」只能用它，**不得**回退到
   * `startTime`——那会把「谁写下的」显示成「什么时候开始计费」。
   */
  timestamp: number | null;
  /** 该快照的 startTime（ms）；缺失 / 非法为 null。仅诊断用，不渲染。 */
  startTime: number | null;
  /** 工具自己的标记：总额可能没有包含未定价模型。缺失按 false。 */
  hasUnknownModelCost: boolean;
  /** 读到几条有效快照（诊断 / 测试用，不渲染）。 */
  snapshots: number;
  /** 读到但不可用的记录数（缺总额 / 非有限 / 负数）。 */
  unreadable: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 数字（ms）或可被 `Date.parse` 的字符串；非法 / 缺失为 null，绝不抛错。 */
function startTimeOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * 这条 `cost-state` 记录自身的事件时刻。
 *
 * 首选调用方注入的时间戳（解析器的 `eventTimestamp`，与它给其它事件用的是
 * 同一套 `timestamp()` 规则）；解析器目前传 `null` 时，回退到记录自己的
 * `timestamp` 字段——两者是同一个时刻，不是 `startTime`。缺失 / 非法为 null，
 * 界面据此省略「写入于」子句，而不是写「写入于 —」。
 */
function eventTimestampOf(
  value: Record<string, unknown>,
  injected: number | null
): number | null {
  if (typeof injected === "number" && Number.isFinite(injected)) return injected;
  return startTimeOf(value.timestamp);
}

/**
 * 解析一条 `cost-state`；不可用时返回 `null`，并让调用方累加 `unreadable`。
 *
 * 第二个参数是这条记录自身的事件时间戳；`startTime` **不从它回退**——规格
 * 要求「缺失就是 null」，用事件时间顶替会把「不知道」伪装成一个读数（界面上
 * 「写入于」另用记录自己的 timestamp）。
 */
export function parseCostState(value: unknown, timestamp: number | null): CostStateRecord | null {
  if (!isRecord(value)) return null;

  const total = value.totalCostUSD;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return null;

  return {
    totalCostUSD: total,
    timestamp: eventTimestampOf(value, timestamp),
    startTime: startTimeOf(value.startTime),
    // 只认严格 `true`；缺失 / 非布尔按 false，且**不从 modelUsage 推断**。
    hasUnknownModelCost: value.hasUnknownModelCost === true,
    snapshots: 1,
    unreadable: 0
  };
}
