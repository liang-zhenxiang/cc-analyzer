import { describe, expect, it, vi } from "vitest";
import type { FsBridge } from "../../api/types";
import { PersistedParseCache } from "./persistedParseCache";

const CACHE_PATH = "/app-data/parse-cache-test.json";

type Value = { n: number };

function normalizeValue(raw: unknown): Value | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>).n;
  return typeof value === "number" && Number.isFinite(value) ? { n: value } : null;
}

function createFs(initial: Record<string, string> = {}) {
  const files: Record<string, string> = { ...initial };
  const writeText = vi.fn(async (path: string, contents: string) => {
    files[path] = contents;
  });
  const writeTextAtomic = vi.fn(async (path: string, contents: string) => {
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
  return { fs, files, writeText, writeTextAtomic };
}

function createCache(
  fs: FsBridge,
  options: { maxBytes?: number; now?: () => number } = {}
): PersistedParseCache<Value> {
  return new PersistedParseCache<Value>(fs, {
    fileName: "parse-cache-test.json",
    version: 1,
    normalizeValue,
    ...options
  });
}

function cacheFile(entries: Record<string, unknown>, version = 1): string {
  return JSON.stringify({ version, entries });
}

describe("PersistedParseCache", () => {
  it("misses when mtime or size differs", async () => {
    const { fs } = createFs();
    const cache = createCache(fs);
    await cache.load();
    cache.set("/sessions/a.jsonl", 100, 200, { n: 1 });

    expect(cache.get("/sessions/a.jsonl", 100, 200)).toEqual({ n: 1 });
    expect(cache.get("/sessions/a.jsonl", 101, 200)).toBeUndefined();
    expect(cache.get("/sessions/a.jsonl", 100, 201)).toBeUndefined();
    expect(cache.get("/sessions/missing.jsonl", 100, 200)).toBeUndefined();
  });

  it("treats a version mismatch as an empty cache", async () => {
    const { fs } = createFs({
      [CACHE_PATH]: cacheFile(
        {
          "/sessions/a.jsonl": {
            mtimeMs: 100,
            sizeBytes: 200,
            lastUsedAt: 1,
            value: { n: 1 }
          }
        },
        2
      )
    });

    const cache = createCache(fs);
    await cache.load();

    expect(cache.size()).toBe(0);
    expect(cache.get("/sessions/a.jsonl", 100, 200)).toBeUndefined();
  });

  it("treats malformed JSON as an empty cache", async () => {
    const { fs } = createFs({ [CACHE_PATH]: "{not json" });
    const cache = createCache(fs);

    await expect(cache.load()).resolves.toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it("drops entries whose value no longer validates", async () => {
    const { fs } = createFs({
      [CACHE_PATH]: cacheFile({
        "/sessions/a.jsonl": {
          mtimeMs: 100,
          sizeBytes: 200,
          lastUsedAt: 1,
          value: { n: "not a number" }
        },
        "/sessions/b.jsonl": {
          mtimeMs: 100,
          sizeBytes: 200,
          lastUsedAt: 2,
          value: { n: 2 }
        }
      })
    });

    const cache = createCache(fs);
    await cache.load();

    expect(cache.size()).toBe(1);
    expect(cache.get("/sessions/a.jsonl", 100, 200)).toBeUndefined();
    expect(cache.get("/sessions/b.jsonl", 100, 200)).toEqual({ n: 2 });
  });

  it("persists through the atomic bridge and never falls back to writeText", async () => {
    const { fs, files, writeText, writeTextAtomic } = createFs();
    const cache = createCache(fs);
    await cache.load();
    cache.set("/sessions/a.jsonl", 100, 200, { n: 1 });

    await cache.persist();

    expect(writeTextAtomic).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    const written = JSON.parse(files[CACHE_PATH]!);
    expect(written.version).toBe(1);
    expect(written.entries["/sessions/a.jsonl"]).toMatchObject({
      mtimeMs: 100,
      sizeBytes: 200,
      value: { n: 1 }
    });
  });

  it("falls back to writeText when the host has no atomic writer", async () => {
    const { fs, files, writeText } = createFs();
    delete (fs as { writeTextAtomic?: unknown }).writeTextAtomic;
    const cache = createCache(fs);
    await cache.load();
    cache.set("/sessions/a.jsonl", 100, 200, { n: 1 });

    await cache.persist();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(files[CACHE_PATH]).toBeDefined();
  });

  it("keeps the newest entries and evicts the oldest under the byte cap", async () => {
    const { fs, files } = createFs();
    let clock = 1_000;
    const cache = createCache(fs, { maxBytes: 150, now: () => clock });
    await cache.load();

    cache.set("/sessions/a.jsonl", 1, 1, { n: 1 });
    clock = 2_000;
    cache.set("/sessions/b.jsonl", 1, 1, { n: 2 });
    clock = 3_000;
    cache.set("/sessions/c.jsonl", 1, 1, { n: 3 });

    await cache.persist();

    const written = JSON.parse(files[CACHE_PATH]!);
    const keys = Object.keys(written.entries);
    expect(keys).toContain("/sessions/c.jsonl");
    expect(keys).not.toContain("/sessions/a.jsonl");
    expect(cache.estimatedBytes()).toBeLessThanOrEqual(150);
  });

  it("retries after a failed write instead of losing the dirty state", async () => {
    const { fs, files, writeTextAtomic } = createFs();
    const cache = createCache(fs);
    await cache.load();
    cache.set("/sessions/a.jsonl", 100, 200, { n: 1 });

    writeTextAtomic.mockRejectedValueOnce(new Error("disk full"));
    await cache.persist();
    expect(files[CACHE_PATH]).toBeUndefined();

    await cache.persist();
    expect(files[CACHE_PATH]).toBeDefined();
    expect(writeTextAtomic).toHaveBeenCalledTimes(2);
  });

  it("reads back entries written by another instance", async () => {
    const { fs } = createFs();
    const first = createCache(fs);
    await first.load();
    first.set("/sessions/a.jsonl", 100, 200, { n: 7 });
    await first.persist();

    const second = createCache(fs);
    await second.load();
    expect(second.get("/sessions/a.jsonl", 100, 200)).toEqual({ n: 7 });
  });

  it("clear() empties memory and writes a valid empty file, even before load", async () => {
    const { fs, files, writeTextAtomic } = createFs({
      [CACHE_PATH]: cacheFile({
        "/sessions/a.jsonl": { mtimeMs: 1, sizeBytes: 2, lastUsedAt: 3, value: { n: 9 } }
      })
    });
    const cache = createCache(fs);

    // 从未 load 过：磁盘上的旧缓存也必须被清掉。
    expect(await cache.clear()).toBe(true);
    expect(cache.size()).toBe(0);
    expect(writeTextAtomic).toHaveBeenCalledWith(CACHE_PATH, expect.any(String));
    expect(JSON.parse(files[CACHE_PATH]!)).toEqual({ version: 1, entries: {} });

    await cache.load();
    expect(cache.size()).toBe(0);
  });

  it("clear() clears loaded memory and waits for pending writes before writing the empty file", async () => {
    const { fs, files } = createFs();
    const cache = createCache(fs);
    await cache.load();
    cache.set("/sessions/a.jsonl", 100, 200, { n: 1 });
    // 不 await persist：模拟一次正在进行的落盘，clear 必须排在其后。
    const pending = cache.persist();
    const cleared = cache.clear();
    await Promise.all([pending, cleared]);

    expect(cache.size()).toBe(0);
    expect(cache.get("/sessions/a.jsonl", 100, 200)).toBeUndefined();
    expect(JSON.parse(files[CACHE_PATH]!)).toEqual({ version: 1, entries: {} });
  });

  it("clear() falls back to writeText and resolves false on failure without throwing", async () => {
    const files: Record<string, string> = {};
    const writeText = vi.fn(async (path: string, contents: string) => {
      files[path] = contents;
    });
    const fs = {
      appDataDir: vi.fn(async () => "/app-data"),
      readText: vi.fn(async () => "{}"),
      writeText
    } as unknown as FsBridge;
    const cache = createCache(fs);

    expect(await cache.clear()).toBe(true);
    expect(writeText).toHaveBeenCalledWith(CACHE_PATH, JSON.stringify({ version: 1, entries: {} }));

    writeText.mockRejectedValueOnce(new Error("disk full"));
    await expect(cache.clear()).resolves.toBe(false);
  });
});
