import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { CostStateRecord } from "../sessions/costState";
import {
  COST_BASIS_ORDER,
  apportionSharePercents,
  buildCostProvenance,
  costBasisOf,
  sharePercentLabel,
  summarizeSessionCost,
  type CostProvenanceInput
} from "./costProvenance";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const SIX_DAYS_AGO = NOW - 6 * DAY;
const OLD = NOW - 30 * DAY;

function record(
  timestamp: number,
  options: { kind?: SessionRecord["kind"]; model?: string; usage?: SessionUsage } = {}
): SessionRecord {
  return {
    id: `r-${timestamp}-${options.model ?? "none"}`,
    fullId: `r-${timestamp}-${options.model ?? "none"}`,
    kind: options.kind ?? "assistant",
    timestamp,
    durationMs: 0,
    model: options.model,
    text: "",
    isError: false,
    usage: options.usage,
    raw: {}
  };
}

function costState(
  totalCostUSD: number,
  extra: Partial<CostStateRecord> = {}
): CostStateRecord {
  return {
    totalCostUSD,
    timestamp: null,
    startTime: null,
    hasUnknownModelCost: false,
    snapshots: 1,
    unreadable: 0,
    ...extra
  };
}

/** 1M output tokens on Sonnet = $15 exactly (75 / MTok). */
function sonnetOutput(timestamp: number, tokens = 1_000_000): SessionRecord {
  return record(timestamp, {
    model: "claude-sonnet-4-5",
    usage: { outputTokens: tokens }
  });
}

function unpricedCall(timestamp: number): SessionRecord {
  return record(timestamp, {
    model: "some-other-vendor-model",
    usage: { inputTokens: 1_000_000 }
  });
}

describe("apportionSharePercents（最大余数法）", () => {
  it("always totals exactly 100 for 1/3 + 1/3 + 1/3", () => {
    const percents = apportionSharePercents({ recorded: 1, calculated: 1, unpriced: 1 });
    expect(percents).toEqual({ recorded: 34, calculated: 33, unpriced: 33 });
    expect(percents.recorded + percents.calculated + percents.unpriced).toBe(100);
  });

  it("gives the extra point to the larger remainder, not to rounding", () => {
    // 99.5 / 0.5 / 0：各自四舍五入会得到 100 + 1 + 0 = 101。
    const percents = apportionSharePercents({ recorded: 199, calculated: 1, unpriced: 0 });
    expect(percents).toEqual({ recorded: 100, calculated: 0, unpriced: 0 });
    expect(percents.recorded + percents.calculated + percents.unpriced).toBe(100);
  });

  it("handles a single bucket and zero data", () => {
    expect(apportionSharePercents({ recorded: 0, calculated: 0, unpriced: 100 })).toEqual({
      recorded: 0,
      calculated: 0,
      unpriced: 100
    });
    expect(apportionSharePercents({ recorded: 100, calculated: 0, unpriced: 0 })).toEqual({
      recorded: 100,
      calculated: 0,
      unpriced: 0
    });
    expect(apportionSharePercents({ recorded: 0, calculated: 0, unpriced: 0 })).toEqual({
      recorded: 0,
      calculated: 0,
      unpriced: 0
    });
  });

  it("breaks remainder ties by the fixed basis order", () => {
    // 99.99 / 0.01 / 0：两个非零余数里 recorded 更大；并列时也按固定顺序。
    const percents = apportionSharePercents({ recorded: 9999, calculated: 1, unpriced: 0 });
    expect(percents).toEqual({ recorded: 100, calculated: 0, unpriced: 0 });
  });

  it("treats negative or non-finite token counts as zero", () => {
    expect(apportionSharePercents({ recorded: -5, calculated: Number.NaN, unpriced: 10 })).toEqual({
      recorded: 0,
      calculated: 0,
      unpriced: 100
    });
  });
});

describe("sharePercentLabel", () => {
  it("prints <1% for a positive share that rounds to zero", () => {
    expect(sharePercentLabel(0, 0.0001)).toBe("<1%");
    expect(sharePercentLabel(0, 0)).toBe("0%");
    expect(sharePercentLabel(12, 0.12)).toBe("12%");
  });
});

describe("summarizeSessionCost", () => {
  it("prices known models per counter class and keeps unknown models apart", () => {
    const fact = summarizeSessionCost(
      [
        record(NOW, {
          model: "claude-sonnet-4-5",
          usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 }
        }),
        unpricedCall(NOW)
      ],
      null
    );

    expect(fact.tokens).toBe(3_000_000);
    expect(fact.pricedTokens).toBe(2_000_000);
    expect(fact.unpricedTokens).toBe(1_000_000);
    expect(fact.calculatedUsd).toBeCloseTo(3 + 15, 10);
    expect(fact.unpricedCalls).toBe(1);
    expect(fact.pricingAsOf).toBe("2026-10-01");
  });

  it("counts an assistant call without usage as unpriced, not as free", () => {
    const fact = summarizeSessionCost([record(NOW, { model: "claude-sonnet-4-5" })], null);
    expect(fact.tokens).toBe(0);
    expect(fact.unpricedCalls).toBe(1);
  });
});

describe("costBasisOf（互斥且有序）", () => {
  it("prefers recorded over priced tokens", () => {
    const fact = summarizeSessionCost([sonnetOutput(NOW)], costState(1));
    expect(costBasisOf(fact)).toBe("recorded");
  });

  it("uses calculated when there is no record but priced tokens exist", () => {
    expect(costBasisOf(summarizeSessionCost([sonnetOutput(NOW)], null))).toBe("calculated");
  });

  it("uses unpriced when no record and no priced token exists", () => {
    expect(costBasisOf(summarizeSessionCost([unpricedCall(NOW)], null))).toBe("unpriced");
  });

  it("excludes sessions with neither usage nor a record", () => {
    expect(costBasisOf(summarizeSessionCost([], null))).toBeNull();
    expect(
      costBasisOf(summarizeSessionCost([record(NOW, { kind: "user" })], null))
    ).toBeNull();
  });
});

describe("buildCostProvenance", () => {
  it("buckets a recorded session entirely into recorded, even with priced tokens", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW)], costState: costState(0.84) }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.basis.recorded).toEqual({ tokens: 1_000_000, sessions: 1 });
    expect(result.basis.calculated).toEqual({ tokens: 0, sessions: 0 });
    expect(result.recorded).toEqual({ sessions: 1, unknownModelSessions: 0 });
    // 汇总级不加总记录金额：没有 usd 字段。
    expect("usd" in (result.recorded ?? {})).toBe(false);
    expect(result.calculated.sessions).toBe(0);
    // 记录口径的会话不产生折算金额。
    expect(result.calculated.usd).toBe(0);
  });

  it("never sums recorded amounts across sessions", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW)], costState: costState(5) },
      { records: [sonnetOutput(NOW + 1)], costState: costState(7) }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.recorded).toEqual({ sessions: 2, unknownModelSessions: 0 });
    expect(JSON.stringify(result.recorded)).not.toContain("usd");
  });

  it("counts recorded sessions with zero tokens, contributing nothing to shares", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [record(NOW, { kind: "user" })], costState: costState(0) },
      { records: [sonnetOutput(NOW)], costState: null }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.basis.recorded).toEqual({ tokens: 0, sessions: 1 });
    expect(result.basis.calculated).toEqual({ tokens: 1_000_000, sessions: 1 });
    expect(result.shares.recorded).toBe(0);
    expect(result.shares.calculated).toBe(1);
  });

  it("puts a mixed session in calculated without spilling unpriced tokens into a bucket", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW), unpricedCall(NOW)], costState: null }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.basis.calculated).toEqual({ tokens: 2_000_000, sessions: 1 });
    expect(result.basis.unpriced).toEqual({ tokens: 0, sessions: 0 });
    expect(result.calculated.usd).toBeCloseTo(15, 10);
    expect(result.unpriced.calls).toBe(0);
    expect(result.unpriced.tokens).toBe(0);
  });

  it("routes unpriced-only sessions to unpriced with calls and tokens", () => {
    const sessions: CostProvenanceInput[] = [{ records: [unpricedCall(NOW)] }];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.basis.unpriced).toEqual({ tokens: 1_000_000, sessions: 1 });
    expect(result.unpriced).toEqual({ tokens: 1_000_000, calls: 1, sessions: 1 });
    expect(result.calculated.usd).toBe(0);
  });

  it("uses all window tokens as the share denominator, not the priced part", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW)] },
      { records: [unpricedCall(NOW)] }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.totalTokens).toBe(2_000_000);
    expect(result.shares.calculated).toBe(0.5);
    expect(result.shares.unpriced).toBe(0.5);
    expect(result.shares.recorded).toBe(0);
    expect(result.sharePercents.calculated + result.sharePercents.unpriced).toBe(100);
  });

  it("reports the three buckets as mutually exclusive and 100% in total", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW)], costState: costState(1) },
      { records: [sonnetOutput(NOW)] },
      { records: [unpricedCall(NOW)] }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.basis.recorded.sessions).toBe(1);
    expect(result.basis.calculated.sessions).toBe(1);
    expect(result.basis.unpriced.sessions).toBe(1);
    expect(result.totalTokens).toBe(3_000_000);
    // 三桶各占 1/3：最大余数的 1 个名额按固定行序补给 recorded。
    expect(result.sharePercents.recorded).toBe(34);
    expect(result.sharePercents.calculated).toBe(33);
    expect(result.sharePercents.unpriced).toBe(33);
    expect(
      COST_BASIS_ORDER.reduce((sum, basis) => sum + result.sharePercents[basis], 0)
    ).toBe(100);
  });

  it("only counts records inside the window", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW)], costState: costState(1) },
      { records: [sonnetOutput(SIX_DAYS_AGO)], costState: null },
      { records: [sonnetOutput(OLD)] }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.basis.recorded.sessions).toBe(1);
    expect(result.basis.calculated.sessions).toBe(1);
    expect(result.totalTokens).toBe(2_000_000);
  });

  it("returns no-usage for an empty window without inventing numbers", () => {
    const result = buildCostProvenance([], 7, NOW);

    expect(result.status).toBe("no-usage");
    expect(result.totalTokens).toBe(0);
    expect(result.shares).toEqual({ recorded: 0, calculated: 0, unpriced: 0 });
    expect(result.sharePercents).toEqual({ recorded: 0, calculated: 0, unpriced: 0 });
    expect(result.recorded).toBeNull();
    expect(result.calculated.sessions).toBe(0);
    expect(result.unpriced.sessions).toBe(0);
    expect(JSON.stringify(result)).not.toContain("NaN");
  });

  it("returns no-usage when every session is outside the window", () => {
    const result = buildCostProvenance([{ records: [sonnetOutput(OLD)] }], 7, NOW);
    expect(result.status).toBe("no-usage");
    expect(result.recorded).toBeNull();
  });

  it("carries the diagnostic caveats without rendering them", () => {
    const sessions: CostProvenanceInput[] = [
      {
        records: [sonnetOutput(NOW)],
        costState: costState(1, { snapshots: 3, unreadable: 2 })
      },
      {
        records: [sonnetOutput(NOW)],
        costStateUnreadable: 4
      }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.caveats.unreadableCostStates).toBe(6);
    expect(result.caveats.sessionsWithMultipleSnapshots).toBe(1);
  });

  it("passes the subscription state through without changing any number", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW)], costState: costState(1) },
      { records: [unpricedCall(NOW)] }
    ];
    const undeclared = buildCostProvenance(sessions, 7, NOW);
    const subscribed = buildCostProvenance(sessions, 7, NOW, "subscribed");

    expect(subscribed.subscription).toBe("subscribed");
    expect(subscribed.basis).toEqual(undeclared.basis);
    expect(subscribed.shares).toEqual(undeclared.shares);
    expect(subscribed.sharePercents).toEqual(undeclared.sharePercents);
    expect(subscribed.totalTokens).toBe(undeclared.totalTokens);
    expect(subscribed.calculated.usd).toBe(undeclared.calculated.usd);
  });

  it("counts recorded sessions flagged with unknown model cost", () => {
    const sessions: CostProvenanceInput[] = [
      {
        records: [sonnetOutput(NOW)],
        costState: costState(1, { hasUnknownModelCost: true })
      },
      { records: [sonnetOutput(NOW)], costState: costState(0.5) }
    ];
    const result = buildCostProvenance(sessions, 7, NOW);

    expect(result.recorded).toEqual({ sessions: 2, unknownModelSessions: 1 });
  });

  it("is deterministic for the same input", () => {
    const sessions: CostProvenanceInput[] = [
      { records: [sonnetOutput(NOW)], costState: costState(1) },
      { records: [unpricedCall(NOW)] }
    ];
    expect(buildCostProvenance(sessions, 7, NOW)).toEqual(
      buildCostProvenance(sessions, 7, NOW)
    );
  });

  it("keeps every number finite", () => {
    const result = buildCostProvenance(
      [
        { records: [record(NOW, { model: "claude-haiku-4", usage: { inputTokens: 1 } })] },
        { records: [unpricedCall(OLD)] }
      ],
      7,
      NOW
    );
    const numbers = [
      result.totalTokens,
      result.shares.recorded,
      result.shares.calculated,
      result.shares.unpriced,
      result.calculated.usd,
      ...COST_BASIS_ORDER.map((basis) => result.basis[basis].tokens),
      ...COST_BASIS_ORDER.map((basis) => result.sharePercents[basis])
    ];
    for (const value of numbers) {
      expect(Number.isFinite(value)).toBe(true);
    }
    // recorded === null 时没有 unknownModelSessions 可出现。
    expect(result.recorded).toBeNull();
  });
});
