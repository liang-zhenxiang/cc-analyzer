import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLAN_LIMITS_AS_OF,
  PLAN_PRESETS,
  noFiveHourLimitOf,
  parsePlanSelection,
  setPlan
} from "./planLimits";

describe("parsePlanSelection（持久化 JSON 不可信）", () => {
  it("合法预设 id → 对应限额", () => {
    expect(parsePlanSelection({ id: "pro" })).toEqual({
      id: "pro",
      limitTokens: 19_000,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "max5" })).toEqual({
      id: "max5",
      limitTokens: 88_000,
      weeklyLimitTokens: null
    });
  });

  it("none → 无分母（只看消耗，不算百分比）", () => {
    expect(parsePlanSelection({ id: "none" })).toEqual({
      id: "none",
      limitTokens: null,
      weeklyLimitTokens: null
    });
  });

  it("custom 带正数 → 自定义限额；缺省/非法 → null", () => {
    expect(parsePlanSelection({ id: "custom", customLimitTokens: 12345 })).toEqual({
      id: "custom",
      limitTokens: 12345,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "custom" })).toEqual({
      id: "custom",
      limitTokens: null,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "custom", customLimitTokens: -5 })).toEqual({
      id: "custom",
      limitTokens: null,
      weeklyLimitTokens: null
    });
  });

  it("未知 id / 非对象 / 空输入 → 回退 none", () => {
    // `ultra` 已是合法档位（Issue #413）：它有 id、没有 5 小时分母，但不是 none。
    expect(parsePlanSelection({ id: "ultra" })).toEqual({
      id: "ultra",
      limitTokens: null,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "mystery" })).toEqual({
      id: "none",
      limitTokens: null,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection("junk")).toEqual({ id: "none", limitTokens: null, weeklyLimitTokens: null });
    expect(parsePlanSelection(null)).toEqual({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  it("预设 id 忽略无关的 custom 字段（预设值不被覆盖）", () => {
    expect(parsePlanSelection({ id: "pro", customLimitTokens: 999 })).toEqual({
      id: "pro",
      limitTokens: 19_000,
      weeklyLimitTokens: null
    });
  });

  it("向后兼容：旧格式（只有 id 与 customLimitTokens）反序列化后 weeklyLimitTokens 为 null", () => {
    // 旧版本写入的持久化里根本没有 customWeeklyLimitTokens 字段；
    // 反序列化必须落回 null（只显示消耗），而不是把 5h 的选择也丢掉。
    expect(parsePlanSelection({ id: "pro", customLimitTokens: 12345 })).toEqual({
      id: "pro",
      limitTokens: 19_000,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "custom", customLimitTokens: 5000 })).toEqual({
      id: "custom",
      limitTokens: 5000,
      weeklyLimitTokens: null
    });
  });

  it("周预算与计划档位正交：任何档位都只认自设的 customWeeklyLimitTokens", () => {
    expect(
      parsePlanSelection({ id: "pro", customWeeklyLimitTokens: 600_000 })
    ).toEqual({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: 600_000 });
    expect(parsePlanSelection({ id: "custom", customWeeklyLimitTokens: 600_000 })).toEqual({
      id: "custom",
      limitTokens: null,
      weeklyLimitTokens: 600_000
    });
  });

  it("周预算非法（负数 / 非数字 / 0）→ null，不产出无意义分母", () => {
    expect(parsePlanSelection({ id: "pro", customWeeklyLimitTokens: -1 })).toEqual({
      id: "pro",
      limitTokens: 19_000,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "pro", customWeeklyLimitTokens: "many" })).toEqual({
      id: "pro",
      limitTokens: 19_000,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "pro", customWeeklyLimitTokens: 0 })).toEqual({
      id: "pro",
      limitTokens: 19_000,
      weeklyLimitTokens: null
    });
  });

  it("预设一律不带周数字——没有可靠来源就填 null，不许编", () => {
    // 预设的周档在类型上就是 null；这条断言防止未来有人顺手填一个
    // 「看起来合理」的数字（周限额没有社区整理来源）。
    for (const preset of PLAN_PRESETS) {
      expect(preset.weeklyLimitTokens).toBeNull();
    }
  });
});

describe("计划档案 2026-11（Issue #413）：Ultra 没有 5 小时限制", () => {
  it("预设清单是 none / pro / max5 / ultra / team / custom，max20 已移除", () => {
    expect(PLAN_PRESETS.map((preset) => preset.id)).toEqual([
      "none",
      "pro",
      "max5",
      "ultra",
      "team",
      "custom"
    ]);
    expect(PLAN_PRESETS.some((preset) => (preset.id as string) === "max20")).toBe(false);
    // 修订日期取定价页核对日，不是迭代名。
    expect(PLAN_LIMITS_AS_OF).toBe("2026-12");
  });

  it("Ultra 没有 5 小时分母，也没有周数字；其余档位 noFiveHourLimit 均为 false", () => {
    const ultra = PLAN_PRESETS.find((preset) => preset.id === "ultra")!;
    expect(ultra.limitTokens).toBeNull();
    expect(ultra.weeklyLimitTokens).toBeNull();
    expect(ultra.noFiveHourLimit).toBe(true);

    for (const id of ["none", "pro", "max5", "team", "custom"] as const) {
      const preset = PLAN_PRESETS.find((item) => item.id === id)!;
      expect(preset.noFiveHourLimit).toBe(false);
    }
    expect(noFiveHourLimitOf("ultra")).toBe(true);
    for (const id of ["none", "pro", "max5", "team", "custom"]) {
      expect(noFiveHourLimitOf(id)).toBe(false);
    }
    // 防御性：未知 id 不抛错，也不冒充 Ultra。
    expect(noFiveHourLimitOf("max20")).toBe(false);
    expect(noFiveHourLimitOf("mystery")).toBe(false);
  });

  it("max20 静默迁移为 ultra：保留周预算，丢弃旧的 5 小时值", () => {
    expect(parsePlanSelection({ id: "max20" })).toEqual({
      id: "ultra",
      limitTokens: null,
      weeklyLimitTokens: null
    });
    expect(parsePlanSelection({ id: "max20", customWeeklyLimitTokens: 600_000 })).toEqual({
      id: "ultra",
      limitTokens: null,
      weeklyLimitTokens: 600_000
    });
    // max20 是预设档，customLimitTokens 本就不参与解析；迁移后更不能把它
    // 搬成 Ultra 的 5 小时分母（Ultra 没有这个上限）。
    expect(parsePlanSelection({ id: "max20", customLimitTokens: 220_000 })).toEqual({
      id: "ultra",
      limitTokens: null,
      weeklyLimitTokens: null
    });
  });

  it("setPlan 此后只写 ultra：持久化 JSON 与往返读回都是新 id", () => {
    setPlan({ id: "ultra", limitTokens: null, weeklyLimitTokens: 600_000 });
    const persisted = JSON.parse(localStorage.getItem("cca-billing-plan") ?? "{}");
    expect(persisted).toEqual({
      id: "ultra",
      customLimitTokens: null,
      customWeeklyLimitTokens: 600_000
    });
    expect(parsePlanSelection(persisted)).toEqual({
      id: "ultra",
      limitTokens: null,
      weeklyLimitTokens: 600_000
    });
  });

  it("loadPlan 读到旧持久化的 max20 时回写一次规范化 JSON", async () => {
    // 模块单例缓存了计划；回写发生在 load 路径上，必须换一份新模块实例。
    vi.resetModules();
    localStorage.setItem(
      "cca-billing-plan",
      JSON.stringify({ id: "max20", customWeeklyLimitTokens: 600_000 })
    );
    const fresh = await import("./planLimits");
    expect(fresh.getPlan()).toEqual({
      id: "ultra",
      limitTokens: null,
      weeklyLimitTokens: 600_000
    });
    expect(JSON.parse(localStorage.getItem("cca-billing-plan") ?? "{}")).toEqual({
      id: "ultra",
      customLimitTokens: null,
      customWeeklyLimitTokens: 600_000
    });
  });
});

describe("setPlan 持久化与解析的往返", () => {
  afterEach(() => {
    localStorage.clear();
    // 模块内存状态复位，避免泄漏到别的用例。
    setPlan({ id: "none", limitTokens: null, weeklyLimitTokens: null });
  });

  it("自设的两层预算写出的 JSON 能被 parsePlanSelection 原样读回（重启不丢）", () => {
    setPlan({ id: "custom", limitTokens: 12_345, weeklyLimitTokens: 600_000 });
    const persisted = localStorage.getItem("cca-billing-plan");
    expect(persisted).not.toBeNull();
    expect(parsePlanSelection(JSON.parse(persisted ?? "{}"))).toEqual({
      id: "custom",
      limitTokens: 12_345,
      weeklyLimitTokens: 600_000
    });
  });

  it("预设档的往返同样成立（预设 5h 值 + 自设周预算）", () => {
    setPlan({ id: "pro", limitTokens: 19_000, weeklyLimitTokens: 600_000 });
    const persisted = localStorage.getItem("cca-billing-plan");
    expect(parsePlanSelection(JSON.parse(persisted ?? "{}"))).toEqual({
      id: "pro",
      limitTokens: 19_000,
      weeklyLimitTokens: 600_000
    });
  });
});
