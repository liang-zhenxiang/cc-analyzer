import { describe, expect, it } from "vitest";
import { bucketWidthDays, buildDayBuckets, formatSpanLabel } from "./SearchDistribution";
import type { SearchDaySlot } from "./searchIndex";
import { addLocalDays, dayStartOf } from "../usage/usageAggregations";

/**
 * 分桶的边界：`dayCount` 很小时（「全部时间」改成命中跨度后可能只剩 1–3 天），
 * 每柱必须仍是 1 天——`ceil(dayCount / 56)` 在 1–3 天必须取到 1 而不是 0，
 * 也不能因为整除舍入产生空桶。这里用本地今天做锚点，日期算术走 `addLocalDays`。
 */
const today = dayStartOf(Date.now());

function slotsOf(days: number): SearchDaySlot[] {
  return Array.from({ length: days }, (_, index) => ({
    dayStart: addLocalDays(today, index),
    count: index === 0 ? 1 : 0
  }));
}

describe("buildDayBuckets", () => {
  it("1–3 天：每柱 1 天，桶数等于天数，首尾严格相接", () => {
    for (const days of [1, 2, 3]) {
      expect(bucketWidthDays(days)).toBe(1);
      const buckets = buildDayBuckets(slotsOf(days));
      expect(buckets).toHaveLength(days);
      for (let index = 0; index < buckets.length; index += 1) {
        const bucket = buckets[index];
        expect(bucket.startMs).toBe(addLocalDays(today, index));
        expect(bucket.endMs).toBe(addLocalDays(bucket.startMs, 1));
        if (index > 0) expect(bucket.startMs).toBe(buckets[index - 1].endMs);
      }
    }
  });

  it("空数组 → 空桶，不产生 0 宽度或空柱", () => {
    expect(buildDayBuckets([])).toEqual([]);
    expect(bucketWidthDays(0)).toBe(1);
  });

  it("56 天仍每柱 1 天；57 天起每柱 2 天，末桶可取不满", () => {
    expect(bucketWidthDays(56)).toBe(1);
    expect(buildDayBuckets(slotsOf(56))).toHaveLength(56);
    expect(bucketWidthDays(57)).toBe(2);
    const buckets = buildDayBuckets(slotsOf(57));
    expect(buckets).toHaveLength(29);
    expect(buckets[buckets.length - 1].days).toHaveLength(1);
  });
});

describe("formatSpanLabel", () => {
  it("单日只印一次日期，双日区间用短横线", () => {
    const single = { startMs: today, endMs: addLocalDays(today, 1) };
    expect(formatSpanLabel(single)).toBe(
      `${new Date(today).getMonth() + 1}/${new Date(today).getDate()}`
    );
    const twoDays = { startMs: today, endMs: addLocalDays(today, 2) };
    const last = addLocalDays(today, 1);
    expect(formatSpanLabel(twoDays)).toBe(
      `${new Date(today).getMonth() + 1}/${new Date(today).getDate()}–${new Date(last).getMonth() + 1}/${new Date(last).getDate()}`
    );
  });
});
