import { useSyncExternalStore } from "react";

/**
 * 自定义模型单价（Issue #487）——只存本机，绝不内置猜测价。
 *
 * 内置快照（`pricingSnapshot.ts`）只覆盖 Claude 的 opus / sonnet / haiku 三族。
 * Codex 用户大量使用 deepseek / glm / doubao / minimax 等第三方模型，这些模型
 * 在快照里没有价格，成本只能显示「未定价」。本模块让用户自己为**精确的模型
 * id** 填四个单价，填过的才计价，没填的仍然保持「未定价」——绝不按 0 计。
 *
 * 单位与内置快照完全同义：**USD / 百万 token**。四个字段一一对应四类计数器：
 * `input` / `output` / `cacheCreation`（= 内置的 `cacheWrite`） / `cacheRead`。
 *
 * 存储形状：`localStorage["cca-custom-pricing-v1"] = { models: { [id]: price } }`。
 * 任何一条非法记录（负数、NaN、非数字、缺字段、空 id）逐条丢弃；整份 JSON
 * 坏掉时当作「没有自定义价」，而不是让整个设置面板打不开。
 */

/** 一个模型的四类单价，USD / 百万 token。字段名与内置快照同义。 */
export type CustomModelPrice = {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
};

export type CustomPricingState = {
  /** 模型 id → 单价。只含通过校验的条目。 */
  models: Record<string, CustomModelPrice>;
};

/** 全站唯一的持久化键。 */
export const CUSTOM_PRICING_STORAGE_KEY = "cca-custom-pricing-v1";

/** 四个单价字段的固定顺序（也是设置表单里的顺序）。 */
export const CUSTOM_PRICE_KEYS = ["input", "output", "cacheCreation", "cacheRead"] as const;

export type CustomPriceKey = (typeof CUSTOM_PRICE_KEYS)[number];

/** 空状态是**新对象**：调用方修改前必须先复制，不能共享引用。 */
export function emptyCustomPricing(): CustomPricingState {
  return { models: {} };
}

/**
 * 单个模型单价的校验。返回规范化后的副本；非法（任一字段不是有限非负数）
 * 返回 null，由调用方逐条丢弃。
 */
export function sanitizeCustomModelPrice(value: unknown): CustomModelPrice | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const price: Partial<CustomModelPrice> = {};
  for (const key of CUSTOM_PRICE_KEYS) {
    const raw = source[key];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
    price[key] = raw;
  }
  return price as CustomModelPrice;
}

/**
 * 整份持久化结构的校验。坏 JSON / 非对象 / 缺 `models` 一律回退为空；
 * 每个条目独立校验，坏一条不影响其它条。
 *
 * 用 null 原型放模型表：模型 id 是用户输入，`__proto__` 之类的键不能碰到
 * 对象原型。
 */
export function sanitizeCustomPricing(raw: unknown): CustomPricingState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return emptyCustomPricing();
  }
  const source = (raw as Record<string, unknown>).models;
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    return emptyCustomPricing();
  }

  const models = Object.create(null) as Record<string, CustomModelPrice>;
  for (const [rawId, rawPrice] of Object.entries(source as Record<string, unknown>)) {
    const id = rawId.trim();
    if (id === "") continue;
    const price = sanitizeCustomModelPrice(rawPrice);
    if (price === null) continue;
    models[id] = price;
  }
  return { models };
}

/**
 * 取本机存储；Node / SSR / Playwright 收集阶段没有 `localStorage`，此时返回
 * null，调用方把它当作「没有自定义价」。不能在默认参数里直接写 `localStorage`
 * ——默认参数在函数调用时求值，Node 下会抛 `ReferenceError`，而这条路径会从
 * 纯计价函数（`estimateCost` → `priceForModel`）被触发。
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
export function loadCustomPricing(
  storage?: Pick<Storage, "getItem">
): CustomPricingState {
  const target = storage ?? getLocalStorage();
  if (target === null) return emptyCustomPricing();
  try {
    const raw = target.getItem(CUSTOM_PRICING_STORAGE_KEY);
    if (!raw) return emptyCustomPricing();
    return sanitizeCustomPricing(JSON.parse(raw));
  } catch {
    return emptyCustomPricing();
  }
}

let current: CustomPricingState | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** 当前自定义价；同一个状态返回同一个对象引用，直到它变化。 */
export function getCustomPricing(): CustomPricingState {
  current ??= loadCustomPricing();
  return current;
}

/** 精确 id 查询；没有就是 null（调用方继续回退内置快照）。 */
export function getCustomPrice(model: string): CustomModelPrice | null {
  const state = getCustomPricing();
  return Object.prototype.hasOwnProperty.call(state.models, model)
    ? state.models[model]
    : null;
}

/** 该模型是否命中自定义价（界面与导出用它标注口径）。 */
export function isCustomPriced(model: string): boolean {
  return getCustomPrice(model) !== null;
}

export function subscribeCustomPricing(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function commit(next: CustomPricingState): CustomPricingState {
  current = next;
  // Node / SSR 没有 localStorage：内存值仍然生效，只跳过持久化。
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(CUSTOM_PRICING_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 存储不可写时内存值仍然生效，与其它本机偏好同一条降级路径。
    }
  }
  notify();
  return next;
}

/**
 * 保存 / 覆盖一个模型的单价。空 id 或非法价格不改任何状态并返回 false；
 * 同一 id 再次保存即覆盖。
 */
export function setCustomPrice(model: string, price: CustomModelPrice): boolean {
  const id = model.trim();
  if (id === "") return false;
  const sanitized = sanitizeCustomModelPrice(price);
  if (sanitized === null) return false;
  commit({
    models: { ...getCustomPricing().models, [id]: sanitized }
  });
  return true;
}

/**
 * 批量替换全部自定义价（导入用）：先逐条校验，再一次提交、只通知一次订阅者。
 * 导入走这里而不是循环 `setCustomPrice`，否则 N 个模型会触发 N 次重渲染。
 */
export function replaceCustomPricing(state: CustomPricingState): CustomPricingState {
  const sanitized = sanitizeCustomPricing(state);
  return commit({ models: sanitized.models });
}

/** 删除一个模型的自定义价；没有该模型时是空操作。 */
export function removeCustomPrice(model: string): CustomPricingState {
  const state = getCustomPricing();
  if (!Object.prototype.hasOwnProperty.call(state.models, model)) return state;
  const models = Object.create(null) as Record<string, CustomModelPrice>;
  for (const [id, price] of Object.entries(state.models)) {
    if (id !== model) models[id] = price;
  }
  return commit({ models });
}

/** React 订阅入口：设置面板与所有成本读数共用同一份内存状态。 */
export function useCustomPricing(): CustomPricingState {
  return useSyncExternalStore(subscribeCustomPricing, getCustomPricing, getCustomPricing);
}

// ---------------------------------------------------------------------------
// 测试钩子（只给测试用；生产代码不调用）
// ---------------------------------------------------------------------------

/** 清空内存状态与持久化副本，让下一条用例从「没有自定义价」开始。 */
export function resetCustomPricingForTest(): void {
  current = emptyCustomPricing();
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(CUSTOM_PRICING_STORAGE_KEY);
    } catch {
      // 忽略存储失败。
    }
  }
  notify();
}

/** 直接设置内存状态（可传原始 JSON 形状，内部照样逐条校验）；不写存储。 */
export function __setCustomPricingForTest(raw: unknown): void {
  current = sanitizeCustomPricing(raw);
  notify();
}

/** 从 localStorage 重新读一次（用于「坏存储回退」用例），不清理存储。 */
export function __reloadCustomPricingForTest(): void {
  current = loadCustomPricing();
  notify();
}
