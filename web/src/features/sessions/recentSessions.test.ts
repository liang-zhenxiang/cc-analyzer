import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RECENT_SESSIONS_MAX,
  RECENT_SESSIONS_STORAGE_KEY,
  clearRecentSessionsForTest,
  loadRecentSessions,
  parseRecentSessions,
  recordRecentSession,
  type RecentSessionEntry
} from "./recentSessions";

const PATH_A = "/home/tester/.claude/projects/-repo-a/aaa.jsonl";
const PATH_B = "/home/tester/.claude/projects/-repo-b/bbb.jsonl";
const PATH_C = "/home/tester/.claude/projects/-repo-c/ccc.jsonl";

function entry(overrides: Partial<RecentSessionEntry> = {}): RecentSessionEntry {
  return {
    path: PATH_A,
    title: "修复登录",
    projectLabel: "repo-a",
    openedAt: 1_700_000_000_000,
    ...overrides
  };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map)
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("parseRecentSessions", () => {
  it("坏 JSON / 非对象 / 缺 entries 一律当空", () => {
    expect(parseRecentSessions("not json")).toEqual([]);
    expect(parseRecentSessions(null)).toEqual([]);
    expect(parseRecentSessions("null")).toEqual([]);
    expect(parseRecentSessions({})).toEqual([]);
    expect(parseRecentSessions({ entries: "nope" })).toEqual([]);
    expect(parseRecentSessions([1, 2, 3])).toEqual([]);
  });

  it("同时接受 { entries } 与裸数组，非法条目逐条丢弃", () => {
    const good = entry();
    const parsed = parseRecentSessions({
      entries: [
        good,
        { ...entry({ path: PATH_B }), openedAt: "yesterday" },
        { ...entry({ path: PATH_C }), path: "" },
        { ...entry({ path: PATH_C }), title: 42 },
        entry({ path: PATH_B, title: "第二条" })
      ]
    });
    expect(parsed).toEqual([good, entry({ path: PATH_B, title: "第二条" })]);

    expect(parseRecentSessions(JSON.stringify([good]))).toEqual([good]);
  });

  it("同 path 去重（保留最先出现的），最多保留 5 条", () => {
    const list = Array.from({ length: RECENT_SESSIONS_MAX + 2 }, (_, index) =>
      entry({ path: `/tmp/session-${index}.jsonl`, title: `会话 ${index}` })
    );
    const parsed = parseRecentSessions({
      entries: [...list, entry({ path: "/tmp/session-0.jsonl", title: "重复" })]
    });
    expect(parsed).toHaveLength(RECENT_SESSIONS_MAX);
    expect(parsed.map((item) => item.path)).toEqual(
      list.slice(0, RECENT_SESSIONS_MAX).map((item) => item.path)
    );
    expect(parsed[0].title).toBe("会话 0");
  });
});

describe("loadRecentSessions / recordRecentSession", () => {
  it("缺失 / 坏 JSON / 存储抛错都回退为空", () => {
    expect(loadRecentSessions()).toEqual([]);
    window.localStorage.setItem(RECENT_SESSIONS_STORAGE_KEY, "{bad");
    expect(loadRecentSessions()).toEqual([]);
    expect(
      loadRecentSessions({
        getItem: () => {
          throw new Error("denied");
        }
      })
    ).toEqual([]);
  });

  it("记录写入 { entries } 形状，同 path 去重并移到最前", () => {
    recordRecentSession(entry({ path: PATH_A, title: "A" }));
    recordRecentSession(entry({ path: PATH_B, title: "B" }));
    const next = recordRecentSession(entry({ path: PATH_A, title: "A 新标题" }));

    expect(next.map((item) => item.path)).toEqual([PATH_A, PATH_B]);
    expect(next[0].title).toBe("A 新标题");
    expect(JSON.parse(window.localStorage.getItem(RECENT_SESSIONS_STORAGE_KEY) ?? "null")).toEqual({
      entries: next
    });
  });

  it("超过上限时丢掉最旧的", () => {
    for (let index = 0; index < RECENT_SESSIONS_MAX + 3; index += 1) {
      recordRecentSession(entry({ path: `/tmp/s-${index}.jsonl`, title: `会话 ${index}` }));
    }
    const loaded = loadRecentSessions();
    expect(loaded).toHaveLength(RECENT_SESSIONS_MAX);
    expect(loaded[0].path).toBe(`/tmp/s-${RECENT_SESSIONS_MAX + 2}.jsonl`);
    expect(loaded.some((item) => item.path === "/tmp/s-0.jsonl")).toBe(false);
  });

  it("非法条目被忽略，不改写已有列表", () => {
    recordRecentSession(entry());
    const next = recordRecentSession({ ...entry({ path: PATH_B }), path: "" });
    expect(next).toEqual([entry()]);
    expect(loadRecentSessions()).toEqual([entry()]);
  });

  it("写入失败不抛错，仍返回本次内存结果", () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      }
    };
    expect(() => recordRecentSession(entry(), storage)).not.toThrow();
    expect(recordRecentSession(entry(), storage)).toEqual([entry()]);
  });

  it("Node / 无 localStorage 环境下安全", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(loadRecentSessions()).toEqual([]);
    expect(() => recordRecentSession(entry())).not.toThrow();
    expect(recordRecentSession(entry())).toEqual([entry()]);
    expect(() => clearRecentSessionsForTest()).not.toThrow();
  });

  it("clearRecentSessionsForTest 清掉存储键", () => {
    recordRecentSession(entry());
    expect(window.localStorage.getItem(RECENT_SESSIONS_STORAGE_KEY)).not.toBeNull();
    clearRecentSessionsForTest();
    expect(window.localStorage.getItem(RECENT_SESSIONS_STORAGE_KEY)).toBeNull();
  });

  it("可注入 storage，不依赖全局 localStorage", () => {
    const storage = memoryStorage();
    recordRecentSession(entry({ path: PATH_B }), storage);
    expect(loadRecentSessions(storage).map((item) => item.path)).toEqual([PATH_B]);
    expect(storage.dump()[RECENT_SESSIONS_STORAGE_KEY]).toContain(PATH_B);
  });
});
