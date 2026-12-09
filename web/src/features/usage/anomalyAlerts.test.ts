import { beforeEach, describe, expect, it } from "vitest";
import type { AnomalyDay } from "./anomalyDays";
import {
  ANOMALY_ALERTED_KEY_PREFIX,
  ANOMALY_ALERT_WINDOW_DAYS,
  anomalyAlertMessage,
  markAnomalyAlerted,
  pickAnomalyAlert,
  readAnomalyAlertedDates
} from "./anomalyAlerts";

/** 本地时间 2026-12-09 12:00；日期标签一律按本地日历日断言。 */
const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();
const TODAY = "2026-12-09";
const YESTERDAY = "2026-12-08";
const DAY_BEFORE = "2026-12-07";
const THREE_DAYS_AGO = "2026-12-06";

function day(
  date: string,
  kind: AnomalyDay["kind"],
  z: number | null,
  tokens = 1_000
): AnomalyDay {
  return { date, tokens, z, kind };
}

beforeEach(() => {
  localStorage.clear();
});

describe("pickAnomalyAlert", () => {
  it("提醒昨天的 spike，原样带出日期、z 与 token", () => {
    const anomalies = [day(YESTERDAY, "spike", 4.8, 12_345)];
    expect(pickAnomalyAlert(anomalies, NOW, new Set())).toEqual({
      date: YESTERDAY,
      z: 4.8,
      tokens: 12_345
    });
  });

  it("今天不参与判定（数据未完成）", () => {
    expect(pickAnomalyAlert([day(TODAY, "spike", 5)], NOW, new Set())).toBeNull();
  });

  it("只挑 spike：dip 与普通日都不提醒", () => {
    const anomalies = [day(YESTERDAY, "dip", -4.8), day(DAY_BEFORE, "-", 0.3)];
    expect(pickAnomalyAlert(anomalies, NOW, new Set())).toBeNull();
  });

  it("2 天窗口：前天是边界内，三天前不再补发", () => {
    expect(pickAnomalyAlert([day(DAY_BEFORE, "spike", 3)], NOW, new Set())).toEqual({
      date: DAY_BEFORE,
      z: 3,
      tokens: 1_000
    });
    expect(pickAnomalyAlert([day(THREE_DAYS_AGO, "spike", 3)], NOW, new Set())).toBeNull();
    expect(ANOMALY_ALERT_WINDOW_DAYS).toBe(2);
  });

  it("最近一天优先：昨天与前天都是 spike 时只报昨天", () => {
    const anomalies = [day(DAY_BEFORE, "spike", 3), day(YESTERDAY, "spike", 5)];
    expect(pickAnomalyAlert(anomalies, NOW, new Set())?.date).toBe(YESTERDAY);
  });

  it("同一天只提醒一次：昨天已提醒则跳过，仍可补报未提醒的前天", () => {
    const anomalies = [day(DAY_BEFORE, "spike", 3), day(YESTERDAY, "spike", 5)];
    expect(pickAnomalyAlert(anomalies, NOW, new Set([YESTERDAY]))?.date).toBe(DAY_BEFORE);
    expect(pickAnomalyAlert(anomalies, NOW, new Set([YESTERDAY, DAY_BEFORE]))).toBeNull();
  });

  it("样本不足（z 为 null）不出：即使 kind 被上游写错也不发", () => {
    expect(
      pickAnomalyAlert([day(YESTERDAY, "spike", null)], NOW, new Set())
    ).toBeNull();
  });

  it("空序列与非法 now 都安全返回 null", () => {
    expect(pickAnomalyAlert([], NOW, new Set())).toBeNull();
    expect(pickAnomalyAlert([day(YESTERDAY, "spike", 3)], Number.NaN, new Set())).toBeNull();
  });
});

describe("anomalyAlertMessage", () => {
  it("沿用晨报口径：MM-DD + 带符号的一位小数 σ", () => {
    expect(anomalyAlertMessage({ date: "2026-12-07", z: 4.8, tokens: 1 })).toBe(
      "12-07 用量异常（+4.8σ）"
    );
  });
});

describe("已提醒日期的持久化", () => {
  it("key 里带日期，读回只拿日期集合", () => {
    markAnomalyAlerted(YESTERDAY, NOW);
    expect(localStorage.getItem(`${ANOMALY_ALERTED_KEY_PREFIX}${YESTERDAY}`)).toBe(
      String(NOW)
    );
    expect([...readAnomalyAlertedDates()]).toEqual([YESTERDAY]);
  });

  it("写入过期条目会被清掉", () => {
    const nineDaysAgo = NOW - 9 * 24 * 60 * 60 * 1000;
    localStorage.setItem(`${ANOMALY_ALERTED_KEY_PREFIX}${THREE_DAYS_AGO}`, String(nineDaysAgo));
    markAnomalyAlerted(YESTERDAY, NOW);
    expect(readAnomalyAlertedDates()).toEqual(new Set([YESTERDAY]));
  });
});
