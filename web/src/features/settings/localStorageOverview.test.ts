import { describe, expect, it } from "vitest";
import {
  LOCAL_STORAGE_CATEGORY_LABELS,
  LOCAL_STORAGE_CATEGORY_ORDER,
  LOCAL_STORAGE_ENTRIES,
  collectLocalStorageUsage,
  estimateLocalStorageBytes,
  isPrefixStorageTarget,
  resetLocalStorageEntry
} from "./localStorageOverview";

/** 内存 storage：只实现总览用到的 4 个成员，行为与浏览器 Storage 一致。 */
function createStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    getItem(key: string) {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
    keys() {
      return [...data.keys()];
    }
  };
}

describe("LOCAL_STORAGE_ENTRIES 注册表", () => {
  it("覆盖关键已知键，且键名唯一、都是 cca- 前缀", () => {
    const keys = LOCAL_STORAGE_ENTRIES.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key.startsWith("cca-")).toBe(true);

    const byKey = new Map(LOCAL_STORAGE_ENTRIES.map((entry) => [entry.key, entry]));
    // 用户内容类必须覆盖这些键。
    for (const key of [
      "cca-session-notes-v1",
      "cca-session-bookmarks-v1",
      "cca-saved-searches",
      "cca-search-history-v1",
      "cca-recent-sessions-v1",
      "cca-recent-commands-v1",
      "cca-custom-pricing-v1",
      "cca-project-budgets-v2",
      "cca-project-budgets-v1",
      "cca-monthly-budget-usd-v1",
      "cca-usage-lens-v1"
    ]) {
      expect(byKey.get(key)?.category, key).toBe("content");
      expect(byKey.get(key)?.kind, key).toBe("exact");
    }
    // 搜索历史（Issue #571）：归类为用户内容，标签与说明可读。
    expect(byKey.get("cca-search-history-v1")?.label).toBe("搜索历史");
    expect(byKey.get("cca-search-history-v1")?.description).toContain("只存本机");
    // 偏好设置与提醒记录的代表键。
    expect(byKey.get("cca-theme")?.category).toBe("preference");
    expect(byKey.get("cca-thresholds")?.category).toBe("preference");
    expect(byKey.get("cca-claude-root")?.category).toBe("preference");
    expect(byKey.get("cca-limit-alert-threshold")?.category).toBe("alert");
    expect(byKey.get("cca-alert-rules-v1")?.category).toBe("alert");
    expect(byKey.get("cca-alert-inbox-v1")?.category).toBe("alert");
    // 两个动态前缀键按 prefix 登记。
    expect(byKey.get("cca-limit-alerts:")?.kind).toBe("prefix");
    expect(byKey.get("cca-limit-alerts:")?.category).toBe("alert");
    expect(byKey.get("cca-anomaly-alerts:")?.kind).toBe("prefix");
    expect(byKey.get("cca-anomaly-alerts:")?.category).toBe("alert");

    // 事件名不是 localStorage 键，不能混进注册表。
    for (const eventName of [
      "cca-demo-change",
      "cca-demo-enter",
      "cca-demo-exit",
      "cca-claude-root-changed"
    ]) {
      expect(byKey.has(eventName), eventName).toBe(false);
    }
    // 每条都有可读名称与说明。
    for (const entry of LOCAL_STORAGE_ENTRIES) {
      expect(entry.label.length, entry.key).toBeGreaterThan(0);
      expect(entry.description.length, entry.key).toBeGreaterThan(0);
    }
  });

  it("分类顺序固定为偏好设置 → 用户内容 → 提醒记录 → 其他", () => {
    expect(LOCAL_STORAGE_CATEGORY_ORDER).toEqual(["preference", "content", "alert", "other"]);
    expect(LOCAL_STORAGE_CATEGORY_LABELS).toEqual({
      preference: "偏好设置",
      content: "用户内容",
      alert: "提醒记录",
      other: "其他"
    });
  });
});

describe("collectLocalStorageUsage", () => {
  it("空 storage 返回 0 与空分组", () => {
    const result = collectLocalStorageUsage(createStorage());
    expect(result).toEqual({ totalBytes: 0, itemCount: 0, keyCount: 0, groups: [] });
  });

  it("只列实际存在的已知键，未知 cca-* 归入其他，非 cca- 键完全忽略", () => {
    const secret = "这是不能出现在结果里的备注内容";
    const storage = createStorage({
      "cca-theme": "dark",
      "cca-session-notes-v1": JSON.stringify({ notes: { "/secret/path": { note: secret } } }),
      "cca-unknown-thing": "xyz",
      "not-cca": "keep"
    });

    const result = collectLocalStorageUsage(storage);

    expect(result.groups.map((group) => group.category)).toEqual([
      "preference",
      "content",
      "other"
    ]);
    expect(result.groups.map((group) => group.label)).toEqual(["偏好设置", "用户内容", "其他"]);

    const preference = result.groups[0];
    expect(preference.entries).toHaveLength(1);
    expect(preference.entries[0]).toMatchObject({
      key: "cca-theme",
      label: "主题",
      kind: "exact",
      bytes: estimateLocalStorageBytes("cca-theme", "dark")
    });
    expect(preference.entries[0].bytes).toBe(26);
    expect(preference.entries[0].matches).toBeUndefined();

    const content = result.groups[1];
    expect(content.entries.map((entry) => entry.key)).toEqual(["cca-session-notes-v1"]);
    expect(content.entries[0].label).toBe("会话备注与标签");

    const other = result.groups[2];
    expect(other.entries).toHaveLength(1);
    expect(other.entries[0]).toMatchObject({
      key: "cca-unknown-thing",
      label: "其他本机设置",
      kind: "exact",
      bytes: estimateLocalStorageBytes("cca-unknown-thing", "xyz")
    });

    // 非 cca- 键与值内容都不进入结果。
    expect(result.keyCount).toBe(3);
    expect(result.itemCount).toBe(3);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("/secret/path");
    expect(serialized).not.toContain("not-cca");
    expect(serialized).not.toContain("dark");
    expect(serialized).not.toContain("xyz");
    expect(result.totalBytes).toBe(26 + content.entries[0].bytes + 40);
  });

  it("prefix 项聚合所有匹配键的大小与条数，且不吞掉同名 exact 键", () => {
    const storage = createStorage({
      "cca-limit-alerts:window-a": "111",
      "cca-limit-alerts:window-b": "222",
      "cca-anomaly-alerts:2026-01-01": "1",
      "cca-limit-alert-threshold": "80",
      "cca-theme": "light"
    });

    const result = collectLocalStorageUsage(storage);
    const alert = result.groups.find((group) => group.category === "alert");
    expect(alert).toBeDefined();
    const prefixRow = alert?.entries.find((entry) => entry.key === "cca-limit-alerts:");
    expect(prefixRow).toMatchObject({
      label: "越线提醒去重记录",
      kind: "prefix",
      matches: 2,
      bytes:
        estimateLocalStorageBytes("cca-limit-alerts:window-a", "111") +
        estimateLocalStorageBytes("cca-limit-alerts:window-b", "222")
    });
    expect(prefixRow?.bytes).toBe(112);

    const anomalyRow = alert?.entries.find((entry) => entry.key === "cca-anomaly-alerts:");
    expect(anomalyRow).toMatchObject({ kind: "prefix", matches: 1, bytes: 60 });

    const thresholdRow = alert?.entries.find(
      (entry) => entry.key === "cca-limit-alert-threshold"
    );
    expect(thresholdRow).toMatchObject({ kind: "exact", bytes: 54 });
    expect(thresholdRow?.matches).toBeUndefined();

    expect(result.keyCount).toBe(5);
    expect(result.itemCount).toBe(4);
    expect(result.groups.map((group) => group.category)).toEqual(["preference", "alert"]);
    expect(result.totalBytes).toBe(28 + 112 + 60 + 54);
    expect(alert?.bytes).toBe(112 + 60 + 54);
  });

  it("未知 cca-* 键按字典序稳定排列，分类合计等于各项之和", () => {
    const storage = createStorage({
      "cca-zeta": "1",
      "cca-alpha": "2",
      "cca-theme": "light"
    });
    const result = collectLocalStorageUsage(storage);
    const other = result.groups.find((group) => group.category === "other");
    expect(other?.entries.map((entry) => entry.key)).toEqual(["cca-alpha", "cca-zeta"]);
    expect(other?.bytes).toBe(
      (other?.entries ?? []).reduce((sum, entry) => sum + entry.bytes, 0)
    );
    expect(result.totalBytes).toBe(
      result.groups.reduce((sum, group) => sum + group.bytes, 0)
    );
  });

  it("空字符串值也算存在，并按键长计入占用", () => {
    const storage = createStorage({ "cca-accent": "" });
    const result = collectLocalStorageUsage(storage);
    expect(result.itemCount).toBe(1);
    expect(result.totalBytes).toBe("cca-accent".length * 2);
  });
});

describe("resetLocalStorageEntry", () => {
  it("exact 键：只删目标，返回 1，其他键（含非 cca-）保留", () => {
    const storage = createStorage({
      "cca-theme": "dark",
      "cca-session-notes-v1": "{}",
      "not-cca": "keep"
    });

    expect(resetLocalStorageEntry("cca-theme", storage)).toBe(1);
    expect(storage.getItem("cca-theme")).toBeNull();
    expect(storage.getItem("cca-session-notes-v1")).toBe("{}");
    expect(storage.getItem("not-cca")).toBe("keep");
    expect(resetLocalStorageEntry("cca-theme", storage)).toBe(0);
  });

  it("prefix 项：删除所有匹配键并返回条数，不碰其它键", () => {
    const storage = createStorage({
      "cca-limit-alerts:a": "1",
      "cca-limit-alerts:b": "2",
      "cca-anomaly-alerts:2026-01-01": "3",
      "cca-limit-alert-threshold": "80",
      "not-cca": "keep"
    });

    expect(isPrefixStorageTarget("cca-limit-alerts:")).toBe(true);
    expect(isPrefixStorageTarget("cca-theme")).toBe(false);
    expect(resetLocalStorageEntry("cca-limit-alerts:", storage)).toBe(2);
    expect(storage.keys()).toEqual([
      "cca-anomaly-alerts:2026-01-01",
      "cca-limit-alert-threshold",
      "not-cca"
    ]);
  });

  it("未知的 cca-* exact 键可被重置；非 cca- 目标一律拒绝", () => {
    const storage = createStorage({
      "cca-unknown-thing": "x",
      "not-cca": "keep"
    });

    expect(resetLocalStorageEntry("cca-unknown-thing", storage)).toBe(1);
    expect(storage.getItem("cca-unknown-thing")).toBeNull();
    expect(resetLocalStorageEntry("not-cca", storage)).toBe(0);
    expect(resetLocalStorageEntry("cca-", storage)).toBe(0);
    expect(storage.getItem("not-cca")).toBe("keep");
  });
});
