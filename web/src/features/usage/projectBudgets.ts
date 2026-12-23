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
 * 项目月度预算（Issue #503 / #531）——按本机单个项目设置 USD 月度预算，只存在本机。
 *
 * 口径：
 * - 「本月」= 本地自然月（当月 1 日 00:00 至下月 1 日 00:00，左闭右开）；
 * - 成本按 `(projectLabel, model)` 分桶后逐模型 `estimateCost` 求和（自定义价
 *   优先），绝不用月合计乘「某均价」；
 * - 有未定价模型时照实标记 `hasUnknownCost` / `unknownTokens`，已定价部分照常
 *   计入 `spentUsd`，不把未知价当 0，也不把它当成 100%；
 * - `over = spentUsd > budgetUsd`，`remainingUsd` 可以为负。
 *
 * 存储 v2（Issue #531）：`localStorage["cca-project-budgets-v2"]` =
 * `{ version: 2, defaults: { [label]: usd }, months: { "YYYY-MM": { [label]: usd | null } } }`。
 * - `defaults` 是旧版 v1 迁移过来的默认预算，对「没有更近覆盖的月份」生效；
 * - `months` 是按月覆盖：`usd` 从该月起生效并结转到以后月份，`null` 是
 *   「从该月起清除预算」的墓碑（过去月份仍保留当时的预算）；
 * - 旧键 `cca-project-budgets-v1`（`{ budgets: { [label]: usd } }`）只读兼容：
 *   v2 缺失或坏掉时把旧数据迁成 `defaults`（旧预算对所有无覆盖月份生效），
 *   不删除旧键；
 * - 非法条目（非有限正数、空 label、非法月份键）逐条丢弃；整份 JSON 坏掉
 *   当作没有预算；label 是用户输入，映射用 null 原型，避免 `__proto__`
 *   之类的键碰到对象原型。
 */

export type ProjectBudgetMonths = Record<string, Record<string, number | null>>;

export type ProjectBudgetsState = {
  version: 2;
  /** 项目 label → 默认月度预算 USD；只含通过校验的条目。 */
  defaults: Record<string, number>;
  /** `YYYY-MM` → 项目 label → 当月生效的覆盖值（正数）或清除墓碑（null）。 */
  months: ProjectBudgetMonths;
};

/** 旧版 v1 状态形状（只用于读取迁移与测试兼容）。 */
export type LegacyProjectBudgetsState = {
  budgets: Record<string, number>;
};

/** v2 持久化键（全站唯一）。 */
export const PROJECT_BUDGETS_STORAGE_KEY = "cca-project-budgets-v2";

/** 旧版 v1 持久化键：只读迁移，不删除、不再写入。 */
export const LEGACY_PROJECT_BUDGETS_STORAGE_KEY = "cca-project-budgets-v1";

const MONTH_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 空状态是**新对象**：调用方修改前必须先复制，不能共享引用。 */
export function emptyProjectBudgets(): ProjectBudgetsState {
  return {
    version: 2,
    defaults: Object.create(null) as Record<string, number>,
    months: Object.create(null) as ProjectBudgetMonths
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidBudgetAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** 校验并复制一份 `{ [label]: usd }`；非法条目逐条丢弃。 */
function sanitizeBudgetMap(source: unknown): Record<string, number> {
  const budgets = Object.create(null) as Record<string, number>;
  if (!isPlainRecord(source)) return budgets;
  for (const [rawLabel, rawUsd] of Object.entries(source)) {
    const label = rawLabel.trim();
    if (label === "") continue;
    if (!isValidBudgetAmount(rawUsd)) continue;
    budgets[label] = rawUsd;
  }
  return budgets;
}

/** 校验按月覆盖表：月份键必须合法，内层只保留正数与 null 墓碑。 */
function sanitizeMonths(source: unknown): ProjectBudgetMonths {
  const months = Object.create(null) as ProjectBudgetMonths;
  if (!isPlainRecord(source)) return months;
  for (const [monthKey, rawInner] of Object.entries(source)) {
    if (!MONTH_KEY_PATTERN.test(monthKey)) continue;
    if (!isPlainRecord(rawInner)) continue;
    const inner = Object.create(null) as Record<string, number | null>;
    for (const [rawLabel, rawValue] of Object.entries(rawInner)) {
      const label = rawLabel.trim();
      if (label === "") continue;
      if (rawValue === null) {
        inner[label] = null;
        continue;
      }
      if (!isValidBudgetAmount(rawValue)) continue;
      inner[label] = rawValue;
    }
    if (Object.keys(inner).length > 0) months[monthKey] = inner;
  }
  return months;
}

/**
 * 整份持久化结构的校验。坏 JSON / 非对象一律回退为空；每个条目独立校验，
 * 坏一条不影响其它条。为兼容旧调用，也接受 `{ budgets: {...} }`（转为 defaults）。
 */
export function sanitizeProjectBudgets(raw: unknown): ProjectBudgetsState {
  if (!isPlainRecord(raw)) return emptyProjectBudgets();

  const hasV2Fields =
    raw.version === 2 || "defaults" in raw || "months" in raw;
  if (!hasV2Fields) {
    // 旧版 `{ budgets }` 形状（只用于测试钩子 / 迁移兼容）。
    if ("budgets" in raw) {
      return {
        version: 2,
        defaults: sanitizeBudgetMap(raw.budgets),
        months: Object.create(null) as ProjectBudgetMonths
      };
    }
    return emptyProjectBudgets();
  }
  if ("version" in raw && raw.version !== 2) return emptyProjectBudgets();

  return {
    version: 2,
    defaults: sanitizeBudgetMap(raw.defaults),
    months: sanitizeMonths(raw.months)
  };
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

/** 尝试把 v2 键的原始文本解析成状态；缺失或坏掉返回 null（交给 v1 迁移）。 */
function parseStoredV2(raw: string | null): ProjectBudgetsState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const hasV2Shape =
    parsed.version === 2 || "defaults" in parsed || "months" in parsed;
  if (!hasV2Shape) return null;
  if ("version" in parsed && parsed.version !== 2) return null;
  return sanitizeProjectBudgets(parsed);
}

/** 读取旧版 v1 键并转成 v2 状态（旧数据成为 defaults）；坏掉返回 null。 */
function parseStoredLegacy(raw: string | null): ProjectBudgetsState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (!isPlainRecord(parsed.budgets)) return null;
  return sanitizeProjectBudgets({ budgets: parsed.budgets });
}

/**
 * 读取持久化状态：先读 v2；缺失或坏掉时读旧版 v1 并迁移为 defaults（旧键
 * 保持只读、不删除）；都不可用回退为空。
 */
export function loadProjectBudgets(
  storage?: Pick<Storage, "getItem">
): ProjectBudgetsState {
  const target = storage ?? getLocalStorage();
  if (target === null) return emptyProjectBudgets();
  try {
    const v2 = parseStoredV2(target.getItem(PROJECT_BUDGETS_STORAGE_KEY));
    if (v2 !== null) return v2;
    const legacy = parseStoredLegacy(
      target.getItem(LEGACY_PROJECT_BUDGETS_STORAGE_KEY)
    );
    if (legacy !== null) return legacy;
    return emptyProjectBudgets();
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

/** 本地自然月的 `YYYY-MM` 键。 */
export function monthKeyOf(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * `buildProjectBudgetStatus` / `effectiveBudgetFor` 接受 v2 状态、旧版
 * `{ budgets }` 形状或裸 `{ label: usd }` 映射，方便调用方直接传
 * `useProjectBudgets()` 的结果，也方便纯函数单测直接传 `{ [label]: usd }`。
 */
export type ProjectBudgetsInput =
  | ProjectBudgetsState
  | LegacyProjectBudgetsState
  | Readonly<Record<string, number>>;

/** 把任意兼容输入归一成 v2 状态；裸映射视为 defaults。 */
function normalizeBudgetsInput(input: ProjectBudgetsInput): ProjectBudgetsState {
  if (!isPlainRecord(input)) return emptyProjectBudgets();
  const record = input as Record<string, unknown>;
  if (
    record.version === 2 ||
    "defaults" in record ||
    "months" in record ||
    "budgets" in record
  ) {
    return sanitizeProjectBudgets(record);
  }
  // 裸映射 `{ label: usd }`：作为默认预算（等价于旧版全月生效）。
  const defaults = Object.create(null) as Record<string, number>;
  for (const [label, value] of Object.entries(record)) {
    if (label.trim() === "") continue;
    if (!isValidBudgetAmount(value)) continue;
    defaults[label] = value;
  }
  return {
    version: 2,
    defaults,
    months: Object.create(null) as ProjectBudgetMonths
  };
}

/** 在已归一化的状态里取某项目某月（`YYYY-MM`）的生效预算。 */
function effectiveBudgetInState(
  state: ProjectBudgetsState,
  label: string,
  monthKey: string
): number | null {
  let bestKey: string | null = null;
  for (const key of Object.keys(state.months)) {
    if (key > monthKey) continue;
    const inner = state.months[key];
    if (!inner || !Object.prototype.hasOwnProperty.call(inner, label)) continue;
    if (bestKey === null || key > bestKey) bestKey = key;
  }
  if (bestKey !== null) {
    const value = state.months[bestKey][label];
    return value === null ? null : value;
  }
  if (!Object.prototype.hasOwnProperty.call(state.defaults, label)) return null;
  const fallback = state.defaults[label];
  return isValidBudgetAmount(fallback) ? fallback : null;
}

/**
 * 生效规则：在 `months` 中取 `key <= monthKey` 的最近一个有该 label 的月份；
 * 数值 → 该值，null → 无预算；都没有 → `defaults[label]`（无则无预算）。
 * 即预算从设定月起生效并结转到以后月份，过去月份保留当时的预算；清除（写
 * null）从当月起生效，过去月份仍显示当时预算。
 */
export function effectiveBudgetFor(
  state: ProjectBudgetsInput,
  label: string,
  monthKey: string
): number | null {
  const normalized = normalizeBudgetsInput(state);
  return effectiveBudgetInState(normalized, label.trim(), monthKey);
}

/** 收集某月有生效预算的 label（顺序：defaults 先、按月覆盖后）。 */
function labelsWithBudgetAt(
  state: ProjectBudgetsState,
  monthKey: string
): string[] {
  const candidates = new Set<string>();
  for (const label of Object.keys(state.defaults)) candidates.add(label);
  const monthKeys = Object.keys(state.months)
    .filter((key) => key <= monthKey)
    .sort();
  for (const key of monthKeys) {
    for (const label of Object.keys(state.months[key])) candidates.add(label);
  }
  const labels: string[] = [];
  for (const label of candidates) {
    if (effectiveBudgetInState(state, label, monthKey) !== null) labels.push(label);
  }
  return labels;
}

/**
 * 保存 / 覆盖一个项目的月度预算：写入 `months[当前本地月][label] = usd`，
 * 不修改 defaults、不追溯过去月份（从本月起生效并结转以后月份）。空 label
 * 或非法金额不改任何状态并返回 false；同一 label 再次保存即覆盖当月值。
 */
export function setProjectBudget(
  label: string,
  usd: number,
  now: number = Date.now()
): boolean {
  const id = label.trim();
  if (id === "" || !isValidBudgetAmount(usd)) return false;
  const state = getProjectBudgets();
  const monthKey = monthKeyOf(now);
  const months = Object.create(null) as ProjectBudgetMonths;
  for (const [key, inner] of Object.entries(state.months)) months[key] = inner;
  const inner = Object.create(null) as Record<string, number | null>;
  const previous = state.months[monthKey];
  if (previous) {
    for (const [key, value] of Object.entries(previous)) inner[key] = value;
  }
  inner[id] = usd;
  months[monthKey] = inner;
  commit({ version: 2, defaults: state.defaults, months });
  return true;
}

/**
 * 清除一个项目的月度预算：写入 `months[当前本地月][label] = null` 墓碑，
 * 从当月起（含以后月份）无预算，过去月份历史不变。若当前生效值本来就是
 * 无预算，则保持引用相等、不通知。
 */
export function clearProjectBudget(
  label: string,
  now: number = Date.now()
): ProjectBudgetsState {
  const id = label.trim();
  const state = getProjectBudgets();
  if (id === "") return state;
  const monthKey = monthKeyOf(now);
  if (effectiveBudgetInState(state, id, monthKey) === null) return state;

  const months = Object.create(null) as ProjectBudgetMonths;
  for (const [key, inner] of Object.entries(state.months)) months[key] = inner;
  const inner = Object.create(null) as Record<string, number | null>;
  const previous = state.months[monthKey];
  if (previous) {
    for (const [key, value] of Object.entries(previous)) inner[key] = value;
  }
  inner[id] = null;
  months[monthKey] = inner;
  return commit({ version: 2, defaults: state.defaults, months });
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

/** 把一条记录按 `(project, model)` 累加进桶；两条时间口径共用这一处。 */
function accumulateRecord(
  models: Map<string, UsageTotals>,
  record: UsageSessionInput["records"][number]
): void {
  if (!countsAsMessage(record)) return;
  const usage = record.usage;
  if (!usage) return;
  const model = record.model ?? UNKNOWN_MODEL_LABEL;
  let totals = models.get(model);
  if (!totals) {
    totals = emptyTotals();
    models.set(model, totals);
  }
  addUsage(totals, usage);
}

/** 逐模型 `estimateCost` 求和（自定义价优先）；已定价 / 未定价分列。 */
function summarizeModels(models: ReadonlyMap<string, UsageTotals> | undefined): {
  spentUsd: number;
  hasUnknownCost: boolean;
  unknownTokens: number;
} {
  let spentUsd = 0;
  let hasUnknownCost = false;
  let unknownTokens = 0;
  if (!models) return { spentUsd, hasUnknownCost, unknownTokens };
  for (const [model, totals] of models) {
    const estimate = estimateCost(totals, model);
    if ("unknownModel" in estimate) {
      hasUnknownCost = true;
      unknownTokens += totalsSum(totals);
    } else {
      spentUsd += estimate.usd;
    }
  }
  return { spentUsd, hasUnknownCost, unknownTokens };
}

/**
 * 每个有生效预算的项目的本月状态。没有生效预算的项目不进结果；窗口外的
 * 记录不参与计算；`sourceTotals` 不参与——项目来源只认 `input.projectLabel`。
 * 预算取 `now` 所在月的生效预算（旧 v1 迁移数据成为 defaults，全月生效）。
 *
 * 只依赖 `inputs`、`budgets`、`now`（外加 `estimateCost` 读取的自定义价，调用方
 * 在 React 里把 `useCustomPricing()` 放进 memo 依赖即可重算）。
 */
export function buildProjectBudgetStatus(
  inputs: readonly UsageSessionInput[],
  budgets: ProjectBudgetsInput,
  now: number = Date.now()
): ProjectBudgetStatus[] {
  const state = normalizeBudgetsInput(budgets);
  const monthKey = monthKeyOf(now);
  const labels = labelsWithBudgetAt(state, monthKey);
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
      accumulateRecord(models, record);
    }
  }

  return labels.map((projectLabel): ProjectBudgetStatus => {
    const budgetUsd = effectiveBudgetInState(state, projectLabel, monthKey)!;
    const { spentUsd, hasUnknownCost, unknownTokens } = summarizeModels(
      byProject.get(projectLabel)
    );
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

/** 历史里的一个自然月读数。 */
export type ProjectBudgetMonthPoint = {
  monthKey: string;
  monthStart: number;
  monthEnd: number;
  /** 该月生效预算；无预算时 null（不印 $0.00 假零）。 */
  budgetUsd: number | null;
  /** 该月已定价部分的估算成本（USD）。 */
  spentUsd: number;
  hasUnknownCost: boolean;
  unknownTokens: number;
  /** 仅当有预算且 spentUsd > budgetUsd。 */
  over: boolean;
  /** 仅当有预算时给出；无预算为 null。 */
  ratio: number | null;
  /** 仅当有预算时给出；超预算为负。 */
  remainingUsd: number | null;
};

export type ProjectBudgetHistory = {
  projectLabel: string;
  /** 最近月份在前（倒序）：`months[0]` 是 `now` 所在月。 */
  months: ProjectBudgetMonthPoint[];
};

/**
 * 项目月度预算历史（Issue #531）：返回最近 `monthCount` 个本地自然月（含
 * 当月），**最近月份在前**（倒序，`months[0]` 即当月，便于卡片从上往下读）。
 * 未来月份不参与；成本口径与 `buildProjectBudgetStatus` 完全共用同一套
 * `(project, model)` 分桶 + `estimateCost` + `countsAsMessage`（自定义价优先）。
 *
 * 只对 `inputs` 中出现、且窗口内至少一个月有生效预算的项目返回历史；没有
 * 预算的项目不显示假的 $0 历史。清除墓碑（null）会让当月及以后显示无预算，
 * 但过去月份仍按当时生效的预算保留。
 */
export function buildProjectBudgetHistory(
  inputs: readonly UsageSessionInput[],
  budgets: ProjectBudgetsInput,
  now: number = Date.now(),
  monthCount: number = 6
): ProjectBudgetHistory[] {
  const state = normalizeBudgetsInput(budgets);
  const count = Number.isFinite(monthCount)
    ? Math.max(1, Math.floor(monthCount))
    : 6;
  const base = new Date(now);

  // 倒序生成月份（offset 0 = 当月），每项带本地自然月左闭右开区间。
  const monthSlots = Array.from({ length: count }, (_, offset) => {
    const date = new Date(base.getFullYear(), base.getMonth() - offset, 1);
    const monthStart = date.getTime();
    const monthEnd = new Date(
      date.getFullYear(),
      date.getMonth() + 1,
      1
    ).getTime();
    return {
      monthKey: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`,
      monthStart,
      monthEnd
    };
  });

  const labelOrder: string[] = [];
  const seenLabels = new Set<string>();
  for (const input of inputs) {
    if (seenLabels.has(input.projectLabel)) continue;
    seenLabels.add(input.projectLabel);
    labelOrder.push(input.projectLabel);
  }
  const labels = labelOrder.filter((label) =>
    monthSlots.some(
      (slot) => effectiveBudgetInState(state, label, slot.monthKey) !== null
    )
  );
  if (labels.length === 0) return [];

  const labelSet = new Set(labels);
  const slotIndex = new Map(monthSlots.map((slot, index) => [slot.monthKey, index]));
  // projectLabel → (slot index → model → totals)
  const buckets = new Map<string, Map<number, Map<string, UsageTotals>>>();
  for (const label of labels) buckets.set(label, new Map());

  for (const input of inputs) {
    const label = input.projectLabel;
    if (!labelSet.has(label)) continue;
    const perMonth = buckets.get(label)!;
    for (const record of input.records) {
      const index = slotIndex.get(monthKeyOf(record.timestamp));
      if (index === undefined) continue;
      const slot = monthSlots[index];
      if (record.timestamp < slot.monthStart || record.timestamp >= slot.monthEnd) {
        continue;
      }
      let models = perMonth.get(index);
      if (!models) {
        models = new Map();
        perMonth.set(index, models);
      }
      accumulateRecord(models, record);
    }
  }

  return labels.map((projectLabel): ProjectBudgetHistory => {
    const perMonth = buckets.get(projectLabel)!;
    return {
      projectLabel,
      months: monthSlots.map((slot, index): ProjectBudgetMonthPoint => {
        const budgetUsd = effectiveBudgetInState(state, projectLabel, slot.monthKey);
        const { spentUsd, hasUnknownCost, unknownTokens } = summarizeModels(
          perMonth.get(index)
        );
        return {
          monthKey: slot.monthKey,
          monthStart: slot.monthStart,
          monthEnd: slot.monthEnd,
          budgetUsd,
          spentUsd,
          hasUnknownCost,
          unknownTokens,
          over: budgetUsd !== null && spentUsd > budgetUsd,
          ratio: budgetUsd === null ? null : spentUsd / budgetUsd,
          remainingUsd: budgetUsd === null ? null : budgetUsd - spentUsd
        };
      })
    };
  });
}

// ---------------------------------------------------------------------------
// 三处表面共用的文案（口径一致，不在各面板里各写一份）
// ---------------------------------------------------------------------------

/** 参与本月成本的模型全部未收录定价：进度不可计算，不能当成 0%。 */
export function isBudgetFullyUnpriced(
  status: Pick<ProjectBudgetStatus, "hasUnknownCost" | "spentUsd">
): boolean {
  return status.hasUnknownCost && status.spentUsd <= 0;
}

/** 超预算的可见文字：只给「超出多少」的事实，不着红。 */
export function budgetOverText(
  status: Pick<ProjectBudgetStatus, "remainingUsd">
): string {
  return `超预算 · 超出 ${formatUsd(Math.max(0, -status.remainingUsd))}`;
}

/** 整数百分比文本（`45%`；超预算照实 `133%`）。 */
export function budgetPercentLabel(
  status: Pick<ProjectBudgetStatus, "ratio">
): string {
  return `${Math.round(status.ratio * 100)}%`;
}

/** 卡片的「已花 / 预算」读数：全部未定价时不印 $0.00 假零。 */
export function budgetAmountsText(
  status: Pick<ProjectBudgetStatus, "hasUnknownCost" | "spentUsd" | "budgetUsd">
): string {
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
      storage.removeItem(LEGACY_PROJECT_BUDGETS_STORAGE_KEY);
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
