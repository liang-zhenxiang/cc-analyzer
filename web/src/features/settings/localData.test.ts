import { describe, expect, it, vi } from "vitest";
import type { DirEntry, FsBridge, StatInfo } from "../../api/types";
import { normalizeMetadataCache } from "../sessions/metadataCache";
import { createClaudeProjectionCache } from "../usage/claudeProjectionCache";
import { createCodexParseCache } from "../usage/codexParseCache";
import {
  cacheFiles,
  clearLocalCache,
  formatBytes,
  readLocalDataUsage
} from "./localData";

const APP_DATA = "/app-data";
const PROJECTION_PATH = `${APP_DATA}/claude-projection-cache-v1.json`;
const CODEX_PATH = `${APP_DATA}/codex-parse-cache-v1.json`;
const META_PATH = `${APP_DATA}/meta-cache-v6.json`;
const ARCHIVE_ROOT = `${APP_DATA}/archive`;

type FakeFsOptions = {
  appDataDir?: () => Promise<string>;
  /** 预置的绝对路径 → 内容；目录由路径前缀推导。 */
  files?: Record<string, string>;
  /** 显式存在的空目录（否则空目录会被当作不存在）。 */
  emptyDirs?: string[];
  /** 自定义某个目录的 readDir 结果（用于构造坏条目 / 失败子树）。 */
  readDirs?: Record<string, DirEntry[]>;
  unreadableDirs?: string[];
  unreadableStat?: string[];
  unreadableRead?: string[];
  statSizes?: Record<string, number>;
  writeFails?: Error;
  noAtomic?: boolean;
  holdWrite?: () => Promise<void>;
  onWrite?: (path: string, contents: string) => void;
};

function createFakeFs(options: FakeFsOptions = {}) {
  const files: Record<string, string> = { ...(options.files ?? {}) };
  const emptyDirs = new Set(options.emptyDirs ?? []);
  const writes: Array<{ path: string; contents: string; atomic: boolean }> = [];

  const readDir = vi.fn(async (path: string): Promise<DirEntry[]> => {
    if (options.unreadableDirs?.includes(path)) {
      throw new Error(`EACCES: permission denied: ${path}`);
    }
    const custom = options.readDirs?.[path];
    if (custom) return custom;
    const prefix = path.replace(/\/+$/, "") + "/";
    const entries = new Map<string, DirEntry>();
    for (const key of Object.keys(files)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest === "") continue;
      const slash = rest.indexOf("/");
      const name = slash === -1 ? rest : rest.slice(0, slash);
      if (entries.has(name)) continue;
      entries.set(name, { name, is_dir: slash !== -1, is_file: slash === -1 });
    }
    for (const declared of emptyDirs) {
      if (!declared.startsWith(prefix)) continue;
      const rest = declared.slice(prefix.length);
      if (rest.includes("/") || rest === "") continue;
      if (!entries.has(rest)) entries.set(rest, { name: rest, is_dir: true, is_file: false });
    }
    if (entries.size === 0 && !emptyDirs.has(path)) {
      throw new Error(`ENOENT: no such file or directory: ${path}`);
    }
    return [...entries.values()];
  });

  const readText = vi.fn(async (path: string): Promise<string> => {
    if (options.unreadableRead?.includes(path)) {
      throw new Error(`EACCES: cannot read: ${path}`);
    }
    const content = files[path];
    if (content === undefined) throw new Error(`ENOENT: no such file or directory: ${path}`);
    return content;
  });

  const stat = vi.fn(async (path: string): Promise<StatInfo> => {
    if (options.unreadableStat?.includes(path)) {
      throw new Error(`EACCES: permission denied: ${path}`);
    }
    if (options.statSizes?.[path] !== undefined) {
      return { is_file: true, size: options.statSizes[path], mtime_ms: 1 };
    }
    const content = files[path];
    if (content === undefined) throw new Error(`ENOENT: no such file or directory: ${path}`);
    return { is_file: true, size: content.length, mtime_ms: 1 };
  });

  const write = (atomic: boolean) =>
    vi.fn(async (path: string, contents: string) => {
      if (options.holdWrite) await options.holdWrite();
      if (options.writeFails) throw options.writeFails;
      files[path] = contents;
      writes.push({ path, contents, atomic });
      options.onWrite?.(path, contents);
    });

  const writeText = write(false);
  const writeTextAtomic = write(true);

  const fs = {
    appDataDir: options.appDataDir ?? vi.fn(async () => APP_DATA),
    readDir,
    readText,
    stat,
    writeText,
    ...(options.noAtomic ? {} : { writeTextAtomic })
  } as unknown as FsBridge;

  return { fs, files, writes, readDir, readText, stat, writeText, writeTextAtomic };
}

const bridgesOf = (fs: FsBridge) => ({ fs });

describe("formatBytes", () => {
  it("formats B / KB / MB / GB with one decimal for scaled units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(formatBytes(1024 ** 3)).toBe("1.0 GB");
    expect(formatBytes(2.5 * 1024 ** 3)).toBe("2.5 GB");
  });

  it("never invents a number for invalid input", () => {
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
    expect(formatBytes(-10)).toBe("0 B");
  });
});

describe("cacheFiles", () => {
  it("lists exactly the three renewable caches in display order", () => {
    const files = cacheFiles();
    expect(files.map((file) => file.id)).toEqual(["projection", "codex", "meta"]);
    expect(files.map((file) => file.kind)).toEqual(["projection", "codex", "meta"]);
    expect(files.map((file) => file.fileName)).toEqual([
      "claude-projection-cache-v1.json",
      "codex-parse-cache-v1.json",
      "meta-cache-v6.json"
    ]);
    expect(files.every((file) => file.label.length > 0)).toBe(true);
    // 每次返回新数组，调用方改它不会污染下一次。
    files.pop();
    expect(cacheFiles()).toHaveLength(3);
  });
});

describe("readLocalDataUsage", () => {
  it("reports the actual byte size of each cache file that exists", async () => {
    const { fs } = createFakeFs({
      files: {
        [PROJECTION_PATH]: "p".repeat(2048),
        [CODEX_PATH]: "c".repeat(1024),
        [META_PATH]: "m".repeat(1536),
        [`${ARCHIVE_ROOT}/-repo-a/session.jsonl`]: "x".repeat(512)
      }
    });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.caches.map((cache) => cache.bytes)).toEqual([2048, 1024, 1536]);
    expect(usage.archive).toEqual({ bytes: 512, files: 1, exists: true });
  });

  it("reports null for missing caches and a missing archive directory", async () => {
    const { fs } = createFakeFs();

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.caches.map((cache) => cache.bytes)).toEqual([null, null, null]);
    expect(usage.archive).toEqual({ bytes: 0, files: 0, exists: false });
  });

  it("treats stat / readDir failures as absent instead of throwing", async () => {
    const { fs } = createFakeFs({
      files: { [PROJECTION_PATH]: "data" },
      unreadableStat: [PROJECTION_PATH, META_PATH],
      unreadableDirs: [ARCHIVE_ROOT]
    });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.caches.map((cache) => cache.bytes)).toEqual([null, null, null]);
    expect(usage.archive).toEqual({ bytes: 0, files: 0, exists: false });
  });

  it("treats a cleared empty cache file as absent (after clear and after reload)", async () => {
    const { fs, files } = createFakeFs({
      files: {
        [PROJECTION_PATH]: JSON.stringify({ version: 1, entries: {} }),
        [CODEX_PATH]: JSON.stringify({
          version: 1,
          entries: {
            "/codex/rollout.jsonl": {
              mtimeMs: 1,
              sizeBytes: 2,
              lastUsedAt: 3,
              value: {
                sessionId: null,
                cwd: null,
                gitBranch: null,
                models: [],
                startedAt: null,
                endedAt: null,
                events: [],
                invalidLines: 0,
                skippedUsageRecords: 0
              }
            }
          }
        }),
        [META_PATH]: JSON.stringify({
          version: 6,
          generatedAt: "2026-12-18T00:00:00.000Z",
          entries: {}
        })
      }
    });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    // 空投影 / 空元数据等价于不存在；有真实条目的 Codex 缓存仍然报大小。
    expect(usage.caches[0]!.bytes).toBeNull();
    expect(usage.caches[1]!.bytes).toBe(files[CODEX_PATH]!.length);
    expect(usage.caches[2]!.bytes).toBeNull();
  });

  it("keeps reporting a size when a small cache file is corrupt or unreadable", async () => {
    const { fs } = createFakeFs({
      files: {
        [PROJECTION_PATH]: "{not json",
        [CODEX_PATH]: "x".repeat(32),
        [META_PATH]: JSON.stringify({ version: 6, generatedAt: "2026-12-18T00:00:00.000Z", entries: {} })
      },
      unreadableRead: [CODEX_PATH]
    });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.caches.map((cache) => cache.bytes)).toEqual([9, 32, null]);
  });

  it("returns an honest empty usage when appDataDir itself fails", async () => {
    const { fs } = createFakeFs({
      appDataDir: async () => {
        throw new Error("no app data dir");
      }
    });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.caches.map((cache) => cache.bytes)).toEqual([null, null, null]);
    expect(usage.archive).toEqual({ bytes: 0, files: 0, exists: false });
  });

  it("counts an existing empty archive directory as empty but existing", async () => {
    const { fs } = createFakeFs({ emptyDirs: [ARCHIVE_ROOT] });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.archive).toEqual({ bytes: 0, files: 0, exists: true });
  });

  it("recursively sums archive files across projects and skips unreadable entries", async () => {
    const { fs } = createFakeFs({
      files: {
        [`${ARCHIVE_ROOT}/-repo-a/one.jsonl`]: "a".repeat(100),
        [`${ARCHIVE_ROOT}/-repo-a/sub/two.jsonl`]: "b".repeat(200),
        [`${ARCHIVE_ROOT}/-repo-b/three.jsonl`]: "c".repeat(50),
        [`${ARCHIVE_ROOT}/-repo-b/unreadable.jsonl`]: "d".repeat(999),
        [`${ARCHIVE_ROOT}/-repo-locked/hidden.jsonl`]: "e".repeat(777)
      },
      unreadableStat: [`${ARCHIVE_ROOT}/-repo-b/unreadable.jsonl`],
      unreadableDirs: [`${ARCHIVE_ROOT}/-repo-locked`]
    });
    // 根目录混入坏条目：名字为空 / 相对路径 / 既不是文件也不是目录。
    const normal = await fs.readDir(ARCHIVE_ROOT);
    (fs.readDir as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => [
      ...normal,
      { name: "", is_dir: false, is_file: true },
      { name: "../escape.jsonl", is_dir: false, is_file: true },
      { name: "weird", is_dir: false, is_file: false },
      null as unknown as DirEntry
    ]);

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.archive).toEqual({ bytes: 350, files: 3, exists: true });
  });

  it("counts every file when there are many, without truncating the total", async () => {
    const files: Record<string, string> = {};
    const COUNT = 1200;
    for (let index = 0; index < COUNT; index += 1) {
      files[`${ARCHIVE_ROOT}/-repo-many/session-${index}.jsonl`] = "z".repeat(10);
    }
    const { fs } = createFakeFs({ files });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.archive).toEqual({ bytes: COUNT * 10, files: COUNT, exists: true });
  });

  it("stops descending beyond the depth guard instead of looping forever", async () => {
    const deepFiles: Record<string, string> = {};
    // 对方目录布局只有两层；在深度 16 之后再造一个文件，它不该被计入。
    let path = ARCHIVE_ROOT;
    for (let depth = 0; depth < 20; depth += 1) path = `${path}/d${depth}`;
    deepFiles[`${path}/too-deep.jsonl`] = "x".repeat(100);
    deepFiles[`${ARCHIVE_ROOT}/d0/ok.jsonl`] = "y".repeat(12);
    const { fs } = createFakeFs({ files: deepFiles });

    const usage = await readLocalDataUsage(bridgesOf(fs));
    expect(usage.archive).toEqual({ bytes: 12, files: 1, exists: true });
  });
});

describe("clearLocalCache", () => {
  it("clears the Claude projection cache on disk to a valid empty cache", async () => {
    const initial = JSON.stringify({
      version: 1,
      entries: {
        "/sessions/a.jsonl": {
          mtimeMs: 1,
          sizeBytes: 2,
          lastUsedAt: 3,
          value: { sentinel: true }
        }
      }
    });
    const { fs, files, writeTextAtomic } = createFakeFs({
      files: {
        [PROJECTION_PATH]: initial,
        [`${ARCHIVE_ROOT}/-repo-a/a.jsonl`]: "archive-kept"
      }
    });

    const result = await clearLocalCache(bridgesOf(fs), "projection");
    expect(result).toEqual({ ok: true });
    expect(writeTextAtomic).toHaveBeenCalledWith(PROJECTION_PATH, expect.any(String));
    expect(JSON.parse(files[PROJECTION_PATH]!)).toEqual({ version: 1, entries: {} });
    expect(files[`${ARCHIVE_ROOT}/-repo-a/a.jsonl`]).toBe("archive-kept");

    const reloaded = createClaudeProjectionCache(createFakeFs({ files }).fs);
    await reloaded.load();
    expect(reloaded.size()).toBe(0);
  });

  it("clears the Codex parse cache through its registry even if never loaded", async () => {
    const { fs, files, writeTextAtomic } = createFakeFs({
      files: {
        [CODEX_PATH]: JSON.stringify({
          version: 1,
          entries: { "/codex/a.jsonl": { mtimeMs: 1, sizeBytes: 2, lastUsedAt: 3, value: {} } }
        })
      }
    });

    const result = await clearLocalCache(bridgesOf(fs), "codex");
    expect(result).toEqual({ ok: true });
    expect(writeTextAtomic).toHaveBeenCalledWith(CODEX_PATH, expect.any(String));
    expect(JSON.parse(files[CODEX_PATH]!)).toEqual({ version: 1, entries: {} });

    const reloaded = createCodexParseCache(createFakeFs({ files }).fs);
    await reloaded.load();
    expect(reloaded.size()).toBe(0);
  });

  it("writes a metadata cache empty structure that normalizeMetadataCache accepts", async () => {
    const { fs, files, writeTextAtomic, writeText } = createFakeFs({
      files: {
        [META_PATH]: JSON.stringify({
          version: 6,
          generatedAt: 1,
          entries: { "/sessions/a.jsonl": { mtimeMs: 1, sizeBytes: 2, meta: {}, facts: undefined } }
        })
      }
    });

    const result = await clearLocalCache(bridgesOf(fs), "meta");
    expect(result).toEqual({ ok: true });
    expect(writeTextAtomic).toHaveBeenCalledWith(META_PATH, expect.any(String));
    expect(writeText).not.toHaveBeenCalled();

    const parsed = JSON.parse(files[META_PATH]!) as {
      version: number;
      generatedAt: string;
      entries: Record<string, unknown>;
    };
    expect(parsed.version).toBe(6);
    expect(parsed.entries).toEqual({});
    expect(typeof parsed.generatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(parsed.generatedAt))).toBe(false);
    expect(normalizeMetadataCache(parsed)).toMatchObject({ version: 6, entries: {} });
  });

  it("falls back to writeText when the host has no atomic write", async () => {
    const { fs, files, writeText } = createFakeFs({
      files: { [META_PATH]: "old" },
      noAtomic: true
    });

    const result = await clearLocalCache(bridgesOf(fs), "meta");
    expect(result).toEqual({ ok: true });
    expect(writeText).toHaveBeenCalledWith(META_PATH, expect.any(String));
    expect(JSON.parse(files[META_PATH]!)).toMatchObject({ version: 6, entries: {} });
  });

  it("falls back to writeText for projection caches on hosts without atomic write", async () => {
    const { fs, files, writeText } = createFakeFs({
      files: { [PROJECTION_PATH]: "old" },
      noAtomic: true
    });

    const result = await clearLocalCache(bridgesOf(fs), "projection");
    expect(result).toEqual({ ok: true });
    expect(writeText).toHaveBeenCalledWith(PROJECTION_PATH, expect.any(String));
    expect(JSON.parse(files[PROJECTION_PATH]!)).toEqual({ version: 1, entries: {} });
  });

  it("returns a readable error instead of throwing when writing fails", async () => {
    for (const id of ["projection", "codex", "meta"] as const) {
      const { fs } = createFakeFs({
        files: {
          [PROJECTION_PATH]: "old-projection",
          [CODEX_PATH]: "old-codex",
          [META_PATH]: "old-meta"
        },
        writeFails: new Error("EACCES: permission denied, open '/app-data/secret'")
      });

      const result = await clearLocalCache(bridgesOf(fs), id);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("失败");
        expect(result.error).toContain("无法写入");
        // 原始错误可能带本机绝对路径，不能把它甩到界面上。
        expect(result.error).not.toContain("/app-data");
        expect(result.error).not.toContain("secret");
      }
    }
  });

  it("reports an unreadable error for an unknown cache id", async () => {
    const { fs, writeText, writeTextAtomic } = createFakeFs();
    const result = await clearLocalCache(bridgesOf(fs), "bogus" as never);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("未知");
    expect(writeText).not.toHaveBeenCalled();
    expect(writeTextAtomic).not.toHaveBeenCalled();
  });
});
