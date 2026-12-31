import { describe, expect, it, vi } from "vitest";
import {
  SEARCH_HISTORY_KEY,
  SEARCH_HISTORY_MAX,
  SEARCH_HISTORY_QUERY_MAX,
  clearSearchHistory,
  loadSearchHistory,
  parseSearchHistory,
  recordSearchHistory,
  removeSearchHistory,
  saveSearchHistory,
  type SearchHistoryEntry
} from "./searchHistory";

/** mock storage：真 Map 行为，只实现本模块用到的面。 */
function memoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    clear: () => map.clear(),
    key: () => null,
    get length() {
      return map.size;
    }
  } as unknown as Storage;
}

function entry(query: string, at: number): SearchHistoryEntry {
  return { query, at };
}

describe("parseSearchHistory", () => {
  it("坏 JSON → [] 且 console.warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(parseSearchHistory("{not json")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("非数组 → [] 且 console.warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(parseSearchHistory(JSON.stringify({ query: "x", at: 1 }))).toEqual([]);
    expect(parseSearchHistory(null)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("非法条目逐条丢弃：非对象 / 空查询 / 非字符串 query / 非有限正数 at", () => {
    const raw = JSON.stringify([
      null,
      "字符串",
      { query: 123, at: 1 },
      { query: "   ", at: 1 },
      { query: "缺 at" },
      { query: "at 为 0", at: 0 },
      { query: "at 为负", at: -5 },
      { query: "at 非有限", at: Number.POSITIVE_INFINITY },
      { query: "at 是字符串", at: "1" },
      { query: " 合法 ", at: 10 }
    ]);
    expect(parseSearchHistory(raw)).toEqual([entry("合法", 10)]);
  });

  it("超长 query（> 200 字）丢弃", () => {
    const long = "a".repeat(SEARCH_HISTORY_QUERY_MAX + 1);
    const ok = "b".repeat(SEARCH_HISTORY_QUERY_MAX);
    const raw = JSON.stringify([
      { query: long, at: 1 },
      { query: ok, at: 2 }
    ]);
    expect(parseSearchHistory(raw)).toEqual([entry(ok, 2)]);
  });

  it("重复 query 按 trim 后区分大小写去重，保留先出现（最新）的一条", () => {
    const raw = JSON.stringify([
      { query: "Deploy", at: 20 },
      { query: " deploy ", at: 10 },
      { query: "Deploy", at: 5 },
      { query: "deploy", at: 30 }
    ]);
    expect(parseSearchHistory(raw)).toEqual([
      entry("Deploy", 20),
      entry("deploy", 10)
    ]);
  });

  it("最多保留 10 条（按出现顺序，最新在前）", () => {
    const raw = JSON.stringify(
      Array.from({ length: 12 }, (_, index) => ({ query: `q${index}`, at: 100 - index }))
    );
    const parsed = parseSearchHistory(raw);
    expect(parsed).toHaveLength(SEARCH_HISTORY_MAX);
    expect(parsed.map((item) => item.query)).toEqual(
      Array.from({ length: SEARCH_HISTORY_MAX }, (_, index) => `q${index}`)
    );
  });
});

describe("loadSearchHistory", () => {
  it("键不存在 → []（不 warn）", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(loadSearchHistory(memoryStorage())).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("storage.getItem 抛错 / storage 为 null → []", () => {
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      }
    } as unknown as Storage;
    expect(loadSearchHistory(throwing)).toEqual([]);
    expect(loadSearchHistory(null as unknown as Storage)).toEqual([]);
  });

  it("正常读取 round-trip", () => {
    const storage = memoryStorage();
    const list = [entry("部署", 2), entry("报错", 1)];
    saveSearchHistory(storage, list);
    expect(loadSearchHistory(storage)).toEqual(list);
  });
});

describe("recordSearchHistory", () => {
  it("trim 后落盘并插到最前；at 由调用方传入", () => {
    const storage = memoryStorage();
    const first = recordSearchHistory(storage, "  部署 ", 100);
    expect(first).toEqual([entry("部署", 100)]);
    expect(loadSearchHistory(storage)).toEqual(first);

    const second = recordSearchHistory(storage, "报错", 200);
    expect(second).toEqual([entry("报错", 200), entry("部署", 100)]);
  });

  it("空查询 / 超长查询 / 非法 at 不记录，原列表返回且不写盘", () => {
    const storage = memoryStorage();
    recordSearchHistory(storage, "保留", 1);
    const setItem = vi.spyOn(storage, "setItem");
    expect(recordSearchHistory(storage, "   ", 2)).toEqual([entry("保留", 1)]);
    expect(recordSearchHistory(storage, "a".repeat(SEARCH_HISTORY_QUERY_MAX + 1), 2)).toEqual([
      entry("保留", 1)
    ]);
    expect(recordSearchHistory(storage, "非法 at", 0)).toEqual([entry("保留", 1)]);
    expect(recordSearchHistory(storage, "非法 at", Number.NaN)).toEqual([entry("保留", 1)]);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("已存在（trim 后完全一致）则移到最前并更新 at", () => {
    const storage = memoryStorage();
    recordSearchHistory(storage, "alpha", 1);
    recordSearchHistory(storage, "beta", 2);
    const next = recordSearchHistory(storage, " alpha ", 3);
    expect(next).toEqual([entry("alpha", 3), entry("beta", 2)]);
  });

  it("大小写不同视为不同查询", () => {
    const storage = memoryStorage();
    recordSearchHistory(storage, "Deploy", 1);
    const next = recordSearchHistory(storage, "deploy", 2);
    expect(next).toEqual([entry("deploy", 2), entry("Deploy", 1)]);
  });

  it("上限 10 条：第 11 条丢最旧", () => {
    const storage = memoryStorage();
    for (let index = 1; index <= SEARCH_HISTORY_MAX; index += 1) {
      recordSearchHistory(storage, `q${index}`, index);
    }
    const next = recordSearchHistory(storage, "新", 11);
    expect(next).toHaveLength(SEARCH_HISTORY_MAX);
    expect(next[0]).toEqual(entry("新", 11));
    expect(next.some((item) => item.query === "q1")).toBe(false);
    expect(next.some((item) => item.query === "q2")).toBe(true);
  });

  it("写失败不抛错，仍返回新列表", () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      }
    } as unknown as Storage;
    expect(() => recordSearchHistory(storage, "x", 1)).not.toThrow();
    expect(recordSearchHistory(storage, "x", 1)).toEqual([entry("x", 1)]);
  });
});

describe("removeSearchHistory", () => {
  it("按 trim 后完全一致删除并写盘", () => {
    const storage = memoryStorage();
    recordSearchHistory(storage, "Deploy", 2);
    recordSearchHistory(storage, "报错", 1);
    const next = removeSearchHistory(storage, "  Deploy ");
    expect(next).toEqual([entry("报错", 1)]);
    expect(loadSearchHistory(storage)).toEqual([entry("报错", 1)]);
  });

  it("大小写不同不删；不存在原样返回、不写盘", () => {
    const storage = memoryStorage();
    recordSearchHistory(storage, "Deploy", 1);
    const setItem = vi.spyOn(storage, "setItem");
    expect(removeSearchHistory(storage, "deploy")).toEqual([entry("Deploy", 1)]);
    expect(removeSearchHistory(storage, "没有的词")).toEqual([entry("Deploy", 1)]);
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe("clearSearchHistory", () => {
  it("写回 [] 并返回空列表", () => {
    const storage = memoryStorage();
    recordSearchHistory(storage, "x", 1);
    expect(clearSearchHistory(storage)).toEqual([]);
    expect(storage.getItem(SEARCH_HISTORY_KEY)).toBe("[]");
    expect(loadSearchHistory(storage)).toEqual([]);
  });

  it("写失败不抛错", () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      }
    } as unknown as Storage;
    expect(() => clearSearchHistory(storage)).not.toThrow();
    expect(clearSearchHistory(storage)).toEqual([]);
  });
});
