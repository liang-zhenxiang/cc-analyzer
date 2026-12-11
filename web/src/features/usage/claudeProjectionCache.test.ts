import { describe, expect, it, vi } from "vitest";
import type { FsBridge } from "../../api/types";
import { parseJsonlText } from "../sessions/parseJsonl";
import { projectParsedSession } from "../sessions/parseJsonlProjection";
import {
  CLAUDE_PROJECTION_CACHE_FILE,
  CLAUDE_PROJECTION_CACHE_VERSION,
  createClaudeProjectionCache
} from "./claudeProjectionCache";
import basic from "../../../tests/fixtures/session-basic.jsonl?raw";

/**
 * Claude 投影缓存的接线测试（Issue #455）。
 *
 * 版本 / mtime+size / 坏 JSON / LRU / 原子写的**通用**行为已由
 * `sessions/persistedParseCache.test.ts` 锁住；这里只锁 Claude 这一层：
 * 文件名与版本号、归一化后仍是同一份投影、写盘走原子写。
 */

const CACHE_PATH = `/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`;
const SESSION_PATH = "/fixtures/session-basic.jsonl";
const MTIME = 1_700_000_000_000;
const SIZE = 42;

function fakeFs(initial: Record<string, string> = {}) {
  const files: Record<string, string> = { ...initial };
  const writeTextAtomic = vi.fn(async (path: string, contents: string) => {
    files[path] = contents;
  });
  const writeText = vi.fn(async (path: string, contents: string) => {
    files[path] = contents;
  });
  const fs = {
    appDataDir: vi.fn(async () => "/app-data"),
    readText: vi.fn(async (path: string) => {
      const contents = files[path];
      if (contents === undefined) throw new Error(`ENOENT: ${path}`);
      return contents;
    }),
    writeText,
    writeTextAtomic
  } as unknown as FsBridge;
  return { fs, files, writeTextAtomic, writeText };
}

function projectionOfFixture() {
  return projectParsedSession(parseJsonlText(basic, SESSION_PATH));
}

describe("claudeProjectionCache", () => {
  it("persists through the atomic bridge and serves the same projection after reload", async () => {
    const projection = projectionOfFixture();
    const first = fakeFs();
    const cache = createClaudeProjectionCache(first.fs);

    await cache.load();
    cache.set(SESSION_PATH, MTIME, SIZE, projection);
    await cache.persist();

    expect(first.writeTextAtomic).toHaveBeenCalledWith(CACHE_PATH, expect.any(String));
    expect(first.writeText).not.toHaveBeenCalled();
    const written = JSON.parse(first.files[CACHE_PATH]!) as { version: number };
    expect(written.version).toBe(CLAUDE_PROJECTION_CACHE_VERSION);

    const second = fakeFs(first.files);
    const reloaded = createClaudeProjectionCache(second.fs);
    await reloaded.load();
    expect(reloaded.get(SESSION_PATH, MTIME, SIZE)).toEqual(projection);
  });

  it("misses on mtime or size changes and on a version bump", async () => {
    const projection = projectionOfFixture();
    const { fs, files } = fakeFs();
    const cache = createClaudeProjectionCache(fs);
    await cache.load();
    cache.set(SESSION_PATH, MTIME, SIZE, projection);
    await cache.persist();

    expect(cache.get(SESSION_PATH, MTIME + 1, SIZE)).toBeUndefined();
    expect(cache.get(SESSION_PATH, MTIME, SIZE + 1)).toBeUndefined();

    const stale = JSON.parse(files[CACHE_PATH]!) as { version: number };
    stale.version = CLAUDE_PROJECTION_CACHE_VERSION + 1;
    files[CACHE_PATH] = JSON.stringify(stale);
    const reloaded = createClaudeProjectionCache(fakeFs(files).fs);
    await reloaded.load();
    expect(reloaded.get(SESSION_PATH, MTIME, SIZE)).toBeUndefined();
  });

  it("treats a corrupt cache file as empty", async () => {
    const { fs } = fakeFs({ [CACHE_PATH]: "{not json" });
    const cache = createClaudeProjectionCache(fs);
    await cache.load();
    expect(cache.size()).toBe(0);
    expect(cache.get(SESSION_PATH, MTIME, SIZE)).toBeUndefined();
  });

  it("never writes message text into the cache file", async () => {
    const SENTINEL = "PROJECTION-CACHE-PRIVACY-SENTINEL-e41c";
    const timeoutSentinel = "PROJECTION-CACHE-TOOL-OUTPUT-SENTINEL-8b27";
    const text = [
      JSON.stringify({
        type: "user",
        timestamp: "2026-10-02T10:00:00.000Z",
        uuid: "cache-u1",
        message: { role: "user", content: SENTINEL }
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-10-02T10:00:01.000Z",
        uuid: "cache-a1",
        message: {
          id: "cache-msg-1",
          role: "assistant",
          model: "claude-sonnet-4-5-20250929",
          content: [{ type: "tool_use", id: "cache-tool-1", name: "Read", input: { file_path: "/x" } }],
          usage: { input_tokens: 1, output_tokens: 1 }
        }
      }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-10-02T10:00:02.000Z",
        uuid: "cache-tr1",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "cache-tool-1", content: timeoutSentinel }]
        }
      })
    ].join("\n");

    const { fs, files } = fakeFs();
    const cache = createClaudeProjectionCache(fs);
    await cache.load();
    cache.set(
      SESSION_PATH,
      MTIME,
      SIZE,
      projectParsedSession(parseJsonlText(text, SESSION_PATH))
    );
    await cache.persist();

    expect(files[CACHE_PATH]).toBeDefined();
    expect(files[CACHE_PATH]).not.toContain(SENTINEL);
    expect(files[CACHE_PATH]).not.toContain(timeoutSentinel);
  });
});
