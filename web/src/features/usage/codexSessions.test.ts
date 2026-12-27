import { describe, expect, it } from "vitest";
import type { CodexRollout, CodexTokenEvent } from "../sessions/parseCodexRollout";
import type { SessionNote } from "../sessions/sessionNotes";
import {
  buildCodexSessionSummaries,
  CODEX_SESSION_WINDOW_DAYS,
  CODEX_SESSIONS_LIMIT,
  codexSessionModels,
  codexSessionProjects,
  codexSessionWindowStart,
  filterCodexSessions,
  type CodexSessionSource,
  type CodexSessionSummary
} from "./codexSessions";

const NOW = new Date(2026, 11, 13, 12, 0, 0, 0).getTime();

function usage(
  inputTokens: number,
  outputTokens = 0,
  cacheCreationTokens = 0,
  cacheReadTokens = 0
): CodexTokenEvent["usage"] {
  return { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens };
}

function event(
  timestamp: number,
  model: string | null,
  reading: CodexTokenEvent["usage"]
): CodexTokenEvent {
  return { timestamp, model, usage: reading };
}

function rollout(
  events: CodexTokenEvent[],
  overrides: Partial<CodexRollout> = {}
): CodexRollout {
  const timestamps = events.map((item) => item.timestamp);
  return {
    sessionId: "session-1",
    cwd: "/repo/codex-demo",
    gitBranch: "main",
    models: [],
    startedAt: timestamps.length > 0 ? Math.min(...timestamps) : null,
    endedAt: timestamps.length > 0 ? Math.max(...timestamps) : null,
    events,
    invalidLines: 0,
    skippedUsageRecords: 0,
    ...overrides
  };
}

function source(
  path: string,
  events: CodexTokenEvent[],
  overrides: Partial<CodexRollout> = {}
): CodexSessionSource {
  return { path, mtimeMs: NOW, rollout: rollout(events, overrides) };
}

describe("buildCodexSessionSummaries", () => {
  it("keeps only sessions with in-window usage and aggregates only those events", () => {
    const windowStart = codexSessionWindowStart(NOW);
    const sessions = buildCodexSessionSummaries(
      [
        source("boundary.jsonl", [
          event(windowStart - 1, "gpt-5-codex", usage(999)),
          event(windowStart, "gpt-5-codex", usage(10, 2, 3, 4))
        ]),
        source("outside.jsonl", [event(windowStart - 1, "gpt-5-codex", usage(500))]),
        source("empty.jsonl", [])
      ],
      NOW
    );

    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.path).toBe("boundary.jsonl");
    expect(sessions[0]!.calls).toBe(1);
    expect(sessions[0]!.startedAt).toBe(windowStart);
    expect(sessions[0]!.endedAt).toBe(windowStart);
    // 窗口外那条 999 token 不进入任何读数。
    expect(sessions[0]!.totals).toEqual({
      input: 10,
      output: 2,
      cacheCreation: 3,
      cacheRead: 4,
      total: 19
    });
    expect(sessions[0]!.days).toHaveLength(1);
    expect(sessions[0]!.days[0]!.tokens).toBe(19);
  });

  it("sorts by the latest event descending, then by path for exact ties", () => {
    const sessions = buildCodexSessionSummaries(
      [
        source("b.jsonl", [event(NOW - 20_000, "gpt-5", usage(10))]),
        source("a.jsonl", [event(NOW - 20_000, "gpt-5", usage(10))]),
        source("later.jsonl", [event(NOW - 1_000, "gpt-5", usage(10))])
      ],
      NOW
    );

    expect(sessions.map((session) => session.path)).toEqual([
      "later.jsonl",
      "a.jsonl",
      "b.jsonl"
    ]);
  });

  it("buckets calls and all four token classes by local day", () => {
    const dayOne = new Date(2026, 11, 12, 9, 0, 0, 0).getTime();
    const dayTwo = new Date(2026, 11, 13, 10, 0, 0, 0).getTime();
    const [summary] = buildCodexSessionSummaries(
      [
        source("days.jsonl", [
          event(dayOne, "gpt-5-codex", usage(100, 10, 1, 1000)),
          event(dayTwo, "gpt-5-codex", usage(200, 20, 2, 2000)),
          event(dayTwo + 60_000, "gpt-5-codex", usage(300, 30, 3, 3000))
        ])
      ],
      NOW
    );

    expect(summary!.days).toEqual([
      {
        dayStart: new Date(2026, 11, 12).getTime(),
        calls: 1,
        inputTokens: 100,
        outputTokens: 10,
        cacheCreationTokens: 1,
        cacheReadTokens: 1000,
        tokens: 1111
      },
      {
        dayStart: new Date(2026, 11, 13).getTime(),
        calls: 2,
        inputTokens: 500,
        outputTokens: 50,
        cacheCreationTokens: 5,
        cacheReadTokens: 5000,
        tokens: 5555
      }
    ]);
  });

  it("records model switches only between real, non-null models", () => {
    const [summary] = buildCodexSessionSummaries(
      [
        source("switch.jsonl", [
          event(NOW - 50_000, "gpt-5-codex", usage(1)),
          event(NOW - 40_000, "gpt-5-codex", usage(1)),
          event(NOW - 30_000, "gpt-5", usage(1)),
          event(NOW - 20_000, null, usage(1)),
          event(NOW - 10_000, "gpt-5-codex", usage(1))
        ])
      ],
      NOW
    );

    expect(summary!.models).toEqual(["gpt-5-codex", "gpt-5"]);
    expect(summary!.modelSwitches).toEqual([
      { timestamp: NOW - 30_000, from: "gpt-5-codex", to: "gpt-5" },
      { timestamp: NOW - 10_000, from: "gpt-5", to: "gpt-5-codex" }
    ]);
  });

  it("falls back to the parsed model list and the Codex project label", () => {
    const [summary] = buildCodexSessionSummaries(
      [
        source("unknown.jsonl", [event(NOW - 1_000, null, usage(1))], {
          cwd: null,
          models: ["gpt-5-codex"]
        })
      ],
      NOW
    );

    expect(summary!.projectLabel).toBe("Codex");
    expect(summary!.models).toEqual(["gpt-5-codex"]);
    expect(summary!.modelSwitches).toEqual([]);
  });

  it("returns no summaries when there are no usage events", () => {
    expect(buildCodexSessionSummaries([], NOW)).toEqual([]);
    expect(
      buildCodexSessionSummaries(
        [source("empty.jsonl", [], { startedAt: NOW, endedAt: NOW })],
        NOW
      )
    ).toEqual([]);
  });

  it(`caps the list at ${CODEX_SESSIONS_LIMIT} sessions`, () => {
    const sources = Array.from({ length: CODEX_SESSIONS_LIMIT + 1 }, (_, index) =>
      source(`session-${index}.jsonl`, [
        event(NOW - 1_000_000 + index * 1_000, "gpt-5", usage(1))
      ])
    );
    const sessions = buildCodexSessionSummaries(sources, NOW);

    expect(sessions).toHaveLength(CODEX_SESSIONS_LIMIT);
    // 最近的一条留下，最早的一条被截掉。
    expect(sessions[0]!.path).toBe(`session-${CODEX_SESSIONS_LIMIT}.jsonl`);
    expect(sessions.at(-1)!.path).toBe("session-1.jsonl");
  });

  it("uses a 90-day window by default", () => {
    const windowStart = codexSessionWindowStart(NOW, CODEX_SESSION_WINDOW_DAYS);
    expect(CODEX_SESSION_WINDOW_DAYS).toBe(90);
    // 本地日窗口：起点是 89 天前的 00:00，含当天共 90 个自然日。
    expect(new Date(windowStart).getHours()).toBe(0);
    expect((NOW - windowStart) / 86_400_000).toBeGreaterThan(88);
    expect((NOW - windowStart) / 86_400_000).toBeLessThan(90);
  });
});

describe("filterCodexSessions（Issue #553）", () => {
  function summary(
    overrides: Partial<CodexSessionSummary> & { path: string }
  ): CodexSessionSummary {
    return {
      sessionId: "session-1",
      projectLabel: "codex-demo",
      cwd: "/repo/codex-demo",
      startedAt: NOW - 1_000,
      endedAt: NOW - 1_000,
      models: ["gpt-5-codex"],
      calls: 1,
      totals: { input: 1, output: 0, cacheCreation: 0, cacheRead: 0, total: 1 },
      days: [],
      events: [],
      modelSwitches: [],
      ...overrides
    };
  }

  const alpha = summary({
    path: "/home/tester/.codex/sessions/2026/12/12/rollout-alpha.jsonl",
    sessionId: "SESS-ALPHA-01",
    projectLabel: "codex-demo",
    cwd: "/secret/workspace/codex-demo",
    models: ["gpt-5-codex", "gpt-5"]
  });
  const beta = summary({
    path: "/home/tester/.codex/sessions/2026/12/13/rollout-beta.jsonl",
    sessionId: null,
    projectLabel: "atlas-web",
    cwd: "/secret/workspace/atlas-web",
    models: ["gpt-5"]
  });
  const sessions = [alpha, beta];
  const notes: Record<string, SessionNote> = {
    [alpha.path]: { note: "排查导出字段", tags: ["回归", "重要"], updatedAt: 1 },
    [beta.path]: { note: "升级依赖", tags: ["维护"], updatedAt: 1 }
  };

  it("matches project label, models, session id, note text and tags case-insensitively after trim", () => {
    const paths = (query: string) =>
      filterCodexSessions(sessions, notes, { query }).map((item) => item.path);

    expect(paths("  CODEX-DEMO  ")).toEqual([alpha.path]);
    expect(paths("GPT-5-CODEX")).toEqual([alpha.path]);
    expect(paths("alpha-01")).toEqual([alpha.path]);
    expect(paths("导出")).toEqual([alpha.path]);
    expect(paths("维护")).toEqual([beta.path]);
    expect(paths("   ")).toEqual([alpha.path, beta.path]);
  });

  it("never matches rollout path or full cwd", () => {
    for (const query of ["/home/tester", "rollout-beta", ".jsonl", "secret", "/secret/workspace"]) {
      expect(filterCodexSessions(sessions, notes, { query })).toEqual([]);
    }
  });

  it("intersects query, project, model and tag filters", () => {
    expect(
      filterCodexSessions(sessions, notes, {
        query: "导出",
        project: "codex-demo",
        model: "gpt-5",
        tag: "回归"
      }).map((item) => item.path)
    ).toEqual([alpha.path]);

    // 任一维不满足即落空。
    expect(
      filterCodexSessions(sessions, notes, {
        query: "导出",
        project: "atlas-web",
        model: "gpt-5",
        tag: "回归"
      })
    ).toEqual([]);
    expect(filterCodexSessions(sessions, notes, { project: "codex-demo", model: "gpt-5", tag: "维护" })).toEqual([]);
    expect(filterCodexSessions(sessions, notes, { project: "unknown" })).toEqual([]);
    expect(filterCodexSessions(sessions, notes, { model: "unknown" })).toEqual([]);
    expect(filterCodexSessions(sessions, notes, { tag: "unknown" })).toEqual([]);
  });

  it("matches multi-model sessions by any model and handles null session ids", () => {
    expect(
      filterCodexSessions(sessions, notes, { model: "gpt-5" }).map((item) => item.path)
    ).toEqual([alpha.path, beta.path]);
    expect(
      filterCodexSessions(sessions, notes, { model: "gpt-5-codex" }).map((item) => item.path)
    ).toEqual([alpha.path]);
    // null 会话 ID 不参与匹配，搜 "null" 不会命中。
    expect(filterCodexSessions(sessions, notes, { query: "null" })).toEqual([]);
    expect(
      filterCodexSessions(sessions, notes, { query: "atlas" }).map((item) => item.path)
    ).toEqual([beta.path]);
  });

  it("returns the original array when no filter is active and tolerates missing notes", () => {
    expect(filterCodexSessions(sessions, notes)).toBe(sessions);
    expect(filterCodexSessions(sessions, notes, { query: "  " })).toBe(sessions);
    expect(filterCodexSessions(sessions, {}, { tag: "回归" })).toEqual([]);
    expect(filterCodexSessions(sessions, {}, { query: "导出" })).toEqual([]);
  });

  it("derives unique, sorted project and model options", () => {
    const duplicate = summary({
      path: "/home/tester/.codex/sessions/rollout-dup.jsonl",
      projectLabel: "codex-demo",
      models: ["gpt-5", "gpt-5-mini"]
    });
    expect(codexSessionProjects([...sessions, duplicate])).toEqual([
      "atlas-web",
      "codex-demo"
    ]);
    expect(codexSessionModels([...sessions, duplicate])).toEqual([
      "gpt-5",
      "gpt-5-codex",
      "gpt-5-mini"
    ]);
    expect(codexSessionProjects([])).toEqual([]);
    expect(codexSessionModels([])).toEqual([]);
  });
});
