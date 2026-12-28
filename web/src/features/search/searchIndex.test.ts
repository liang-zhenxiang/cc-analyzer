import { describe, expect, it } from "vitest";
import type { ParsedSession, SessionRecord } from "../sessions/types";
import type { SessionMeta } from "../sessions/metadataCache";
import { parseJsonlText } from "../sessions/parseJsonl";
import { addLocalDays, dayStartOf } from "../usage/usageAggregations";
import type { CodexSessionSummary } from "../usage/codexSessions";
import {
  GlobalSearchIndex,
  codexEntryOf,
  entryOf,
  entriesOfSession,
  noteEntryOf,
  scanHits,
  searchDistribution,
  searchEntries,
  snippetOf
} from "./searchIndex";
import type { SearchGroup } from "./searchIndex";
import {
  INDEX_TEXT_LIMIT,
  noteSourceOf,
  parseSearchQueryPrefix,
  sourcesOfRecord
} from "./searchSources";
import type { SearchEntry } from "./searchIndex";

import ansiFixture from "../../../tests/fixtures/session-ansi.jsonl?raw";
import changedFilesFixture from "../../../tests/fixtures/changed-files-session.jsonl?raw";

function meta(path: string, projectLabel: string): SessionMeta {
  return { path, projectLabel } as SessionMeta;
}

function record(
  fullId: string,
  timestamp: number,
  text: string,
  kind: "user" | "assistant" | "tool" = "assistant"
): SessionRecord {
  return { fullId, timestamp, text, kind } as unknown as SessionRecord;
}

function parsed(records: SessionRecord[]): ParsedSession {
  return { records } as unknown as ParsedSession;
}

/** 一条工具记录：测试里只声明关心的字段，其余按解析器的默认值补。 */
function toolRecord(overrides: Partial<SessionRecord> & { fullId: string }): SessionRecord {
  return {
    id: overrides.fullId.slice(0, 8),
    kind: "tool",
    timestamp: T(1),
    durationMs: 0,
    text: "",
    isError: false,
    raw: null,
    ...overrides
  } as SessionRecord;
}

const T = (h: number) => new Date(2026, 9, 2, h, 0, 0).getTime();

function hitsOf(groups: SearchGroup[]) {
  return groups.flatMap((group) => group.sessions.flatMap((session) => session.hits));
}

describe("entryOf", () => {
  it("user/assistant 的非空文本进索引，并带上来源标签", () => {
    const session = meta("/a.jsonl", "-repo-a");
    expect(entryOf(session, { fullId: "r1", timestamp: T(1), text: "解释这段代码", kind: "user" })?.source).toBe("user");
    expect(entryOf(session, { fullId: "r2", timestamp: T(2), text: "好的", kind: "assistant" })?.source).toBe("assistant");
  });

  it("工具记录与空文本不进索引", () => {
    const session = meta("/a.jsonl", "-repo-a");
    expect(entryOf(session, { fullId: "r3", timestamp: T(3), text: "Bash", kind: "tool" })).toBeNull();
    expect(entryOf(session, { fullId: "r4", timestamp: T(4), text: "   ", kind: "user" })).toBeNull();
  });
});

describe("searchEntries", () => {
  const entries = [
    { sessionPath: "/a.jsonl", projectLabel: "-repo-a", recordId: "r1", timestamp: T(1), source: "user" as const, haystack: "fix the parser bug", text: "fix the parser bug" },
    { sessionPath: "/b.jsonl", projectLabel: "-repo-b", recordId: "r2", timestamp: T(3), source: "assistant" as const, haystack: "the bug was here", text: "the bug was here" },
    { sessionPath: "/a.jsonl", projectLabel: "-repo-a", recordId: "r3", timestamp: T(5), source: "tool-output" as const, haystack: "bug again", text: "bug again" }
  ];

  it("跨项目命中，按 项目 → 会话（新→旧）→ 记录（时间序）分组", () => {
    const groups = searchEntries(entries, "bug");
    expect(groups.map((g) => g.projectLabel)).toEqual(["-repo-a", "-repo-b"]);
    const groupA = groups[0].sessions;
    expect(groupA).toHaveLength(1); // 同一会话归一组
    expect(groupA[0].hits.map((h) => h.recordId)).toEqual(["r1", "r3"]);
  });

  it("大小写不敏感：大写查询命中、大写文本可被小写查询命中", () => {
    expect(searchEntries(entries, "BUG")).toHaveLength(2);
    const mixed = [
      { sessionPath: "/c.jsonl", projectLabel: "-repo-c", recordId: "r9", timestamp: T(1), source: "assistant" as const, haystack: "parser error", text: "Parser ERROR" }
    ];
    expect(searchEntries(mixed, "parser error")[0].sessions[0].hits[0].matchAt).toBe(0);
  });

  it("空查询、纯空白 → 无结果", () => {
    expect(searchEntries(entries, "")).toEqual([]);
    expect(searchEntries(entries, "   ")).toEqual([]);
  });

  it("无命中 → 空分组", () => {
    expect(searchEntries(entries, "不存在")).toEqual([]);
  });

  it("limit 截断总数", () => {
    const groups = searchEntries(entries, "bug", 2);
    const total = groups.reduce((sum, g) => sum + g.sessions.reduce((s, s2) => s + s2.hits.length, 0), 0);
    expect(total).toBe(2);
  });
});

describe("snippetOf", () => {
  it("命中处截窗，两侧加省略号，空白折叠", () => {
    const hit = {
      sessionPath: "/a", projectLabel: "-a", recordId: "r", timestamp: 0, source: "assistant" as const,
      haystack: "", text: "前缀".padEnd(50, "垫") + "关键字" + "后缀".padStart(50, "垫"),
      matchAt: 52, matchLength: 3
    };
    const snippet = snippetOf(hit);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("关键字");
  });

  it("短文本不加省略号", () => {
    const hit = { sessionPath: "/a", projectLabel: "-a", recordId: "r", timestamp: 0, source: "assistant" as const, haystack: "", text: "有关键字的短句", matchAt: 1, matchLength: 3 };
    expect(snippetOf(hit)).toBe("有关键字的短句");
  });

  it("剥掉终端转义序列——用户不该读到 [33m 乱码", () => {
    const ESC = "\u001b";
    // 与 `session-ansi.jsonl` 里那条 assistant 记录同形：转义字节就夹在正文里。
    const text = `${ESC}[33m构建失败${ESC}[0m：先修 src/app.ts:12。`;
    const hit = {
      sessionPath: "/a", projectLabel: "-a", recordId: "r", timestamp: 0, source: "assistant" as const,
      haystack: "", text, matchAt: 5, matchLength: 4
    };
    const snippet = snippetOf(hit);
    expect(snippet).toBe("构建失败：先修 src/app.ts:12。");
    expect(snippet).not.toContain(ESC);
    expect(snippet).not.toContain("[33m");
    // 命中词本身留在摘要里——剥的是转义，不是正文。
    expect(snippet).toContain("构建失败");
  });
});

describe("GlobalSearchIndex（渐进构建）", () => {
  it("add 幂等（同路径只索引一次）；retain 清掉消失的会话", () => {
    const index = new GlobalSearchIndex();
    const session = meta("/a.jsonl", "-repo-a");
    const body = parsed([record("r1", T(1), "hello world")]);
    index.add(session, body);
    index.add(session, body);
    expect(index.size).toBe(1);

    index.retain(new Set());
    expect(index.size).toBe(0);
    expect(index.has("/a.jsonl")).toBe(false);
    expect(index.search("hello")).toEqual([]);
  });

  it("search 走同一查询管线", () => {
    const index = new GlobalSearchIndex();
    index.add(meta("/a.jsonl", "-repo-a"), parsed([record("r1", T(1), "needle in haystack")]));
    const groups = index.search("needle");
    expect(groups[0].sessions[0].hits[0].recordId).toBe("r1");
  });

  it("search 把来源过滤器透到查询管线", () => {
    const index = new GlobalSearchIndex();
    index.add(
      meta("/a.jsonl", "-repo-a"),
      parsed([
        record("r1", T(1), "needle 在消息里"),
        toolRecord({ fullId: "t1", toolName: "Edit", structuredResult: { toolName: "Edit", filePath: "/repo/needle.ts", oldString: "", newString: "", replaceAll: false, structuredPatch: null } })
      ])
    );
    expect(hitsOf(index.search("needle")).map((h) => h.source)).toEqual(["assistant", "file-path"]);
    expect(hitsOf(index.search("needle", 50, { sources: new Set(["file-path"]) })).map((h) => h.source)).toEqual([
      "file-path"
    ]);
  });
});

describe("entriesOfSession（四类来源）", () => {
  it("一条记录最多两个条目：消息 + 工具类，消息在前", () => {
    const records = [
      record("m1", T(1), "先看看 src/app.ts"),
      toolRecord({ fullId: "t1", timestamp: T(2), toolName: "Read", toolInput: { file_path: "/repo/src/app.ts" } })
    ];
    const entries = entriesOfSession(meta("/a.jsonl", "-repo-a"), parsed(records));
    expect(entries.map((e) => [e.recordId, e.source])).toEqual([
      ["m1", "assistant"],
      ["t1", "file-path"]
    ]);
  });

  it("工具输出进索引，来源是 tool-output", () => {
    const entries = entriesOfSession(
      meta("/a.jsonl", "-repo-a"),
      parsed([toolRecord({ fullId: "t1", toolName: "Bash", toolResult: "✓ 12 passed\nall good" })])
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe("tool-output");
    expect(entries[0].haystack).toContain("12 passed");
  });

  it("错误与工具输出互斥：出错的记录只以 error 出现一次", () => {
    const entries = entriesOfSession(
      meta("/a.jsonl", "-repo-a"),
      parsed([
        toolRecord({
          fullId: "t1",
          toolName: "Bash",
          isError: true,
          toolResult: "fatal: 构建中断"
        })
      ])
    );
    expect(entries.map((e) => e.source)).toEqual(["error"]);
    expect(entries[0].haystack).toContain("构建中断");
  });

  it("非工具记录不产出工具类条目；工具记录的空输出也不产出", () => {
    const entries = entriesOfSession(
      meta("/a.jsonl", "-repo-a"),
      parsed([record("m1", T(1), "只有消息"), toolRecord({ fullId: "t1", toolName: "Bash" })])
    );
    expect(entries.map((e) => e.source)).toEqual(["assistant"]);
  });
});

describe("跨来源去重与来源过滤", () => {
  /**
   * 记录级去重是查询管线的保证：同一条记录哪怕挂着多条候选条目（消息 + 工具类），
   * 同一查询也只留先命中的那条。真实解析结果里一条记录只产出一种来源，所以这里
   * 直接构造同一 recordId 的两条条目，把「先到先胜」这条契约钉死——顺带说明它
   * 是兜底而不是机制（提取层那条用例在下面）。
   */
  const entries: SearchEntry[] = [
    { sessionPath: "/a.jsonl", projectLabel: "-repo-a", recordId: "rec-1", timestamp: T(1), source: "assistant", haystack: "改一下 src/app.ts", text: "改一下 src/app.ts" },
    { sessionPath: "/a.jsonl", projectLabel: "-repo-a", recordId: "rec-1", timestamp: T(1), source: "file-path", haystack: "/repo/src/app.ts", text: "/repo/src/app.ts" },
    { sessionPath: "/a.jsonl", projectLabel: "-repo-a", recordId: "rec-2", timestamp: T(2), source: "tool-output", haystack: "app.ts 编译通过", text: "app.ts 编译通过" }
  ];

  it("同一条记录同一查询只出现一次，消息压过文件路径", () => {
    expect(hitsOf(searchEntries(entries, "app.ts")).map((h) => [h.recordId, h.source])).toEqual([
      ["rec-1", "assistant"],
      ["rec-2", "tool-output"]
    ]);
  });

  it("只看文件路径：消息类的命中整条让位，留下的一定是 file-path", () => {
    expect(
      hitsOf(searchEntries(entries, "app.ts", 50, { sources: new Set(["file-path"]) })).map((h) => [
        h.recordId,
        h.source
      ])
    ).toEqual([["rec-1", "file-path"]]);
  });

  it("过滤掉全部来源 → 无结果（不是全量结果的降级）", () => {
    expect(searchEntries(entries, "app.ts", 50, { sources: new Set() })).toEqual([]);
  });

  it("提取层不会给同一条记录两条工具类条目（去重是兜底，不是机制）", () => {
    const busy = toolRecord({
      fullId: "t1",
      toolName: "Edit",
      isError: true,
      toolInput: { file_path: "/repo/src/app.ts" },
      toolResult: "String to replace not found in file.",
      structuredResult: { toolName: "Edit", filePath: "/repo/src/app.ts", oldString: "", newString: "", replaceAll: false, structuredPatch: null }
    });
    expect(sourcesOfRecord(busy)).toHaveLength(1);
  });

  it("四档优先级逐个验证：消息 > file-path > error > tool-output", () => {
    /**
     * 四档各留一条同 recordId 的候选，按优先级排列（构建顺序就是优先级顺序）。
     * 逐档把它前面的来源过滤掉，命中来源就应依次下沉——这是「先到先胜」的全链
     * 验证，也钉住过滤与判重的先后关系。
     */
    const all: SearchEntry[] = (["user", "file-path", "error", "tool-output"] as const).map((source) => ({
      sessionPath: "/a.jsonl",
      projectLabel: "-repo-a",
      recordId: "rec-1",
      timestamp: T(1),
      source,
      haystack: `needle 在 ${source} 里`,
      text: `needle 在 ${source} 里`
    }));
    const winner = (sources?: readonly SearchEntry["source"][]) =>
      hitsOf(searchEntries(all, "needle", 50, sources ? { sources: new Set(sources) } : undefined)).map(
        (h) => h.source
      );
    expect(winner()).toEqual(["user"]);
    expect(winner(["assistant", "file-path", "error", "tool-output"])).toEqual(["file-path"]);
    expect(winner(["error", "tool-output"])).toEqual(["error"]);
    expect(winner(["tool-output"])).toEqual(["tool-output"]);
  });
});

describe("截断与 ANSI 边界", () => {
  it("工具输出超过 INDEX_TEXT_LIMIT 只索引前一段，并标记 truncated", () => {
    const long = "x".repeat(INDEX_TEXT_LIMIT + 500);
    const entries = entriesOfSession(
      meta("/a.jsonl", "-repo-a"),
      parsed([toolRecord({ fullId: "t1", toolName: "Bash", toolResult: long })])
    );
    expect(entries[0].truncated).toBe(true);
    expect(entries[0].haystack).toHaveLength(INDEX_TEXT_LIMIT);
    expect(entries[0].text).toHaveLength(INDEX_TEXT_LIMIT);
  });

  it("未超限的工具条目不带 truncated；消息再长也不截断", () => {
    const longMessage = "y".repeat(INDEX_TEXT_LIMIT + 500);
    const entries = entriesOfSession(
      meta("/a.jsonl", "-repo-a"),
      parsed([toolRecord({ fullId: "t1", toolName: "Bash", toolResult: "short" }), record("m1", T(2), longMessage)])
    );
    expect(entries[0].truncated).toBeUndefined();
    expect(entries[1].source).toBe("assistant");
    expect(entries[1].truncated).toBeUndefined();
    expect(entries[1].haystack).toHaveLength(INDEX_TEXT_LIMIT + 500);
  });

  it("真实夹具：ANSI 字节不进任何 haystack，剥过的正文仍搜得到", () => {
    const session = meta("/ansi.jsonl", "-repo-ansi");
    const parsedAnsi = parseJsonlText(ansiFixture, session.path);
    const entries = entriesOfSession(session, parsedAnsi);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.haystack).not.toContain("\u001b");
      expect(entry.text).not.toContain("\u001b");
    }
    // 出错的那条 Bash：搜错误正文命中，来源是 error 而不是 tool-output。
    expect(hitsOf(searchEntries(entries, "build failed")).map((h) => h.source)).toEqual(["error"]);
    // `\r` 进度回写也在剥 ANSI 时一并解决：屏幕上最后显示的是 100%。
    expect(entries.some((e) => e.haystack.includes("progress 100%"))).toBe(true);
    expect(entries.some((e) => e.haystack.includes("progress 10%"))).toBe(false);
  });

  it("真实夹具：按文件路径搜得到工具记录，标签是 file-path", () => {
    const session = meta("/changed.jsonl", "-repo-changed");
    const entries = entriesOfSession(session, parseJsonlText(changedFilesFixture, session.path));
    const hits = hitsOf(searchEntries(entries, "/etc/hosts"));
    expect(hits.map((h) => h.source)).toEqual(["file-path"]);
    expect(hits[0].haystack).toContain("/etc/hosts");
  });
});

// —— 搜索 2.0：时间 / 项目筛选与命中分布 ─────────────────────────────────────

/** 本地时间戳（默认正午，避开日界抖动）；这里只关心日期分量。 */
const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0, 0, 0).getTime();

/** 一条可搜条目：haystack 已小写，与索引构建出的形状一致。 */
function hitEntry(
  sessionPath: string,
  projectLabel: string,
  recordId: string,
  timestamp: number,
  text: string,
  source: SearchEntry["source"] = "assistant"
): SearchEntry {
  return {
    sessionPath,
    projectLabel,
    recordId,
    timestamp,
    source,
    haystack: text.toLowerCase(),
    text
  };
}

const sumCounts = (slots: ReadonlyArray<{ count: number }>): number =>
  slots.reduce((sum, slot) => sum + slot.count, 0);

/** 「近 7 天」= `[今天零点-6 天, 明天零点)`——含今天、不含明天，与用量页同一段。 */
function weekOf(now: number): { sinceMs: number; untilMs: number } {
  const todayStart = dayStartOf(now);
  return { sinceMs: addLocalDays(todayStart, -6), untilMs: addLocalDays(todayStart, 1) };
}

describe("搜索筛选：来源 ∩ 时间 ∩ 项目", () => {
  const now = at(2026, 11, 30, 12);
  const week = weekOf(now);
  const entries: SearchEntry[] = [
    hitEntry("/a.jsonl", "-repo-a", "a-today", at(2026, 11, 30, 9), "needle 今天", "user"),
    hitEntry("/a.jsonl", "-repo-a", "a-left-edge", week.sinceMs, "needle 窗口左界", "assistant"),
    hitEntry("/a.jsonl", "-repo-a", "a-too-old", week.sinceMs - 1, "needle 左界前一毫秒", "assistant"),
    hitEntry("/b.jsonl", "-repo-b", "b-before-until", week.untilMs - 1, "needle 右界前一毫秒", "assistant"),
    hitEntry("/b.jsonl", "-repo-b", "b-until", week.untilMs, "needle 右界整点", "assistant"),
    hitEntry("/b.jsonl", "-repo-b", "b-future", at(2027, 3, 1), "needle 未来", "tool-output")
  ];
  const ids = (filter?: Parameters<typeof searchEntries>[3]) =>
    hitsOf(searchEntries(entries, "needle", 50, filter))
      .map((hit) => hit.recordId)
      .sort();

  it("sinceMs 含：恰好落在左界的那条进结果", () => {
    expect(ids({ sinceMs: week.sinceMs })).toEqual([
      "a-left-edge",
      "a-today",
      "b-before-until",
      "b-future",
      "b-until"
    ]);
  });

  it("untilMs 不含：恰好落在右界的那条不进结果", () => {
    expect(ids({ untilMs: week.untilMs })).toEqual([
      "a-left-edge",
      "a-today",
      "a-too-old",
      "b-before-until"
    ]);
  });

  it("近 7 天窗口：左右边界都按半开区间裁剪，未来的时间戳不进来", () => {
    expect(ids(week)).toEqual(["a-left-edge", "a-today", "b-before-until"]);
    const dist = searchDistribution(entries, "needle", week);
    expect(dist.total).toBe(3);
    expect(dist.byDay).toHaveLength(7);
    expect(sumCounts(dist.byDay)).toBe(3);
    expect(dist.byDay.some((slot) => slot.count === 0)).toBe(true);
  });

  it("projectLabels 只留指定项目；空集合等于全筛掉（不是全量降级）", () => {
    expect(ids({ projectLabels: new Set(["-repo-b"]) })).toEqual([
      "b-before-until",
      "b-future",
      "b-until"
    ]);
    expect(ids({ projectLabels: new Set() })).toEqual([]);
  });

  it("三个筛选取交集，结果与分布计数一致", () => {
    const filter = {
      sources: new Set<SearchEntry["source"]>(["assistant"]),
      ...week,
      projectLabels: new Set(["-repo-a"])
    };
    const groups = searchEntries(entries, "needle", 50, filter);
    expect(hitsOf(groups).map((hit) => hit.recordId)).toEqual(["a-left-edge"]);

    const dist = searchDistribution(entries, "needle", filter);
    expect(dist.total).toBe(1);
    expect(dist.byProject).toEqual([{ projectLabel: "-repo-a", count: 1 }]);
    expect(sumCounts(dist.byDay)).toBe(1);
  });

  it("来源筛选行为不变：先过滤再判重，被排除的消息不会占住记录键", () => {
    const pairs: SearchEntry[] = [
      hitEntry("/p.jsonl", "-repo-p", "rec-1", at(2026, 11, 30, 9), "needle 消息", "assistant"),
      hitEntry("/p.jsonl", "-repo-p", "rec-1", at(2026, 11, 30, 9), "needle /repo/p.ts", "file-path")
    ];
    expect(
      hitsOf(searchEntries(pairs, "needle", 50, { sources: new Set(["file-path"]) })).map((hit) => hit.source)
    ).toEqual(["file-path"]);
    expect(searchDistribution(pairs, "needle", { sources: new Set(["file-path"]) }).total).toBe(1);
  });
});

describe("searchDistribution", () => {
  const entries: SearchEntry[] = [
    hitEntry("/a.jsonl", "-alpha", "a1", at(2026, 11, 24, 9), "needle 1", "user"),
    hitEntry("/a.jsonl", "-alpha", "a2", at(2026, 11, 24, 15), "needle 2"),
    hitEntry("/a.jsonl", "-alpha", "a3", at(2026, 11, 26, 15), "needle 3"),
    hitEntry("/b.jsonl", "-beta", "b1", at(2026, 11, 30, 10), "needle 4", "tool-output"),
    hitEntry("/b.jsonl", "-beta", "b2", at(2026, 11, 26, 10), "needle 5"),
    hitEntry("/b.jsonl", "-beta", "b3", at(2026, 11, 26, 11), "needle 6")
  ];

  it("按天聚合：覆盖命中跨度里的每一天，零命中的天也有槽位", () => {
    const dist = searchDistribution(entries, "needle");
    expect(dist.total).toBe(6);
    expect(dist.byDay.map((slot) => slot.count)).toEqual([2, 0, 3, 0, 0, 0, 1]);
    expect(dist.byDay[0].dayStart).toBe(dayStartOf(at(2026, 11, 24)));
    expect(dist.byDay.map((slot) => slot.dayStart)).toEqual(
      Array.from({ length: 7 }, (_, i) => addLocalDays(dayStartOf(at(2026, 11, 24)), i))
    );
    expect(sumCounts(dist.byDay)).toBe(dist.total);
  });

  it("按项目聚合：命中数降序，同数按显示名；只含有命中的项目", () => {
    const dist = searchDistribution(entries, "needle");
    expect(dist.byProject).toEqual([
      { projectLabel: "-alpha", count: 3 },
      { projectLabel: "-beta", count: 3 }
    ]);
    expect(sumCounts(dist.byProject)).toBe(dist.total);
  });

  it("空查询返回空分布（即使带时间窗口）", () => {
    const week = weekOf(at(2026, 11, 30));
    expect(searchDistribution(entries, "", week)).toEqual({ total: 0, byDay: [], byProject: [] });
    expect(searchDistribution(entries, "   ")).toEqual({ total: 0, byDay: [], byProject: [] });
  });

  it("零命中：无窗口时没有日槽；有窗口时窗口内每天都是零", () => {
    expect(searchDistribution(entries, "不存在的词")).toEqual({ total: 0, byDay: [], byProject: [] });
    const week = weekOf(at(2026, 11, 30));
    const dist = searchDistribution(entries, "不存在的词", week);
    expect(dist.total).toBe(0);
    expect(dist.byDay).toHaveLength(7);
    expect(dist.byDay.every((slot) => slot.count === 0)).toBe(true);
    expect(dist.byProject).toEqual([]);
  });

  it("全部命中在同一天 → 至少一个槽位", () => {
    const today = [hitEntry("/t.jsonl", "-alpha", "t1", at(2026, 11, 30, 9), "needle a")];
    const dist = searchDistribution(today, "needle");
    expect(dist.byDay).toEqual([{ dayStart: dayStartOf(at(2026, 11, 30)), count: 1 }]);
  });

  it("全部时间：分布域取命中跨度，不从今天往回铺满", () => {
    const recent = [
      hitEntry("/r1.jsonl", "-alpha", "d1", at(2026, 11, 28, 9), "needle 1"),
      hitEntry("/r2.jsonl", "-alpha", "d2", at(2026, 11, 29, 9), "needle 2"),
      hitEntry("/r3.jsonl", "-alpha", "d3", at(2026, 11, 30, 9), "needle 3")
    ];
    expect(searchDistribution(recent, "needle").byDay).toHaveLength(3);
  });

  it("全部时间：命中断层之间仍保留零命中日槽位", () => {
    const gap = [
      hitEntry("/g1.jsonl", "-alpha", "g1", at(2026, 10, 22, 12), "needle 十月"),
      hitEntry("/g2.jsonl", "-alpha", "g2", at(2026, 12, 1, 12), "needle 十二月")
    ];
    const dist = searchDistribution(gap, "needle");
    // 10/22 → 12/1 共 41 个本地自然日：首末两天各 1 条，中间 39 天为零。
    expect(dist.byDay).toHaveLength(41);
    expect(dist.byDay[0].dayStart).toBe(dayStartOf(at(2026, 10, 22)));
    expect(dist.byDay[40].dayStart).toBe(dayStartOf(at(2026, 12, 1)));
    expect(dist.byDay.filter((slot) => slot.count > 0)).toHaveLength(2);
    expect(sumCounts(dist.byDay)).toBe(2);
  });

  it("全部时间：命中真的跨 201 天时，域就是 201 天——这是命中跨度，不是从今天铺满", () => {
    const todayStart = dayStartOf(at(2026, 12, 1));
    const scattered = [0, -1, -3, -10, -40, -200].map((offset, index) =>
      hitEntry(
        `/s${index}.jsonl`,
        "-alpha",
        `s${index}`,
        addLocalDays(todayStart, offset) + 12 * 3_600_000,
        "needle 散布"
      )
    );
    const dist = searchDistribution(scattered, "needle");
    expect(dist.byDay).toHaveLength(201);
    expect(dist.byDay[0].dayStart).toBe(addLocalDays(todayStart, -200));
    expect(dist.byDay[200].dayStart).toBe(todayStart);
    expect(dist.byDay.filter((slot) => slot.count > 0)).toHaveLength(6);
  });

  it("不受 50 条结果上限影响：total 与两个聚合都按全部命中算", () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      hitEntry(`/many-${i}.jsonl`, "-alpha", `m${i}`, at(2026, 11, 30, 9) + i * 60_000, "needle 批量")
    );
    expect(hitsOf(searchEntries(many, "needle", 50))).toHaveLength(50);
    expect(scanHits(many, "needle")).toHaveLength(60);

    const dist = searchDistribution(many, "needle");
    expect(dist.total).toBe(60);
    expect(sumCounts(dist.byDay)).toBe(60);
    expect(sumCounts(dist.byProject)).toBe(60);
  });

  it("同一条记录的两条候选只算一次（判重在聚合之前）", () => {
    const pairs: SearchEntry[] = [
      hitEntry("/d.jsonl", "-repo-d", "rec-1", at(2026, 11, 30, 9), "needle 消息"),
      hitEntry("/d.jsonl", "-repo-d", "rec-1", at(2026, 11, 30, 9), "needle /repo/d.ts", "file-path"),
      hitEntry("/d.jsonl", "-repo-d", "rec-2", at(2026, 11, 30, 10), "needle 另一条", "tool-output")
    ];
    const dist = searchDistribution(pairs, "needle");
    expect(dist.total).toBe(2);
    expect(sumCounts(dist.byDay)).toBe(2);
    expect(dist.byProject).toEqual([{ projectLabel: "-repo-d", count: 2 }]);
    expect(scanHits(pairs, "needle").map((hit) => hit.source)).toEqual(["assistant", "tool-output"]);
  });

  it("与结果列表同源：未截断时 total === 结果条数", () => {
    const dist = searchDistribution(entries, "needle");
    expect(dist.total).toBe(hitsOf(searchEntries(entries, "needle", 1000)).length);
  });

  it("同一输入两次结果完全一致（顺序也一致）", () => {
    expect(searchDistribution(entries, "needle")).toEqual(searchDistribution(entries, "needle"));
  });
});

describe("跨夏令时：窗口按本地日键推进，不用 +86_400_000", () => {
  it("美东春季前拨周（2026-03-08）仍是 7 个日键，命中落在正确的日槽", () => {
    const original = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const now = at(2026, 3, 8, 12);
      const filter = weekOf(now);
      const entries = [
        hitEntry("/dst.jsonl", "-repo-dst", "d1", at(2026, 3, 2, 12), "needle 窗口首日"),
        hitEntry("/dst.jsonl", "-repo-dst", "d2", now, "needle 今天"),
        hitEntry("/dst.jsonl", "-repo-dst", "d3", at(2026, 3, 1, 12), "needle 窗口前一天")
      ];
      const dist = searchDistribution(entries, "needle", filter);
      expect(dist.total).toBe(2);
      expect(dist.byDay).toHaveLength(7);
      expect(dist.byDay.map((slot) => slot.dayStart)).toEqual(
        Array.from({ length: 7 }, (_, i) => addLocalDays(filter.sinceMs, i))
      );
      expect(dist.byDay[0].count).toBe(1);
      expect(dist.byDay[6].count).toBe(1);

      // 只有 TZ 切换真的生效时才可能看到 23 小时的那一天；生效即证明日键是
      // 日历推进而非固定 24 小时——固定 +86400000 的实现在这里会少一天。
      const dstApplied =
        new Date(at(2026, 3, 8, 12)).getTimezoneOffset() !==
        new Date(at(2026, 3, 1, 12)).getTimezoneOffset();
      if (dstApplied) {
        // 春季前拨发生在 3/8 凌晨：3/8 零点 → 3/9 零点只有 23 小时。
        const springForward = dayStartOf(at(2026, 3, 8, 12));
        expect(addLocalDays(springForward, 1) - springForward).toBe(23 * 3_600_000);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });
});

describe("备注与标签进索引（Issue #523）", () => {
  function noteMeta(path: string, projectLabel: string, mtimeMs: number): SessionMeta {
    return { path, projectLabel, mtimeMs } as SessionMeta;
  }

  it("noteEntryOf：备注与标签合并成一条，来源 note、时间取 mtimeMs、recordId 为 null", () => {
    const session = noteMeta("/a.jsonl", "-repo-a", T(4));
    const entry = noteEntryOf(session, {
      note: "排查回归问题",
      tags: ["回归", "导出验收"],
      updatedAt: 1
    });
    expect(entry).toMatchObject({
      sessionPath: "/a.jsonl",
      projectLabel: "-repo-a",
      recordId: null,
      timestamp: T(4),
      source: "note"
    });
    expect(entry!.text).toContain("排查回归问题");
    expect(entry!.text).toContain("标签：回归、导出验收");
    expect(entry!.haystack).toBe(entry!.text.toLowerCase());
  });

  it("空备注空标签不产生条目；只有标签也进索引；ANSI 被剥掉", () => {
    expect(
      noteEntryOf(meta("/a.jsonl", "-repo-a"), { note: "  ", tags: [], updatedAt: 0 })
    ).toBeNull();
    expect(noteSourceOf({ note: "", tags: ["   "] })).toBeNull();
    const tagsOnly = noteEntryOf(meta("/a.jsonl", "-repo-a"), {
      note: "",
      tags: ["回归"],
      updatedAt: 0
    });
    expect(tagsOnly?.text).toBe("标签：回归");
    const ansi = noteEntryOf(meta("/a.jsonl", "-repo-a"), {
      note: "\u001b[31m红字\u001b[0m",
      tags: [],
      updatedAt: 0
    });
    expect(ansi?.text).toBe("红字");
    expect(ansi?.haystack).not.toContain("\u001b");
  });

  it("索引随 setNotes 更新：新增命中、修改替换、清除后旧文本不再命中", () => {
    const index = new GlobalSearchIndex();
    const session = noteMeta("/a.jsonl", "-repo-a", T(4));
    index.add(session, parsed([record("r1", T(1), "普通消息")]));
    expect(index.search("回归")).toEqual([]);

    index.setNotes({ "/a.jsonl": { note: "排查回归", tags: ["导出验收"], updatedAt: 1 } });
    expect(hitsOf(index.search("回归")).map((h) => [h.source, h.recordId])).toEqual([
      ["note", null]
    ]);
    expect(hitsOf(index.search("导出验收")).map((h) => h.source)).toEqual(["note"]);

    index.setNotes({ "/a.jsonl": { note: "改成了发布检查", tags: [], updatedAt: 2 } });
    expect(index.search("回归")).toEqual([]);
    expect(hitsOf(index.search("发布检查")).map((h) => h.source)).toEqual(["note"]);

    index.setNotes({});
    expect(index.search("发布检查")).toEqual([]);
    expect(index.entryCount).toBe(1);
  });

  it("同一会话既有备注又有标签时只产出一条结果，不重复", () => {
    const index = new GlobalSearchIndex();
    index.add(noteMeta("/a.jsonl", "-repo-a", T(4)), parsed([record("r1", T(1), "普通消息")]));
    index.setNotes({
      "/a.jsonl": { note: "回归排查", tags: ["回归", "导出验收"], updatedAt: 1 }
    });
    const hits = hitsOf(index.search("回归"));
    expect(hits).toHaveLength(1);
    expect(hits[0].source).toBe("note");
    expect(hits[0].recordId).toBeNull();
  });

  it("只有标签的会话：命中片段就是 `标签：…`", () => {
    const index = new GlobalSearchIndex();
    index.add(noteMeta("/t.jsonl", "-repo-t", T(4)), parsed([]));
    index.setNotes({ "/t.jsonl": { note: "", tags: ["回归", "导出验收"], updatedAt: 1 } });
    const hits = hitsOf(index.search("导出验收"));
    expect(hits).toHaveLength(1);
    expect(snippetOf(hits[0])).toBe("标签：回归、导出验收");
  });

  it("来源 / 时间 / 项目筛选对备注条目生效", () => {
    const index = new GlobalSearchIndex();
    index.add(
      noteMeta("/old.jsonl", "-repo-old", at(2026, 11, 1, 12)),
      parsed([record("o1", at(2026, 11, 1, 12), "普通消息")])
    );
    index.add(
      noteMeta("/new.jsonl", "-repo-new", at(2026, 11, 30, 12)),
      parsed([record("n1", at(2026, 11, 30, 12), "普通消息")])
    );
    index.setNotes({
      "/old.jsonl": { note: "共同词 旧会话", tags: [], updatedAt: 1 },
      "/new.jsonl": { note: "共同词 新会话", tags: [], updatedAt: 1 }
    });

    const paths = (filter?: Parameters<typeof searchEntries>[3]) =>
      hitsOf(index.search("共同词", 50, filter))
        .map((h) => h.sessionPath)
        .sort();

    expect(paths({ sources: new Set(["note"]) })).toEqual(["/new.jsonl", "/old.jsonl"]);
    expect(paths({ sources: new Set(["user", "assistant"]) })).toEqual([]);
    expect(paths({ sinceMs: at(2026, 11, 15, 0) })).toEqual(["/new.jsonl"]);
    expect(paths({ projectLabels: new Set(["-repo-old"]) })).toEqual(["/old.jsonl"]);
    const dist = index.distribution("共同词", { sinceMs: at(2026, 11, 15, 0) });
    expect(dist.total).toBe(1);
    expect(dist.byProject).toEqual([{ projectLabel: "-repo-new", count: 1 }]);
  });

  it("尚未扫描的会话不产生备注条目；retain 移除会话时连同备注条目一起清掉", () => {
    const index = new GlobalSearchIndex();
    index.setNotes({ "/ghost.jsonl": { note: "幽灵", tags: [], updatedAt: 1 } });
    expect(index.search("幽灵")).toEqual([]);
    expect(index.entryCount).toBe(0);

    index.add(noteMeta("/a.jsonl", "-repo-a", T(4)), parsed([record("r1", T(1), "普通消息")]));
    expect(index.search("幽灵")).toEqual([]);
    index.setNotes({
      "/a.jsonl": { note: "幽灵", tags: [], updatedAt: 1 },
      "/ghost.jsonl": { note: "幽灵", tags: [], updatedAt: 1 }
    });
    expect(hitsOf(index.search("幽灵"))).toHaveLength(1);
    index.retain(new Set());
    expect(index.search("幽灵")).toEqual([]);
    expect(index.entryCount).toBe(0);
  });

  it("`备注:` / `note:` 前缀解析到 note 来源；既有前缀语义不变", () => {
    expect(parseSearchQueryPrefix("备注:回归")).toEqual({ source: "note", rest: "回归" });
    expect(parseSearchQueryPrefix("note:回归")).toEqual({ source: "note", rest: "回归" });
    expect(parseSearchQueryPrefix("备注：回归")).toBeNull();
    expect(parseSearchQueryPrefix("路径:app.ts")).toEqual({ source: "file-path", rest: "app.ts" });
    expect(parseSearchQueryPrefix("错误:boom")).toEqual({ source: "error", rest: "boom" });
  });
});

describe("GlobalSearchIndex 的分布与项目全集", () => {
  function indexWithTwoProjects(): GlobalSearchIndex {
    const index = new GlobalSearchIndex();
    index.add(
      meta("/a.jsonl", "-repo-a"),
      parsed([record("r1", at(2026, 11, 24, 9), "needle one"), record("r2", at(2026, 11, 30, 9), "needle two")])
    );
    index.add(meta("/b.jsonl", "-repo-b"), parsed([record("r3", at(2026, 11, 30, 10), "needle three")]));
    return index;
  }

  it("distribution 与 search 走同一份条目、同一个 filter", () => {
    const index = indexWithTwoProjects();
    const filter = { projectLabels: new Set(["-repo-b"]) };
    expect(hitsOf(index.search("needle", 50, filter))).toHaveLength(1);
    const dist = index.distribution("needle", filter);
    expect(dist.total).toBe(1);
    expect(dist.byProject).toEqual([{ projectLabel: "-repo-b", count: 1 }]);
  });

  it("projectLabels 覆盖索引里的全部项目，去重且排序稳定", () => {
    const index = indexWithTwoProjects();
    expect(index.projectLabels()).toEqual(["-repo-a", "-repo-b"]);
  });
});

describe("Codex 会话进索引（Issue #555）", () => {
  function codexSummary(
    overrides: Partial<CodexSessionSummary> & { path: string }
  ): CodexSessionSummary {
    return {
      sessionId: "codex-session-1",
      projectLabel: "codex-demo",
      cwd: "/repo/codex-demo",
      startedAt: T(1),
      endedAt: T(5),
      models: ["gpt-5-codex"],
      calls: 2,
      totals: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0 },
      days: [],
      events: [],
      modelSwitches: [],
      ...overrides
    };
  }

  it("codexEntryOf：字段拼成人类可读文本，时间取 endedAt，recordId 为 null，不含 path / cwd", () => {
    const entry = codexEntryOf(
      codexSummary({ path: "/Users/me/.codex/sessions/rollout-1.jsonl" }),
      { note: "排查导出字段", tags: ["回归", "重要"], updatedAt: 1 }
    );
    expect(entry).toMatchObject({
      sessionPath: "/Users/me/.codex/sessions/rollout-1.jsonl",
      projectLabel: "codex-demo",
      recordId: null,
      timestamp: T(5),
      source: "codex"
    });
    expect(entry.text).toBe(
      "项目：codex-demo\n模型：gpt-5-codex\n会话 ID：codex-session-1\n备注：排查导出字段\n标签：回归、重要"
    );
    expect(entry.haystack).toBe(entry.text.toLowerCase());
    // 隐私边界：rollout 路径与 cwd 都不进匹配面。
    expect(entry.text).not.toContain("/Users/me");
    expect(entry.text).not.toContain("/repo/codex-demo");
    expect(entry.haystack).not.toContain(".jsonl");
  });

  it("空字段整行省略；无备注 / 标签时仍可按项目、模型、会话 ID 搜到", () => {
    const bare = codexEntryOf(
      codexSummary({
        path: "/codex/a.jsonl",
        sessionId: null,
        models: [],
        projectLabel: "codex-bare"
      })
    );
    expect(bare.text).toBe("项目：codex-bare");
    expect(bare.text).not.toContain("模型");
    expect(bare.text).not.toContain("会话 ID");
    expect(bare.text).not.toContain("备注");
    expect(bare.text).not.toContain("标签");

    const searchable = codexEntryOf(
      codexSummary({
        path: "/codex/b.jsonl",
        sessionId: "session-xyz",
        models: ["gpt-5-codex", "gpt-5"]
      })
    );
    expect(hitsOf(searchEntries([searchable], "codex-demo"))).toHaveLength(1);
    expect(hitsOf(searchEntries([searchable], "gpt-5"))).toHaveLength(1);
    expect(hitsOf(searchEntries([searchable], "session-xyz"))).toHaveLength(1);
  });

  it("项目名缺失时兜底「Codex」，不会产出空条目；ANSI 被剥掉", () => {
    const entry = codexEntryOf(
      codexSummary({
        path: "/codex/empty.jsonl",
        projectLabel: "  ",
        sessionId: null,
        models: ["\u001b[31mgpt-5\u001b[0m"],
        endedAt: T(6)
      }),
      { note: "\u001b[33m备注\u001b[0m", tags: ["  "], updatedAt: 1 }
    );
    expect(entry.projectLabel).toBe("Codex");
    expect(entry.text).toBe("项目：Codex\n模型：gpt-5\n备注：备注");
    expect(entry.haystack).not.toContain("\u001b");
  });

  it("setCodexSessions 写入条目；可按来源 / 时间 / 项目过滤，分布按项目与 endedAt 聚合", () => {
    const index = new GlobalSearchIndex();
    const first = codexSummary({
      path: "/codex/one.jsonl",
      projectLabel: "codex-one",
      sessionId: "session-one",
      endedAt: at(2026, 11, 24, 15)
    });
    const second = codexSummary({
      path: "/codex/two.jsonl",
      projectLabel: "codex-two",
      sessionId: "session-two",
      models: ["gpt-5"],
      endedAt: at(2026, 11, 30, 9)
    });
    index.setCodexSessions([first, second]);

    expect(hitsOf(index.search("session-one")).map((h) => [h.source, h.recordId])).toEqual([
      ["codex", null]
    ]);
    // 分组按组内最新命中时刻降序：codex-two（11/30）排在 codex-one（11/24）前。
    expect(hitsOf(index.search("gpt-5")).map((h) => h.sessionPath)).toEqual([
      "/codex/two.jsonl",
      "/codex/one.jsonl"
    ]);
    expect(index.search("session-two", 50, { sources: new Set(["assistant"]) })).toEqual([]);
    expect(
      hitsOf(index.search("gpt-5", 50, { sources: new Set(["codex"]) })).map(
        (h) => h.sessionPath
      )
    ).toEqual(["/codex/two.jsonl", "/codex/one.jsonl"]);

    // 时间筛选按 endedAt：11/24 的会话被 11/28 的下界排除。
    expect(
      hitsOf(index.search("gpt-5", 50, { sinceMs: at(2026, 11, 28) })).map(
        (h) => h.sessionPath
      )
    ).toEqual(["/codex/two.jsonl"]);
    const dist = index.distribution("gpt-5");
    expect(dist.total).toBe(2);
    expect(dist.byProject).toEqual([
      { projectLabel: "codex-one", count: 1 },
      { projectLabel: "codex-two", count: 1 }
    ]);
    expect(sumCounts(dist.byDay)).toBe(2);
    expect(dist.byDay[0].dayStart).toBe(dayStartOf(at(2026, 11, 24)));
    expect(dist.byDay[dist.byDay.length - 1].dayStart).toBe(
      dayStartOf(at(2026, 11, 30))
    );
  });

  it("setNotes 重建 Codex 条目的备注与标签：两种调用顺序都生效，清除后旧文本不再命中", () => {
    const summary = codexSummary({
      path: "/codex/note.jsonl",
      projectLabel: "codex-note",
      sessionId: "session-note"
    });

    // 先 notes 后 sessions。
    const a = new GlobalSearchIndex();
    a.setNotes({ "/codex/note.jsonl": { note: "旧备注词", tags: ["旧标签"], updatedAt: 1 } });
    a.setCodexSessions([summary]);
    expect(hitsOf(a.search("旧备注词")).map((h) => h.source)).toEqual(["codex"]);
    expect(hitsOf(a.search("旧标签")).map((h) => h.source)).toEqual(["codex"]);
    a.setNotes({ "/codex/note.jsonl": { note: "新备注词", tags: ["新标签"], updatedAt: 2 } });
    expect(a.search("旧备注词")).toEqual([]);
    expect(a.search("旧标签")).toEqual([]);
    expect(hitsOf(a.search("新备注词")).map((h) => h.source)).toEqual(["codex"]);
    expect(hitsOf(a.search("新标签")).map((h) => h.source)).toEqual(["codex"]);
    // 每个会话始终只有一条 codex 条目。
    expect(a.entryCount).toBe(1);

    // 先 sessions 后 notes。
    const b = new GlobalSearchIndex();
    b.setCodexSessions([summary]);
    expect(hitsOf(b.search("codex-note")).map((h) => h.source)).toEqual(["codex"]);
    b.setNotes({ "/codex/note.jsonl": { note: "后写备注", tags: [], updatedAt: 3 } });
    expect(hitsOf(b.search("后写备注")).map((h) => h.source)).toEqual(["codex"]);
    b.setNotes({});
    expect(b.search("后写备注")).toEqual([]);
    // 清除备注后仍能按项目搜到，条目没有被误删。
    expect(hitsOf(b.search("codex-note")).map((h) => h.source)).toEqual(["codex"]);
  });

  it("retain 保留 Codex 条目且不污染 Claude 会话计数 / 进度；clear 清空全部", () => {
    const index = new GlobalSearchIndex();
    index.add(
      meta("/claude/a.jsonl", "-repo-a"),
      parsed([record("r1", T(1), "claude 正文")])
    );
    index.setCodexSessions([
      codexSummary({ path: "/codex/a.jsonl", projectLabel: "codex-a" })
    ]);
    expect(index.sessionCount).toBe(1);
    expect(index.has("/codex/a.jsonl")).toBe(false);
    expect(index.has("/claude/a.jsonl")).toBe(true);
    // entryCount 含全部条目（Claude + Codex）。
    expect(index.entryCount).toBe(2);
    expect(index.projectLabels()).toEqual(["-repo-a", "codex-a"]);

    index.retain(new Set(["/claude/a.jsonl"]));
    expect(index.sessionCount).toBe(1);
    expect(hitsOf(index.search("codex-a")).map((h) => h.source)).toEqual(["codex"]);
    index.retain(new Set());
    expect(index.sessionCount).toBe(0);
    expect(hitsOf(index.search("codex-a")).map((h) => h.source)).toEqual(["codex"]);
    expect(index.entryCount).toBe(1);

    index.clear();
    expect(index.search("codex-a")).toEqual([]);
    expect(index.entryCount).toBe(0);
    expect(index.sessionCount).toBe(0);
  });

  it("Codex 条目与 Claude 备注条目各自独立命中（会话级 null 槽位不互相顶掉）", () => {
    const index = new GlobalSearchIndex();
    index.add(
      meta("/claude/a.jsonl", "-repo-a"),
      parsed([record("r1", T(1), "普通消息")])
    );
    index.setNotes({ "/claude/a.jsonl": { note: "共同词", tags: [], updatedAt: 1 } });
    index.setCodexSessions([
      codexSummary({ path: "/codex/a.jsonl", projectLabel: "共同词项目", sessionId: null })
    ]);
    const hits = hitsOf(index.search("共同词"));
    expect(hits.map((h) => [h.source, h.sessionPath]).sort()).toEqual([
      ["codex", "/codex/a.jsonl"],
      ["note", "/claude/a.jsonl"]
    ]);
  });

  it("`codex:` 前缀解析到 codex 来源", () => {
    expect(parseSearchQueryPrefix("codex:gpt-5")).toEqual({ source: "codex", rest: "gpt-5" });
    expect(parseSearchQueryPrefix("Codex:gpt-5")).toEqual({ source: "codex", rest: "gpt-5" });
  });
});
