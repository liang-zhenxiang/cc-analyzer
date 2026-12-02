import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../sessions/types";
import { totalsSum } from "./usageAggregations";
import { weeklyWindow, WEEKLY_WINDOW_MS } from "./weeklyWindow";
import {
  FABLE_MIN_WEEK_TOKENS,
  fableShareOfWeek,
  isFableModel
} from "./fableShare";

const NOW = new Date(2026, 11, 1, 12, 0, 0).getTime();
const DAY = 86_400_000;

function record(
  at: number,
  model: string | null | undefined,
  usage: { input?: number; output?: number; cacheCreation?: number; cacheRead?: number } = {}
): SessionRecord {
  return {
    id: `r-${at}-${model ?? "null"}`,
    kind: "assistant",
    timestamp: at,
    model: model ?? undefined,
    usage: {
      inputTokens: usage.input ?? 0,
      outputTokens: usage.output ?? 0,
      cacheCreationTokens: usage.cacheCreation ?? 0,
      cacheReadTokens: usage.cacheRead ?? 0
    }
  } as unknown as SessionRecord;
}

describe("isFableModel", () => {
  it("只认 claude-fable 前缀", () => {
    expect(isFableModel("claude-fable-5-1")).toBe(true);
    expect(isFableModel("claude-fable-5-1-20261201")).toBe(true);
    expect(isFableModel("claude-fable")).toBe(true);
  });

  it("别的写法一律不算——不吞子串、不猜家族", () => {
    expect(isFableModel("claude-opus-4-1")).toBe(false);
    expect(isFableModel("fable")).toBe(false);
    expect(isFableModel("my-claude-fable")).toBe(false);
    expect(isFableModel(null)).toBe(false);
    expect(isFableModel(undefined)).toBe(false);
    expect(isFableModel("")).toBe(false);
  });
});

describe("fableShareOfWeek · 窗口边界", () => {
  it("与 weeklyWindow 相同：(now − 7d, now]，两端各有毫秒级边界", () => {
    const atStart = record(NOW - WEEKLY_WINDOW_MS, "claude-fable-5-1", { input: 1_000_000 });
    const justInside = record(NOW - WEEKLY_WINDOW_MS + 1, "claude-fable-5-1", {
      input: 1_000_000
    });
    const atNow = record(NOW, "claude-fable-5-1", { input: 1_000_000 });
    const afterNow = record(NOW + 1, "claude-fable-5-1", { input: 1_000_000 });

    expect(fableShareOfWeek([justInside], NOW)).toEqual({
      kind: "share",
      fableTokens: 1_000_000,
      windowTokens: 1_000_000,
      share: 1
    });
    expect(fableShareOfWeek([atNow], NOW).kind).toBe("share");
    // 开边界不含、未来不含。
    expect(fableShareOfWeek([atStart], NOW)).toEqual({ kind: "insufficient", windowTokens: 0 });
    expect(fableShareOfWeek([afterNow], NOW)).toEqual({ kind: "insufficient", windowTokens: 0 });
  });
});

describe("fableShareOfWeek · 分子分母口径", () => {
  it("分子分母都用四计数之和：Fable 的小 input + 大 cacheRead 也要算进去", () => {
    const share = fableShareOfWeek(
      [record(NOW - DAY, "claude-fable-5-1", { input: 1, cacheRead: 999_999 })],
      NOW
    );
    expect(share).toEqual({
      kind: "share",
      fableTokens: 1_000_000,
      windowTokens: 1_000_000,
      share: 1
    });
  });

  it("model 为 null 的记录只进分母，不进分子", () => {
    const share = fableShareOfWeek(
      [
        record(NOW - DAY, "claude-fable-5-1", { input: 250_000 }),
        record(NOW - DAY, null, { input: 750_000 })
      ],
      NOW
    );
    expect(share.kind).toBe("share");
    if (share.kind !== "share") return;
    expect(share.fableTokens).toBe(250_000);
    expect(share.windowTokens).toBe(1_000_000);
    expect(share.share).toBe(0.25);
  });

  it("同一窗口、同一批记录：windowTokens 与 totalsSum(weeklyWindow.consumed) 相等", () => {
    const records = [
      record(NOW - 3 * DAY, "claude-fable-5-1", { input: 400_000, cacheRead: 100_000 }),
      record(NOW - 2 * DAY, "claude-opus-4-1", { output: 200_000 }),
      record(NOW - DAY, null, { cacheCreation: 150_000 }),
      // 窗外：两条口径都不能收。
      record(NOW - 8 * DAY, "claude-fable-5-1", { input: 9_000_000 })
    ];
    expect(fableShareOfWeek(records, NOW).windowTokens).toBe(
      totalsSum(weeklyWindow(records, null, NOW).consumed)
    );
  });
});

describe("fableShareOfWeek · 样本门槛与数值", () => {
  it("周用量 999,999 → 样本不足；1,000,000 → 给出比例；0 → 样本不足", () => {
    expect(FABLE_MIN_WEEK_TOKENS).toBe(1_000_000);
    expect(
      fableShareOfWeek([record(NOW - DAY, "claude-opus-4-1", { input: 999_999 })], NOW)
    ).toEqual({ kind: "insufficient", windowTokens: 999_999 });
    expect(
      fableShareOfWeek([record(NOW - DAY, "claude-opus-4-1", { input: 1_000_000 })], NOW)
    ).toEqual({ kind: "share", fableTokens: 0, windowTokens: 1_000_000, share: 0 });
    expect(fableShareOfWeek([], NOW)).toEqual({ kind: "insufficient", windowTokens: 0 });
  });

  it("Fable = 0 且样本足够：0 是事实（share 0），不是样本不足", () => {
    const share = fableShareOfWeek(
      [
        record(NOW - 2 * DAY, "claude-opus-4-1", { input: 600_000 }),
        record(NOW - DAY, null, { input: 400_000 })
      ],
      NOW
    );
    expect(share).toEqual({
      kind: "share",
      fableTokens: 0,
      windowTokens: 1_000_000,
      share: 0
    });
  });

  it("输出没有 NaN / Infinity，比例落在 0–1", () => {
    const records = [
      record(NOW - DAY, "claude-fable-5-1", { input: 250_000, output: 250_000 }),
      record(NOW - DAY, "claude-sonnet-4-5", { cacheRead: 500_000 })
    ];
    const share = fableShareOfWeek(records, NOW);
    expect(share.kind).toBe("share");
    if (share.kind !== "share") return;
    expect(Number.isFinite(share.share)).toBe(true);
    expect(share.share).toBeGreaterThanOrEqual(0);
    expect(share.share).toBeLessThanOrEqual(1);
    expect(share.share).toBe(0.5);
  });
});
