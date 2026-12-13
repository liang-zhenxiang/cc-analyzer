import { useCallback, useEffect, useMemo, useState } from "react";
import { useBridges } from "../../api/bridges";
import {
  codexSessionsRoot,
  listCodexSessionFiles,
  type CodexSessionFile
} from "../sessions/codexScanner";
import { parseCodexRolloutAsync } from "../sessions/parseCodexRollout";
import { codexParseCacheFor } from "./codexParseCache";
import {
  buildCodexSessionSummaries,
  CODEX_SESSION_WINDOW_DAYS,
  CODEX_SESSIONS_LIMIT,
  codexSessionWindowStart,
  type CodexSessionSource,
  type CodexSessionSummary
} from "./codexSessions";

/**
 * Codex 会话列表的按需扫描（Issue #489）。
 *
 * 只在面板挂载时运行——用量页本身已经有自己的 Codex 扫描，这里不为一个
 * 默认收起的入口再扫一遍全历史。扫描复用同一套发现 / 解析 / 磁盘缓存：
 *
 * - 按 `mtime ≥ 窗口起点` 收窄，最多读最近 `CODEX_SESSIONS_LIMIT` 个文件；
 * - 命中 `codexParseCacheFor` 的条目不重读文件；
 * - 每批 8 个文件并发读取，但**真实的失败都静默**（Codex 是旁路来源）；
 * - 卸载 / 重试时丢弃进行中的结果，不再向已卸载的面板写 state。
 *
 * 唯一会进入错误态的是**整条扫描起不来**（例如 `homeDir()` 抛错）。目录
 * 不存在 / 单个文件读不动仍按「没有数据」处理，与页面其它 Codex 路径一致。
 */

const READ_CONCURRENCY = 8;

export type CodexSessionsState = {
  sessions: CodexSessionSummary[];
  scanning: boolean;
  done: number;
  total: number;
  error: boolean;
  retry: () => void;
};

export function useCodexSessions({
  now,
  windowDays = CODEX_SESSION_WINDOW_DAYS
}: {
  /** 只用于「窗口」判定；缺省取扫描开始时刻。 */
  now?: number;
  windowDays?: number;
} = {}): CodexSessionsState {
  const { fs } = useBridges();
  const cache = useMemo(() => codexParseCacheFor(fs), [fs]);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<Omit<CodexSessionsState, "retry">>({
    sessions: [],
    scanning: true,
    done: 0,
    total: 0,
    error: false
  });

  const retry = useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const scannedAt = now ?? Date.now();
    const windowStart = codexSessionWindowStart(scannedAt, windowDays);

    const publish = (sessions: CodexSessionSummary[], done: number, total: number) => {
      if (cancelled) return;
      setState({
        sessions,
        scanning: done < total,
        done,
        total,
        error: false
      });
    };

    const scan = async () => {
      if (!cancelled) {
        setState({ sessions: [], scanning: true, done: 0, total: 0, error: false });
      }

      try {
        await cache.load();
        const root = await codexSessionsRoot(fs);
        const files = await listCodexSessionFiles(fs, root);
        if (cancelled) return;

        // 最近的先读；窗口外的文件连 stat 之后都不再打开。
        const targeted = files
          .filter((file) => file.mtimeMs >= windowStart)
          .slice(0, CODEX_SESSIONS_LIMIT);
        const total = targeted.length;
        publish([], 0, total);

        const sources: CodexSessionSource[] = [];
        let done = 0;
        for (let start = 0; start < targeted.length; start += READ_CONCURRENCY) {
          const batch = targeted.slice(start, start + READ_CONCURRENCY);
          const parsed = await Promise.all(batch.map((file) => readOne(file)));
          if (cancelled) return;

          for (const source of parsed) {
            if (source) sources.push(source);
          }
          done += batch.length;
          // 每批发布一次：已解析的会话先出现在列表里，进度继续走。
          publish(buildCodexSessionSummaries(sources, scannedAt, windowDays), done, total);
        }

        if (cancelled) return;
        publish(
          buildCodexSessionSummaries(sources, scannedAt, windowDays),
          total,
          total
        );
        // 缓存落盘不参与「读完了」的等待；失败由 store 自己吞掉。
        void cache.persist();
      } catch {
        if (!cancelled) {
          setState({ sessions: [], scanning: false, done: 0, total: 0, error: true });
        }
      }
    };

    async function readOne(file: CodexSessionFile): Promise<CodexSessionSource | null> {
      const cached = cache.get(file.path, file.mtimeMs, file.sizeBytes);
      if (cached) {
        return { path: file.path, mtimeMs: file.mtimeMs, rollout: cached };
      }
      try {
        // 与用量页同一条路径：优先让 Rust 侧只回传三类记录行，老宿主回退整文件。
        const text = fs.readCodexTokenLines
          ? await fs.readCodexTokenLines(file.path)
          : await fs.readText(file.path);
        const rollout = await parseCodexRolloutAsync(text);
        cache.set(file.path, file.mtimeMs, file.sizeBytes, rollout);
        return { path: file.path, mtimeMs: file.mtimeMs, rollout };
      } catch {
        // 单个 rollout 读不动 / 解析失败只是「这个会话看不到」。
        return null;
      }
    }

    void scan();

    return () => {
      cancelled = true;
    };
    // `now` 是面板打开那一刻的窗口锚点，故意不进入依赖：读数时钟每 30 秒
    // 跳一次不应触发整段重扫；重新扫描只由「重试」驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cache, fs, windowDays, attempt]);

  return { ...state, retry };
}
