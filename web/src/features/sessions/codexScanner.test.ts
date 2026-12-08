import { describe, expect, it, vi } from "vitest";
import type { Bridges, DirEntry, StatInfo } from "../../api/types";
import { listCodexSessionFiles } from "./codexScanner";

type Tree = Record<string, { dirs?: string[]; files?: string[]; unreadable?: boolean }>;

function fsOf(tree: Tree, mtimes: Record<string, number> = {}) {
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
      return { is_file: true, size: 10, mtime_ms: mtimes[path] ?? 42 };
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

  it("按 mtime 降序排列：最近的会话先出，与路径顺序无关", async () => {
    // 目录名（2026/11/01…）与 mtime 刻意反向：如果排序还按路径走，结果会是
    // 01 → 02 → 03；按 mtime 降序则是 02 (3000) → 03 (2000) → 01 (1000)。
    const older = `${ROOT}/2026/11/01/older.jsonl`;
    const mid = `${ROOT}/2026/11/02/mid.jsonl`;
    const newest = `${ROOT}/2026/11/03/newest.jsonl`;
    const fs = fsOf(
      {
        [ROOT]: { dirs: ["2026"] },
        [`${ROOT}/2026`]: { dirs: ["11"] },
        [`${ROOT}/2026/11`]: { dirs: ["01", "02", "03"] },
        [`${ROOT}/2026/11/01`]: { files: ["older.jsonl"] },
        [`${ROOT}/2026/11/02`]: { files: ["mid.jsonl"] },
        [`${ROOT}/2026/11/03`]: { files: ["newest.jsonl"] }
      },
      { [older]: 1_000, [mid]: 3_000, [newest]: 2_000 }
    );

    const files = await listCodexSessionFiles(fs, ROOT);

    expect(files.map((file) => file.path)).toEqual([mid, newest, older]);
    expect(files.map((file) => file.mtimeMs)).toEqual([3_000, 2_000, 1_000]);
  });

  it("mtime 相同时按路径码点升序，跨目录也稳定", async () => {
    const sameTime = 5_000;
    const fs = fsOf(
      {
        [ROOT]: { dirs: ["2026"] },
        [`${ROOT}/2026`]: { dirs: ["12"] },
        [`${ROOT}/2026/12`]: { dirs: ["02", "01"] },
        [`${ROOT}/2026/12/02`]: { files: ["b.jsonl", "a.jsonl"] },
        [`${ROOT}/2026/12/01`]: { files: ["z.jsonl", "A.JSONL"] }
      },
      {
        [`${ROOT}/2026/12/02/b.jsonl`]: sameTime,
        [`${ROOT}/2026/12/02/a.jsonl`]: sameTime,
        [`${ROOT}/2026/12/01/z.jsonl`]: sameTime,
        [`${ROOT}/2026/12/01/A.JSONL`]: sameTime
      }
    );

    const files = await listCodexSessionFiles(fs, ROOT);

    // 码点顺序：目录 `01` 先于 `02`，同目录内 `A`(65) < `a`(97) < `b`(98) <
    // `z`(122)；`readDir` 给出的顺序（02 先于 01）不影响结果。
    expect(files.map((file) => file.path)).toEqual([
      `${ROOT}/2026/12/01/A.JSONL`,
      `${ROOT}/2026/12/01/z.jsonl`,
      `${ROOT}/2026/12/02/a.jsonl`,
      `${ROOT}/2026/12/02/b.jsonl`
    ]);
  });
});
