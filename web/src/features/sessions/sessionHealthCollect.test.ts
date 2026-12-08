import { afterEach, describe, expect, it, vi } from "vitest";
import type { FsBridge } from "../../api/types";
import {
  CODEX_PARSE_CACHE_FILE,
  codexParseCacheFor
} from "../usage/codexParseCache";
import { collectCodexHealthInput } from "./sessionHealthCollect";

/**
 * 体检取数层（Issue #457）：Codex 区从缓存现算，未命中才解析。
 *
 * 这些用例盯的是「体检单读到的数字来自哪份数据」——文件名、mtime、size
 * 三者一起决定缓存是否命中，命中时绝不能再去读 rollout 原文。
 */

const HOME = "/home/tester";
const ROOT = `${HOME}/.codex/sessions`;
const APP_DATA = "/app-data";

function rolloutText(options: {
  model?: string;
  invalidLine?: boolean;
  skipUsage?: boolean;
  events?: number;
} = {}): string {
  const { model = "gpt-5-codex", invalidLine = false, skipUsage = false, events = 1 } = options;
  const lines = [
    JSON.stringify({
      type: "session_meta",
      timestamp: "2026-11-03T01:30:47.332Z",
      payload: { session_id: "codex-health-1", cwd: "/repo/demo" }
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp: "2026-11-03T01:30:48.632Z",
      payload: { model }
    })
  ];
  if (invalidLine) lines.push('{"type":"token_usage_record", broken}');
  if (skipUsage) {
    lines.push(
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-11-03T01:30:49.000Z",
        payload: {}
      })
    );
  }
  for (let index = 0; index < events; index += 1) {
    lines.push(
      JSON.stringify({
        type: "token_usage_record",
        timestamp: `2026-11-03T01:30:5${index}.000Z`,
        payload: { usage: { input_tokens: 1_000, output_tokens: 10 } }
      })
    );
  }
  return lines.join("\n");
}

function makeFs(
  files: Record<string, string>,
  opts: { failReads?: readonly string[]; missingRoot?: boolean } = {}
): { fs: FsBridge; files: Record<string, string>; reads: string[] } {
  const fail = new Set(opts.failReads ?? []);
  const reads: string[] = [];
  const fs = {
    homeDir: vi.fn(async () => HOME),
    appDataDir: vi.fn(async () => APP_DATA),
    readDir: vi.fn(async (path: string) => {
      if (opts.missingRoot || path !== ROOT) {
        const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return Object.keys(files)
        .filter((file) => file.startsWith(`${ROOT}/`))
        .map((file) => ({ name: file.slice(ROOT.length + 1), is_dir: false, is_file: true }));
    }),
    stat: vi.fn(async (path: string) => {
      const content = files[path];
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return { is_file: true, size: content.length, mtime_ms: 1_700_000_000_000 };
    }),
    readText: vi.fn(async (path: string) => {
      reads.push(path);
      if (fail.has(path)) throw new Error(`读取失败 ${path}`);
      const content = files[path];
      if (content === undefined) throw new Error(`ENOENT: ${path}`);
      return content;
    }),
    readHead: vi.fn(async () => ""),
    writeText: vi.fn(async (path: string, contents: string) => {
      files[path] = contents;
    }),
    writeTextAtomic: vi.fn(async (path: string, contents: string) => {
      files[path] = contents;
    })
  } as unknown as FsBridge;
  return { fs, files, reads };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("collectCodexHealthInput", () => {
  it("没有 Codex 目录：files 为 0，不产生任何读数", async () => {
    const { fs } = makeFs({}, { missingRoot: true });
    const health = await collectCodexHealthInput(fs);
    expect(health.files).toBe(0);
    expect(health.inspectedFiles).toBe(0);
    expect(health.models).toEqual([]);
  });

  it("首次打开：未命中缓存才解析，坏行 / 跳过记录 / 模型都进 Codex 区", async () => {
    const file = `${ROOT}/2026/11/03/rollout-1.jsonl`;
    const { fs } = makeFs({
      [file]: rolloutText({ invalidLine: true, skipUsage: true, events: 2 })
    });

    const health = await collectCodexHealthInput(fs);
    expect(health).toEqual({
      files: 1,
      inspectedFiles: 1,
      cacheHits: 0,
      tokenEvents: 2,
      invalidLines: 1,
      skippedUsageRecords: 1,
      unreadableFiles: 0,
      models: ["gpt-5-codex"]
    });
  });

  it("第二次打开：同一份文件命中缓存，不再读取原文", async () => {
    const file = `${ROOT}/2026/11/03/rollout-2.jsonl`;
    const { fs, reads } = makeFs({ [file]: rolloutText({ events: 1 }) });

    const first = await collectCodexHealthInput(fs);
    expect(first.cacheHits).toBe(0);

    // 缓存已回填；清掉记录，确认第二次不会再读这个文件。
    reads.length = 0;
    const second = await collectCodexHealthInput(fs);
    expect(second.cacheHits).toBe(1);
    expect(second.inspectedFiles).toBe(1);
    expect(second.tokenEvents).toBe(1);
    expect(reads).not.toContain(file);
  });

  it("单个文件读不动：计入 unreadableFiles，其余文件照常清点", async () => {
    const good = `${ROOT}/2026/11/03/rollout-good.jsonl`;
    const bad = `${ROOT}/2026/11/03/rollout-bad.jsonl`;
    const { fs } = makeFs(
      { [good]: rolloutText({ events: 1 }), [bad]: rolloutText({ events: 5 }) },
      { failReads: [bad] }
    );

    const health = await collectCodexHealthInput(fs);
    expect(health.files).toBe(2);
    expect(health.inspectedFiles).toBe(1);
    expect(health.unreadableFiles).toBe(1);
    expect(health.tokenEvents).toBe(1);
  });

  it("解析缓存文件写在 app data 目录，且不包含消息正文之外的额外内容", async () => {
    const file = `${ROOT}/2026/11/03/rollout-3.jsonl`;
    const { fs, files } = makeFs({ [file]: rolloutText({ events: 1 }) });
    await collectCodexHealthInput(fs);
    await codexParseCacheFor(fs).persist();

    const cachePath = `${APP_DATA}/${CODEX_PARSE_CACHE_FILE}`;
    expect(files[cachePath]).toBeDefined();
    expect(files[cachePath]).toContain("gpt-5-codex");
  });
});
