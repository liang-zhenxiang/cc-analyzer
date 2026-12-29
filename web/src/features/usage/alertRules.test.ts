import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_RULES_STORAGE_KEY,
  DEFAULT_ALERT_RULES,
  MUTE_DURATION_OPTIONS,
  activeMuteOption,
  getAlertRules,
  isMuted,
  muteFor,
  parseAlertRules,
  resetAlertRulesForTest,
  setAlertRule,
  setMuteUntil,
  subscribeAlertRules
} from "./alertRules";

const HOUR = 60 * 60 * 1000;
const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();

beforeEach(() => {
  localStorage.clear();
  resetAlertRulesForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetAlertRulesForTest();
});

describe("alertRules", () => {
  it("缺省全开、未静音", () => {
    expect(DEFAULT_ALERT_RULES).toEqual({
      limit: true,
      anomaly: true,
      monthlyBudget: true,
      costAnomaly: true,
      systemNotification: true,
      mutedUntil: null
    });
    expect(getAlertRules()).toEqual(DEFAULT_ALERT_RULES);
  });

  it("坏 JSON / 非对象整份回退默认", () => {
    localStorage.setItem(ALERT_RULES_STORAGE_KEY, "{not json");
    resetAlertRulesForTest();
    expect(getAlertRules()).toEqual(DEFAULT_ALERT_RULES);

    for (const raw of ["null", "[]", '"text"', "42", "true"]) {
      localStorage.setItem(ALERT_RULES_STORAGE_KEY, raw);
      resetAlertRulesForTest();
      expect(getAlertRules()).toEqual(DEFAULT_ALERT_RULES);
    }
  });

  it("字段逐条校验：非法字段各自回退，合法字段照常保留", () => {
    expect(
      parseAlertRules({
        limit: false,
        anomaly: "false",
        systemNotification: 0,
        mutedUntil: NOW + HOUR
      })
    ).toEqual({
      limit: false,
      anomaly: true,
      monthlyBudget: true,
      costAnomaly: true,
      systemNotification: true,
      mutedUntil: NOW + HOUR
    });

    expect(
      parseAlertRules({
        limit: "yes",
        anomaly: null,
        systemNotification: false,
        mutedUntil: -1
      })
    ).toEqual({
      limit: true,
      anomaly: true,
      monthlyBudget: true,
      costAnomaly: true,
      systemNotification: false,
      mutedUntil: null
    });
  });

  it("monthlyBudget：旧存储缺字段默认 true，非法值回退 true，明确 false 保留", () => {
    // 旧版本写入的规则没有 monthlyBudget 字段：升级后按默认开启补齐。
    localStorage.setItem(
      ALERT_RULES_STORAGE_KEY,
      JSON.stringify({
        limit: false,
        anomaly: false,
        systemNotification: false,
        mutedUntil: null
      })
    );
    resetAlertRulesForTest();
    expect(getAlertRules().monthlyBudget).toBe(true);
    expect(getAlertRules()).toMatchObject({
      limit: false,
      anomaly: false,
      systemNotification: false
    });

    expect(parseAlertRules({ monthlyBudget: "false" }).monthlyBudget).toBe(true);
    expect(parseAlertRules({ monthlyBudget: 0 }).monthlyBudget).toBe(true);
    expect(parseAlertRules({ monthlyBudget: false }).monthlyBudget).toBe(false);
    expect(parseAlertRules({ monthlyBudget: true }).monthlyBudget).toBe(true);
  });

  it("costAnomaly：旧存储缺字段默认 true，非法值回退 true，明确 false 保留", () => {
    localStorage.setItem(
      ALERT_RULES_STORAGE_KEY,
      JSON.stringify({
        limit: false,
        anomaly: false,
        monthlyBudget: false,
        systemNotification: false,
        mutedUntil: null
      })
    );
    resetAlertRulesForTest();
    expect(getAlertRules().costAnomaly).toBe(true);
    expect(getAlertRules()).toMatchObject({
      limit: false,
      anomaly: false,
      monthlyBudget: false,
      systemNotification: false
    });

    expect(parseAlertRules({ costAnomaly: "false" }).costAnomaly).toBe(true);
    expect(parseAlertRules({ costAnomaly: 0 }).costAnomaly).toBe(true);
    expect(parseAlertRules({ costAnomaly: false }).costAnomaly).toBe(false);
    expect(parseAlertRules({ costAnomaly: true }).costAnomaly).toBe(true);
  });

  it("mutedUntil 只认有限正数或 null", () => {
    expect(parseAlertRules({ mutedUntil: 0 }).mutedUntil).toBeNull();
    expect(parseAlertRules({ mutedUntil: -100 }).mutedUntil).toBeNull();
    expect(parseAlertRules({ mutedUntil: "123" }).mutedUntil).toBeNull();
    expect(parseAlertRules({ mutedUntil: Infinity }).mutedUntil).toBeNull();
    expect(parseAlertRules({ mutedUntil: NaN }).mutedUntil).toBeNull();
    expect(parseAlertRules({ mutedUntil: 123 }).mutedUntil).toBe(123);
    expect(parseAlertRules({ mutedUntil: null }).mutedUntil).toBeNull();
    expect(parseAlertRules({}).mutedUntil).toBeNull();
  });

  it("未知字段不会进入内存状态", () => {
    const parsed = parseAlertRules({ limit: false, extra: "ignored" }) as unknown as Record<
      string,
      unknown
    >;
    expect(parsed).toEqual({
      limit: false,
      anomaly: true,
      monthlyBudget: true,
      costAnomaly: true,
      systemNotification: true,
      mutedUntil: null
    });
    expect(parsed).not.toHaveProperty("extra");
  });

  it("setAlertRule 持久化、广播，并在取消订阅后停止通知", () => {
    let fired = 0;
    const unsubscribe = subscribeAlertRules(() => {
      fired += 1;
    });

    setAlertRule("limit", false);
    expect(getAlertRules().limit).toBe(false);
    expect(getAlertRules().anomaly).toBe(true);
    expect(fired).toBe(1);
    expect(JSON.parse(localStorage.getItem(ALERT_RULES_STORAGE_KEY) ?? "{}")).toEqual({
      limit: false,
      anomaly: true,
      monthlyBudget: true,
      costAnomaly: true,
      systemNotification: true,
      mutedUntil: null
    });

    setAlertRule("anomaly", false);
    setAlertRule("monthlyBudget", false);
    setAlertRule("costAnomaly", false);
    setAlertRule("systemNotification", false);
    expect(getAlertRules()).toMatchObject({
      limit: false,
      anomaly: false,
      monthlyBudget: false,
      costAnomaly: false,
      systemNotification: false
    });
    expect(fired).toBe(5);

    unsubscribe();
    setAlertRule("limit", true);
    expect(getAlertRules().limit).toBe(true);
    expect(fired).toBe(5);
  });

  it("setAlertRule 只认明确布尔：非 true 一律按关闭处理", () => {
    setAlertRule("limit", "yes" as unknown as boolean);
    expect(getAlertRules().limit).toBe(false);
  });

  it("muteFor 写入 now + durationMs；isMuted 在到期后自然失效且不写回存储", () => {
    muteFor(HOUR, NOW);
    expect(getAlertRules().mutedUntil).toBe(NOW + HOUR);
    expect(JSON.parse(localStorage.getItem(ALERT_RULES_STORAGE_KEY) ?? "{}")).toMatchObject({
      mutedUntil: NOW + HOUR
    });

    const rules = getAlertRules();
    expect(isMuted(rules, NOW)).toBe(true);
    expect(isMuted(rules, NOW + HOUR - 1)).toBe(true);
    // 到期时刻本身已不静音（严格大于）。
    expect(isMuted(rules, NOW + HOUR)).toBe(false);
    expect(isMuted(rules, NOW + 2 * HOUR)).toBe(false);
    // 到期不写回：存储里仍保留原截止时刻。
    expect(JSON.parse(localStorage.getItem(ALERT_RULES_STORAGE_KEY) ?? "{}").mutedUntil).toBe(
      NOW + HOUR
    );
  });

  it("setMuteUntil(null) 与「关闭」档取消静音", () => {
    muteFor(4 * HOUR, NOW);
    expect(isMuted(getAlertRules(), NOW + 1_000)).toBe(true);

    setMuteUntil(null);
    expect(getAlertRules().mutedUntil).toBeNull();
    expect(isMuted(getAlertRules(), NOW + 1_000)).toBe(false);
    expect(JSON.parse(localStorage.getItem(ALERT_RULES_STORAGE_KEY) ?? "{}").mutedUntil).toBeNull();
  });

  it("muteFor 非法时长按取消静音处理", () => {
    muteFor(HOUR, NOW);
    muteFor(0, NOW);
    expect(getAlertRules().mutedUntil).toBeNull();

    muteFor(-5, NOW);
    expect(getAlertRules().mutedUntil).toBeNull();

    muteFor(Number.NaN, NOW);
    expect(getAlertRules().mutedUntil).toBeNull();
  });

  it("静音时长选项供 UI 与测试共用", () => {
    expect(MUTE_DURATION_OPTIONS.map((option) => option.label)).toEqual([
      "关闭",
      "1 小时",
      "4 小时",
      "24 小时"
    ]);
    expect(MUTE_DURATION_OPTIONS.map((option) => option.ms)).toEqual([
      null,
      HOUR,
      4 * HOUR,
      24 * HOUR
    ]);
  });

  it("activeMuteOption 按剩余时长归入当前生效档位", () => {
    const rules = { ...DEFAULT_ALERT_RULES, mutedUntil: NOW + 30 * HOUR };
    expect(activeMuteOption(rules, NOW)).toBe("24h");
    expect(activeMuteOption(rules, NOW + 26 * HOUR)).toBe("4h");
    expect(activeMuteOption(rules, NOW + 29 * HOUR)).toBe("1h");
    expect(activeMuteOption(rules, NOW + 30 * HOUR)).toBe("off");
    expect(activeMuteOption({ ...DEFAULT_ALERT_RULES, mutedUntil: null }, NOW)).toBe("off");
  });

  it("存储不可写时内存态仍然生效，并保留默认值", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    try {
      setAlertRule("limit", false);
      expect(getAlertRules().limit).toBe(false);
      muteFor(HOUR, NOW);
      expect(isMuted(getAlertRules(), NOW)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("没有 localStorage（Node / SSR / Playwright 收集阶段）时不抛错，内存保存仍生效", () => {
    vi.stubGlobal("localStorage", undefined);
    resetAlertRulesForTest();

    expect(() => getAlertRules()).not.toThrow();
    expect(getAlertRules()).toEqual(DEFAULT_ALERT_RULES);
    setAlertRule("anomaly", false);
    expect(getAlertRules().anomaly).toBe(false);
    muteFor(HOUR, NOW);
    expect(isMuted(getAlertRules(), NOW)).toBe(true);

    vi.unstubAllGlobals();
    resetAlertRulesForTest();
    expect(getAlertRules()).toEqual(DEFAULT_ALERT_RULES);
  });
});
