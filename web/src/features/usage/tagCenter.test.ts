import { afterEach, describe, expect, it } from "vitest";
import type { SessionMeta } from "../sessions/metadataCache";
import type { SessionNotesState } from "../sessions/sessionNotes";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import {
  buildTagSessions,
  buildTagSummaries,
  countSessionsWithTag,
  sessionPathOf,
  sortTagSummaries,
  type TagSummary
} from "./tagCenter";
import type { UsageSessionInput } from "./usageAggregations";

afterEach(() => {
  resetCustomPricingForTest();
});

function record(
  id: string,
  timestamp: number,
  model: string | undefined,
  usage?: SessionUsage,
  extra: Partial<SessionRecord> = {}
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    ...(model !== undefined ? { model } : {}),
    text: "",
    isError: false,
    raw: null,
    ...(usage ? { usage } : {}),
    ...extra
  };
}

function meta(options: {
  path: string;
  projectLabel: string;
  cwd?: string;
  sessionId?: string;
  aiTitle?: string;
}): SessionMeta {
  return {
    path: options.path,
    mtimeMs: 1,
    sizeBytes: 1,
    projectLabel: options.projectLabel,
    hasRecords: true,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.aiTitle ? { aiTitle: options.aiTitle } : {})
  };
}

function claudeInput(options: {
  path: string;
  projectLabel: string;
  cwd?: string;
  sessionId?: string;
  aiTitle?: string;
  records: SessionRecord[];
}): UsageSessionInput {
  return {
    records: options.records,
    projectLabel: options.projectLabel,
    projectPath: options.cwd,
    session: meta(options)
  };
}

function codexInput(options: {
  path: string;
  projectLabel: string;
  cwd?: string;
  records: SessionRecord[];
}): UsageSessionInput {
  return {
    records: options.records,
    projectLabel: options.projectLabel,
    projectPath: options.cwd,
    sessionPath: options.path,
    source: "codex"
  };
}

const CLAUDE_A = "/Users/tester/.claude/projects/-repo-api/session-a.jsonl";
const CLAUDE_B = "/Users/tester/.claude/projects/-repo-web/session-b.jsonl";
const CODEX_C = "/Users/tester/.codex/sessions/2026/12/01/rollout-c.jsonl";
const UNMATCHED_D = "/Users/tester/.claude/projects/-repo-gone/session-d.jsonl";

function fixtureInputs(): UsageSessionInput[] {
  return [
    claudeInput({
      path: CLAUDE_A,
      projectLabel: "-repo-api",
      cwd: "/repo/api",
      sessionId: "12345678-aaaa-bbbb",
      aiTitle: "排查导出问题",
      records: [
        record("a-user", 1_000, undefined, undefined, { kind: "user" }),
        record("a-1", 2_000, "claude-sonnet-4-5-20250929", {
          inputTokens: 1_000_000
        })
      ]
    }),
    claudeInput({
      path: CLAUDE_B,
      projectLabel: "-repo-web",
      cwd: "/repo/web",
      sessionId: "abcdefgh-zzzz-yyyy",
      records: [
        record("b-1", 3_000, "claude-haiku-4-5", {
          outputTokens: 1_000_000
        })
      ]
    }),
    codexInput({
      path: CODEX_C,
      projectLabel: "demo",
      cwd: "/repo/demo",
      records: [
        record("c-1", 4_000, "gpt-5-codex", { inputTokens: 500_000 }),
        record("c-2", 5_000, "gpt-5-codex", { inputTokens: 500_000 })
      ]
    })
  ];
}

describe("buildTagSummaries", () => {
  it("汇总 Claude 与 Codex 的会话数、逐模型 token / 成本、未定价与最近活跃", () => {
    const notes: SessionNotesState = {
      notes: {
        [CLAUDE_A]: { note: "", tags: ["回归", "重要"], updatedAt: 100 },
        [CLAUDE_B]: { note: "", tags: ["回归"], updatedAt: 200 },
        [CODEX_C]: { note: "", tags: ["回归"], updatedAt: 300 },
        [UNMATCHED_D]: { note: "未扫描", tags: ["回归", "孤立"], updatedAt: 9_000 }
      }
    };

    const summaries = buildTagSummaries(fixtureInputs(), notes);
    // 默认会话数降序，同值按标签代码单元序。
    expect(summaries.map((summary) => summary.tag)).toEqual(["回归", "孤立", "重要"]);

    const regression = summaries.find((summary) => summary.tag === "回归")!;
    expect(regression).toEqual({
      tag: "回归",
      // 未匹配到输入的条目仍计入会话数。
      sessionCount: 4,
      // Claude 2,000,000 + Codex 1,000,000。
      tokens: 3_000_000,
      // sonnet input 1M ($3) + haiku output 1M ($5)；Codex 未定价不计入。
      costUsd: 8,
      hasUnknownCost: true,
      unknownTokens: 1_000_000,
      // 有匹配输入时取 records 最大 timestamp（5000），不取未匹配条目的 updatedAt。
      lastActiveAt: 5_000
    });

    const important = summaries.find((summary) => summary.tag === "重要")!;
    expect(important).toEqual({
      tag: "重要",
      sessionCount: 1,
      tokens: 1_000_000,
      costUsd: 3,
      hasUnknownCost: false,
      unknownTokens: 0,
      lastActiveAt: 2_000
    });

    const isolated = summaries.find((summary) => summary.tag === "孤立")!;
    expect(isolated).toEqual({
      tag: "孤立",
      sessionCount: 1,
      tokens: 0,
      costUsd: 0,
      hasUnknownCost: false,
      unknownTokens: 0,
      // 无匹配输入 → 回退备注的 updatedAt。
      lastActiveAt: 9_000
    });
  });

  it("只数 countsAsMessage 的记录：compact summary 与非消息记录不计入 token / 成本", () => {
    const path = "/Users/tester/.claude/projects/-repo-compact/session.jsonl";
    const inputs = [
      claudeInput({
        path,
        projectLabel: "-repo-compact",
        cwd: "/repo/compact",
        records: [
          record("u", 1_000, undefined, undefined, { kind: "user" }),
          record("a", 2_000, "claude-sonnet-4-5-20250929", { inputTokens: 1_000_000 }),
          record("compact", 3_000, "claude-sonnet-4-5-20250929", {
            inputTokens: 9_000_000
          }, { compactSummary: true }),
          record("tool", 4_000, "claude-sonnet-4-5-20250929", {
            inputTokens: 9_000_000
          }, { kind: "tool", toolName: "Bash" })
        ]
      })
    ];
    const notes: SessionNotesState = {
      notes: { [path]: { note: "", tags: ["t"], updatedAt: 10 } }
    };

    const [summary] = buildTagSummaries(inputs, notes);
    expect(summary).toEqual({
      tag: "t",
      sessionCount: 1,
      tokens: 1_000_000,
      costUsd: 3,
      hasUnknownCost: false,
      unknownTokens: 0,
      // 最近活跃仍取匹配输入 records 的最大 timestamp（含非消息记录）。
      lastActiveAt: 4_000
    });
  });

  it("没有模型 id 的记录归入未知模型；自定义价优先于内置快照", () => {
    const path = "/Users/tester/.claude/projects/-repo-custom/session.jsonl";
    const inputs = [
      claudeInput({
        path,
        projectLabel: "-repo-custom",
        cwd: "/repo/custom",
        records: [
          record("no-model", 1_000, undefined, { inputTokens: 1_000_000 }),
          record("custom", 2_000, "deepseek-chat", { inputTokens: 1_000_000 }),
          record("override", 3_000, "claude-sonnet-4-5-20250929", {
            inputTokens: 1_000_000
          })
        ]
      })
    ];
    setCustomPrice("deepseek-chat", {
      input: 1,
      output: 2,
      cacheCreation: 0.5,
      cacheRead: 0.1
    });
    setCustomPrice("claude-sonnet-4-5-20250929", {
      input: 10,
      output: 20,
      cacheCreation: 5,
      cacheRead: 1
    });
    const notes: SessionNotesState = {
      notes: { [path]: { note: "", tags: ["t"], updatedAt: 10 } }
    };

    const [summary] = buildTagSummaries(inputs, notes);
    expect(summary.tokens).toBe(3_000_000);
    // 自定义价：deepseek 1M input = $1；覆盖 sonnet = $10；无模型记录未定价。
    expect(summary.costUsd).toBe(11);
    expect(summary.hasUnknownCost).toBe(true);
    expect(summary.unknownTokens).toBe(1_000_000);
  });

  it("lastActiveAt：匹配输入没有 records 时回退 updatedAt；都没有为 null", () => {
    const emptyPath = "/Users/tester/.claude/projects/-repo-empty/session.jsonl";
    const notes: SessionNotesState = {
      notes: {
        [emptyPath]: { note: "", tags: ["a"], updatedAt: 123 },
        "/Users/tester/unknown.jsonl": { note: "", tags: ["b"], updatedAt: 0 }
      }
    };
    const inputs: UsageSessionInput[] = [
      { records: [], projectLabel: "-repo-empty", sessionPath: emptyPath }
    ];
    const summaries = buildTagSummaries(inputs, notes);
    expect(summaries.find((summary) => summary.tag === "a")?.lastActiveAt).toBe(123);
    expect(summaries.find((summary) => summary.tag === "b")?.lastActiveAt).toBeNull();
  });

  it("接受裸映射 notes；坏条目与重复标签被忽略", () => {
    const notes: Record<string, { note: string; tags: string[]; updatedAt: number }> = {
      [CLAUDE_A]: { note: "", tags: ["回归", " 回归 ", ""], updatedAt: 1 },
      bad: { note: "", tags: "not-array" as unknown as string[], updatedAt: 2 }
    };
    const summaries = buildTagSummaries([], notes);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ tag: "回归", sessionCount: 1, tokens: 0 });
  });
});

describe("sortTagSummaries", () => {
  const list: TagSummary[] = [
    { tag: "priced", sessionCount: 1, tokens: 1, costUsd: 5, hasUnknownCost: false, unknownTokens: 0, lastActiveAt: null },
    { tag: "unpriced", sessionCount: 5, tokens: 5, costUsd: 0, hasUnknownCost: true, unknownTokens: 5, lastActiveAt: null },
    { tag: "empty", sessionCount: 9, tokens: 0, costUsd: 0, hasUnknownCost: false, unknownTokens: 0, lastActiveAt: null },
    { tag: "partial", sessionCount: 2, tokens: 2, costUsd: 2, hasUnknownCost: true, unknownTokens: 1, lastActiveAt: null },
    { tag: "priced2", sessionCount: 3, tokens: 3, costUsd: 5, hasUnknownCost: false, unknownTokens: 0, lastActiveAt: null }
  ];

  it("按会话数：降序，同值按标签代码单元序", () => {
    expect(sortTagSummaries(list, "sessions").map((item) => item.tag)).toEqual([
      "empty",
      "unpriced",
      "priced2",
      "partial",
      "priced"
    ]);
  });

  it("按成本：已定价金额降序；全部未定价排在已定价之后；无成本读数排最后", () => {
    expect(sortTagSummaries(list, "cost").map((item) => item.tag)).toEqual([
      "priced2",
      "priced",
      "partial",
      "unpriced",
      "empty"
    ]);
    // 不修改入参。
    expect(list[0]?.tag).toBe("priced");
  });
});

describe("buildTagSessions", () => {
  it("返回带标签的会话行：来源、显示名、token / 成本、最近活跃；不泄露路径", () => {
    const notes: SessionNotesState = {
      notes: {
        [CLAUDE_A]: { note: "", tags: ["回归"], updatedAt: 100 },
        [CLAUDE_B]: { note: "", tags: ["回归"], updatedAt: 200 },
        [CODEX_C]: { note: "", tags: ["回归"], updatedAt: 300 },
        [UNMATCHED_D]: { note: "未扫描", tags: ["回归"], updatedAt: 1_000 }
      }
    };
    let stamp = 0;
    const inputs = fixtureInputs().map((input) => {
      // 放大时间戳，让「最近活跃」排序与备注 updatedAt 拉开差距：
      // A=10k/20k，B=30k，C=40k/50k，未匹配的 D 用 updatedAt=1k。
      return {
        ...input,
        records: input.records.map((item) => ({
          ...item,
          timestamp: (stamp += 10_000)
        }))
      };
    });

    const rows = buildTagSessions(inputs, notes, "回归");
    expect(rows.map((row) => row.path)).toEqual([
      CODEX_C,
      CLAUDE_B,
      CLAUDE_A,
      UNMATCHED_D
    ]);

    const codex = rows[0]!;
    expect(codex).toMatchObject({
      source: "codex",
      title: "Codex 会话",
      projectLabel: "demo",
      tokens: 1_000_000,
      costUsd: 0,
      hasUnknownCost: true,
      lastActiveAt: 50_000
    });

    const claudeB = rows[1]!;
    expect(claudeB).toMatchObject({
      source: "claude",
      title: "Claude 会话 abcdefgh",
      projectLabel: "web",
      tokens: 1_000_000,
      costUsd: 5,
      hasUnknownCost: false,
      lastActiveAt: 30_000
    });

    const claudeA = rows[2]!;
    expect(claudeA).toMatchObject({
      source: "claude",
      title: "排查导出问题",
      projectLabel: "api",
      tokens: 1_000_000,
      costUsd: 3,
      hasUnknownCost: false,
      lastActiveAt: 20_000
    });

    const unknown = rows[3]!;
    expect(unknown).toMatchObject({
      source: "unknown",
      projectLabel: "未扫描到的会话",
      tokens: 0,
      costUsd: 0,
      hasUnknownCost: false,
      lastActiveAt: 1_000
    });
    expect(unknown.title).toBeUndefined();

    // 除 path 外，行数据里不出现绝对路径、日志文件名或编码目录名。
    const visible = JSON.stringify(rows.map(({ path: _path, ...rest }) => rest));
    expect(visible).not.toContain("/Users/");
    expect(visible).not.toContain(".jsonl");
    expect(visible).not.toContain("-repo-");
  });

  it("空标签 / 不存在的标签返回空数组；countSessionsWithTag 与条目数一致", () => {
    const notes: SessionNotesState = {
      notes: {
        [CLAUDE_A]: { note: "", tags: ["回归", "重要"], updatedAt: 1 },
        [CLAUDE_B]: { note: "", tags: ["回归"], updatedAt: 2 }
      }
    };
    expect(buildTagSessions(fixtureInputs(), notes, "")).toEqual([]);
    expect(buildTagSessions(fixtureInputs(), notes, "不存在")).toEqual([]);
    expect(countSessionsWithTag(notes, "回归")).toBe(2);
    expect(countSessionsWithTag(notes, "重要")).toBe(1);
    expect(countSessionsWithTag(notes, "")).toBe(0);
  });
});

describe("sessionPathOf", () => {
  it("Claude 取 session.path，Codex 取 sessionPath，缺省返回 undefined", () => {
    expect(
      sessionPathOf({
        records: [],
        projectLabel: "-repo",
        session: meta({ path: CLAUDE_A, projectLabel: "-repo" })
      })
    ).toBe(CLAUDE_A);
    expect(
      sessionPathOf({
        records: [],
        projectLabel: "demo",
        sessionPath: CODEX_C,
        source: "codex"
      })
    ).toBe(CODEX_C);
    expect(sessionPathOf({ records: [], projectLabel: "x" })).toBeUndefined();
    expect(sessionPathOf({ records: [], projectLabel: "x", sessionPath: "   " })).toBeUndefined();
  });
});
