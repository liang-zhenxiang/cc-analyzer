import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  BOOKMARK_LABEL_MAX_LENGTH,
  SESSION_BOOKMARKS_MAX_PER_SESSION,
  SESSION_BOOKMARKS_STORAGE_KEY,
  __reloadSessionBookmarksForTest,
  __setSessionBookmarksForTest,
  addSessionBookmark,
  getSessionBookmarkList,
  getSessionBookmarks,
  isRecordBookmarked,
  loadSessionBookmarks,
  parseSessionBookmarks,
  removeSessionBookmark,
  resetSessionBookmarksForTest,
  subscribeSessionBookmarks,
  updateSessionBookmarkLabel,
  useSessionBookmark,
  useSessionBookmarkList,
  useSessionBookmarks,
  validateBookmarkLabel,
  type SessionBookmarksState
} from "./sessionBookmarks";

const NOW = new Date(2026, 11, 30, 10, 0, 0).getTime();
const PATH_A = "/Users/tester/.claude/projects/-repo-a/session-a.jsonl";
const PATH_B = "/Users/tester/.claude/projects/-repo-b/session-b.jsonl";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetSessionBookmarksForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetSessionBookmarksForTest();
});

describe("parseSessionBookmarks · 坏存储与逐条校验", () => {
  it("坏形状一律当空：null / 数组 / 缺 bookmarks / bookmarks 非对象", () => {
    expect(parseSessionBookmarks(null)).toEqual({ bookmarks: {} });
    expect(parseSessionBookmarks([])).toEqual({ bookmarks: {} });
    expect(parseSessionBookmarks({})).toEqual({ bookmarks: {} });
    expect(parseSessionBookmarks({ bookmarks: "nope" })).toEqual({ bookmarks: {} });
    expect(parseSessionBookmarks({ bookmarks: [] })).toEqual({ bookmarks: {} });
  });

  it("合法条目规范化：label trim，缺省 label 为空串，createdAt 保留", () => {
    const parsed = parseSessionBookmarks({
      bookmarks: {
        [PATH_A]: [
          { recordId: "r1", label: "  关键步骤  ", createdAt: 100 },
          { recordId: "r2", createdAt: 200 }
        ],
        [PATH_B]: [{ recordId: "r3", label: "", createdAt: 300 }]
      }
    });

    expect(parsed.bookmarks[PATH_A]).toEqual([
      { recordId: "r1", label: "关键步骤", createdAt: 100 },
      { recordId: "r2", label: "", createdAt: 200 }
    ]);
    expect(parsed.bookmarks[PATH_B]).toEqual([{ recordId: "r3", label: "", createdAt: 300 }]);
  });

  it("非法条目逐条丢弃，合法条目照常保留", () => {
    const parsed = parseSessionBookmarks({
      bookmarks: {
        [PATH_A]: [
          { recordId: "ok", label: "好条目", createdAt: 1 },
          { recordId: "", label: "空 id", createdAt: 2 },
          { recordId: "   ", label: "空白 id", createdAt: 3 },
          { recordId: 42, label: "数字 id", createdAt: 4 },
          { recordId: "badLabel", label: 123, createdAt: 5 },
          {
            recordId: "tooLong",
            label: "长".repeat(BOOKMARK_LABEL_MAX_LENGTH + 1),
            createdAt: 6
          },
          { recordId: "zeroAt", label: "", createdAt: 0 },
          { recordId: "negativeAt", label: "", createdAt: -1 },
          { recordId: "nanAt", label: "", createdAt: Number.NaN },
          { recordId: "stringAt", label: "", createdAt: "1" },
          { recordId: "missingAt", label: "" },
          "not-object",
          null
        ],
        badList: { recordId: "x", label: "", createdAt: 1 },
        "": [{ recordId: "x", label: "", createdAt: 1 }],
        [PATH_B]: [{ recordId: "   ", label: "", createdAt: 1 }]
      }
    });

    expect(parsed.bookmarks[PATH_A]).toEqual([
      { recordId: "ok", label: "好条目", createdAt: 1 }
    ]);
    expect(parsed.bookmarks.badList).toBeUndefined();
    expect(parsed.bookmarks[""]).toBeUndefined();
    // 全是非法条目的路径不保留空列表。
    expect(Object.keys(parsed.bookmarks)).toEqual([PATH_A]);
  });

  it("同会话同 recordId 去重：保留先出现的条目", () => {
    const parsed = parseSessionBookmarks({
      bookmarks: {
        [PATH_A]: [
          { recordId: "dup", label: "第一条", createdAt: 1 },
          { recordId: "dup", label: "第二条", createdAt: 2 },
          { recordId: "other", label: "", createdAt: 3 }
        ]
      }
    });

    expect(parsed.bookmarks[PATH_A]).toEqual([
      { recordId: "dup", label: "第一条", createdAt: 1 },
      { recordId: "other", label: "", createdAt: 3 }
    ]);
  });

  it("每会话最多保留 50 条", () => {
    const many = Array.from({ length: SESSION_BOOKMARKS_MAX_PER_SESSION + 5 }, (_, index) => ({
      recordId: `r${index}`,
      label: "",
      createdAt: index + 1
    }));
    const parsed = parseSessionBookmarks({ bookmarks: { [PATH_A]: many } });
    expect(parsed.bookmarks[PATH_A]).toHaveLength(SESSION_BOOKMARKS_MAX_PER_SESSION);
    expect(parsed.bookmarks[PATH_A][0].recordId).toBe("r0");
    expect(parsed.bookmarks[PATH_A].at(-1)?.recordId).toBe(
      `r${SESSION_BOOKMARKS_MAX_PER_SESSION - 1}`
    );
  });

  it("bookmarks 映射是 null 原型，__proto__ 之类的键不污染原型", () => {
    const parsed = parseSessionBookmarks({
      bookmarks: JSON.parse(
        '{"__proto__":[{"recordId":"r1","label":"x","createdAt":1}]}'
      )
    });
    expect(Object.getPrototypeOf(parsed.bookmarks)).toBeNull();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect(parsed.bookmarks["__proto__"]?.[0]?.recordId).toBe("r1");
  });
});

describe("validateBookmarkLabel", () => {
  it("trim 后为空是合法空标签；24 字边界通过；超长给出可读中文错误", () => {
    expect(validateBookmarkLabel("  ")).toEqual({ ok: true, label: "" });
    expect(validateBookmarkLabel(` ${"a".repeat(BOOKMARK_LABEL_MAX_LENGTH)} `)).toEqual({
      ok: true,
      label: "a".repeat(BOOKMARK_LABEL_MAX_LENGTH)
    });
    const over = validateBookmarkLabel("a".repeat(BOOKMARK_LABEL_MAX_LENGTH + 1));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error).toContain(`不能超过 ${BOOKMARK_LABEL_MAX_LENGTH} 字`);
    expect(validateBookmarkLabel(42 as unknown)).toEqual({ ok: false, error: "标签必须是文本" });
  });
});

describe("读写、更新与持久化", () => {
  it("addSessionBookmark：默认空标签、createdAt 取当前时刻并落盘", () => {
    expect(addSessionBookmark(PATH_A, { recordId: "r1" })).toBe(true);
    expect(getSessionBookmarkList(PATH_A)).toEqual([
      { recordId: "r1", label: "", createdAt: NOW }
    ]);
    expect(JSON.parse(localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY) as string)).toEqual({
      bookmarks: { [PATH_A]: [{ recordId: "r1", label: "", createdAt: NOW }] }
    });
  });

  it("addSessionBookmark：标签 trim；重复 recordId 是空操作（不改 label / createdAt、不通知）", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSessionBookmarks(listener);

    expect(addSessionBookmark(PATH_A, { recordId: "r1", label: "  第一条  " })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    const first = getSessionBookmarkList(PATH_A)[0];

    vi.setSystemTime(NOW + 1000);
    expect(addSessionBookmark(PATH_A, { recordId: "r1", label: "第二条" })).toBe(false);
    expect(getSessionBookmarkList(PATH_A)[0]).toBe(first);
    expect(getSessionBookmarkList(PATH_A)[0]).toEqual({
      recordId: "r1",
      label: "第一条",
      createdAt: NOW
    });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("addSessionBookmark：非法 path / recordId / 超长标签 / 达到上限都拒绝且状态不变", () => {
    expect(addSessionBookmark("   ", { recordId: "r1" })).toBe(false);
    expect(addSessionBookmark(PATH_A, { recordId: "" })).toBe(false);
    expect(addSessionBookmark(PATH_A, { recordId: "   " })).toBe(false);
    expect(
      addSessionBookmark(PATH_A, {
        recordId: "r1",
        label: "x".repeat(BOOKMARK_LABEL_MAX_LENGTH + 1)
      })
    ).toBe(false);
    expect(getSessionBookmarks()).toEqual({ bookmarks: {} });

    for (let index = 0; index < SESSION_BOOKMARKS_MAX_PER_SESSION; index += 1) {
      expect(addSessionBookmark(PATH_A, { recordId: `r${index}` })).toBe(true);
    }
    const before = getSessionBookmarks();
    expect(addSessionBookmark(PATH_A, { recordId: "one-too-many" })).toBe(false);
    expect(getSessionBookmarks()).toBe(before);
    // 另一个会话不受上限影响。
    expect(addSessionBookmark(PATH_B, { recordId: "r1" })).toBe(true);
  });

  it("updateSessionBookmarkLabel：更新标签保留 createdAt；空标签合法；同值 / 超长 / 不存在不通知", () => {
    addSessionBookmark(PATH_A, { recordId: "r1", label: "旧标签" });
    const listener = vi.fn();
    const unsubscribe = subscribeSessionBookmarks(listener);

    expect(updateSessionBookmarkLabel(PATH_A, "r1", "  新标签  ")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSessionBookmarkList(PATH_A)[0]).toEqual({
      recordId: "r1",
      label: "新标签",
      createdAt: NOW
    });

    // 空标签合法：清空标签但书签保留。
    expect(updateSessionBookmarkLabel(PATH_A, "r1", "   ")).toBe(true);
    expect(getSessionBookmarkList(PATH_A)[0]).toEqual({
      recordId: "r1",
      label: "",
      createdAt: NOW
    });
    expect(listener).toHaveBeenCalledTimes(2);

    // 同值、超长、不存在的路径 / 记录都是空操作，不通知。
    expect(updateSessionBookmarkLabel(PATH_A, "r1", "")).toBe(false);
    expect(
      updateSessionBookmarkLabel(PATH_A, "r1", "x".repeat(BOOKMARK_LABEL_MAX_LENGTH + 1))
    ).toBe(false);
    expect(updateSessionBookmarkLabel(PATH_A, "missing", "x")).toBe(false);
    expect(updateSessionBookmarkLabel(PATH_B, "r1", "x")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("removeSessionBookmark：删除单条；最后一条删除后移除该 path 键；空操作不通知", () => {
    addSessionBookmark(PATH_A, { recordId: "r1" });
    addSessionBookmark(PATH_A, { recordId: "r2" });
    addSessionBookmark(PATH_B, { recordId: "r3" });
    const listener = vi.fn();
    const unsubscribe = subscribeSessionBookmarks(listener);

    removeSessionBookmark(PATH_A, "r1");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSessionBookmarkList(PATH_A).map((item) => item.recordId)).toEqual(["r2"]);

    const before = getSessionBookmarks();
    expect(removeSessionBookmark(PATH_A, "missing")).toBe(before);
    expect(removeSessionBookmark(PATH_A, "r2")).not.toBe(before);
    expect(listener).toHaveBeenCalledTimes(2);

    const state = getSessionBookmarks();
    expect("bookmarks" in state).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(state.bookmarks, PATH_A)).toBe(false);
    expect(state.bookmarks[PATH_B]).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY) as string)).toEqual({
      bookmarks: { [PATH_B]: [{ recordId: "r3", label: "", createdAt: NOW }] }
    });
    unsubscribe();
  });

  it("isRecordBookmarked 与 getSessionBookmarkList 的空列表共享引用", () => {
    const emptyA = getSessionBookmarkList(PATH_A);
    const emptyB = getSessionBookmarkList(PATH_B);
    expect(emptyA).toBe(emptyB);
    expect(emptyA).toHaveLength(0);
    expect(isRecordBookmarked(PATH_A, "r1")).toBe(false);

    addSessionBookmark(PATH_A, { recordId: "r1" });
    expect(isRecordBookmarked(PATH_A, "r1")).toBe(true);
    expect(isRecordBookmarked(PATH_A, "r2")).toBe(false);
    expect(isRecordBookmarked(PATH_B, "r1")).toBe(false);
    expect(isRecordBookmarked(PATH_A, "")).toBe(false);
  });

  it("写入失败不抛错，内存状态仍然生效", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    expect(() => addSessionBookmark(PATH_A, { recordId: "r1", label: "内存里还在" })).not.toThrow();
    expect(getSessionBookmarkList(PATH_A)).toEqual([
      { recordId: "r1", label: "内存里还在", createdAt: NOW }
    ]);
    expect(() => updateSessionBookmarkLabel(PATH_A, "r1", "改")).not.toThrow();
    expect(() => removeSessionBookmark(PATH_A, "r1")).not.toThrow();
    expect(getSessionBookmarkList(PATH_A)).toHaveLength(0);
  });

  it("坏 JSON 当空：loadSessionBookmarks 与 __reload 都不抛错", () => {
    localStorage.setItem(SESSION_BOOKMARKS_STORAGE_KEY, "{not json");
    expect(loadSessionBookmarks(localStorage)).toEqual({ bookmarks: {} });
    __reloadSessionBookmarksForTest();
    expect(getSessionBookmarks()).toEqual({ bookmarks: {} });
  });

  it("loadSessionBookmarks(缺失存储) / 自定义 storage 安全", () => {
    expect(loadSessionBookmarks(null)).toEqual({ bookmarks: {} });
    expect(loadSessionBookmarks({ getItem: () => null })).toEqual({ bookmarks: {} });
    expect(
      loadSessionBookmarks({
        getItem: (key) =>
          key === SESSION_BOOKMARKS_STORAGE_KEY
            ? JSON.stringify({
                bookmarks: { [PATH_A]: [{ recordId: "r1", label: "hi", createdAt: 7 }] }
              })
            : null
      })
    ).toEqual({
      bookmarks: { [PATH_A]: [{ recordId: "r1", label: "hi", createdAt: 7 }] }
    });
    expect(
      loadSessionBookmarks({
        getItem: () => {
          throw new Error("unreadable");
        }
      })
    ).toEqual({ bookmarks: {} });
  });

  it("Node / 无 localStorage 环境下安全：读取为空、写入仍在内存生效", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(loadSessionBookmarks()).toEqual({ bookmarks: {} });
    expect(() => addSessionBookmark(PATH_A, { recordId: "r1" })).not.toThrow();
    expect(isRecordBookmarked(PATH_A, "r1")).toBe(true);
    expect(() => updateSessionBookmarkLabel(PATH_A, "r1", "x")).not.toThrow();
    expect(getSessionBookmarkList(PATH_A)[0].label).toBe("x");
    expect(() => removeSessionBookmark(PATH_A, "r1")).not.toThrow();
    expect(getSessionBookmarkList(PATH_A)).toHaveLength(0);
  });

  it("__setSessionBookmarksForTest 走同一套校验且不写存储", () => {
    __setSessionBookmarksForTest({
      bookmarks: {
        [PATH_A]: [
          { recordId: "r1", label: "  注入  ", createdAt: 9 },
          { recordId: "bad", label: "x".repeat(BOOKMARK_LABEL_MAX_LENGTH + 1), createdAt: 1 }
        ],
        bad: [{ recordId: "", label: "", createdAt: 1 }]
      }
    });
    expect(getSessionBookmarkList(PATH_A)).toEqual([
      { recordId: "r1", label: "注入", createdAt: 9 }
    ]);
    expect(getSessionBookmarkList("bad")).toHaveLength(0);
    expect(localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY)).toBeNull();
  });

  it("resetSessionBookmarksForTest 清空内存与持久化并通知一次", () => {
    addSessionBookmark(PATH_A, { recordId: "r1" });
    const listener = vi.fn();
    const unsubscribe = subscribeSessionBookmarks(listener);
    resetSessionBookmarksForTest();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSessionBookmarks()).toEqual({ bookmarks: {} });
    expect(localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY)).toBeNull();
    unsubscribe();
  });
});

describe("订阅与 React hooks", () => {
  it("每次成功操作只通知一次；无变化的操作不通知；取消订阅后不再收到", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSessionBookmarks(listener);

    addSessionBookmark(PATH_A, { recordId: "r1" });
    expect(listener).toHaveBeenCalledTimes(1);
    addSessionBookmark(PATH_A, { recordId: "r1" });
    expect(listener).toHaveBeenCalledTimes(1);
    updateSessionBookmarkLabel(PATH_A, "r1", "标签");
    expect(listener).toHaveBeenCalledTimes(2);
    updateSessionBookmarkLabel(PATH_A, "r1", "标签");
    expect(listener).toHaveBeenCalledTimes(2);
    removeSessionBookmark(PATH_A, "r1");
    expect(listener).toHaveBeenCalledTimes(3);
    removeSessionBookmark(PATH_A, "r1");
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    addSessionBookmark(PATH_A, { recordId: "r2" });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("useSessionBookmarks / useSessionBookmarkList / useSessionBookmark 随状态变化重渲染", () => {
    const { result: all } = renderHook(() => useSessionBookmarks());
    const { result: list } = renderHook(() => useSessionBookmarkList(PATH_A));
    const { result: alias } = renderHook(() => useSessionBookmark(PATH_A));
    expect(all.current.bookmarks).toEqual({});
    expect(list.current).toEqual([]);
    expect(alias.current).toEqual([]);

    act(() => {
      addSessionBookmark(PATH_A, { recordId: "r1", label: "书签" });
    });
    expect(all.current.bookmarks[PATH_A]).toEqual([
      { recordId: "r1", label: "书签", createdAt: NOW }
    ]);
    expect(list.current).toEqual([{ recordId: "r1", label: "书签", createdAt: NOW }]);
    expect(alias.current).toEqual([{ recordId: "r1", label: "书签", createdAt: NOW }]);

    act(() => {
      updateSessionBookmarkLabel(PATH_A, "r1", "改标签");
    });
    expect(list.current[0].label).toBe("改标签");

    act(() => {
      removeSessionBookmark(PATH_A, "r1");
    });
    expect(list.current).toEqual([]);
    expect(alias.current).toEqual([]);
  });

  it("getSessionBookmarks 在状态未变时返回同一引用", () => {
    const state: SessionBookmarksState = getSessionBookmarks();
    expect(getSessionBookmarks()).toBe(state);
    addSessionBookmark(PATH_A, { recordId: "r1" });
    expect(getSessionBookmarks()).not.toBe(state);
  });
});
