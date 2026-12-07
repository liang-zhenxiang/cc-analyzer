import { afterEach, describe, expect, it, vi } from "vitest";
import { parseJsonlText, parseJsonlTextAsync } from "./parseJsonl";
import { yieldToMain } from "../../lib/yieldToMain";
import { aggregateSession } from "../usage/usageAggregations";

// 把让出原语换成可观察的 spy：预算判定的测试只关心「有没有让出、让出几次」，
// 不关心 MessageChannel 在 jsdom 里怎么投递。
vi.mock("../../lib/yieldToMain", async () => {
  const actual =
    await vi.importActual<typeof import("../../lib/yieldToMain")>("../../lib/yieldToMain");
  return { ...actual, yieldToMain: vi.fn(async () => undefined) };
});

import fixture from "../../../tests/fixtures/session-basic.jsonl?raw";
import enhancedFixture from "../../../tests/fixtures/session-parser-enhanced.jsonl?raw";
import tokenFixture from "../../../tests/fixtures/session-token-usage.jsonl?raw";
import compactFixture from "../../../tests/fixtures/compact-session.jsonl?raw";
import changedFilesFixture from "../../../tests/fixtures/changed-files-session.jsonl?raw";

describe("parseJsonlText", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(yieldToMain).mockClear();
  });
  it("produces the same session as the chunked async parser", async () => {
    const sync = parseJsonlText(enhancedFixture, "/tmp/session.jsonl");
    const progress: number[] = [];
    const chunked = await parseJsonlTextAsync(
      enhancedFixture,
      "/tmp/session.jsonl",
      {},
      (fraction) => progress.push(fraction)
    );

    expect(chunked).toEqual(sync);
    expect(progress.at(-1)).toBe(1);
  });

  it("yields between chunks for large sessions", async () => {
    const line = JSON.stringify({
      type: "user",
      sessionId: "big",
      timestamp: "1970-01-01T00:00:01.000Z",
      uuid: "big-user",
      message: { role: "user", content: "hello" }
    });
    const text = Array.from({ length: 4500 }, () => line).join("\n");
    const progress: number[] = [];

    const parsed = await parseJsonlTextAsync(text, "/tmp/big.jsonl", {}, (fraction) =>
      progress.push(fraction)
    );

    expect(parsed.records).toHaveLength(4500);
    // Two chunk boundaries (2000/4000) plus the final 1.
    expect(progress.filter((fraction) => fraction < 1)).toHaveLength(2);
  });

  it("小会话在 8ms 预算内一次都不让出", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    vi.mocked(yieldToMain).mockClear();
    const line = JSON.stringify({
      type: "user",
      sessionId: "small",
      timestamp: "1970-01-01T00:00:01.000Z",
      uuid: "small-user",
      message: { role: "user", content: "hi" }
    });
    const text = Array.from({ length: 100 }, () => line).join("\n");

    await parseJsonlTextAsync(text, "/tmp/small.jsonl");

    expect(now).toHaveBeenCalled();
    expect(yieldToMain).not.toHaveBeenCalled();
  });

  it("大会话按时间预算让出，而不是每块无条件让出", async () => {
    let tick = 0;
    // 每次读时钟推进 20ms：第一次 64 行采样就已经用满 8ms 预算。
    vi.spyOn(performance, "now").mockImplementation(() => (tick += 20));
    vi.mocked(yieldToMain).mockClear();
    const line = JSON.stringify({
      type: "user",
      sessionId: "big",
      timestamp: "1970-01-01T00:00:01.000Z",
      uuid: "big-user",
      message: { role: "user", content: "hello" }
    });
    const text = Array.from({ length: 300 }, () => line).join("\n");

    const parsed = await parseJsonlTextAsync(text, "/tmp/big-budget.jsonl");

    expect(parsed.records).toHaveLength(300);
    expect(yieldToMain).toHaveBeenCalled();
  });

  it("pairs tool_use with tool_result from message content", () => {
    const session = parseJsonlText(fixture, "/tmp/session.jsonl");
    expect(session.sessionId).toBe("3d2a5442-9c65-4b28-9c30-bb3d1a1b1a11");
    expect(session.cwd).toBe("/repo/demo");

    const assistant = session.records.find((record) => record.fullId === "assistant-1");
    expect(assistant).toMatchObject({
      kind: "assistant",
      model: "claude-sonnet-4",
      text: "我先读取示例文件。",
      usage: { inputTokens: 12, outputTokens: 34 }
    });

    const tool = session.records.find((record) => record.fullId === "tool-1");
    expect(tool).toMatchObject({
      kind: "tool",
      timestamp: Date.parse("2026-01-02T03:04:08.000Z"),
      durationMs: 1500,
      toolName: "Read",
      toolCategory: "direct",
      isError: false,
      toolResult: "export const app = 1;"
    });
    expect(tool?.toolInput).toEqual({ filePath: "/repo/demo/app.ts" });
  });

  it("groups real turns and records the wall-clock span", () => {
    const session = parseJsonlText(fixture, "/tmp/session.jsonl");
    expect(session.turns).toHaveLength(2);
    expect(session.turns[0].records.map((record) => record.kind)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant"
    ]);
    expect(session.turns[0].startedAt).toBe(Date.parse("2026-01-02T03:04:05.000Z"));
    expect(session.turns[0].endedAt).toBe(Date.parse("2026-01-02T03:04:11.000Z"));
    expect(session.startedAt).toBe(session.turns[0].startedAt);
    expect(session.endedAt).toBe(Date.parse("2026-01-02T03:05:01.000Z"));
  });

  it.each([
    ["Agent", "delegated"],
    ["Task", "delegated"],
    ["Workflow", "workflow"],
    ["AskUserQuestion", "wait"],
    ["Read", "direct"]
  ] as const)("classifies %s as %s", (toolName, expected) => {
    const session = parseJsonlText(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-02T03:04:08.000Z",
        message: { id: "msg", model: "claude", content: [{ type: "tool_use", id: "tool-1", name: toolName, input: {} }] }
      }),
      "/tmp/tool.jsonl"
    );
    const tool = session.records.find((record) => record.kind === "tool");
    expect(tool?.toolCategory).toBe(expected);
  });

  it("leaves records without a tool name unclassified", () => {
    const session = parseJsonlText(
      JSON.stringify({ type: "user", timestamp: "2026-01-02T03:04:05.000Z", message: { content: "hello" } }),
      "/tmp/user.jsonl"
    );
    expect(session.records[0].toolName).toBeUndefined();
    expect(session.records[0].toolCategory).toBeUndefined();
  });

  it("retains top-level child-session links", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:08.000Z",
          uuid: "assistant-tool",
          message: { id: "msg", model: "claude", content: [{ type: "tool_use", id: "tool-1", name: "Agent", input: {} }] }
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-02T03:04:10.000Z",
          uuid: "tool-result",
          childSessionId: "child-1",
          childSessionPath: "/tmp/child-1.jsonl",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] }
        })
      ].join("\n"),
      "/tmp/parent.jsonl"
    );
    const tool = session.records.find((record) => record.kind === "tool");
    expect(tool?.childSessionId).toBe("child-1");
    expect(tool?.childSessionPath).toBe("/tmp/child-1.jsonl");
  });

  it("preserves an unmatched tool use with a warning", () => {
    const session = parseJsonlText(fixture, "/tmp/session.jsonl");
    const unmatched = session.records.find((record) => record.fullId === "tool-unmatched");
    expect(unmatched?.unmatched).toBe(true);
    expect(session.unmatchedToolUses).toHaveLength(1);
    expect(session.unmatchedToolUses[0].fullId).toBe("tool-unmatched");
    expect(session.warnings.join(" ")).toContain("tool-unmatched");
  });

  it("does not discard malformed lines", () => {
    const session = parseJsonlText(`${fixture}\n{invalid}\n`, "/tmp/broken.jsonl");
    expect(session.records).toHaveLength(7);
    expect(session.warnings).toHaveLength(2);
    expect(session.warnings.join(" ")).toContain("第 9 行解析失败");
    expect(session.warnings.join(" ")).toContain("tool-unmatched");
  });
});

describe("PAR-002 parser metadata", () => {
  it("keeps the first valid metadata when later events conflict", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "progress",
          sessionId: "first-session",
          session_id: "first-session-id",
          cwd: "/repo/first",
          gitBranch: "first-branch",
          version: "1.0.0",
          timestamp: "2026-01-02T03:04:05.000Z"
        }),
        JSON.stringify({
          type: "user",
          sessionId: "later-session",
          session_id: "later-session-id",
          cwd: "/repo/later",
          gitBranch: "later-branch",
          version: "2.0.0",
          timestamp: "2026-01-02T03:04:06.000Z",
          message: { content: "hello" }
        })
      ].join("\n"),
      "/tmp/metadata-conflict.jsonl"
    );

    expect(session.sessionId).toBe("first-session");
    expect(session.cwd).toBe("/repo/first");
    expect(session.gitBranch).toBe("first-branch");
    expect(session.version).toBe("1.0.0");
  });

  it("uses the first valid session_id and falls back to path only at return", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "progress",
          sessionId: "",
          timestamp: "2026-01-02T03:04:05.000Z"
        }),
        JSON.stringify({
          type: "user",
          session_id: "id-from-session-id-field",
          timestamp: "2026-01-02T03:04:06.000Z",
          message: { content: "hello" }
        })
      ].join("\n"),
      "/tmp/session-id-fallback.jsonl"
    );

    expect(session.sessionId).toBe("id-from-session-id-field");
    expect(session.path).toBe("/tmp/session-id-fallback.jsonl");
  });

  it("records system turn durations and skipped event counts", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({ type: "system", subtype: "turn_duration", timestamp: "2026-01-02T03:04:06.000Z", durationMs: 2500 }),
        JSON.stringify({ type: "progress", timestamp: "2026-01-02T03:04:06.100Z" }),
        JSON.stringify({ type: "system", timestamp: "2026-01-02T03:04:06.200Z" }),
        JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-01-02T03:04:06.300Z", message: { content: "meta" } }),
        JSON.stringify({ type: "user", timestamp: "2026-01-02T03:04:07.000Z", message: { content: "hello" } })
      ].join("\n"),
      "/tmp/metadata.jsonl"
    );

    expect(session.systemTurnDurations).toEqual([
      { timestamp: Date.parse("2026-01-02T03:04:06.000Z"), durationMs: 2500 }
    ]);
    expect(session.skippedCounts).toEqual({
      progress: 1,
      system: 1,
      "user-meta": 1
    });
    expect(session.records.map((record) => record.text)).toEqual(["hello"]);
  });

  it("warns for a user event without a valid timestamp", () => {
    const session = parseJsonlText(
      JSON.stringify({ type: "user", message: { content: "no timestamp" } }),
      "/tmp/no-timestamp.jsonl"
    );

    expect(session.records).toEqual([]);
    expect(session.warnings).toHaveLength(1);
    expect(session.warnings[0]).toContain("缺少有效时间戳");
  });
});

describe("PAR-002 assistant aggregation", () => {
  it("aggregates assistant chunks by message id without summing usage", () => {
    const messageId = "msg-aggregate";
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:08.000Z",
          uuid: "assistant-chunk-1",
          message: {
            id: messageId,
            model: "claude",
            content: [{ type: "text", text: "第一段" }],
            usage: { input_tokens: 10, output_tokens: 5 }
          }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:09.000Z",
          uuid: "assistant-chunk-2",
          message: {
            id: messageId,
            model: "claude",
            content: [{ type: "text", text: "第二段" }],
            usage: { input_tokens: 99, output_tokens: 99 }
          }
        })
      ].join("\n"),
      "/tmp/aggregate.jsonl"
    );

    expect(session.records).toHaveLength(1);
    const assistant = session.records[0];
    expect(assistant).toMatchObject({
      kind: "assistant",
      assistantMessageId: messageId,
      text: "第一段\n第二段",
      timestamp: Date.parse("2026-01-02T03:04:09.000Z"),
      usage: { inputTokens: 10, outputTokens: 5 }
    });
    expect(assistant.sourceLineNumbers).toEqual([1, 2]);
    expect(assistant.contentBlocks?.map((block) => block.text)).toEqual(["第一段", "第二段"]);
  });

  it("moves main-session sidechain assistants out of records", () => {
    const sidechain = JSON.stringify({
      type: "assistant",
      timestamp: "2026-01-02T03:04:08.000Z",
      uuid: "sidechain-1",
      isSidechain: true,
      message: { id: "sidechain-msg", model: "claude", content: [{ type: "text", text: "sidechain" }] }
    });
    const session = parseJsonlText(sidechain, "/tmp/sidechain.jsonl");
    expect(session.records).toEqual([]);
    expect(session.sidechainMessages).toHaveLength(1);
    expect(session.sidechainMessages[0]).toMatchObject({
      fullId: "sidechain-1",
      isSidechain: true,
      text: "sidechain"
    });

    const subagentSession = parseJsonlText(sidechain, "/tmp/subagent.jsonl", { isSubagent: true });
    expect(subagentSession.isSubagent).toBe(true);
    expect(subagentSession.records).toHaveLength(1);
    expect(subagentSession.sidechainMessages).toEqual([]);
  });

  it("keeps main-session sidechain tool uses out of records", () => {
    const session = parseJsonlText(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-02T03:04:08.000Z",
        uuid: "sidechain-1",
        isSidechain: true,
        message: {
          id: "sidechain-msg",
          model: "claude",
          content: [{ type: "tool_use", id: "sidechain-tool-1", name: "Read", input: { filePath: "/repo/app.ts" } }]
        }
      }),
      "/tmp/sidechain-tool.jsonl"
    );

    expect(session.records).toEqual([]);
    expect(session.sidechainMessages).toHaveLength(2);
    expect(session.sidechainMessages.find((record) => record.kind === "tool")).toMatchObject({
      fullId: "sidechain-tool-1",
      isSidechain: true,
      toolName: "Read",
      toolInput: { filePath: "/repo/app.ts" }
    });
  });

  it("pairs a main-session sidechain tool result with its sidechain tool use", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:08.000Z",
          uuid: "sidechain-1",
          isSidechain: true,
          message: {
            id: "sidechain-msg",
            model: "claude",
            content: [{ type: "tool_use", id: "sidechain-tool-1", name: "Read", input: {} }]
          }
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-02T03:04:10.000Z",
          isSidechain: true,
          message: {
            content: [{ type: "tool_result", tool_use_id: "sidechain-tool-1", content: "export const app = 1;", is_error: true }]
          }
        })
      ].join("\n"),
      "/tmp/sidechain-tool-result.jsonl"
    );

    expect(session.records).toEqual([]);
    expect(session.sidechainMessages.find((record) => record.kind === "tool")).toMatchObject({
      fullId: "sidechain-tool-1",
      durationMs: 2000,
      isError: true,
      toolResult: "export const app = 1;"
    });
    expect(session.warnings).toEqual([]);
    expect(session.unmatchedToolUses).toEqual([]);
  });

  it("uses source lines to break timestamp ties caused by assistant aggregation", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-02T03:04:10.000Z",
          uuid: "user-later-line",
          message: { content: "user" }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:01.000Z",
          uuid: "assistant-earlier-line",
          message: { id: "aggregate-msg", model: "claude", content: [{ type: "text", text: "first" }] }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:10.000Z",
          uuid: "assistant-later-line",
          message: { id: "aggregate-msg", model: "claude", content: [{ type: "text", text: "second" }] }
        })
      ].join("\n"),
      "/tmp/timestamp-tie.jsonl"
    );

    expect(session.records.map((record) => [record.lineNumber, record.text])).toEqual([
      [1, "user"],
      [2, "first\nsecond"]
    ]);
  });

  it("uses source lines to break sidechain timestamp ties", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:10.000Z",
          uuid: "sidechain-later-line",
          isSidechain: true,
          message: { id: "sidechain-later", model: "claude", content: [{ type: "text", text: "later line" }] }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:01.000Z",
          uuid: "sidechain-earlier-line",
          isSidechain: true,
          message: { id: "sidechain-aggregate", model: "claude", content: [{ type: "text", text: "first" }] }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:10.000Z",
          uuid: "sidechain-aggregate-later-line",
          isSidechain: true,
          message: { id: "sidechain-aggregate", model: "claude", content: [{ type: "text", text: "second" }] }
        })
      ].join("\n"),
      "/tmp/sidechain-timestamp-tie.jsonl"
    );

    expect(session.sidechainMessages.map((record) => [record.lineNumber, record.text])).toEqual([
      [1, "later line"],
      [2, "first\nsecond"]
    ]);
  });
});

describe("PAR-002 user metadata and tool results", () => {
  it("extracts command names and interruption metadata", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-02T03:04:05.000Z",
          message: { content: "<command-name>compact</command-name>" }
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-02T03:04:06.000Z",
          message: { content: "[Request interrupted by user for tool use]" }
        })
      ].join("\n"),
      "/tmp/commands.jsonl"
    );

    expect(session.records[0]).toMatchObject({ commandName: "compact", isInterrupt: false });
    expect(session.records[1]).toMatchObject({ commandName: null, isInterrupt: true });
  });

  it("attaches structured results and truncates oversized text", () => {
    const oversized = "x".repeat(5 * 1024 + 10);
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-02T03:04:07.000Z",
          message: { id: "msg", model: "claude", content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } }] }
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-01-02T03:04:08.000Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: oversized }] },
          toolUseResult: { stdout: oversized, stderr: "", interrupted: false }
        })
      ].join("\n"),
      "/tmp/structured.jsonl"
    );

    const tool = session.records.find((record) => record.kind === "tool");
    expect(tool?.structuredResult).toEqual({
      toolName: "Bash",
      stdout: oversized,
      stderr: "",
      interrupted: false,
      timedOutAfterMs: null
    });
    expect(tool?.resultTruncated).toBe(true);
    expect(tool?.toolResult).toHaveLength(5 * 1024);
    const hintLength = `[Truncated: showing first ${5 * 1024} of ${oversized.length} characters]`.length;
    const retainedLength = 5 * 1024 - hintLength;
    expect(tool?.toolResult?.startsWith(oversized.slice(0, retainedLength))).toBe(true);
    expect(tool?.toolResult).toBe(
      `${oversized.slice(0, retainedLength)}[Truncated: showing first ${retainedLength} of ${oversized.length} characters]`
    );
    expect(tool?.durationMs).toBe(1000);
  });
});

describe("PAR-002 enhanced fixture", () => {
  it("preserves parser metadata, warnings, ordering, and structured results", () => {
    const session = parseJsonlText(enhancedFixture, "/tmp/session-parser-enhanced.jsonl");

    expect(session.sessionId).toBe("parser-session");
    expect(session.cwd).toBe("/repo/parser");
    expect(session.systemTurnDurations).toEqual([
      { timestamp: Date.parse("2026-01-02T06:00:01.000Z"), durationMs: 1500 }
    ]);
    expect(session.skippedCounts).toEqual({
      system: 1,
      progress: 1,
      "user-meta": 1,
      "user-task-notification": 1
    });

    const assistant = session.records.find(
      (record) => record.assistantMessageId === "assistant-message"
    );
    expect(assistant).toMatchObject({
      text: "开始",
      usage: { inputTokens: 10, outputTokens: 4 },
      sourceLineNumbers: [7, 9]
    });
    expect(session.sidechainMessages.map((record) => record.text)).toEqual(["sidechain"]);

    const bash = session.records.find((record) => record.fullId === "tool-bash");
    expect(bash).toMatchObject({
      durationMs: 1000,
      toolResult: "file one\nfile two",
      structuredResult: {
        toolName: "Bash",
        stdout: "file one\nfile two",
        stderr: "",
        interrupted: false,
        timedOutAfterMs: null
      }
    });
    const read = session.records.find((record) => record.fullId === "tool-read");
    expect(read?.structuredResult).toEqual({ toolName: "Read", filePath: "/repo/app.ts" });

    const tied = session.records.filter(
      (record) => record.assistantMessageId?.startsWith("tie-message")
    );
    expect(tied.map((record) => record.text)).toEqual(["tie a", "tie b"]);

    expect(session.unmatchedToolUses.map((record) => record.fullId)).toEqual(["tool-unmatched"]);
    expect(session.warnings.join("\n")).toContain("缺少有效时间戳");
    expect(session.warnings.join("\n")).toContain("解析失败");
  });
});

describe("PAR-002 token usage fixture", () => {
  it("extracts the four counters and the cache-creation TTL split", () => {
    const session = parseJsonlText(tokenFixture, "/tmp/session-token-usage.jsonl");

    const first = session.records.find((record) => record.assistantMessageId === "tok-msg-1");
    expect(first?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 1000,
      cacheReadTokens: 20000,
      cacheCreationFiveMinuteTokens: 600,
      cacheCreationOneHourTokens: 400
    });
  });

  it("leaves the TTL fields absent when upstream omits them", () => {
    const session = parseJsonlText(tokenFixture, "/tmp/session-token-usage.jsonl");

    const second = session.records.find((record) => record.assistantMessageId === "tok-msg-2");
    // Absent means "no breakdown reported", which the totals layer reads as a
    // zero — asserting the fields are missing keeps the parser from inventing one.
    expect(second?.usage).toEqual({
      inputTokens: 200,
      outputTokens: 60,
      cacheCreationTokens: 500,
      cacheReadTokens: 30000
    });

    const third = session.records.find((record) => record.assistantMessageId === "tok-msg-3");
    expect(third?.usage).toEqual({ inputTokens: 30, outputTokens: 10 });
  });
});

describe("parser defaults and malformed input", () => {
  it("returns an empty session for empty or whitespace-only files", () => {
    for (const text of ["", "\n\n"]) {
      const session = parseJsonlText(text, "/tmp/empty.jsonl");

      expect(session.sessionId).toBe("/tmp/empty.jsonl");
      expect(session.startedAt).toBe(0);
      expect(session.endedAt).toBe(0);
      expect(session.records).toEqual([]);
      expect(session.warnings).toEqual([]);
    }
  });

  it("counts unknown event types without creating records", () => {
    const session = parseJsonlText('{"type":"nothing-we-know"}', "/tmp/unknown.jsonl");

    expect(session.records).toEqual([]);
    expect(session.warnings).toEqual([]);
    // Skipped events are counted by their own type; lines without one are "unknown".
    expect(session.skippedCounts).toEqual({ "nothing-we-know": 1 });
    expect(parseJsonlText("{}", "/tmp/empty-object.jsonl").skippedCounts).toEqual({
      unknown: 1
    });
  });

  it("warns instead of guessing when an event has no usable timestamp", () => {
    const session = parseJsonlText('{"type":"user"}', "/tmp/no-fields.jsonl");

    expect(session.records).toEqual([]);
    expect(session.warnings).toHaveLength(1);
    expect(session.warnings[0]).toContain("缺少有效时间戳");
  });

  it("keeps a tool_use event that has no id", () => {
    const session = parseJsonlText(
      JSON.stringify({
        type: "assistant",
        timestamp: "1970-01-01T00:00:00.000Z",
        message: { id: "m", content: [{ type: "tool_use" }] }
      }),
      "/tmp/tool-without-id.jsonl"
    );

    expect(session.records).toHaveLength(1);
    expect(session.records[0].kind).toBe("assistant");
    expect(session.records[0].id).toBe("line-0");
    expect(session.warnings).toEqual([]);
  });
});

describe("compact boundaries and parse coverage", () => {
  it("parses both compactions from the fixture with full metadata", () => {
    const session = parseJsonlText(compactFixture, "/tmp/compact-session.jsonl");

    expect(session.compactEvents).toHaveLength(2);
    const [auto, manual] = session.compactEvents ?? [];
    expect(auto).toMatchObject({
      id: "cs-boundary-001",
      timestamp: Date.parse("2026-03-01T09:33:57.455Z"),
      trigger: "auto",
      preTokens: 167400,
      postTokens: 11200,
      droppedTokens: 156200,
      durationMs: 37455,
      survivedUuids: [
        "cs-user-047",
        "cs-asst-047",
        "cs-user-048",
        "cs-asst-048",
        "cs-user-049",
        "cs-asst-049"
      ],
      summaryUuid: "cs-summary-001",
      // parentUuid is null on the boundary itself; the chain attachment is
      // logicalParentUuid and must survive parsing.
      logicalParentUuid: "cs-asst-049"
    });
    expect(
      auto.summaryText?.startsWith(
        "This session is being continued from a previous conversation that ran out of context."
      )
    ).toBe(true);
    expect(auto.summaryText).toContain("Primary Request and Intent");
    expect(manual).toMatchObject({
      id: "cs-boundary-002",
      trigger: "manual",
      preTokens: 156200,
      postTokens: 9600,
      // Already cumulative in the log: 156200 + (156200 - 9600) = 302800.
      droppedTokens: 302800,
      survivedUuids: ["cs-user-088", "cs-asst-088", "cs-user-089", "cs-asst-089"],
      summaryUuid: "cs-summary-002",
      logicalParentUuid: "cs-asst-089"
    });
    // J3：原始边界记录随事件保留（带行的「原始事件」展开区用）。
    expect(auto.raw).toEqual(
      expect.objectContaining({ uuid: "cs-boundary-001", subtype: "compact_boundary" })
    );
  });

  it("keeps a boundary without compactMetadata, with numbers null", () => {
    const session = parseJsonlText(
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        uuid: "old-boundary",
        parentUuid: null,
        logicalParentUuid: "last-message",
        content: "Conversation compacted",
        level: "info",
        timestamp: "2026-01-02T03:04:05.000Z"
      }),
      "/tmp/old-compact.jsonl"
    );

    expect(session.compactEvents).toEqual([
      {
        id: "old-boundary",
        timestamp: Date.parse("2026-01-02T03:04:05.000Z"),
        trigger: null,
        preTokens: null,
        postTokens: null,
        droppedTokens: null,
        durationMs: null,
        survivedUuids: [],
        summaryText: null,
        summaryUuid: null,
        logicalParentUuid: "last-message",
        // J3 keeps the raw line with the event (the band row shows it under
        // 原始事件); assert its identity fields without duplicating the object.
        raw: expect.objectContaining({ uuid: "old-boundary", subtype: "compact_boundary" })
      }
    ]);
    expect(session.warnings).toEqual([]);
  });

  it("falls back to allUuids when preservedMessages.uuids is absent", () => {
    const session = parseJsonlText(
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        uuid: "fallback-boundary",
        parentUuid: null,
        logicalParentUuid: null,
        timestamp: "2026-01-02T03:04:05.000Z",
        compactMetadata: {
          trigger: "auto",
          preservedMessages: { allUuids: ["keep-1", "keep-2"] }
        }
      }),
      "/tmp/fallback-compact.jsonl"
    );

    expect(session.compactEvents?.[0]?.survivedUuids).toEqual(["keep-1", "keep-2"]);
  });

  it("attaches and truncates the compact summary text", () => {
    const longSummary = `${"s".repeat(3000)}`;
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          uuid: "boundary-x",
          parentUuid: null,
          logicalParentUuid: null,
          timestamp: "2026-01-02T03:04:05.000Z"
        }),
        JSON.stringify({
          type: "user",
          uuid: "summary-x",
          parentUuid: "boundary-x",
          isCompactSummary: true,
          timestamp: "2026-01-02T03:04:04.000Z",
          message: { role: "user", content: longSummary }
        })
      ].join("\n"),
      "/tmp/summary-compact.jsonl"
    );

    expect(session.compactEvents?.[0]).toMatchObject({
      summaryUuid: "summary-x",
      summaryText: "s".repeat(2000)
    });
  });

  it("marks compact summaries and keeps them out of message statistics", () => {
    const session = parseJsonlText(compactFixture, "/tmp/compact-session.jsonl");

    const summaries = session.records.filter((record) => record.compactSummary === true);
    expect(summaries.map((record) => record.fullId)).toEqual(["cs-summary-001", "cs-summary-002"]);
    // The row model keeps kind "user" — J3 decides how the row renders.
    expect(summaries.every((record) => record.kind === "user")).toBe(true);

    // 120 turns of user + assistant; the two summaries must not count.
    const aggregate = aggregateSession(session.records);
    expect(aggregate.messages).toBe(240);
  });

  it("counts total lines, unparsable lines, and unknown types", () => {
    const session = parseJsonlText(compactFixture, "/tmp/compact-session.jsonl");

    expect(session.parseCoverage).toEqual({
      totalLines: 251,
      unparsableLines: 1,
      unknownTypeCounts: { "future-widget": 2, "quantum-latch": 1 }
    });
    // Explicitly skipped types stay out of the unknown buckets, and the
    // compact boundary no longer counts as skipped system noise.
    expect(session.skippedCounts).toEqual({
      progress: 2,
      attachment: 1,
      "future-widget": 2,
      "quantum-latch": 1
    });
  });

  it("keys a line without a type under (missing)", () => {
    const session = parseJsonlText(JSON.stringify({ nope: 1 }), "/tmp/no-type.jsonl");

    expect(session.parseCoverage).toEqual({
      totalLines: 1,
      unparsableLines: 0,
      unknownTypeCounts: { "(missing)": 1 }
    });
  });
});

describe("skipped-type registration（N2 · F1）", () => {
  it("consumes cost-state (last valid wins) and keeps ai-title / mode / atis-latch skipped", () => {
    const text = [
      '{"type":"cost-state","sessionId":"x","totalCostUSD":0.1}',
      '{"type":"cost-state","sessionId":"x","totalCostUSD":0.2}',
      '{"type":"ai-title","aiTitle":"项目用途说明"}',
      '{"type":"mode","mode":"normal"}',
      '{"type":"atis-latch","atis":""}',
      '{"type":"zzz-fake"}'
    ].join("\n");
    const session = parseJsonlText(text, "/tmp/skipped.jsonl");

    // cost-state 已被消费：取文件顺序里最后一条有效快照，不求和。
    expect(session.costState).toEqual({
      totalCostUSD: 0.2,
      timestamp: null,
      startTime: null,
      hasUnknownModelCost: false,
      snapshots: 2,
      unreadable: 0
    });
    // 其余已登记的类型仍计数进 skippedCounts（按各自 type 分桶）……
    expect(session.skippedCounts).toEqual({
      "ai-title": 1,
      mode: 1,
      "atis-latch": 1,
      "zzz-fake": 1
    });
    // ……而**不**进未知桶；未登记的假类型仍进未知桶（既有行为不变）。
    expect(session.parseCoverage).toEqual({
      totalLines: 6,
      unparsableLines: 0,
      unknownTypeCounts: { "zzz-fake": 1 }
    });
    expect(session.records).toEqual([]);
    expect(session.warnings).toEqual([]);
  });

  it("changed-files fixture: snapshot/delta/attachment are skipped, cost-state is consumed", () => {
    const session = parseJsonlText(changedFilesFixture, "/tmp/changed-files-session.jsonl");

    expect(session.skippedCounts).toEqual({
      "file-history-snapshot": 1,
      "file-history-delta": 1,
      attachment: 1
    });
    expect(session.costState).toEqual({
      totalCostUSD: 0.0215,
      // 记录自身写入的时刻（`timestamp` 字段），不是 `startTime`。
      timestamp: Date.parse("2026-09-20T13:55:00.000Z"),
      startTime: 1790793600000,
      hasUnknownModelCost: false,
      snapshots: 1,
      unreadable: 0
    });
    // 夹具没有未识别行：覆盖率是干净的零（改动视图的数字才有唯一解释）。
    expect(session.parseCoverage).toEqual({
      totalLines: 24,
      unparsableLines: 0,
      unknownTypeCounts: {}
    });
  });

  it("takes the last valid cost-state even when the last snapshot is unusable", () => {
    const session = parseJsonlText(
      [
        '{"type":"cost-state","totalCostUSD":0.1,"startTime":1}',
        '{"type":"cost-state","totalCostUSD":0.35,"startTime":2,"hasUnknownModelCost":true}',
        '{"type":"cost-state","totalCostUSD":-1}'
      ].join("\n"),
      "/tmp/cost-state.jsonl"
    );

    // 最后一条不可用 → 退回更早的有效值，不是 0，也不是求和。
    expect(session.costState).toEqual({
      totalCostUSD: 0.35,
      timestamp: null,
      startTime: 2,
      hasUnknownModelCost: true,
      snapshots: 2,
      unreadable: 1
    });
    expect(session.skippedCounts).toEqual({});
    expect(session.parseCoverage?.unknownTypeCounts).toEqual({});
  });

  it("keeps the unreadable count even when no snapshot is valid", () => {
    const session = parseJsonlText(
      [
        '{"type":"cost-state","totalCostUSD":"nope"}',
        '{"type":"cost-state","totalCostUSD":null}'
      ].join("\n"),
      "/tmp/cost-state-bad.jsonl"
    );

    expect(session.costState).toBeUndefined();
    expect(session.costStateUnreadable).toBe(2);
    expect(session.skippedCounts).toEqual({});
    expect(session.parseCoverage?.unknownTypeCounts).toEqual({});
  });

  it("changed-files fixture smoke: main records, sidechain messages, and no warnings", () => {
    const session = parseJsonlText(changedFilesFixture, "/tmp/changed-files-session.jsonl");

    expect(session.cwd).toBe("/repo/changed-demo");
    // 主链：1 条用户提问 + 8 条带 tool_use 的模型消息（+ 各自的工具记录）+ 1 条收尾文本。
    expect(session.records.filter((record) => record.kind === "user")).toHaveLength(1);
    expect(session.records.filter((record) => record.kind === "assistant")).toHaveLength(9);
    expect(session.records.filter((record) => record.kind === "tool")).toHaveLength(8);
    // 子链：1 条 sidechain 模型消息 + 它的 Edit 工具记录。
    expect(session.sidechainMessages.map((record) => record.kind)).toEqual(["assistant", "tool"]);
    // 全部 tool_result 都配上了对（无未匹配、无告警）——失败那条也是配对的。
    expect(session.unmatchedToolUses).toEqual([]);
    expect(session.warnings).toEqual([]);
    const failed = session.records.find((record) => record.fullId === "cf-edit-a3");
    expect(failed?.isError).toBe(true);
    // Write 的创建标记经 structuredResult 提取（改动视图「新建」徽标的数据源）。
    const write = session.records.find((record) => record.fullId === "cf-write-a1");
    expect(write?.structuredResult).toMatchObject({ toolName: "Write", created: true });
  });
});

describe("Issue #415 · record-level gitBranch and pr-link", () => {
  const ts = (minute: number) => `2026-01-02T03:04:${String(minute).padStart(2, "0")}.000Z`;

  it("keeps the branch on each record instead of the session's first branch", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "user",
          uuid: "u-1",
          gitBranch: "feat/a",
          timestamp: ts(1),
          message: { content: "first" }
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-2",
          gitBranch: "feat/b",
          timestamp: ts(2),
          message: { content: "second" }
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-3",
          gitBranch: "HEAD",
          timestamp: ts(3),
          message: { content: "third" }
        })
      ].join("\n"),
      "/tmp/branches.jsonl"
    );

    expect(session.records.map((record) => record.gitBranch)).toEqual([
      "feat/a",
      "feat/b",
      "HEAD"
    ]);
    // 会话级字段仍是第一个分支（既有行为不变），但记录不使用它回填。
    expect(session.gitBranch).toBe("feat/a");
  });

  it("does not backfill a record with no gitBranch from the session branch", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({
          type: "progress",
          gitBranch: "feat/first",
          timestamp: ts(1)
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-1",
          timestamp: ts(2),
          message: { content: "no branch here" }
        })
      ].join("\n"),
      "/tmp/no-branch.jsonl"
    );

    expect(session.gitBranch).toBe("feat/first");
    expect(session.records[0].gitBranch).toBeUndefined();
  });

  it("gives a synthesized tool record the branch of its assistant event", () => {
    const session = parseJsonlText(
      JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        gitBranch: "refs/heads/feat/tool",
        timestamp: ts(1),
        message: {
          id: "msg-1",
          model: "claude-sonnet-4-5",
          content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { filePath: "/x" } }]
        }
      }),
      "/tmp/tool-branch.jsonl"
    );

    const assistant = session.records.find((record) => record.kind === "assistant");
    const tool = session.records.find((record) => record.kind === "tool");
    // 解析层不剥 refs/heads/（那是显示层职责）。
    expect(assistant?.gitBranch).toBe("refs/heads/feat/tool");
    expect(tool?.gitBranch).toBe("refs/heads/feat/tool");
  });

  it("collects pr-link events, dedupes by (repository, number), and keeps them out of unknown types", () => {
    const session = parseJsonlText(
      [
        JSON.stringify({ type: "user", uuid: "u-1", timestamp: ts(1), message: { content: "go" } }),
        JSON.stringify({
          type: "pr-link",
          sessionId: "s-1",
          prNumber: 397,
          prUrl: "https://github.com/acme/secret/pull/397",
          prRepository: "acme/secret",
          timestamp: ts(5)
        }),
        // 同一 (repository, number) 的重复链接：只留时间最早的一条。
        JSON.stringify({
          type: "pr-link",
          prNumber: 397,
          prUrl: "https://github.com/acme/secret/pull/397",
          prRepository: "acme/secret",
          timestamp: ts(2)
        }),
        // 同号不同仓库：另一条 PR。
        JSON.stringify({
          type: "pr-link",
          prNumber: 397,
          prRepository: "other/fork",
          timestamp: ts(4)
        }),
        // 缺仓库 / 缺时间戳：可收，字段记 null。
        JSON.stringify({ type: "pr-link", prNumber: 12 }),
        // 无效编号：丢弃。
        JSON.stringify({ type: "pr-link", prNumber: "398" }),
        JSON.stringify({ type: "pr-link", prNumber: 0 }),
        JSON.stringify({ type: "pr-link", prNumber: 1.5 })
      ].join("\n"),
      "/tmp/pr-links.jsonl"
    );

    expect(session.prLinks).toEqual([
      { number: 397, repository: "acme/secret", timestamp: Date.parse(ts(2)) },
      { number: 397, repository: "other/fork", timestamp: Date.parse(ts(4)) },
      { number: 12, repository: null, timestamp: null }
    ]);
    // 不再进 skippedCounts / unknownTypeCounts。
    expect(session.skippedCounts).toEqual({});
    expect(session.parseCoverage).toEqual({
      totalLines: 8,
      unparsableLines: 0,
      unknownTypeCounts: {}
    });
    // URL 在解析层就被丢弃：模型里没有这个字段。
    expect(session.prLinks?.every((link) => !("url" in link))).toBe(true);
  });

  it("returns an empty prLinks array when the session has no pr-link", () => {
    const session = parseJsonlText(fixture, "/tmp/session.jsonl");
    expect(session.prLinks).toEqual([]);
  });
});

describe("request shape consumption (Issue #420)", () => {
  const SENTINEL = "__SENTINEL_DO_NOT_KEEP__";

  function shapeLine(patch: Record<string, unknown> = {}) {
    return JSON.stringify({
      type: "api-request-shape",
      sessionId: "shape-session",
      shapeHash: "hash-a",
      timestamp: "2026-12-01T10:00:00.000Z",
      version: "2.1.310",
      shape: {
        system: [{ type: "text", text: `${SENTINEL} system text` }],
        tools: [
          {
            name: "Bash",
            description: `${SENTINEL} tool description`,
            input_schema: { type: "object", properties: { command: { const: SENTINEL } } }
          }
        ]
      },
      ...patch
    });
  }

  it("consumes api-request-shape / api-request and never keeps the raw text", () => {
    const session = parseJsonlText(
      [
        shapeLine(),
        JSON.stringify({
          type: "api-request",
          sessionId: "shape-session",
          timestamp: "2026-12-01T10:00:00.000Z",
          shapeHash: "hash-a",
          params: { model: "claude-sonnet-5-5", system: `${SENTINEL} params` },
          requestDigest: `${SENTINEL} digest`
        }),
        JSON.stringify({
          type: "api-request",
          sessionId: "shape-session",
          timestamp: "2026-12-01T10:01:00.000Z"
        }),
        JSON.stringify({
          type: "user",
          sessionId: "shape-session",
          uuid: "user-1",
          timestamp: "2026-12-01T10:02:00.000Z",
          message: { role: "user", content: "hello" }
        })
      ].join("\n"),
      "/tmp/request-shape.jsonl"
    );

    expect(session.setupTax?.shapes).toHaveLength(1);
    const shape = session.setupTax!.shapes[0];
    expect(shape.hash).toBe("hash-a");
    expect(shape.timestamp).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
    expect(shape.system).toHaveLength(1);
    expect(shape.system[0]).toMatchObject({ index: 1, kind: "base" });
    expect(shape.tools.map((tool) => tool.name)).toEqual(["Bash"]);
    expect(shape.tools[0].chars.ascii).toBeGreaterThan(0);

    // 请求只留下时间与 hash；params / requestDigest 原文不保留。
    expect(session.setupTax?.requests).toEqual([
      { timestamp: Date.parse("2026-12-01T10:00:00.000Z"), shapeHash: "hash-a" },
      { timestamp: Date.parse("2026-12-01T10:01:00.000Z"), shapeHash: null }
    ]);

    // 两类记录都不进 skippedCounts / unknownTypeCounts。
    expect(session.skippedCounts).toEqual({});
    expect(session.parseCoverage).toEqual({
      totalLines: 4,
      unparsableLines: 0,
      unknownTypeCounts: {}
    });

    // 原文在解析结果里根本不存在——不仅是「没展示」。
    expect(JSON.stringify(session.setupTax)).not.toContain(SENTINEL);
    expect(JSON.stringify(session)).not.toContain(SENTINEL);
  });

  it("counts unreadable shape records and requests without a timestamp", () => {
    const session = parseJsonlText(
      [
        // 缺 shapeHash。
        shapeLine({ shapeHash: undefined }),
        // shape 不是对象。
        shapeLine({ shapeHash: "hash-b", shape: "not-an-object" }),
        JSON.stringify({ type: "api-request", timestamp: "2026-12-01T10:00:00.000Z", shapeHash: "hash-a" }),
        JSON.stringify({ type: "api-request", shapeHash: "hash-a" })
      ].join("\n"),
      "/tmp/request-shape-bad.jsonl"
    );

    expect(session.setupTax?.shapes).toHaveLength(0);
    expect(session.setupTax?.unreadableShapes).toBe(2);
    expect(session.setupTax?.requests).toHaveLength(1);
    expect(session.setupTax?.unusableRequests).toBe(1);
    expect(session.parseCoverage?.unknownTypeCounts).toEqual({});
  });

  it("counts duplicate tool names as conflicts without keeping both", () => {
    const session = parseJsonlText(
      shapeLine({
        shapeHash: "hash-dup",
        shape: {
          system: [],
          tools: [
            { name: "Bash", description: "first" },
            { name: "Bash", description: "second" }
          ]
        }
      }),
      "/tmp/request-shape-dup.jsonl"
    );
    expect(session.setupTax?.shapes[0].tools).toHaveLength(1);
    expect(session.setupTax?.shapeConflicts).toBe(1);
  });

  it("firstResponse is the main-chain first assistant response with usage", () => {
    const assistant = (uuid: string, timestamp: string, usage?: Record<string, number>) =>
      JSON.stringify({
        type: "assistant",
        sessionId: "usage-session",
        uuid,
        timestamp,
        message: {
          id: uuid,
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "hi" }],
          ...(usage ? { usage } : {})
        }
      });

    const text = [
      assistant("a-1", "2026-12-01T10:00:00.000Z"),
      assistant("a-2", "2026-12-01T10:01:00.000Z", {
        input_tokens: 10,
        cache_creation_input_tokens: 5,
        cache_read_input_tokens: 2,
        output_tokens: 99
      }),
      assistant("a-3", "2026-12-01T10:02:00.000Z", { input_tokens: 100 })
    ].join("\n");

    const session = parseJsonlText(text, "/tmp/first-response.jsonl");
    expect(session.setupTax?.firstResponse).toEqual({
      timestamp: Date.parse("2026-12-01T10:01:00.000Z"),
      inputTokens: 17
    });
    expect(session.setupTax?.isSubagent).toBe(false);

    const subagent = parseJsonlText(text, "/tmp/first-response-sub.jsonl", { isSubagent: true });
    expect(subagent.setupTax?.firstResponse).toBeNull();
    expect(subagent.setupTax?.isSubagent).toBe(true);
  });
});
