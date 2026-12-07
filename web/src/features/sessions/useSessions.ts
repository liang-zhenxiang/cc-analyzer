import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SessionRepository, type MetadataScanProgress } from "./sessionRepository";
import type { SessionMeta } from "./metadataCache";
import { useBridges } from "../../api/bridges";

/**
 * 每个 `SessionMeta` 字段都必须出现在这里；新增字段而忘了同步时，`satisfies`
 * 会让编译失败。`sameSession` 直接遍历这份清单，所以「清单里列了、比较里
 * 漏了」也不可能发生——这份清单就是比较的唯一来源。
 *
 * `facts` 仍按引用：它是索引批次新造的对象，引用变了就该更新。
 */
export const SAME_SESSION_FIELDS = {
  path: true,
  projectLabel: true,
  mtimeMs: true,
  sizeBytes: true,
  hasRecords: true,
  metadataStatus: true,
  sessionId: true,
  cwd: true,
  gitBranch: true,
  customTitle: true,
  agentName: true,
  aiTitle: true,
  userPrompt: true,
  facts: true,
  archived: true
} satisfies Record<keyof SessionMeta, true>;

/** 字段名只在模块加载时取一次，比较热路径不重复分配数组。 */
const SAME_SESSION_KEYS = Object.keys(SAME_SESSION_FIELDS) as (keyof SessionMeta)[];

/** 逐字段比较（比较哪些字段见 `SAME_SESSION_FIELDS`）。 */
function sameSession(a: SessionMeta, b: SessionMeta): boolean {
  for (const key of SAME_SESSION_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export function replaceSessions(
  current: SessionMeta[],
  updates: SessionMeta[]
): SessionMeta[] {
  const byPath = new Map(updates.map((session) => [session.path, session]));
  let changed = false;
  const next = current.map((session) => {
    const update = byPath.get(session.path);
    if (update === undefined || sameSession(session, update)) return session;
    changed = true;
    return update;
  });
  // 内容等价时保留原数组引用：`useUsageOverview` 的 scanTarget 是 memo 在
  // sessions 引用上的；空批次换引用会无谓地清空并重扫整批会话。
  return changed ? next : current;
}

function mergeScannedSessions(
  current: SessionMeta[],
  scanned: SessionMeta[],
  importedPaths: ReadonlySet<string>
): SessionMeta[] {
  const scannedPaths = new Set(scanned.map((session) => session.path));
  const imported = current.filter(
    (session) => importedPaths.has(session.path) && !scannedPaths.has(session.path)
  );
  return [...imported, ...scanned];
}

export function useSessions() {
  const bridges = useBridges();
  const repository = useMemo(() => new SessionRepository(bridges), [bridges]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<MetadataScanProgress | null>(null);
  const refreshIdRef = useRef(0);
  const importedPathsRef = useRef(new Set<string>());
  const refresh = useCallback(async () => {
    const requestId = ++refreshIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const scannedSessions = await repository.listSessions();
      if (refreshIdRef.current !== requestId) return;
      setSessions((current) =>
        mergeScannedSessions(current, scannedSessions, importedPathsRef.current)
      );

      const completed = await repository.completeMetadata(scannedSessions, (update) => {
        if (refreshIdRef.current !== requestId) return;
        setSessions((current) => replaceSessions(current, update.batch));
        setProgress(update);
      });
      if (refreshIdRef.current !== requestId) return;
      setSessions((current) => replaceSessions(current, completed));
    } catch (cause) {
      if (refreshIdRef.current === requestId) {
        setError(`扫描会话列表失败: ${String(cause)}`);
      }
    } finally {
      if (refreshIdRef.current === requestId) {
        setLoading(false);
        setProgress(null);
      }
    }
  }, [repository]);

  /**
   * 懒补筛选事实（G2）：用户第一次展开筛选条件栏时调用。
   *
   * 不放在 `refresh` 里一起跑——事实要读全量文本，而元数据只用前 256KB；
   * 混进首屏会让「一个文件读不动」拖住整块列表（既有扫描测试用永不 resolve
   * 的 `readText` 盯着这条不变量）。索引进度与扫描进度共用同一行状态。
   */
  const indexingRef = useRef(false);
  const indexFacts = useCallback(async () => {
    if (indexingRef.current) return;
    const targets = sessions.filter(
      (session) => session.metadataStatus === "complete" && session.facts === undefined
    );
    if (targets.length === 0) return;
    indexingRef.current = true;
    try {
      const enriched = await repository.enrichFacts(targets, (update) => {
        setSessions((current) => replaceSessions(current, update.batch));
        setProgress(update);
      });
      setSessions((current) => replaceSessions(current, enriched));
    } catch {
      // 单会话失败已在 enrichFacts 里降级；这里只兜住整体异常。
    } finally {
      indexingRef.current = false;
      setProgress(null);
    }
  }, [repository, sessions]);

  const importPath = useCallback(async (path: string) => {
    try {
      const imported = await repository.importSession(path);
      importedPathsRef.current.add(imported.path);
      setSessions((current) => [
        imported,
        ...current.filter((session) => session.path !== imported.path)
      ]);
    } catch (cause) {
      setError(`导入会话失败: ${String(cause)}`);
    }
  }, [repository]);

  useEffect(() => {
    void refresh();
    const unlisten = bridges.events.onSessionImport((path) => void importPath(path));
    return () => {
      void unlisten.then((dispose) => dispose());
    };
  }, [bridges.events, refresh, importPath]);

  return { sessions, loading, error, progress, refresh, importPath, indexFacts };
}
