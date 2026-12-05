import { describe, expect, it } from "vitest";
import {
  OFFICIAL_LIMITS_FILE_NAME,
  OFFICIAL_STALE_AFTER_MS,
  formatOfficialPercentage,
  freshnessOf,
  officialLimitsPath,
  officialWindowReadings,
  parseOfficialSnapshot,
  windowStatus,
  type OfficialSnapshot
} from "./officialLimits";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const HOUR = 3_600_000;

function rawSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    captured_at: NOW - 2 * 60_000,
    cc_version: "2.1.310",
    session_id: "sess-1",
    rate_limits: {
      five_hour: { used_percentage: 42, resets_at: Math.floor(NOW / 1000) + 3_600 },
      seven_day: { used_percentage: 31.5, resets_at: Math.floor(NOW / 1000) + 86_400 }
    },
    ...overrides
  };
}

function snapshotOf(overrides: Record<string, unknown> = {}): OfficialSnapshot {
  const parsed = parseOfficialSnapshot(rawSnapshot(overrides));
  if (parsed === null) throw new Error("夹具本身应当可解析");
  return parsed;
}

describe("parseOfficialSnapshot", () => {
  it("读出毫秒捕获时间与秒级重置时刻，不在这里做时间换算", () => {
    const snapshot = snapshotOf();
    expect(snapshot.capturedAt).toBe(NOW - 2 * 60_000);
    expect(snapshot.ccVersion).toBe("2.1.310");
    expect(snapshot.sessionId).toBe("sess-1");
    expect(snapshot.rateLimits?.fiveHour).toEqual({
      usedPercentage: 42,
      resetsAt: Math.floor(NOW / 1000) + 3_600,
      overLimit: false
    });
    expect(snapshot.rateLimits?.sevenDay?.usedPercentage).toBe(31.5);
  });

  it("rate_limits 为 null（非订阅 / 窗口全过期）仍是有效快照", () => {
    const snapshot = snapshotOf({ rate_limits: null });
    expect(snapshot.rateLimits).toBeNull();
    expect(freshnessOf(snapshot, NOW).status).toBe("fresh");
  });

  it("rate_limits 不是对象时按「本次没有限额」处理，不否定整个快照", () => {
    expect(snapshotOf({ rate_limits: "broken" }).rateLimits).toBeNull();
    expect(snapshotOf({ rate_limits: [1, 2] }).rateLimits).toBeNull();
  });

  it("超过 100 的百分比原样保留并标记，不裁剪", () => {
    const snapshot = snapshotOf({
      rate_limits: { five_hour: { used_percentage: 108, resets_at: null } }
    });
    expect(snapshot.rateLimits?.fiveHour?.usedPercentage).toBe(108);
    expect(snapshot.rateLimits?.fiveHour?.overLimit).toBe(true);
    expect(
      formatOfficialPercentage(snapshot.rateLimits!.fiveHour!)
    ).toBe("108%（超过 100%）");
  });

  it("坏字段只丢该字段：used_percentage 坏了仍保留 resets_at", () => {
    const snapshot = snapshotOf({
      rate_limits: {
        five_hour: { used_percentage: "42", resets_at: 1_800_000_000 },
        seven_day: { used_percentage: 31.5, resets_at: "later" }
      }
    });
    expect(snapshot.rateLimits?.fiveHour).toEqual({
      usedPercentage: null,
      resetsAt: 1_800_000_000,
      overLimit: false
    });
    expect(snapshot.rateLimits?.sevenDay).toEqual({
      usedPercentage: 31.5,
      resetsAt: null,
      overLimit: false
    });
  });

  it("两个字段都不可用的窗口判为 null；缺一个窗口不影响另一个", () => {
    const snapshot = snapshotOf({
      rate_limits: {
        five_hour: { used_percentage: null, resets_at: null },
        seven_day: { used_percentage: 12, resets_at: null }
      }
    });
    expect(snapshot.rateLimits?.fiveHour).toBeNull();
    expect(snapshot.rateLimits?.sevenDay?.usedPercentage).toBe(12);
  });

  it("顶层不是对象、或 captured_at 不是有限数字 → 整份无效", () => {
    expect(parseOfficialSnapshot(null)).toBeNull();
    expect(parseOfficialSnapshot("json")).toBeNull();
    expect(parseOfficialSnapshot([])).toBeNull();
    expect(parseOfficialSnapshot({ rate_limits: {} })).toBeNull();
    expect(parseOfficialSnapshot({ captured_at: "1796482134452" })).toBeNull();
    expect(parseOfficialSnapshot({ captured_at: Number.NaN })).toBeNull();
    expect(parseOfficialSnapshot({ captured_at: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it("可选字符串字段坏掉只丢自己", () => {
    const snapshot = snapshotOf({ cc_version: 213, session_id: null });
    expect(snapshot.ccVersion).toBeNull();
    expect(snapshot.sessionId).toBeNull();
  });

  it("小数百分比按一位小数显示，整数不补 .0", () => {
    expect(
      formatOfficialPercentage({ usedPercentage: 42, resetsAt: null, overLimit: false })
    ).toBe("42%");
    expect(
      formatOfficialPercentage({ usedPercentage: 31.5, resetsAt: null, overLimit: false })
    ).toBe("31.5%");
    expect(
      formatOfficialPercentage({ usedPercentage: null, resetsAt: null, overLimit: false })
    ).toBe("");
  });
});

describe("freshnessOf", () => {
  it("5 小时内是 fresh，恰好 5 小时是 stale（边界取 >=）", () => {
    const justUnder = snapshotOf({ captured_at: NOW - OFFICIAL_STALE_AFTER_MS + 1 });
    expect(freshnessOf(justUnder, NOW)).toEqual({
      status: "fresh",
      ageMs: OFFICIAL_STALE_AFTER_MS - 1
    });

    const exactly = snapshotOf({ captured_at: NOW - OFFICIAL_STALE_AFTER_MS });
    expect(freshnessOf(exactly, NOW)).toEqual({
      status: "stale",
      ageMs: OFFICIAL_STALE_AFTER_MS
    });
  });

  it("超过 5 小时是 stale", () => {
    expect(freshnessOf(snapshotOf({ captured_at: NOW - 6 * HOUR }), NOW).status).toBe("stale");
  });

  it("两个窗口的重置时刻都过了 → expired（即使捕获还很新）", () => {
    const snapshot = snapshotOf({
      rate_limits: {
        five_hour: { used_percentage: 42, resets_at: Math.floor(NOW / 1000) - 60 },
        seven_day: { used_percentage: 31.5, resets_at: Math.floor(NOW / 1000) - 1 }
      }
    });
    expect(freshnessOf(snapshot, NOW).status).toBe("expired");
  });

  it("只有一个窗口重置 → 不是整份 expired；该窗口由 windowStatus 单独判", () => {
    const snapshot = snapshotOf({
      rate_limits: {
        five_hour: { used_percentage: 42, resets_at: Math.floor(NOW / 1000) - 60 },
        seven_day: { used_percentage: 31.5, resets_at: Math.floor(NOW / 1000) + 60 }
      }
    });
    expect(freshnessOf(snapshot, NOW).status).toBe("fresh");
    expect(windowStatus(snapshot.rateLimits!.fiveHour, NOW)).toBe("expired");
    expect(windowStatus(snapshot.rateLimits!.sevenDay, NOW)).toBe("active");
  });

  it("重置时刻缺失是 unknown，不当成 expired", () => {
    const snapshot = snapshotOf({
      rate_limits: {
        five_hour: { used_percentage: 42, resets_at: null },
        seven_day: { used_percentage: 31.5, resets_at: null }
      }
    });
    expect(freshnessOf(snapshot, NOW).status).toBe("fresh");
    expect(windowStatus(snapshot.rateLimits!.fiveHour, NOW)).toBe("unknown");
    expect(windowStatus(null, NOW)).toBe("unknown");
  });

  it("时钟偏差导致 captured_at 在未来时返回负 age，仍是 fresh", () => {
    const snapshot = snapshotOf({ captured_at: NOW + 60_000 });
    expect(freshnessOf(snapshot, NOW)).toEqual({ status: "fresh", ageMs: -60_000 });
  });
});

describe("officialWindowReadings", () => {
  it("按 5 小时 → 周的顺序列出存在的窗口", () => {
    const readings = officialWindowReadings(snapshotOf());
    expect(readings.map((item) => item.label)).toEqual(["5h", "周"]);
    expect(readings.map((item) => item.key)).toEqual(["five_hour", "seven_day"]);
  });

  it("rate_limits 为 null 时为空数组", () => {
    expect(officialWindowReadings(snapshotOf({ rate_limits: null }))).toEqual([]);
  });
});

describe("officialLimitsPath", () => {
  it("POSIX 基路径用 /，Windows 基路径用 \\（与 archiveIndexPathOf 同一个 joinPath）", () => {
    expect(officialLimitsPath("/Users/me/Library/Application Support/app")).toBe(
      `/Users/me/Library/Application Support/app/${OFFICIAL_LIMITS_FILE_NAME}`
    );
    expect(officialLimitsPath("C:\\Users\\me\\AppData\\Roaming\\app")).toBe(
      `C:\\Users\\me\\AppData\\Roaming\\app\\${OFFICIAL_LIMITS_FILE_NAME}`
    );
  });
});
