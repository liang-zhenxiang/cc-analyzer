import { describe, expect, it } from "vitest";
import type { FsBridge } from "../../api/types";
import { createCodexParseCache, normalizeCodexRollout, CODEX_PARSE_CACHE_FILE } from "./codexParseCache";
import { parseCodexRollout, type CodexRollout } from "../sessions/parseCodexRollout";

const rollout: CodexRollout = {
  sessionId: "session-1",
  cwd: "/repo/demo",
  gitBranch: "main",
  models: ["gpt-5-codex"],
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_010_000,
  events: [
    {
      timestamp: 1_700_000_005_000,
      model: "gpt-5-codex",
      usage: {
        inputTokens: 800,
        outputTokens: 50,
        cacheCreationTokens: 0,
        cacheReadTokens: 200
      }
    }
  ],
  invalidLines: 1,
  skippedUsageRecords: 2
};

describe("normalizeCodexRollout", () => {
  it("round-trips a valid rollout", () => {
    expect(normalizeCodexRollout(JSON.parse(JSON.stringify(rollout)))).toEqual(rollout);
  });

  it("rejects a rollout with an invalid event", () => {
    const broken = {
      ...rollout,
      events: [{ ...rollout.events[0], usage: { inputTokens: 1 } }]
    };
    expect(normalizeCodexRollout(broken)).toBeNull();
  });

  it("rejects non-object values", () => {
    expect(normalizeCodexRollout(null)).toBeNull();
    expect(normalizeCodexRollout("rollout")).toBeNull();
    expect(normalizeCodexRollout([])).toBeNull();
  });

  it("rejects a rollout missing required metadata", () => {
    const broken: Record<string, unknown> = { ...rollout };
    delete broken.invalidLines;
    expect(normalizeCodexRollout(broken)).toBeNull();
  });

  it("never writes message text: the parser drops it before the cache write", async () => {
    const SENTINEL = "CODEX-PRIVACY-SENTINEL-91ad";
    const text = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-11-03T01:30:47.332Z",
        payload: { session_id: "privacy", cwd: "/repo/privacy" }
      }),
      // 消息原文：解析层不读、更不落盘。
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-03T01:30:48.000Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `正文 ${SENTINEL}` }]
        }
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-11-03T01:30:54.616Z",
        payload: { usage: { input_tokens: 1_000, cached_input_tokens: 0, output_tokens: 50 } }
      })
    ].join("\n");
    const parsed = parseCodexRollout(text);

    const files: Record<string, string> = {};
    const fs = {
      appDataDir: async () => "/app-data",
      readText: async (path: string) => {
        if (files[path] === undefined) throw new Error("ENOENT");
        return files[path];
      },
      writeTextAtomic: async (path: string, contents: string) => {
        files[path] = contents;
      },
      writeText: async (path: string, contents: string) => {
        files[path] = contents;
      }
    } as unknown as FsBridge;

    const cache = createCodexParseCache(fs);
    await cache.load();
    cache.set("/repo/privacy/rollout.jsonl", 1, 2, parsed);
    await cache.persist();

    const written = files[`/app-data/${CODEX_PARSE_CACHE_FILE}`];
    expect(written).toBeDefined();
    expect(written).not.toContain(SENTINEL);
  });
});
