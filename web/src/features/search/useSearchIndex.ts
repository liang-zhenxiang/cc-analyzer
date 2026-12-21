import { useEffect, useState } from "react";
import { useBridges } from "../../api/bridges";
import { useSessions } from "../sessions/useSessions";
import { useSessionNotes } from "../sessions/sessionNotes";
import { parseJsonlTextAsync } from "../sessions/parseJsonl";
import { sharedSessionParseCache } from "../sessions/sessionParseCache";
import { sharedSearchIndex } from "./searchIndex";

/** Publish batches like the usage scan does — per-session setState is O(n²). */
const PUBLISH_EVERY = 8;

/**
 * Progressively fills the shared search index behind the palette. Reuses the
 * shared parse cache, so a session the usage dashboard already parsed is not
 * parsed again — the two features split one parse bill.
 *
 * 备注与标签（Issue #523）不来自解析缓存，而是订阅 `useSessionNotes()`：
 * 修改 / 清除后立刻重建 `note` 条目，清除后的旧文本不会再命中。
 *
 * Fire-and-forget by design: the palette answers with whatever is indexed and
 * shows how much is still pending.
 */
export function useSearchIndex(): {
  indexed: number;
  total: number;
  entries: number;
  /** 备注状态每变一次就 +1：条目数不变（改备注文本）时也逼查询重算。 */
  notesRevision: number;
} {
  const bridges = useBridges();
  const { sessions, loading } = useSessions();
  const { notes } = useSessionNotes();
  const [indexed, setIndexed] = useState(sharedSearchIndex.sessionCount);
  // `indexed` 的分数是会话口径（还剩几个会话没搜过），`entries` 是条目口径
  // （一条记录可能产出两个）——两个数各有各的用途，读数里并存。
  const [entries, setEntries] = useState(sharedSearchIndex.entryCount);
  const [notesRevision, setNotesRevision] = useState(0);
  const scanTarget = loading ? null : sessions;

  // 备注变化先于扫描或晚于扫描都要生效：setNotes 记住最新状态并重建已索引
  // 会话的 note 条目，`add` 则对之后进索引的会话补上条目。
  useEffect(() => {
    sharedSearchIndex.setNotes(notes);
    setIndexed(sharedSearchIndex.sessionCount);
    setEntries(sharedSearchIndex.entryCount);
    // 条目数在「改备注文本」时不变；revision 让查询缓存（useMemo）失效。
    setNotesRevision((value) => value + 1);
  }, [notes]);

  useEffect(() => {
    if (!scanTarget) return;
    let cancelled = false;
    const publish = () => {
      setIndexed(sharedSearchIndex.sessionCount);
      setEntries(sharedSearchIndex.entryCount);
    };
    const scan = async () => {
      const paths = new Set(scanTarget.map((session) => session.path));
      sharedSearchIndex.retain(paths);
      publish();
      for (const session of scanTarget) {
        if (cancelled) return;
        if (sharedSearchIndex.has(session.path)) continue;
        try {
          const cached = sharedSessionParseCache.get(session.path);
          const parsed =
            cached && cached.mtimeMs === session.mtimeMs && cached.sizeBytes === session.sizeBytes
              ? cached.session
              : await parseJsonlTextAsync(await bridges.fs.readText(session.path), session.path);
          if (cancelled) return;
          sharedSearchIndex.add(session, parsed);
        } catch {
          // An unreadable session drops out of the index, not out of the app.
        }
        if (sharedSearchIndex.sessionCount % PUBLISH_EVERY === 0) {
          publish();
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
      publish();
    };
    void scan();
    return () => {
      cancelled = true;
    };
    // bridges is a stable context value; sessions identity changes only on
    // refresh/import, which legitimately restarts the scan (warm cache).
  }, [scanTarget, bridges]);

  return { indexed, total: loading ? 0 : sessions.length, entries, notesRevision };
}
