import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CUSTOM_PRICING_STORAGE_KEY,
  __reloadCustomPricingForTest,
  __setCustomPricingForTest,
  getCustomPrice,
  getCustomPricing,
  isCustomPriced,
  loadCustomPricing,
  removeCustomPrice,
  resetCustomPricingForTest,
  sanitizeCustomModelPrice,
  sanitizeCustomPricing,
  setCustomPrice,
  subscribeCustomPricing,
  type CustomModelPrice
} from "./customPricing";
import { estimateCost, priceForModel } from "./pricingSnapshot";

const PRICE: CustomModelPrice = {
  input: 1,
  output: 2,
  cacheCreation: 3,
  cacheRead: 0.5
};

const TOTALS = {
  input: 1_000_000,
  output: 2_000_000,
  cacheCreation: 3_000_000,
  cacheRead: 4_000_000
};

function usdOf(result: ReturnType<typeof estimateCost>): number {
  if (!("usd" in result)) throw new Error("应返回估算值，而不是未知模型");
  return result.usd;
}

beforeEach(() => {
  localStorage.clear();
  resetCustomPricingForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetCustomPricingForTest();
});

describe("customPricing · 校验与读取", () => {
  it("接受四个有限非负数字，并逐条丢弃非法条目、空 id", () => {
    const state = sanitizeCustomPricing({
      models: {
        " deepseek-chat ": PRICE,
        negative: { ...PRICE, input: -1 },
        nan: { ...PRICE, output: Number.NaN },
        infinite: { ...PRICE, cacheCreation: Number.POSITIVE_INFINITY },
        string: { ...PRICE, cacheRead: "0.5" },
        missing: { input: 1, output: 2, cacheCreation: 3 },
        "   ": PRICE,
        nullish: null
      }
    });

    expect(Object.keys(state.models)).toEqual(["deepseek-chat"]);
    expect(state.models["deepseek-chat"]).toEqual(PRICE);
    // 单个条目的校验也单独可用。
    expect(sanitizeCustomModelPrice(PRICE)).toEqual(PRICE);
    expect(sanitizeCustomModelPrice({ ...PRICE, input: -0.01 })).toBeNull();
  });

  it("坏 JSON / 非对象 / 缺 models 都回退为空，不让面板打不开", () => {
    localStorage.setItem(CUSTOM_PRICING_STORAGE_KEY, "{not json");
    expect(loadCustomPricing()).toEqual({ models: {} });

    localStorage.setItem(CUSTOM_PRICING_STORAGE_KEY, JSON.stringify(["deepseek"]));
    expect(loadCustomPricing()).toEqual({ models: {} });

    localStorage.setItem(CUSTOM_PRICING_STORAGE_KEY, JSON.stringify({ models: 42 }));
    expect(loadCustomPricing()).toEqual({ models: {} });

    localStorage.setItem(
      CUSTOM_PRICING_STORAGE_KEY,
      JSON.stringify({ models: { "deepseek-chat": PRICE } })
    );
    expect(loadCustomPricing().models["deepseek-chat"]).toEqual(PRICE);
  });

  it("测试钩子可以把坏存储重新读成空状态", () => {
    localStorage.setItem(CUSTOM_PRICING_STORAGE_KEY, "broken");
    __reloadCustomPricingForTest();
    expect(getCustomPricing()).toEqual({ models: {} });
    expect(isCustomPriced("deepseek-chat")).toBe(false);
  });

  it("没有 localStorage（Node / SSR / Playwright 收集阶段）时退化为「没有自定义价」且不抛错", () => {
    // Playwright 的 Node 收集阶段会直接调用纯计价函数；默认参数里直接写
    // `localStorage` 会在那里抛 ReferenceError。这里把它遮蔽成 undefined。
    vi.stubGlobal("localStorage", undefined);
    resetCustomPricingForTest();

    expect(() => getCustomPricing()).not.toThrow();
    expect(getCustomPricing()).toEqual({ models: {} });
    expect(loadCustomPricing()).toEqual({ models: {} });
    expect(isCustomPriced("deepseek-chat")).toBe(false);
    expect(estimateCost(TOTALS, "deepseek-chat")).toEqual({ unknownModel: true });

    // 内存保存仍然可用，只是不写存储。
    expect(setCustomPrice("deepseek-chat", PRICE)).toBe(true);
    expect(getCustomPrice("deepseek-chat")).toEqual(PRICE);

    vi.unstubAllGlobals();
    // 恢复 jsdom 的 localStorage 后，正常持久化路径仍然成立。
    resetCustomPricingForTest();
    expect(setCustomPrice("glm-4", PRICE)).toBe(true);
    expect(JSON.parse(localStorage.getItem(CUSTOM_PRICING_STORAGE_KEY) ?? "{}")).toMatchObject({
      models: { "glm-4": PRICE }
    });
  });
});

describe("customPricing · 计价优先级", () => {
  it("四类 token 分别乘自定义单价后求和（不合并、不用均价）", () => {
    expect(setCustomPrice("deepseek-chat", PRICE)).toBe(true);
    // 1M×1 + 2M×2 + 3M×3 + 4M×0.5 = 1 + 4 + 9 + 2 = 16
    expect(usdOf(estimateCost(TOTALS, "deepseek-chat"))).toBeCloseTo(16, 12);
  });

  it("模型 id 精确匹配：不会把另一个模型的单价套过来", () => {
    setCustomPrice("deepseek-chat", PRICE);
    expect(getCustomPrice("deepseek-chat")).toEqual(PRICE);
    expect(getCustomPrice("deepseek")).toBeNull();
    expect(estimateCost(TOTALS, "deepseek-reasoner")).toEqual({ unknownModel: true });
  });

  it("自定义价优先于内置快照（同名覆盖）", () => {
    const sonnet = "claude-sonnet-4-5-20250929";
    setCustomPrice(sonnet, { input: 100, output: 0, cacheCreation: 0, cacheRead: 0 });
    const price = priceForModel(sonnet);
    expect(price?.source).toBe("custom");
    // 1M input × $100 = $100，而不是内置 sonnet 的 $3。
    expect(usdOf(estimateCost(TOTALS, sonnet))).toBeCloseTo(100, 12);
  });

  it("自定义价只命中填过的模型；没填的仍回退内置快照或保持未定价", () => {
    setCustomPrice("deepseek-chat", PRICE);
    // 内置 sonnet 不受影响。
    expect(usdOf(estimateCost(TOTALS, "claude-sonnet-4-5-20250929"))).toBeCloseTo(
      3 + 30 + 11.25 + 1.2,
      12
    );
    // 既没有自定义价、也不在内置快照里的模型仍是「未定价」。
    expect(estimateCost(TOTALS, "glm-4")).toEqual({ unknownModel: true });
  });

  it("自定义价为 0 是一个真实选择：返回 usd 0，而不是 unknownModel", () => {
    setCustomPrice("local-model", {
      input: 0,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    expect(estimateCost(TOTALS, "local-model")).toEqual({ usd: 0 });
  });
});

describe("customPricing · 存储、删除与订阅", () => {
  it("保存后写进 cca-custom-pricing-v1，并可被下一次读取还原", () => {
    setCustomPrice("deepseek-chat", PRICE);
    expect(isCustomPriced("deepseek-chat")).toBe(true);
    const stored = JSON.parse(
      localStorage.getItem(CUSTOM_PRICING_STORAGE_KEY) ?? "{}"
    ) as { models: Record<string, CustomModelPrice> };
    expect(stored.models["deepseek-chat"]).toEqual(PRICE);

    resetCustomPricingForTest();
    localStorage.setItem(
      CUSTOM_PRICING_STORAGE_KEY,
      JSON.stringify({ models: { "deepseek-chat": PRICE } })
    );
    __reloadCustomPricingForTest();
    expect(getCustomPrice("deepseek-chat")).toEqual(PRICE);
  });

  it("同一模型再次保存就是覆盖", () => {
    setCustomPrice("deepseek-chat", PRICE);
    setCustomPrice("deepseek-chat", { ...PRICE, input: 9 });
    expect(getCustomPrice("deepseek-chat")?.input).toBe(9);
  });

  it("非法 id 或非法价格不改变状态", () => {
    expect(setCustomPrice("   ", PRICE)).toBe(false);
    expect(setCustomPrice("deepseek-chat", { ...PRICE, input: -1 })).toBe(false);
    expect(getCustomPricing()).toEqual({ models: {} });
  });

  it("删除只去掉指定模型", () => {
    setCustomPrice("deepseek-chat", PRICE);
    setCustomPrice("glm-4", PRICE);
    removeCustomPrice("deepseek-chat");
    expect(isCustomPriced("deepseek-chat")).toBe(false);
    expect(isCustomPriced("glm-4")).toBe(true);
    // 删除不存在的模型是空操作。
    removeCustomPrice("not-there");
    expect(isCustomPriced("glm-4")).toBe(true);
  });

  it("订阅在保存 / 删除 / 重置时各通知一次，退订后不再收到", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeCustomPricing(listener);

    setCustomPrice("deepseek-chat", PRICE);
    expect(listener).toHaveBeenCalledTimes(1);
    removeCustomPrice("deepseek-chat");
    expect(listener).toHaveBeenCalledTimes(2);
    resetCustomPricingForTest();
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    setCustomPrice("glm-4", PRICE);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("__setCustomPricingForTest 只写内存，并照样逐条校验", () => {
    __setCustomPricingForTest({
      models: {
        "deepseek-chat": PRICE,
        bad: { ...PRICE, output: -2 }
      }
    });
    expect(getCustomPrice("deepseek-chat")).toEqual(PRICE);
    expect(isCustomPriced("bad")).toBe(false);
    expect(localStorage.getItem(CUSTOM_PRICING_STORAGE_KEY)).toBeNull();
  });
});
