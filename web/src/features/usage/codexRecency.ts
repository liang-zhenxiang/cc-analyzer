import type { CodexSessionFile } from "../sessions/codexScanner";

/**
 * Codex 扫描的「近期 / 历史」拆分（Issue #539）。
 *
 * 第一段只扫最近 90 天的 rollout，先发布首屏；更早的文件留给后台补全
 * （`backfillCodexHistory`）。窗口口径是**固定毫秒**而不是本地日历日：
 * `mtimeMs >= scanStartedAt - 90 天` 归「近期」（含边界），其余归「历史」。
 * `scanStartedAt` 在整趟扫描内固定，补全时的墙钟漂移不影响拆分结果。
 */
export const CODEX_RECENT_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * 按 mtime 降序排列 Codex rollout 文件；同一 mtime 用路径码点升序做
 * tie-break（与 `listCodexSessionFiles` 同一规则，不依赖 locale）。
 *
 * 列文件的实现已经排过一次，这里仍显式排序：拆分口径不应依赖调用方的
 * 返回顺序，同 mtime 的文件在任何输入顺序下都必须落到同一批次。
 */
export function sortCodexFilesNewestFirst(
  files: readonly CodexSessionFile[]
): CodexSessionFile[] {
  return [...files].sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

export type CodexFileSplit = {
  /** 近期文件（含边界），按 mtime 降序。 */
  recentFiles: CodexSessionFile[];
  /** 更早的历史文件，按 mtime 降序。 */
  historyFiles: CodexSessionFile[];
};

/**
 * 按扫描起点把列到的 Codex 文件切成「近期」与「历史」。
 *
 * `mtimeMs >= cutoff` 算近期（**含边界**）：`cutoff = scanStartedAt - windowMs`。
 * 边界前后 1ms 因此分别落进近期 / 历史，且整趟扫描内不会因时间流逝改判。
 */
export function splitCodexFilesByRecency(
  files: readonly CodexSessionFile[],
  scanStartedAt: number,
  windowMs: number = CODEX_RECENT_WINDOW_MS
): CodexFileSplit {
  const cutoff = scanStartedAt - windowMs;
  const recentFiles: CodexSessionFile[] = [];
  const historyFiles: CodexSessionFile[] = [];
  for (const file of sortCodexFilesNewestFirst(files)) {
    if (file.mtimeMs >= cutoff) recentFiles.push(file);
    else historyFiles.push(file);
  }
  return { recentFiles, historyFiles };
}
