import { beforeEach, describe, expect, it } from "vitest";
import {
  ALERT_THRESHOLD_STORAGE_KEY,
  DEFAULT_ALERT_THRESHOLD,
  getAlertThreshold,
  parseAlertThreshold,
  resetAlertThresholdForTest,
  setAlertThreshold,
  subscribeAlertThreshold
} from "./alertSettings";

beforeEach(() => {
  localStorage.clear();
  resetAlertThresholdForTest();
});

describe("alertSettings", () => {
  it("默认 80%", () => {
    expect(DEFAULT_ALERT_THRESHOLD).toBe(80);
    expect(getAlertThreshold()).toBe(80);
  });

  it("解析只认 70 / 80 / 90，其它值退回默认", () => {
    expect(parseAlertThreshold("70")).toBe(70);
    expect(parseAlertThreshold(90)).toBe(90);
    expect(parseAlertThreshold("85")).toBe(80);
    expect(parseAlertThreshold("broken")).toBe(80);
    expect(parseAlertThreshold(null)).toBe(80);
  });

  it("写入后持久化并广播订阅者", () => {
    let fired = 0;
    const unsubscribe = subscribeAlertThreshold(() => {
      fired += 1;
    });

    setAlertThreshold(90);
    expect(localStorage.getItem(ALERT_THRESHOLD_STORAGE_KEY)).toBe("90");
    expect(getAlertThreshold()).toBe(90);
    expect(fired).toBe(1);

    unsubscribe();
    setAlertThreshold(70);
    expect(fired).toBe(1);
  });
});
