import { describe, expect, it } from "vitest";
import { parseCostState } from "./costState";

describe("parseCostState", () => {
  it("reads a valid snapshot and keeps only the measured fields", () => {
    const record = parseCostState(
      {
        type: "cost-state",
        totalCostUSD: 0.84,
        startTime: 1790793600000,
        hasUnknownModelCost: true,
        // 明细属于会话内容——解析层必须把它丢掉。
        modelUsage: { "claude-sonnet-4": { input_tokens: 12 } }
      },
      123
    );

    expect(record).toEqual({
      totalCostUSD: 0.84,
      timestamp: 123,
      startTime: 1790793600000,
      hasUnknownModelCost: true,
      snapshots: 1,
      unreadable: 0
    });
    // modelUsage 的模型 id 与明细不得出现在任何输出里。
    expect(JSON.stringify(record)).not.toContain("modelUsage");
    expect(JSON.stringify(record)).not.toContain("claude-sonnet");
  });

  it("uses the record's own timestamp when the parser passes null", () => {
    const record = parseCostState(
      { totalCostUSD: 1, timestamp: "2026-09-20T13:55:00.000Z" },
      null
    );
    expect(record?.timestamp).toBe(Date.parse("2026-09-20T13:55:00.000Z"));
    // 写入时刻与用量起点是两个字段：startTime 缺失时仍是 null。
    expect(record?.startTime).toBeNull();
  });

  it("prefers the injected event timestamp over the record field", () => {
    expect(
      parseCostState({ totalCostUSD: 1, timestamp: "2026-09-20T13:55:00.000Z" }, 42)?.timestamp
    ).toBe(42);
  });

  it.each([
    ["missing", {}],
    ["illegal string", { timestamp: "not-a-date" }],
    ["NaN", { timestamp: Number.NaN }],
    ["boolean", { timestamp: true }]
  ])("keeps the event timestamp null when %s", (_label, extra) => {
    expect(parseCostState({ totalCostUSD: 1, ...extra }, null)?.timestamp).toBeNull();
  });

  it("accepts zero as a real reading", () => {
    expect(parseCostState({ totalCostUSD: 0 }, null)).toMatchObject({ totalCostUSD: 0 });
  });

  it.each([
    ["missing", {}],
    ["string", { totalCostUSD: "0.84" }],
    ["NaN", { totalCostUSD: Number.NaN }],
    ["Infinity", { totalCostUSD: Number.POSITIVE_INFINITY }],
    ["negative", { totalCostUSD: -0.01 }],
    ["null total", { totalCostUSD: null }]
  ])("returns null for an unusable total (%s)", (_label, value) => {
    expect(parseCostState(value, null)).toBeNull();
  });

  it.each([
    ["null", null],
    ["array", []],
    ["string", "cost-state"],
    ["empty object", {}]
  ])("does not throw on malformed input (%s)", (_label, value) => {
    expect(() => parseCostState(value, null)).not.toThrow();
    expect(parseCostState(value, null)).toBeNull();
  });

  it("parses startTime from an ISO string", () => {
    const record = parseCostState(
      { totalCostUSD: 1, startTime: "2026-10-01T00:00:00.000Z" },
      null
    );
    expect(record?.startTime).toBe(Date.parse("2026-10-01T00:00:00.000Z"));
  });

  it.each([
    ["missing", undefined],
    ["illegal string", "not-a-date"],
    ["NaN", Number.NaN],
    ["boolean", true]
  ])("keeps startTime null when %s", (_label, startTime) => {
    expect(parseCostState({ totalCostUSD: 1, startTime }, null)?.startTime).toBeNull();
  });

  it("only a strict boolean true marks unknown model cost", () => {
    expect(parseCostState({ totalCostUSD: 1, hasUnknownModelCost: true }, null)?.hasUnknownModelCost).toBe(true);
    expect(parseCostState({ totalCostUSD: 1, hasUnknownModelCost: false }, null)?.hasUnknownModelCost).toBe(false);
    expect(parseCostState({ totalCostUSD: 1 }, null)?.hasUnknownModelCost).toBe(false);
    expect(parseCostState({ totalCostUSD: 1, hasUnknownModelCost: "true" }, null)?.hasUnknownModelCost).toBe(false);
    expect(parseCostState({ totalCostUSD: 1, hasUnknownModelCost: 1 }, null)?.hasUnknownModelCost).toBe(false);
  });
});
