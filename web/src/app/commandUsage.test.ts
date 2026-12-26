import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RECENT_COMMANDS_MAX,
  RECENT_COMMANDS_STORAGE_KEY,
  loadRecentCommands,
  parseRecentCommands,
  recordRecentCommand,
  resetCommandUsageForTest
} from "./commandUsage";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("parseRecentCommands", () => {
  it("坏 JSON / 非数组一律当空", () => {
    expect(parseRecentCommands("{bad")).toEqual([]);
    expect(parseRecentCommands(null)).toEqual([]);
    expect(parseRecentCommands({ ids: ["a"] })).toEqual([]);
    expect(parseRecentCommands(42)).toEqual([]);
  });

  it("只保留非空字符串，去重并截到上限", () => {
    expect(
      parseRecentCommands([
        "nav-usage",
        "",
        "  ",
        42,
        "nav-usage",
        "theme-dark",
        null,
        "nav-monitor",
        "toggle-kiosk",
        "shortcut-sheet",
        "open-search"
      ])
    ).toEqual(["nav-usage", "theme-dark", "nav-monitor", "toggle-kiosk", "shortcut-sheet"]);
  });
});

describe("loadRecentCommands / recordRecentCommand", () => {
  it("缺失 / 坏 JSON 回退为空", () => {
    expect(loadRecentCommands()).toEqual([]);
    window.localStorage.setItem(RECENT_COMMANDS_STORAGE_KEY, "not json");
    expect(loadRecentCommands()).toEqual([]);
  });

  it("记录按最近在前排列，重复执行移到最前", () => {
    recordRecentCommand("nav-usage");
    recordRecentCommand("theme-dark");
    const next = recordRecentCommand("nav-usage");
    expect(next).toEqual(["nav-usage", "theme-dark"]);
    expect(JSON.parse(window.localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY) ?? "null")).toEqual(
      next
    );
  });

  it("最多保留 5 条，空 id 被忽略", () => {
    for (let index = 0; index < RECENT_COMMANDS_MAX + 2; index += 1) {
      recordRecentCommand(`cmd-${index}`);
    }
    expect(recordRecentCommand("   ")).toEqual([
      `cmd-${RECENT_COMMANDS_MAX + 1}`,
      `cmd-${RECENT_COMMANDS_MAX}`,
      `cmd-${RECENT_COMMANDS_MAX - 1}`,
      `cmd-${RECENT_COMMANDS_MAX - 2}`,
      `cmd-${RECENT_COMMANDS_MAX - 3}`
    ]);
  });

  it("写入失败不抛错", () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      }
    };
    expect(() => recordRecentCommand("nav-usage", storage)).not.toThrow();
    expect(recordRecentCommand("nav-usage", storage)).toEqual(["nav-usage"]);
  });

  it("Node / 无 localStorage 环境下安全", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(loadRecentCommands()).toEqual([]);
    expect(() => recordRecentCommand("nav-usage")).not.toThrow();
    expect(recordRecentCommand("nav-usage")).toEqual(["nav-usage"]);
    expect(() => resetCommandUsageForTest()).not.toThrow();
  });

  it("resetCommandUsageForTest 清掉存储键", () => {
    recordRecentCommand("nav-usage");
    resetCommandUsageForTest();
    expect(window.localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY)).toBeNull();
    expect(loadRecentCommands()).toEqual([]);
  });
});
