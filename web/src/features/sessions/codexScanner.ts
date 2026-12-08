import type { DirEntry, FsBridge } from "../../api/types";
import { joinPath } from "../../lib/path";

/**
 * Codex 会话文件发现（Issue #445）。
 *
 * Codex CLI 把 rollout 放在 `<home>/.codex/sessions/YYYY/MM/DD/*.jsonl`。这里
 * 只负责**列文件**，不解析内容；解析在 `parseCodexRollout.ts`。
 *
 * 用户可能没装 Codex——目录不存在、权限不足、中途某个子目录读不动，都按
 * 「没有这个来源」静默跳过。这个模块**从不抛错**：Codex 是旁路来源，它不能
 * 让 Claude 侧的扫描失败或变慢。
 */

export type CodexSessionFile = {
  path: string;
  mtimeMs: number;
  sizeBytes: number;
};

/** 目录层级保护：正常布局是 sessions/YYYY/MM/DD（4 层），留足余量即可。 */
export const MAX_CODEX_SCAN_DEPTH = 6;

/** `<home>/.codex/sessions` 的绝对路径。homeDir 失败时由调用方兜底。 */
export async function codexSessionsRoot(fs: FsBridge): Promise<string> {
  return joinPath(await fs.homeDir(), ".codex", "sessions");
}

/**
 * 递归列出 `root` 下的 `*.jsonl`。读不动的目录 / 文件直接跳过，不向上抛。
 *
 * 返回按 `mtimeMs` 降序（Issue #462）：最近的会话先解析，发布批次里也排在
 * 最前；全历史仍会被扫描（年报 / 里程碑需要），不按时间裁剪。
 *
 * 同一 mtime 用路径码点升序做 tie-break：`readDir` 的返回次序由文件系统
 * 决定，不稳定；没有这个兜底，相同 mtime 的文件在不同扫描之间会换位
 * （进度计数与发布批次因此会抖）。用码点比较而不是 `localeCompare`：后者
 * 随运行环境的 locale 变化，同一份目录在不同机器上可能给出不同顺序。
 */
export async function listCodexSessionFiles(
  fs: FsBridge,
  root: string
): Promise<CodexSessionFile[]> {
  const files: CodexSessionFile[] = [];

  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > MAX_CODEX_SCAN_DEPTH) return;

    let entries: DirEntry[];
    try {
      entries = await fs.readDir(directory);
    } catch {
      // 目录不存在（ENOENT）或不可读（EACCES）都只是「这个来源没有数据」。
      return;
    }

    for (const entry of entries) {
      if (entry.is_dir) {
        await visit(joinPath(directory, entry.name), depth + 1);
        continue;
      }
      if (!entry.is_file || !entry.name.toLowerCase().endsWith(".jsonl")) continue;

      const path = joinPath(directory, entry.name);
      try {
        const stat = await fs.stat(path);
        if (!stat.is_file) continue;
        files.push({ path, mtimeMs: stat.mtime_ms, sizeBytes: stat.size });
      } catch {
        // 单个文件 stat 失败不拖垮其余文件。
      }
    }
  }

  await visit(root, 0);
  return files.sort((a, b) => {
    // 最近的先出；mtime 相同（同一批写入 / 粗粒度文件系统）时退回路径排序，
    // 保证同一份目录每次扫描都产出同一顺序。
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}
