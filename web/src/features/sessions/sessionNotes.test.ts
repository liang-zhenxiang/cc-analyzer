import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  SESSION_NOTES_STORAGE_KEY,
  SESSION_NOTE_MAX_LENGTH,
  SESSION_TAG_MAX_COUNT,
  SESSION_TAG_MAX_LENGTH,
  __reloadSessionNotesForTest,
  __setSessionNotesForTest,
  allSessionTags,
  clearSessionNote,
  getSessionNote,
  getSessionNotes,
  loadSessionNotes,
  normalizeSessionTags,
  parseSessionNotes,
  resetSessionNotesForTest,
  setSessionNote,
  subscribeSessionNotes,
  useSessionNote,
  useSessionNotes,
  validateSessionNoteInput,
  type SessionNotesState
} from "./sessionNotes";

const NOW = new Date(2026, 11, 19, 10, 0, 0).getTime();
const PATH_A = "/Users/tester/.claude/projects/-repo-a/session-a.jsonl";
const PATH_B = "/Users/tester/.claude/projects/-repo-b/session-b.jsonl";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetSessionNotesForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetSessionNotesForTest();
});

describe("parseSessionNotes · 坏存储与逐条校验", () => {
  it("坏形状一律当空：null / 数组 / 缺 notes / notes 非对象", () => {
    expect(parseSessionNotes(null)).toEqual({ notes: {} });
    expect(parseSessionNotes([])).toEqual({ notes: {} });
    expect(parseSessionNotes({})).toEqual({ notes: {} });
    expect(parseSessionNotes({ notes: "nope" })).toEqual({ notes: {} });
    expect(parseSessionNotes({ notes: [] })).toEqual({ notes: {} });
  });

  it("合法条目规范化：note trim、tags trim 去重去空、updatedAt 缺失回退 0", () => {
    const parsed = parseSessionNotes({
      notes: {
        [PATH_A]: {
          note: "  修一下导出  ",
          tags: [" 回归 ", "", "回归", "  重要  "],
          updatedAt: NOW
        },
        [PATH_B]: { note: "只有标签", tags: ["a"] }
      }
    });

    expect(parsed.notes[PATH_A]).toEqual({
      note: "修一下导出",
      tags: ["回归", "重要"],
      updatedAt: NOW
    });
    expect(parsed.notes[PATH_B]).toEqual({
      note: "只有标签",
      tags: ["a"],
      updatedAt: 0
    });
  });

  it("非法条目逐条丢弃，合法条目照常保留", () => {
    const parsed = parseSessionNotes({
      notes: {
        [PATH_A]: { note: "好条目", tags: ["ok"], updatedAt: 1 },
        badNote: { note: 123, tags: [] },
        badTags: { note: "x", tags: "not-array" },
        tooLong: { note: "x".repeat(SESSION_NOTE_MAX_LENGTH + 1), tags: [] },
        notObject: "nope",
        empty: { note: "   ", tags: ["", "  "] },
        "": { note: "空路径", tags: [] }
      }
    });

    expect(Object.keys(parsed.notes)).toContain(PATH_A);
    expect(parsed.notes.badNote).toBeUndefined();
    expect(parsed.notes.badTags).toBeUndefined();
    expect(parsed.notes.tooLong).toBeUndefined();
    expect(parsed.notes.notObject).toBeUndefined();
    expect(parsed.notes.empty).toBeUndefined();
    expect(parsed.notes[""]).toBeUndefined();
  });

  it("标签单条超长丢弃、超过 10 个截断；非字符串成员忽略", () => {
    const longTag = "长".repeat(SESSION_TAG_MAX_LENGTH + 1);
    const many = Array.from({ length: SESSION_TAG_MAX_COUNT + 4 }, (_, index) => `t${index}`);
    const parsed = parseSessionNotes({
      notes: {
        [PATH_A]: {
          note: "备注",
          tags: ["ok", longTag, 42, ...many],
          updatedAt: 5
        }
      }
    });

    expect(parsed.notes[PATH_A]?.tags).toEqual(["ok", ...many.slice(0, SESSION_TAG_MAX_COUNT - 1)]);
  });

  it("notes 映射是 null 原型，__proto__ 之类的键不污染原型", () => {
    const parsed = parseSessionNotes({
      notes: JSON.parse('{"__proto__":{"note":"x","tags":[]}}')
    });
    expect(Object.getPrototypeOf(parsed.notes)).toBeNull();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect(parsed.notes["__proto__"]?.note).toBe("x");
  });
});

describe("normalizeSessionTags 与 validateSessionNoteInput", () => {
  it("normalizeSessionTags：trim、去空、去重、丢超长、上限 10", () => {
    const longTag = "x".repeat(SESSION_TAG_MAX_LENGTH + 1);
    expect(normalizeSessionTags([" a ", "a", "", longTag, "b"])).toEqual(["a", "b"]);
    expect(normalizeSessionTags(Array.from({ length: 12 }, (_, index) => `t${index}`))).toHaveLength(
      SESSION_TAG_MAX_COUNT
    );
  });

  it("校验报可读错误：备注超长、标签超长、标签超数量", () => {
    const longNote = validateSessionNoteInput({
      note: "字".repeat(SESSION_NOTE_MAX_LENGTH + 1),
      tags: []
    });
    expect(longNote.ok).toBe(false);
    if (!longNote.ok) expect(longNote.errors.join()).toContain("2000");

    const longTag = validateSessionNoteInput({
      note: "",
      tags: ["x".repeat(SESSION_TAG_MAX_LENGTH + 1)]
    });
    expect(longTag.ok).toBe(false);
    if (!longTag.ok) expect(longTag.errors.join()).toContain("24");

    const tooMany = validateSessionNoteInput({
      note: "",
      tags: Array.from({ length: SESSION_TAG_MAX_COUNT + 1 }, (_, index) => `t${index}`)
    });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.errors.join()).toContain("10");
  });

  it("校验通过时返回 trim + 去重后的值；空标签忽略", () => {
    const result = validateSessionNoteInput({
      note: "  备注  ",
      tags: [" a ", "", "a", "b"]
    });
    expect(result).toEqual({ ok: true, note: "备注", tags: ["a", "b"] });
  });
});

describe("读写、删除与持久化", () => {
  it("setSessionNote 保存 trim 后的文本、更新时间并落盘", () => {
    expect(setSessionNote(PATH_A, { note: "  排查导出  ", tags: [" 回归 ", "回归", "重要"] })).toBe(
      true
    );
    expect(getSessionNote(PATH_A)).toEqual({
      note: "排查导出",
      tags: ["回归", "重要"],
      updatedAt: NOW
    });
    const raw = JSON.parse(localStorage.getItem(SESSION_NOTES_STORAGE_KEY) as string);
    expect(raw).toEqual({
      notes: {
        [PATH_A]: { note: "排查导出", tags: ["回归", "重要"], updatedAt: NOW }
      }
    });
  });

  it("两者都空时保存 = 删除该条；clearSessionNote 删除并返回新状态", () => {
    setSessionNote(PATH_A, { note: "x", tags: [] });
    expect(setSessionNote(PATH_A, { note: "   ", tags: [] })).toBe(true);
    expect(getSessionNote(PATH_A)).toBeUndefined();
    expect(JSON.parse(localStorage.getItem(SESSION_NOTES_STORAGE_KEY) as string)).toEqual({
      notes: {}
    });

    setSessionNote(PATH_A, { note: "x", tags: ["a"] });
    setSessionNote(PATH_B, { note: "y", tags: [] });
    const next = clearSessionNote(PATH_A);
    expect(Object.keys(next.notes)).toEqual([PATH_B]);
    expect(getSessionNote(PATH_A)).toBeUndefined();
    expect(getSessionNote(PATH_B)?.note).toBe("y");
  });

  it("非法输入：超长备注 / 空路径拒绝；超长标签逐条丢弃、标签超数量截到 10 个", () => {
    setSessionNote(PATH_A, { note: "保留", tags: ["a"] });
    const before = getSessionNotes();

    expect(
      setSessionNote(PATH_A, { note: "x".repeat(SESSION_NOTE_MAX_LENGTH + 1), tags: [] })
    ).toBe(false);
    expect(setSessionNote("   ", { note: "ok", tags: [] })).toBe(false);
    expect(getSessionNotes()).toBe(before);
    expect(getSessionNote(PATH_A)?.note).toBe("保留");

    // 标签按存储口径规范化：超长单个丢弃，其余保留；超数量截到 10 个。
    const longTag = "x".repeat(SESSION_TAG_MAX_LENGTH + 1);
    setSessionNote(PATH_A, { note: "ok", tags: ["保留", longTag, " 保留 ", "b"] });
    expect(getSessionNote(PATH_A)?.tags).toEqual(["保留", "b"]);

    const many = Array.from({ length: SESSION_TAG_MAX_COUNT + 2 }, (_, index) => `t${index}`);
    setSessionNote(PATH_A, { note: "ok", tags: many });
    expect(getSessionNote(PATH_A)?.tags).toEqual(many.slice(0, SESSION_TAG_MAX_COUNT));
  });

  it("写入失败不抛错，内存状态仍然生效", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    expect(() => setSessionNote(PATH_A, { note: "内存里还在", tags: ["a"] })).not.toThrow();
    expect(getSessionNote(PATH_A)).toEqual({
      note: "内存里还在",
      tags: ["a"],
      updatedAt: NOW
    });
  });

  it("坏 JSON 当空：loadSessionNotes 与 __reload 都不抛错", () => {
    localStorage.setItem(SESSION_NOTES_STORAGE_KEY, "{not json");
    expect(loadSessionNotes(localStorage)).toEqual({ notes: {} });
    __reloadSessionNotesForTest();
    expect(getSessionNotes()).toEqual({ notes: {} });
  });

  it("loadSessionNotes(缺失存储) / 自定义 storage 安全", () => {
    expect(loadSessionNotes(null)).toEqual({ notes: {} });
    expect(loadSessionNotes({ getItem: () => null })).toEqual({ notes: {} });
    expect(
      loadSessionNotes({
        getItem: (key) =>
          key === SESSION_NOTES_STORAGE_KEY
            ? JSON.stringify({ notes: { [PATH_A]: { note: "hi", tags: [] } } })
            : null
      })
    ).toEqual({ notes: { [PATH_A]: { note: "hi", tags: [], updatedAt: 0 } } });
  });

  it("Node / 无 localStorage 环境下安全：读取为空、写入仍在内存生效", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(loadSessionNotes()).toEqual({ notes: {} });
    expect(() => setSessionNote(PATH_A, { note: "无存储也能用", tags: ["a"] })).not.toThrow();
    expect(getSessionNote(PATH_A)?.note).toBe("无存储也能用");
    expect(() => clearSessionNote(PATH_A)).not.toThrow();
    expect(getSessionNote(PATH_A)).toBeUndefined();
  });

  it("__setSessionNotesForTest 会走同一套校验且不写存储", () => {
    __setSessionNotesForTest({
      notes: {
        [PATH_A]: { note: "  注入  ", tags: [" x ", "x", ""], updatedAt: 9 },
        bad: { note: 1, tags: [] }
      }
    });
    expect(getSessionNote(PATH_A)).toEqual({ note: "注入", tags: ["x"], updatedAt: 9 });
    expect(getSessionNote("bad")).toBeUndefined();
    expect(localStorage.getItem(SESSION_NOTES_STORAGE_KEY)).toBeNull();
  });
});

describe("订阅与 React hooks", () => {
  it("订阅在保存 / 删除时触发；无变化的删除不触发；取消订阅后不再收到", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSessionNotes(listener);

    setSessionNote(PATH_A, { note: "a", tags: [] });
    expect(listener).toHaveBeenCalledTimes(1);

    clearSessionNote(PATH_A);
    expect(listener).toHaveBeenCalledTimes(2);

    clearSessionNote(PATH_A);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    setSessionNote(PATH_A, { note: "b", tags: [] });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("useSessionNotes / useSessionNote 随状态变化重渲染", () => {
    const { result: all } = renderHook(() => useSessionNotes());
    const { result: one } = renderHook(() => useSessionNote(PATH_A));
    expect(all.current.notes).toEqual({});
    expect(one.current).toBeUndefined();

    act(() => {
      setSessionNote(PATH_A, { note: "新鲜", tags: ["标签"] });
    });
    expect(all.current.notes[PATH_A]?.note).toBe("新鲜");
    expect(one.current).toEqual({ note: "新鲜", tags: ["标签"], updatedAt: NOW });

    act(() => {
      clearSessionNote(PATH_A);
    });
    expect(one.current).toBeUndefined();
  });
});

describe("allSessionTags", () => {
  it("去重、代码单元序稳定排序；接受状态对象与裸映射", () => {
    const state: SessionNotesState = {
      notes: {
        [PATH_A]: { note: "", tags: ["zeta", "alpha"], updatedAt: 1 },
        [PATH_B]: { note: "", tags: ["alpha", "beta"], updatedAt: 2 }
      }
    };
    expect(allSessionTags(state)).toEqual(["alpha", "beta", "zeta"]);
    expect(allSessionTags(state.notes)).toEqual(["alpha", "beta", "zeta"]);
    // 同一输入无论插入顺序如何都得到同一顺序。
    expect(
      allSessionTags({
        [PATH_A]: { note: "", tags: ["beta"], updatedAt: 1 },
        [PATH_B]: { note: "", tags: ["alpha"], updatedAt: 1 }
      })
    ).toEqual(["alpha", "beta"]);
  });

  it("可选 paths 只统计当前会话列表里的标签", () => {
    const state: SessionNotesState = {
      notes: {
        [PATH_A]: { note: "", tags: ["在列表"], updatedAt: 1 },
        [PATH_B]: { note: "", tags: ["已删除"], updatedAt: 1 }
      }
    };
    expect(allSessionTags(state, [PATH_A])).toEqual(["在列表"]);
    expect(allSessionTags(state, [])).toEqual([]);
  });
});
