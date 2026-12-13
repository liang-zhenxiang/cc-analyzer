import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { addLocalDays, dayStartOf } from "./usageAggregations";
import type { UsageSessionInput } from "./usageAggregations";
import {
  buildCrossTimeline,
  bucketRangeLabel,
  bucketStartOf,
  CROSS_TIMELINE_BUCKET_COUNT
} from "./crossTimeline";

/**
 * 跨来源统一时间轴（Issue #491）的口径单测。重点不是「画出来了」，而是：
 * - 10 分钟桶的边界归后一桶；
 * - 跨午夜只落当天那段，两天各自记账；
 * - 来源只认 `source === "codex"`，其余归 Claude；
 * - 两条泳道共用同一个 maxTokens，不各自归一化；
 * - 日期带升序、含今天、空日保留、合计与会话数可对账；
 * - 今天之后没有格子。
 */

const NOW = new Date(2026, 0, 15, 18, 0).getTime();
const TODAY = dayStartOf(NOW);
const YESTERDAY = addLocalDays(TODAY, -1);

function at(dayOffset: number, hour = 12, minute = 0, second = 0): number {
  return new Date(2026, 0, 15 + dayOffset, hour, minute, second).getTime();
}

function record(
  id: string,
  timestamp: number,
  reading?: SessionUsage
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    model: "claude-sonnet-4-5-20250929",
    text: "",
    isError: false,
    raw: {},
    ...(reading ? { usage: reading } : {})
  };
}

function input(
  records: SessionRecord[],
  projectLabel: string,
  source?: "claude" | "codex"
): UsageSessionInput {
  return source ? { records, projectLabel, source } : { records, projectLabel };
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

describe("buildCrossTimeline", () => {
  it("把记录按本地 10 分钟桶分桶，边界归后一桶", () => {
    const timeline = buildCrossTimeline(
      [
        input(
          [
            record("a1", at(0, 9, 9, 59), { inputTokens: 100 }),
            record("a2", at(0, 9, 10, 0), { inputTokens: 200 })
          ],
          "-work-a"
        )
      ],
      7,
      NOW,
      TODAY
    );

    expect(timeline.claude.buckets).toHaveLength(CROSS_TIMELINE_BUCKET_COUNT);
    expect(timeline.claude.buckets[54].tokens).toBe(100); // 09:00–09:10
    expect(timeline.claude.buckets[55].tokens).toBe(200); // 09:10–09:20
    expect(sum(timeline.claude.buckets.map((bucket) => bucket.tokens))).toBe(300);
  });

  it("跨午夜只落当天那段：昨天 23:55 与今天 00:05 分属两天", () => {
    const records = [
      record("a1", at(-1, 23, 55), { inputTokens: 300 }),
      record("a2", at(0, 0, 5), { inputTokens: 700 })
    ];
    const inputs = [input(records, "-work-midnight")];

    const today = buildCrossTimeline(inputs, 7, NOW, TODAY);
    expect(today.dayStarts).toHaveLength(7);
    expect(today.claude.buckets[0].tokens).toBe(700);
    expect(today.claude.buckets[143].tokens).toBe(0);
    expect(today.selected.tokens).toBe(700);
    // 日带里昨天也只记自己那段。
    const yesterdayCell = today.cells.find((cell) => cell.dayStart === YESTERDAY)!;
    expect(yesterdayCell.tokens).toBe(300);

    const yesterday = buildCrossTimeline(inputs, 7, NOW, YESTERDAY);
    expect(yesterday.claude.buckets[143].tokens).toBe(300);
    expect(yesterday.claude.buckets[0].tokens).toBe(0);
    expect(yesterday.selected.tokens).toBe(300);
  });

  it("来源分离：source=codex 归 Codex，缺省归 Claude", () => {
    const timeline = buildCrossTimeline(
      [
        input([record("a1", at(0, 10, 0), { inputTokens: 400 })], "-work-a"),
        input(
          [record("c1", at(0, 10, 0), { inputTokens: 600 })],
          "-work-codex",
          "codex"
        )
      ],
      7,
      NOW,
      TODAY
    );

    const bucket = timeline.claude.buckets[60]; // 10:00–10:10
    expect(bucket).toMatchObject({ tokens: 400, sessions: 1 });
    expect(timeline.codex.buckets[60]).toMatchObject({ tokens: 600, sessions: 1 });
    expect(timeline.selected.claude.tokens).toBe(400);
    expect(timeline.selected.codex.tokens).toBe(600);
    expect(timeline.selected.tokens).toBe(1_000);
    expect(timeline.hasClaude).toBe(true);
    expect(timeline.hasCodex).toBe(true);
  });

  it("两条泳道共用 maxTokens：取所有桶的最大值，不是各自归一化", () => {
    const timeline = buildCrossTimeline(
      [
        input(
          [
            record("a1", at(0, 9, 0), { inputTokens: 100 }),
            record("a2", at(0, 9, 20), { inputTokens: 900 })
          ],
          "-work-a"
        ),
        input(
          [record("c1", at(0, 11, 0), { inputTokens: 1_500 })],
          "-work-codex",
          "codex"
        )
      ],
      7,
      NOW,
      TODAY
    );

    expect(timeline.maxTokens).toBe(1_500);
    // 同一个 max 同时覆盖两车道：任一桶都不会超过它。
    for (const lane of [timeline.claude, timeline.codex]) {
      for (const bucket of lane.buckets) {
        expect(bucket.tokens).toBeLessThanOrEqual(timeline.maxTokens);
      }
    }
    expect(timeline.peakBucketIndex).toBe(66); // 11:00–11:10
    expect(timeline.peakTokens).toBe(1_500);
  });

  it("空数据：日期带仍保留 N 格，选中今天，无来源", () => {
    const timeline = buildCrossTimeline([], 7, NOW);

    expect(timeline.days).toBe(7);
    expect(timeline.dayStarts).toHaveLength(7);
    expect(timeline.dayStarts[6]).toBe(TODAY);
    expect(timeline.selectedDayStart).toBe(TODAY);
    expect(timeline.cells.every((cell) => cell.tokens === 0 && cell.sessions === 0)).toBe(
      true
    );
    expect(timeline.hasClaude).toBe(false);
    expect(timeline.hasCodex).toBe(false);
    expect(timeline.hasAnyRecords).toBe(false);
    expect(timeline.maxTokens).toBe(0);
    expect(timeline.peakBucketIndex).toBeNull();
    expect(timeline.claude.buckets).toHaveLength(CROSS_TIMELINE_BUCKET_COUNT);
  });

  it("日期带升序、含今天、空日保留，合计与会话数可对账", () => {
    const timeline = buildCrossTimeline(
      [
        input(
          [
            record("a1", at(0, 9, 0), { inputTokens: 100, outputTokens: 50 }),
            // 同一会话同一天的第二条记录：会话数仍是 1。
            record("a2", at(0, 10, 0), { inputTokens: 200 })
          ],
          "-work-a"
        ),
        input(
          [record("c1", at(-3, 12, 0), { inputTokens: 500 })],
          "-work-codex",
          "codex"
        )
      ],
      7,
      NOW,
      TODAY
    );

    expect(timeline.dayStarts).toEqual([
      addLocalDays(TODAY, -6),
      addLocalDays(TODAY, -5),
      addLocalDays(TODAY, -4),
      addLocalDays(TODAY, -3),
      addLocalDays(TODAY, -2),
      addLocalDays(TODAY, -1),
      TODAY
    ]);
    const today = timeline.cells[6];
    expect(today.claude).toEqual({ tokens: 350, sessions: 1 });
    expect(today.codex).toEqual({ tokens: 0, sessions: 0 });
    expect(today.tokens).toBe(350);
    expect(today.sessions).toBe(1);

    const codexDay = timeline.cells[3];
    expect(codexDay.codex).toEqual({ tokens: 500, sessions: 1 });
    expect(codexDay.tokens).toBe(500);

    // 空日不收缩时间轴。
    expect(timeline.cells[0]).toMatchObject({ tokens: 0, sessions: 0 });
    // 选中日的 token 恒等于该来源全部桶之和。
    expect(sum(timeline.claude.buckets.map((bucket) => bucket.tokens))).toBe(
      timeline.selected.claude.tokens
    );
  });

  it("窗口过滤：窗外记录不进日带，也不会被分桶", () => {
    const timeline = buildCrossTimeline(
      [
        input(
          [
            record("old", at(-7, 12, 0), { inputTokens: 9_000_000 }),
            record("in", at(-6, 12, 0), { inputTokens: 1_000 })
          ],
          "-work-a"
        )
      ],
      7,
      NOW,
      TODAY
    );

    expect(timeline.cells.every((cell) => cell.tokens !== 9_000_000)).toBe(true);
    expect(sum(timeline.cells.map((cell) => cell.tokens))).toBe(1_000);
  });

  it("今天之后没有格子：未来时间戳不进任何一天，也不会出现第 N+1 格", () => {
    const timeline = buildCrossTimeline(
      [input([record("future", at(1, 9, 0), { inputTokens: 5_000 })], "-work-a")],
      7,
      NOW,
      TODAY
    );

    expect(timeline.dayStarts).toHaveLength(7);
    expect(timeline.dayStarts[6]).toBe(TODAY);
    expect(timeline.hasAnyRecords).toBe(false);
    expect(sum(timeline.cells.map((cell) => cell.tokens))).toBe(0);
  });

  it("默认选中最近有 token 的一天；显式传入的选中日优先", () => {
    const inputs = [
      input([record("a1", at(-3, 12, 0), { inputTokens: 100 })], "-work-a"),
      input(
        [record("c1", at(-1, 12, 0), { inputTokens: 200 })],
        "-work-codex",
        "codex"
      )
    ];

    const latest = buildCrossTimeline(inputs, 7, NOW);
    expect(latest.selectedDayStart).toBe(YESTERDAY);
    expect(latest.selected.tokens).toBe(200);

    const explicit = buildCrossTimeline(inputs, 7, NOW, addLocalDays(TODAY, -3));
    expect(explicit.selectedDayStart).toBe(addLocalDays(TODAY, -3));
    expect(explicit.selected.tokens).toBe(100);

    // 传入窗口外的日子：回退到最近有读数的一天，而不是硬画一个空日。
    const outside = buildCrossTimeline(inputs, 7, NOW, addLocalDays(TODAY, -30));
    expect(outside.selectedDayStart).toBe(YESTERDAY);
  });

  it("没有 usage 的记录计入会话数，但不计 token，也不冒充「有来源用量」", () => {
    const timeline = buildCrossTimeline(
      [input([record("a1", at(0, 9, 0))], "-work-a")],
      7,
      NOW,
      TODAY
    );

    expect(timeline.hasAnyRecords).toBe(true);
    expect(timeline.hasClaude).toBe(false);
    expect(timeline.hasCodex).toBe(false);
    expect(timeline.selected.sessions).toBe(1);
    expect(timeline.selected.tokens).toBe(0);
    expect(timeline.claude.buckets[54]).toMatchObject({ tokens: 0, sessions: 1 });
  });

  it("同一会话在同一桶的多条记录只算一个会话，token 照常相加", () => {
    const timeline = buildCrossTimeline(
      [
        input(
          [
            record("a1", at(0, 9, 1), { inputTokens: 100 }),
            record("a2", at(0, 9, 5), { outputTokens: 200 })
          ],
          "-work-a"
        )
      ],
      7,
      NOW,
      TODAY
    );

    expect(timeline.claude.buckets[54]).toMatchObject({ tokens: 300, sessions: 1 });
  });

  it("跨午夜会话在两天各算一次会话", () => {
    const timeline = buildCrossTimeline(
      [
        input(
          [
            record("a1", at(-1, 23, 55), { inputTokens: 100 }),
            record("a2", at(0, 0, 5), { inputTokens: 200 })
          ],
          "-work-midnight"
        )
      ],
      7,
      NOW,
      TODAY
    );

    expect(timeline.cells.find((cell) => cell.dayStart === YESTERDAY)!.claude.sessions).toBe(1);
    expect(timeline.cells.find((cell) => cell.dayStart === TODAY)!.claude.sessions).toBe(1);
  });

  it("天数为 0 / 负数 / 小数时归一为至少 1 天", () => {
    const zero = buildCrossTimeline([], 0, NOW);
    expect(zero.days).toBe(1);
    expect(zero.dayStarts).toEqual([TODAY]);

    const fractional = buildCrossTimeline([], 3.9, NOW);
    expect(fractional.days).toBe(3);
    expect(fractional.dayStarts).toHaveLength(3);
  });
});

describe("bucketRangeLabel / bucketStartOf", () => {
  it("把桶序号写成 HH:mm–HH:mm，末桶结束是 24:00", () => {
    expect(bucketRangeLabel(0)).toBe("00:00–00:10");
    expect(bucketRangeLabel(54)).toBe("09:00–09:10");
    expect(bucketRangeLabel(143)).toBe("23:50–24:00");
  });

  it("桶起点按本地日历分量构造，不靠整毫秒相加", () => {
    expect(bucketStartOf(TODAY, 0)).toBe(new Date(2026, 0, 15, 0, 0, 0, 0).getTime());
    expect(bucketStartOf(TODAY, 54)).toBe(new Date(2026, 0, 15, 9, 0, 0, 0).getTime());
    expect(bucketStartOf(TODAY, 143)).toBe(new Date(2026, 0, 15, 23, 50, 0, 0).getTime());
  });
});
