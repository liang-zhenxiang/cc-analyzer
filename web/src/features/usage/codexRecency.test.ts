import { describe, expect, it } from "vitest";
import type { CodexSessionFile } from "../sessions/codexScanner";
import {
  CODEX_RECENT_WINDOW_MS,
  sortCodexFilesNewestFirst,
  splitCodexFilesByRecency
} from "./codexRecency";

const DAY_MS = 24 * 60 * 60 * 1000;
const SCAN_STARTED_AT = 1_800_000_000_000;
const CUTOFF = SCAN_STARTED_AT - CODEX_RECENT_WINDOW_MS;

function file(name: string, mtimeMs: number): CodexSessionFile {
  return { path: `/home/tester/.codex/sessions/${name}.jsonl`, mtimeMs, sizeBytes: 10 };
}

describe("splitCodexFilesByRecency", () => {
  it("把 90 天窗口定成固定毫秒口径", () => {
    expect(CODEX_RECENT_WINDOW_MS).toBe(90 * DAY_MS);
  });

  it("mtime 恰好在边界算近期，边界前 1ms 算历史，后 1ms 算近期", () => {
    const exact = file("exact", CUTOFF);
    const before = file("before", CUTOFF - 1);
    const after = file("after", CUTOFF + 1);

    const { recentFiles, historyFiles } = splitCodexFilesByRecency(
      [before, exact, after],
      SCAN_STARTED_AT
    );

    expect(recentFiles.map((item) => item.path)).toEqual([
      after.path,
      exact.path
    ]);
    expect(historyFiles.map((item) => item.path)).toEqual([before.path]);
  });

  it("窗口起点以传入的 scanStartedAt 为准，不随后续时间漂移", () => {
    const atCutoff = file("at-cutoff", CUTOFF);
    const justBefore = file("just-before", CUTOFF - 1);

    // 同一个 scanStartedAt 下反复拆分，结果稳定；换成更晚的扫描起点后，
    // 原本恰在边界的文件落进历史——证明口径只取决于扫描起点。
    expect(splitCodexFilesByRecency([atCutoff], SCAN_STARTED_AT).recentFiles).toHaveLength(1);
    expect(
      splitCodexFilesByRecency([atCutoff], SCAN_STARTED_AT + 1).recentFiles
    ).toHaveLength(0);
    expect(
      splitCodexFilesByRecency([justBefore], SCAN_STARTED_AT + 1).recentFiles
    ).toHaveLength(0);
  });

  it("近期与历史都按 mtime 降序，同 mtime 用路径码点升序稳定排序", () => {
    const sameA = file("tie-a", CUTOFF + 10);
    const sameB = file("tie-b", CUTOFF + 10);
    const newer = file("newer", CUTOFF + 20);
    const oldTieA = file("old-a", CUTOFF - 10);
    const oldTieB = file("old-b", CUTOFF - 10);
    const oldest = file("oldest", CUTOFF - 20);

    // 故意打乱输入顺序，验证函数自己排序而不依赖调用方。
    const { recentFiles, historyFiles } = splitCodexFilesByRecency(
      [oldTieB, sameB, oldest, newer, oldTieA, sameA],
      SCAN_STARTED_AT
    );

    expect(recentFiles.map((item) => item.path)).toEqual([
      newer.path,
      sameA.path,
      sameB.path
    ]);
    expect(historyFiles.map((item) => item.path)).toEqual([
      oldTieA.path,
      oldTieB.path,
      oldest.path
    ]);
  });

  it("未来 mtime 也归近期，不会掉出第一段", () => {
    const future = file("future", SCAN_STARTED_AT + DAY_MS);
    const { recentFiles, historyFiles } = splitCodexFilesByRecency(
      [future],
      SCAN_STARTED_AT
    );
    expect(recentFiles).toEqual([future]);
    expect(historyFiles).toEqual([]);
  });

  it("sortCodexFilesNewestFirst 不修改入参", () => {
    const input = [file("old", 1), file("new", 2)];
    const sorted = sortCodexFilesNewestFirst(input);
    expect(sorted.map((item) => item.path)).toEqual([input[1]!.path, input[0]!.path]);
    expect(input.map((item) => item.path)).toEqual([
      file("old", 1).path,
      file("new", 2).path
    ]);
  });
});
