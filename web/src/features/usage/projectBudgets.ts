import { useSyncExternalStore } from "react";
import { formatTokenCount, formatUsd } from "../../lib/format";
import { estimateCost } from "./pricingSnapshot";
import {
  UNKNOWN_MODEL_LABEL,
  totalsSum,
  type UsageSessionInput,
  type UsageTotals
} from "./usageAggregations";
import { countsAsMessage } from "./usageCalendar";

/**
 * 项目月度预算（Issue #503）——按本机单个项目设置 USD 月度预算，只存在本机。
 *
 * 口径：
 * - 「本月」= 本地自然月（当月 1 日 00:00 至下月 1 日 00:00，左闭右开）；
 * - 成本按 `(projectLabel, model)` 分桶后逐模型 `estimateCost` 求和（自定义价
 *   优先），绝不用月合计乘「某均价」；
 * - 有未定价模型时照实标记 `hasUnknownCost` / `unknownTokens`，已定价部分照常
 *   计入 `spentUsd`，不把未知价当 0，也不把它当成 100%；
 * - `over = spentUsd > budgetUsd`，`remainingUsd` 可以为负。
 *
 * 存储形状：`localStorage["cca-project-budgets-v1"] = { budgets: { [label]: usd } }`。
 * 非法条目（非有限正数、空 label）逐条丢弃；整份 JSON 坏掉当作没有预算；
 * label 是用户输入，映射用 null 原型，避免 `__proto__` 之类的键碰到对象原型。
 */

export type ProjectBudgetsState = {
  /** 项目 label（与擂台 / 卡片同一键）→ 月度预算 USD。只含通过校验的条目。 */
  budgets: Record<string, number>;
};

/** 全站唯一的持久化键。 */
export const PROJECT_BUDGETS_STORAGE_KEY = "cca-project-budgets-v1";

/** 空状态是**新对象**：调用方修改前必须先复制，不能共享引用。 */
export function emptyProjectBudgets(): ProjectBudgetsState {
  return { budgets: Object.create(null) as Record<string, number> };
}

function isValidBudgetAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * 整份持久化结构的校验。坏 JSON / 非对象 / 缺 `budgets` 一律回退为空；
 * 每个条目独立校验，坏一条不影响其它条。
 */
export function sanitizeProjectBudgets(raw: unknown): ProjectBudgetsState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return emptyProjectBudgets();
  }
  const source = (raw as Record<string, unknown>).budgets;
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    return emptyProjectBudgets();
  }

  const budgets = Object.create(null) as Record<string, number>;
  for (const [rawLabel, rawUsd] of Object.entries(source as Record<string, unknown>)) {
    const label = rawLabel.trim();
    if (label === "") continue;
    if (!isValidBudgetAmount(rawUsd)) continue;
    budgets[label] = rawUsd;
  }
  return { budgets };
}

/**
 * 取本机存储；Node / SSR / Playwright 收集阶段没有 `localStorage`，此时返回
 * null，调用方把它当作「没有预算」。不能在默认参数里直接写 `localStorage`
 * ——默认参数在函数调用时求值，Node 下会抛 `ReferenceError`。
 */
function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 读取持久化状态；缺失 / 坏 JSON / 存储不可读都回退为空。 */
export function loadProjectBudgets(
  storage?: Pick<Storage, "getItem">
): ProjectBudgetsState {
  const target = storage ?? getLocalStorage();
  if (target === null) return emptyProjectBudgets();
  try {
    const raw = target.getItem(PROJECT_BUDGETS_STORAGE_KEY);
    if (!raw) return emptyProjectBudgets();
    return sanitizeProjectBudgets(JSON.parse(raw));
  } catch {
    return emptyProjectBudgets();
  }
}

let current: ProjectBudgetsState | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** 当前预算；同一个状态返回同一个对象引用，直到它变化。 */
export function getProjectBudgets(): ProjectBudgetsState {
  current ??= loadProjectBudgets();
  return current;
}

export function subscribeProjectBudgets(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function commit(next: ProjectBudgetsState): ProjectBudgetsState {
  current = next;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(PROJECT_BUDGETS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 存储不可写时内存值仍然生效，与其它本机偏好同一条降级路径。
    }
  }
  notify();
  return next;
}

/**
 * 保存 / 覆盖一个项目的月度预算。空 label 或非法金额不改任何状态并返回 false；
 * 同一 label 再次保存即覆盖。
 */
export function setProjectBudget(label: string, usd: number): boolean {
  const id = label.trim();
  if (id === "" || !isValidBudgetAmount(usd)) return false;
  const budgets = Object.create(null) as Record<string, number>;
  for (const [key, value] of Object.entries(getProjectBudgets().budgets)) {
    budgets[key] = value;
  }
  budgets[id] = usd;
  commit({ budgets });
  return true;
}

/** 删除一个项目的月度预算；没有该项目时是空操作。 */
export function clearProjectBudget(label: string): ProjectBudgetsState {
  const id = label.trim();
  const state = getProjectBudgets();
  if (!Object.prototype.hasOwnProperty.call(state.budgets, id)) return state;
  const budgets = Object.create(null) as Record<string, number>;
  for (const [key, value] of Object.entries(state.budgets)) {
    if (key !== id) budgets[key] = value;
  }
  return commit({ budgets });
}

/** React 订阅入口：三处表面共用同一份内存状态。 */
export function useProjectBudgets(): ProjectBudgetsState {
  return useSyncExternalStore(
    subscribeProjectBudgets,
    getProjectBudgets,
    getProjectBudgets
  );
}

/** 输入框校验：正数、最多两位小数。返回规范化后的美元数或就地可读的错误。 */
export function parseProjectBudgetInput(
  raw: string
): { ok: true; usd: number } | { ok: false; error: string } {
  const text = raw.trim();
  if (text === "") {
    return { ok: false, error: "请输入大于 0 的预算金额" };
  }
  const cleaned = text.replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, error: "预算必须是大于 0 的数字" };
  }
  const fraction = cleaned.split(".")[1] ?? "";
  if (fraction.length > 2) {
    return { ok: false, error: "最多保留两位小数" };
  }
  const usd = Number(cleaned);
  if (!Number.isFinite(usd) || usd <= 0) {
    return { ok: false, error: "预算必须是大于 0 的数字" };
  }
  return { ok: true, usd };
}

/** 一个项目的月度预算状态。 */
export type ProjectBudgetStatus = {
  projectLabel: string;
  budgetUsd: number;
  /** 本月已定价部分的估算成本（USD）。 */
  spentUsd: number;
  /** 本月有未收录定价的模型：spentUsd 只是已定价部分。 */
  hasUnknownCost: boolean;
  /** 未收录定价的模型的 token 数。 */
  unknownTokens: number;
  /** spentUsd / budgetUsd（可能 > 1）。 */
  ratio: number;
  /** 是否已超预算：spentUsd > budgetUsd。 */
  over: boolean;
  /** 预算余额；超预算时为负。 */
  remainingUsd: number;
  /** 本地自然月起点（含）。 */
  monthStart: number;
  /** 下月 1 日 00:00（不含）。 */
  monthEnd: number;
};

/** 本地自然月的左闭右开区间。与 `dayStartOf` 同一本地日历几何。 */
export function monthRangeOf(now: number): { monthStart: number; monthEnd: number } {
  const date = new Date(now);
  return {
    monthStart: new Date(date.getFullYear(), date.getMonth(), 1).getTime(),
    monthEnd: new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime()
  };
}

/**
 * `buildProjectBudgetStatus` 接受状态对象或裸 budgets 映射，方便调用方直接
 * 传 `useProjectBudgets()` 的结果，也方便纯函数单测直接传 `{ [label]: usd }`。
 */
export type ProjectBudgetsInput =
  | ProjectBudgetsState
  | Readonly<Record<string, number>>;

function budgetsMapOf(input: ProjectBudgetsInput): Readonly<Record<string, number>> {
  if (typeof input !== "object" || input === null) return {};
  const candidate = input as Record<string, unknown>;
  const nested = candidate.budgets;
  if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
    return nested as Readonly<Record<string, number>>;
  }
  return candidate as Readonly<Record<string, number>>;
}

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function addUsage(target: UsageTotals, usage: {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}): void {
  target.input += usage.inputTokens ?? 0;
  target.output += usage.outputTokens ?? 0;
  target.cacheCreation += usage.cacheCreationTokens ?? 0;
  target.cacheRead += usage.cacheReadTokens ?? 0;
}

/**
 * 每个设了预算的项目的本月状态。没有预算的项目不进结果；窗口外的记录不参与
 * 计算；`sourceTotals` 不参与——项目来源只认 `input.projectLabel`。
 *
 * 只依赖 `inputs`、`budgets`、`now`（外加 `estimateCost` 读取的自定义价，调用方
 * 在 React 里把 `useCustomPricing()` 放进 memo 依赖即可重算）。
 */
export function buildProjectBudgetStatus(
  inputs: readonly UsageSessionInput[],
  budgets: ProjectBudgetsInput,
  now: number = Date.now()
): ProjectBudgetStatus[] {
  const map = budgetsMapOf(budgets);
  const labels: string[] = [];
  for (const [label, value] of Object.entries(map)) {
    if (label.trim() === "") continue;
    if (!isValidBudgetAmount(value)) continue;
    labels.push(label);
  }
  if (labels.length === 0) return [];

  const labelSet = new Set(labels);
  const { monthStart, monthEnd } = monthRangeOf(now);
  const byProject = new Map<string, Map<string, UsageTotals>>();
  for (const label of labels) byProject.set(label, new Map());

  for (const input of inputs) {
    const label = input.projectLabel;
    if (!labelSet.has(label)) continue;
    const models = byProject.get(label)!;
    for (const record of input.records) {
      if (record.timestamp < monthStart || record.timestamp >= monthEnd) continue;
      if (!countsAsMessage(record)) continue;
      const usage = record.usage;
      if (!usage) continue;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let totals = models.get(model);
      if (!totals) {
        totals = emptyTotals();
        models.set(model, totals);
      }
      addUsage(totals, usage);
    }
  }

  return labels.map((projectLabel): ProjectBudgetStatus => {
    const budgetUsd = map[projectLabel]!;
    let spentUsd = 0;
    let hasUnknownCost = false;
    let unknownTokens = 0;
    for (const [model, totals] of byProject.get(projectLabel)!) {
      const estimate = estimateCost(totals, model);
      if ("unknownModel" in estimate) {
        hasUnknownCost = true;
        unknownTokens += totalsSum(totals);
      } else {
        spentUsd += estimate.usd;
      }
    }
    return {
      projectLabel,
      budgetUsd,
      spentUsd,
      hasUnknownCost,
      unknownTokens,
      ratio: spentUsd / budgetUsd,
      over: spentUsd > budgetUsd,
      remainingUsd: budgetUsd - spentUsd,
      monthStart,
      monthEnd
    };
  });
}

// ---------------------------------------------------------------------------
// 三处表面共用的文案（口径一致，不在各面板里各写一份）
// ---------------------------------------------------------------------------

/** 参与本月成本的模型全部未收录定价：进度不可计算，不能当成 0%。 */
export function isBudgetFullyUnpriced(status: ProjectBudgetStatus): boolean {
  return status.hasUnknownCost && status.spentUsd <= 0;
}

/** 超预算的可见文字：只给「超出多少」的事实，不着红。 */
export function budgetOverText(status: ProjectBudgetStatus): string {
  return `超预算 · 超出 ${formatUsd(Math.max(0, -status.remainingUsd))}`;
}

/** 整数百分比文本（`45%`；超预算照实 `133%`）。 */
export function budgetPercentLabel(status: ProjectBudgetStatus): string {
  return `${Math.round(status.ratio * 100)}%`;
}

/** 卡片的「已花 / 预算」读数：全部未定价时不印 $0.00 假零。 */
export function budgetAmountsText(status: ProjectBudgetStatus): string {
  if (isBudgetFullyUnpriced(status)) {
    return `未定价 / ${formatUsd(status.budgetUsd)}`;
  }
  return `${formatUsd(status.spentUsd)} / ${formatUsd(status.budgetUsd)}`;
}

/** 完整句（卡片 / 热点行 title / aria-label 用）。 */
export function budgetAriaText(status: ProjectBudgetStatus): string {
  if (isBudgetFullyUnpriced(status)) {
    return `本月预算 ${formatUsd(status.budgetUsd)}，未定价，无法计算进度`;
  }
  const parts = [
    `本月预算 ${formatUsd(status.budgetUsd)}`,
    `已花 ${formatUsd(status.spentUsd)}`,
    budgetPercentLabel(status)
  ];
  if (status.hasUnknownCost) {
    parts.push(
      `另有约 ${formatTokenCount(status.unknownTokens)} token 未收录定价，仅计已定价部分`
    );
  }
  if (status.over) {
    parts.push(`超预算，超出 ${formatUsd(Math.max(0, -status.remainingUsd))}`);
  }
  return parts.join("，");
}

/** 擂台行内紧凑读数。 */
export function budgetCompactText(status: ProjectBudgetStatus): string {
  if (isBudgetFullyUnpriced(status)) {
    return `本月预算 ${formatUsd(status.budgetUsd)} · 未定价`;
  }
  if (status.over) return budgetOverText(status);
  return `本月预算 ${formatUsd(status.budgetUsd)} · ${budgetPercentLabel(status)}${
    status.hasUnknownCost ? " · 仅计已定价部分" : ""
  }`;
}

/** 成本热点行标签旁的紧凑状态。 */
export function budgetHeatmapMark(status: ProjectBudgetStatus): string {
  if (isBudgetFullyUnpriced(status)) return "预算 未定价";
  if (status.over) return "超预算";
  return `预算 ${budgetPercentLabel(status)}`;
}

// ---------------------------------------------------------------------------
// 测试钩子（只给测试用；生产代码不调用）
// ---------------------------------------------------------------------------

/** 清空内存状态与持久化副本，让下一条用例从「没有预算」开始。 */
export function resetProjectBudgetsForTest(): void {
  current = emptyProjectBudgets();
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(PROJECT_BUDGETS_STORAGE_KEY);
    } catch {
      // 忽略存储失败。
    }
  }
  notify();
}

/** 直接设置内存状态（可传原始 JSON 形状，内部照样逐条校验）；不写存储。 */
export function __setProjectBudgetsForTest(raw: unknown): void {
  current = sanitizeProjectBudgets(raw);
  notify();
}

/** 从 localStorage 重新读一次（用于「坏存储回退」用例），不清理存储。 */
export function __reloadProjectBudgetsForTest(): void {
  current = loadProjectBudgets();
  notify();
}
