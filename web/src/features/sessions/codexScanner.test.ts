import { describe, expect, it, vi } from "vitest";
import type { Bridges, DirEntry, StatInfo } from "../../api/types";
import { listCodexSessionFiles } from "./codexScanner";

type Tree = Record<string, { dirs?: string[]; files?: string[]; unreadable?: boolean }>;

function fsOf(tree: Tree) {
  return {
    readDir: vi.fn(async (path: string): Promise<DirEntry[]> => {
      const node = tree[path];
      if (!node || node.unreadable) {
        const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return [
        ...(node.dirs ?? []).map((name) => ({ name, is_dir: true, is_file: false })),
        ...(node.files ?? []).map((name) => ({ name, is_dir: false, is_file: true }))
      ];
    }),
    stat: vi.fn(async (path: string): Promise<StatInfo> => {
      if (path.endsWith("broken.jsonl")) throw new Error("stat failed");
      return { is_file: true, size: 10, mtime_ms: 42 };
    })
  } as unknown as Bridges["fs"];
}

const ROOT = "/home/tester/.codex/sessions";

describe("listCodexSessionFiles", () => {
  it("目录不存在时静默返回空数组，不抛错", async () => {
    const files = await listCodexSessionFiles(fsOf({}), ROOT);
    expect(files).toEqual([]);
  });

  it("递归找出 YYYY/MM/DD 下的 jsonl，忽略其它文件并稳定排序", async () => {
    const fs = fsOf({
      [ROOT]: { dirs: ["2026"] },
      [`${ROOT}/2026`]: { dirs: ["11"] },
      [`${ROOT}/2026/11`]: { dirs: ["03"] },
      [`${ROOT}/2026/11/03`]: {
        files: ["b.jsonl", "a.jsonl", "notes.txt", "A.JSONL"]
      }
    });

    const files = await listCodexSessionFiles(fs, ROOT);

    expect(files.map((file) => file.path)).toEqual([
      `${ROOT}/2026/11/03/A.JSONL`,
      `${ROOT}/2026/11/03/a.jsonl`,
      `${ROOT}/2026/11/03/b.jsonl`
    ]);
    expect(files[0]).toMatchObject({ mtimeMs: 42, sizeBytes: 10 });
  });

  it("单个子目录 / 文件读不动只跳过它，其余照常返回", async () => {
    const fs = fsOf({
      [ROOT]: { dirs: ["bad", "good"] },
      [`${ROOT}/bad`]: { unreadable: true },
      [`${ROOT}/good`]: { files: ["ok.jsonl", "broken.jsonl"] }
    });

    const files = await listCodexSessionFiles(fs, ROOT);

    expect(files.map((file) => file.path)).toEqual([`${ROOT}/good/ok.jsonl`]);
  });
});
