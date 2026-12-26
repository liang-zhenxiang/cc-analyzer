import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent
} from "react";
import { Button, IconButton } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { ErrorState } from "../../components/ErrorState";
import { Icon } from "../../components/Icon";
import { SegmentedControl, type SegmentedItem } from "../../components/SegmentedControl";
import { Skeleton } from "../../components/Skeleton";
import { TextInput } from "../../components/TextInput";
import { sessionTitle, type SessionMeta } from "./metadataCache";
import { firstMessagePreview } from "./firstMessagePreview";
import { SessionQueryBar } from "./SessionQueryBar";
import { matchesSessionFacts, type SessionQuery } from "../usage/sessionQuery";
import { sortSessions, type SessionSortKey } from "./sessionSort";
import { PinButton } from "./PinButton";
import {
  allSessionTags,
  compactSessionTags,
  sessionNoteHintTitle,
  useSessionNotes,
  type SessionNote
} from "./sessionNotes";
import {
  PINNED_STORAGE_KEY,
  parsePinnedPaths,
  partitionPinned,
  prunePinnedPaths
} from "./pinSessions";
import {
  dateBucketLabel,
  formatBytes,
  formatProjectPath,
  formatRelativeTime
} from "../../lib/format";
import { buildRowOffsets, computeSizedWindow } from "./virtualWindow";
import { useThresholds } from "../settings/thresholds";
import { useFontScale } from "../settings/fontScale";
import styles from "./SessionList.module.css";

type ViewMode = "timeline" | "project";

const VIEW_ITEMS: SegmentedItem<ViewMode>[] = [
  { value: "timeline", label: "时间线" },
  { value: "project", label: "项目" }
];

/** Row heights for the virtualised list at 100%; the CSS scales them by --font-scale. */
const GROUP_ROW_HEIGHT = 32;
/* I8：行高 54 → 72，多一行首条消息预览（--lh-xs 16 + 余量）。这与
   `sessionRow` / `sessionRowWithStatus` 的 CSS 高度是同一份契约，
   SessionList.test.tsx 会逐字比对；改这里必须同步改 CSS。
   带状态行（补全标题中/失败）时再 +18：预览始终渲染，状态行不能顶掉它。 */
const SESSION_ROW_HEIGHT = 72;
const SESSION_ROW_HEIGHT_WITH_STATUS = 90;
/** 目标行不在虚拟窗口内时，等 React 渲染它再聚焦的 rAF 重试上限（约 200ms）。 */
const MAX_FOCUS_RETRIES = 12;

/** 生效条件数（与 SessionQueryBar 的徽标同口径：一个条件算一项）。 */
function activeConditions(query: SessionQuery): number {
  let count = 0;
  if (query.projects && query.projects.length > 0) count += 1;
  if (query.models && query.models.length > 0) count += 1;
  if (query.toolKey !== undefined) count += 1;
  if (query.hasError !== undefined) count += 1;
  if (query.minContextPeak !== undefined) count += 1;
  if (query.minDurationMin !== undefined) count += 1;
  return count;
}

type ListRow =
  | { kind: "group"; key: string; label: string; count: number }
  | { kind: "session"; key: string; session: SessionMeta };

/** Pending/failed metadata adds a status line under the title. */
function hasStatusLine(session: SessionMeta): boolean {
  return session.metadataStatus === "pending" || session.metadataStatus === "failed";
}

/** Newest first, with the path as a stable tie-breaker. */
function compareSessions(a: SessionMeta, b: SessionMeta): number {
  if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
  return a.path.localeCompare(b.path);
}

/**
 * Groups sessions by `keyOf`, sorts each group by recency and orders the groups
 * by their newest session, so the list never depends on scan/import order.
 *
 * H3：组内排序从「只有最近」扩成任意维度——组间仍按各组首条（排序后的
 * 第一条）比较，保持「组的位置由组内最新会话决定」这一时间叙事不动；
 * 置顶组天然只含置顶会话，同样吃 key 的组内排序（见 rows memo）。
 */
function groupSessions(
  items: SessionMeta[],
  keyOf: (session: SessionMeta) => string,
  sortBy: SessionSortKey = "recent",
  getValue: (session: SessionMeta, key: SessionSortKey) => number | null = sessionValueOf
): Array<[string, SessionMeta[]]> {
  const groups = new Map<string, SessionMeta[]>();
  for (const session of items) {
    const key = keyOf(session);
    const bucket = groups.get(key);
    if (bucket) bucket.push(session);
    else groups.set(key, [session]);
  }
  return [...groups.entries()]
    .map(([key, list]) => [key, sortSessions(list, sortBy, getValue)] as [string, SessionMeta[]])
    .sort((a, b) => compareSessions(a[1][0], b[1][0]));
}

const VIEW_STORAGE_KEY = "cca-session-view";
const COLLAPSED_STORAGE_KEY = "cca-session-collapsed";
/** H3：排序键持久化——与视图键同族（cca- 前缀），未知值回落 recent。 */
const SORT_STORAGE_KEY = "cca-session-sort";
/** 置顶会话合成分组的键与标题；与真实分组名/`日期:` 键区分开。 */
const PINNED_GROUP_KEY = "置顶";

/**
 * 排序键的取数（H3）：tokens/messages/tools/errors/durationMs 全部来自
 * `SessionFacts`（索引期一次算好，与 G2 筛选同源）。规格原文写
 * 「durationMs 从 meta 取」，但 facts.durationMs 就是首末记录差（墙钟），
 * 且列表侧唯一现成的取数通道就是 facts——以 facts 为准，不另开一套。
 * facts 缺（未索引）→ null：sortSessions 把 null 排最后，不猜 0。
 */
function sessionValueOf(session: SessionMeta, key: SessionSortKey): number | null {
  if (key === "recent") return session.mtimeMs;
  const facts = session.facts;
  if (!facts) return null;
  switch (key) {
    case "tokens":
      // facts 没有 token 总量字段——ctxPeak（input+cacheCreation+cacheRead
      // 的最大值）是列表侧最接近「这个会话有多大」的读数，注释写明代用。
      return facts.ctxPeak;
    case "durationMs":
      return facts.durationMs;
    case "messages":
      return facts.messages;
    case "tools":
      return facts.tools.length;
    case "errors":
      return facts.errors;
    default:
      return null;
  }
}

/** H3 排序选项：value 与 SessionSortKey 一一对应，label 逐字来自规格 §4.3。 */
const SORT_ITEMS: Array<{ value: SessionSortKey; label: string }> = [
  { value: "recent", label: "最近时间" },
  { value: "tokens", label: "Token 最多" },
  { value: "durationMs", label: "时长最长" },
  { value: "messages", label: "消息最多" },
  { value: "tools", label: "工具调用最多" },
  { value: "errors", label: "错误最多" }
];

/** 六键之外（旧版本残留/手改 localStorage）回落 recent，不抛错。 */
function readStoredSort(): SessionSortKey {
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY);
    return SORT_ITEMS.some((item) => item.value === raw) ? (raw as SessionSortKey) : "recent";
  } catch {
    return "recent";
  }
}

function readStoredView(): ViewMode {
  try {
    return localStorage.getItem(VIEW_STORAGE_KEY) === "project" ? "project" : "timeline";
  } catch {
    return "timeline";
  }
}

function readStoredCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function readStoredPinned(): Set<string> {
  try {
    return new Set(parsePinnedPaths(localStorage.getItem(PINNED_STORAGE_KEY)));
  } catch {
    // localStorage 不可用（隐私模式/配额）时置顶退回「本次会话为空」。
    return new Set();
  }
}

export function SessionList({
  sessions,
  selected,
  loading,
  error,
  errorShownElsewhere = false,
  progress,
  onEnsureFacts,
  bleedCounts,
  onSelect,
  onOpenBleed,
  onRefresh,
  searchFocusRequest = 0,
  onSearchFocusHandled
}: {
  sessions: SessionMeta[];
  selected: SessionMeta | null;
  loading: boolean;
  error: string | null;
  /**
   * 这次失败已经由调用方在别处（主区整页）说明过了。
   *
   * 只影响那一条告警条要不要画——`error` 仍然是事实，空态照样因此不出现。
   * 一次失败只在一个地方说：两处同时报同一条错，用户会先问「为什么说两遍」。
   */
  errorShownElsewhere?: boolean;
  progress?: { done: number; total: number } | null;
  /** 第一次展开筛选条件栏时补索引事实（G2，懒加载；可选）。 */
  onEnsureFacts?: () => void;
  /**
   * 每个会话的压缩次数，键是 `SessionMeta.path`。
   *
   * **三态，不要折叠**：`undefined` = 还没算出来（懒加载仍在跑）或读取失败，
   * `0` = 算出来确实是「没有压缩」，`> 0` = 压缩了多少次。
   *
   * `undefined` 与 `0` 在数据层是不同的值，即便两者眼下都不渲染徽章：
   * 合并它们等于把「不知道」说成「没有」，而这两件事对用户的含义相反——
   * 将来要显示「检查中」时，折叠过的类型就再也分不出来了。
   *
   * 数字必须来自 `buildBleedReport(parsed).compactionCount`，与详情页同源；
   * 列表侧**不许**自己数一遍压缩事件（那就是第二套口径）。
   */
  bleedCounts?: ReadonlyMap<string, number | undefined>;
  onSelect: (session: SessionMeta) => void;
  /** 打开该会话并切到「出血点」标签；缺省时徽章退化为普通选中。 */
  onOpenBleed?: (session: SessionMeta) => void;
  onRefresh: () => void;
  /**
   * 全局 `/` 快捷键的聚焦请求（Issue #527）：nonce 递增即聚焦搜索框并
   * `select()` 已有文本。用 nonce 而不是布尔值，才能连续按 `/` 反复聚焦；
   * 由 AppShell 持有，切页时 SessionList 才挂载也照样在挂载后消费。
   */
  searchFocusRequest?: number;
  /** 聚焦完成后回报 nonce，AppShell 据此把请求清零，避免下次挂载误聚焦。 */
  onSearchFocusHandled?: (nonce: number) => void;
}) {
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  // 标签筛选只在本次会话内有效（与 G2 条件同款）；无可用标签时控件不渲染。
  const [tagFilter, setTagFilter] = useState("");
  const { notes: notesByPath } = useSessionNotes();
  // G2 条件只在本次会话内有效：它们描述「我现在想找什么」，不是长期偏好。
  const [query, setQuery] = useState<SessionQuery>({});
  const [view, setView] = useState<ViewMode>(readStoredView);
  const [sortBy, setSortBy] = useState<SessionSortKey>(readStoredSort);
  const [collapsed, setCollapsed] = useState<Set<string>>(readStoredCollapsed);
  const [pinned, setPinned] = useState<Set<string>>(readStoredPinned);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // 键盘导航跳到窗口外的行时，等目标行渲染出来再 focus()（Issue #547）。
  const pendingFocusRef = useRef<{ index: number; path: string } | null>(null);
  const focusRetryRef = useRef<number | null>(null);
  const { logWindowRows } = useThresholds();
  // 行高按界面字号缩放；CSS 侧同乘 --font-scale，两边必须逐档一致。
  const fontScale = useFontScale();
  const groupRowHeight = Math.round(GROUP_ROW_HEIGHT * fontScale);
  const sessionRowHeight = Math.round(SESSION_ROW_HEIGHT * fontScale);
  const sessionRowHeightWithStatus = Math.round(SESSION_ROW_HEIGHT_WITH_STATUS * fontScale);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, view);
    } catch {
      // localStorage may be unavailable; the view still works for this session.
    }
  }, [view]);

  useEffect(() => {
    try {
      localStorage.setItem(SORT_STORAGE_KEY, sortBy);
    } catch {
      // 排序偏好写不进存储：本次会话仍按所选键排，下次进来回落 recent。
    }
  }, [sortBy]);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...collapsed]));
    } catch {
      // ignore
    }
  }, [collapsed]);

  useEffect(() => {
    try {
      localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify([...pinned]));
    } catch {
      // 置顶是便利功能：写不进存储也不影响本次会话的使用。
    }
  }, [pinned]);

  // 全局 `/` 的落点（Issue #527）：AppShell 发来 nonce，这里等输入框真正挂载
  // 后聚焦并全选。从别的标签页按 `/` 时页面是懒加载的，这个 effect 会在
  // SessionList 挂载后才第一次跑，因此不需要轮询；AppShell 另有超时兜底。
  useEffect(() => {
    if (searchFocusRequest === 0) return;
    const input = searchInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
    onSearchFocusHandled?.(searchFocusRequest);
  }, [searchFocusRequest, onSearchFocusHandled]);

  function toggleGroup(label: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  }

  function togglePin(path: string) {
    setPinned((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  const queryActive = activeConditions(query);

  // 当前会话列表里出现过的标签（只统计列表内的路径，已删除会话的残留标签不进下拉）。
  const availableTags = useMemo(
    () => allSessionTags(notesByPath, sessions.map((session) => session.path)),
    [notesByPath, sessions]
  );

  useEffect(() => {
    if (tagFilter !== "" && !availableTags.includes(tagFilter)) setTagFilter("");
  }, [availableTags, tagFilter]);

  const filtered = useMemo(() => {
    const needle = search.toLowerCase().trim();
    return sessions
      .filter((session) => {
        const note = notesByPath[session.path];
        if (tagFilter !== "" && !(note?.tags.includes(tagFilter) ?? false)) return false;
        if (needle) {
          const matchesSession =
            session.path.toLowerCase().includes(needle) ||
            (session.sessionId ?? "").toLowerCase().includes(needle) ||
            (session.cwd ?? "").toLowerCase().includes(needle);
          const matchesNote =
            note !== undefined &&
            (note.note.toLowerCase().includes(needle) ||
              note.tags.some((tag) => tag.toLowerCase().includes(needle)));
          if (!matchesSession && !matchesNote) return false;
        }
        // 没有条件时，未索引会话照常显示（它只是还不能被筛）；有条件时，
        // 没有事实就没有证据——不参与，也不假装它不匹配。
        if (queryActive === 0) return true;
        if (!session.facts) return false;
        return matchesSessionFacts({ projectLabel: session.projectLabel, facts: session.facts }, query);
      })
      .sort(compareSessions);
  }, [sessions, search, query, queryActive, notesByPath, tagFilter]);

  // 置顶只是把已排序的结果稳定地提到最前；两种视图（时间线/项目）都先
  // 在置顶组里出现，再从各自的剩余会话里分组。置顶组内也按所选维度排
  // （§2-⑦：置顶是用户意图，排序是观察口径，两者不冲突）。
  const ordered = useMemo(
    () => partitionPinned(filtered, (session) => pinned.has(session.path)),
    [filtered, pinned]
  );
  const pinnedSessions = useMemo(
    () => sortSessions(ordered.filter((session) => pinned.has(session.path)), sortBy, sessionValueOf),
    [ordered, pinned, sortBy]
  );
  const unpinnedSessions = useMemo(
    () => ordered.filter((session) => !pinned.has(session.path)),
    [ordered, pinned]
  );

  const grouped = useMemo(
    () => groupSessions(unpinnedSessions, (session) => session.cwd ?? session.projectLabel, sortBy),
    [unpinnedSessions, sortBy]
  );

  const timelineGroups = useMemo(
    () => groupSessions(unpinnedSessions, (session) => dateBucketLabel(session.mtimeMs), sortBy),
    [unpinnedSessions, sortBy]
  );

  // §4.3 空态行：选了非 recent 维度但**当前列表里没有任何会话给得出该读数**
  // （全部未索引）时，说明一句「先按时间排」——列表本体照常显示，不空白。
  // 有一个给得出就不用说：缺读数的行已经单独垫底，读数本身是有效的。
  const sortHintVisible =
    sortBy !== "recent" &&
    filtered.length > 0 &&
    filtered.every((session) => sessionValueOf(session, sortBy) === null);

  // 扫描结果里已经没有的会话（被删除/移动）不该永远占着置顶位。
  const knownPaths = useMemo(
    () => new Set(sessions.map((session) => session.path)),
    [sessions]
  );

  useEffect(() => {
    if (sessions.length === 0) return;
    setPinned((current) => {
      const next = prunePinnedPaths(current, knownPaths);
      return next.size === current.size ? current : next;
    });
  }, [knownPaths, sessions.length]);

  // Collapse keys of groups that no longer exist (deleted projects, older date
  // buckets) would otherwise pile up in localStorage forever. Keys from both
  // views are kept, so searching or switching views never drops a state.
  const knownGroupKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const session of sessions) {
      keys.add(session.cwd ?? session.projectLabel);
      keys.add(`日期:${dateBucketLabel(session.mtimeMs)}`);
    }
    // 置顶组只在有置顶会话时存在；空组消失后折叠键也一并回收。
    if (pinned.size > 0) keys.add(PINNED_GROUP_KEY);
    return keys;
  }, [sessions, pinned.size]);

  useEffect(() => {
    if (sessions.length === 0) return;
    setCollapsed((current) => {
      const next = new Set([...current].filter((key) => knownGroupKeys.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [knownGroupKeys, sessions.length]);

  // Collapsed groups drop their sessions entirely, so one flat row list can be
  // windowed without splitting groups across the scroll container.
  const rows = useMemo<ListRow[]>(() => {
    const list: ListRow[] = [];
    if (pinnedSessions.length > 0) {
      list.push({
        kind: "group",
        key: PINNED_GROUP_KEY,
        label: PINNED_GROUP_KEY,
        count: pinnedSessions.length
      });
      if (!collapsed.has(PINNED_GROUP_KEY)) {
        for (const session of pinnedSessions) {
          list.push({ kind: "session", key: session.path, session });
        }
      }
    }
    const source = view === "timeline" ? timelineGroups : grouped;
    for (const [label, groupSessions] of source) {
      const key = view === "timeline" ? `日期:${label}` : label;
      list.push({ kind: "group", key, label, count: groupSessions.length });
      if (collapsed.has(key)) continue;
      for (const session of groupSessions) {
        list.push({ kind: "session", key: session.path, session });
      }
    }
    return list;
  }, [collapsed, grouped, pinnedSessions, timelineGroups, view]);

  const virtualize = rows.length > logWindowRows;
  const offsets = useMemo(
    () =>
      buildRowOffsets(
        rows.map((row) => {
          if (row.kind === "group") return groupRowHeight;
          return hasStatusLine(row.session) ? sessionRowHeightWithStatus : sessionRowHeight;
        })
      ),
    [rows, groupRowHeight, sessionRowHeight, sessionRowHeightWithStatus]
  );
  const window = useMemo(
    () =>
      virtualize
        ? computeSizedWindow({ offsets, scrollTop, viewportHeight })
        : { start: 0, end: rows.length, padTop: 0, padBottom: 0 },
    [offsets, rows.length, scrollTop, viewportHeight, virtualize]
  );
  const visibleRows = virtualize ? rows.slice(window.start, window.end) : rows;

  // 键盘导航的会话集合：按页面实际顺序（置顶组在前、跳过分组头），
  // 折叠 / 筛选 / 搜索 / 标签 / 排序已全部体现在 rows 里。
  const sessionRows = useMemo(
    () =>
      rows.flatMap((row, rowIndex) =>
        row.kind === "session" ? [{ key: row.key, rowIndex }] : []
      ),
    [rows]
  );
  const sessionIndexByPath = useMemo(
    () => new Map(sessionRows.map((row, index) => [row.key, index])),
    [sessionRows]
  );

  const cancelPendingFocus = useCallback(() => {
    pendingFocusRef.current = null;
    if (focusRetryRef.current !== null) {
      globalThis.cancelAnimationFrame(focusRetryRef.current);
      focusRetryRef.current = null;
    }
  }, []);

  const tryFocusSession = useCallback((index: number): boolean => {
    const element = containerRef.current?.querySelector<HTMLElement>(
      `[data-session-index="${index}"]`
    );
    if (!element) return false;
    element.focus();
    element.scrollIntoView({ block: "nearest" });
    return true;
  }, []);

  function scrollSessionIntoWindow(rowIndex: number) {
    const container = containerRef.current;
    if (!container) return;
    const top = offsets[rowIndex] ?? 0;
    const bottom = offsets[rowIndex + 1] ?? top;
    const height = container.clientHeight || viewportHeight;
    if (height !== viewportHeight) setViewportHeight(height);
    const currentTop = container.scrollTop;
    let nextTop = currentTop;
    if (top < currentTop) {
      // 顶部有 sticky 分组头：向上翻时给它留出高度，目标行才不会被压住。
      nextTop = Math.max(0, top - groupRowHeight);
    } else if (bottom > currentTop + height) {
      nextTop = bottom - height;
    }
    const maxTop = Math.max(0, (offsets[offsets.length - 1] ?? 0) - height);
    nextTop = Math.max(0, Math.min(nextTop, maxTop));
    container.scrollTop = nextTop;
    setScrollTop(nextTop);
  }

  function startFocusRetry(index: number, path: string) {
    pendingFocusRef.current = { index, path };
    if (focusRetryRef.current !== null) {
      globalThis.cancelAnimationFrame(focusRetryRef.current);
      focusRetryRef.current = null;
    }
    let remaining = MAX_FOCUS_RETRIES;
    const attempt = () => {
      focusRetryRef.current = null;
      const pending = pendingFocusRef.current;
      if (!pending || pending.index !== index || pending.path !== path) return;
      if (tryFocusSession(index)) {
        pendingFocusRef.current = null;
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        pendingFocusRef.current = null;
        return;
      }
      focusRetryRef.current = globalThis.requestAnimationFrame(attempt);
    };
    focusRetryRef.current = globalThis.requestAnimationFrame(attempt);
  }

  function moveFocusTo(index: number) {
    const target = sessionRows[index];
    if (!target) return;
    cancelPendingFocus();
    setFocusedPath(target.key);
    if (tryFocusSession(index)) return;
    // 目标行不在当前虚拟窗口里：先滚过去，等 React 渲染后再聚焦。
    startFocusRetry(index, target.key);
    scrollSessionIntoWindow(target.rowIndex);
  }

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (event.shiftKey || sessionRows.length === 0) return;
      event.preventDefault();
      const currentIndex =
        focusedPath === null ? -1 : (sessionIndexByPath.get(focusedPath) ?? -1);
      // ↓：无焦点会话时进第一个，否则下一个；↑：无焦点会话时进最后一个，否则上一个。
      // 两端钳住不循环，搜索词保持不变。
      let targetIndex: number;
      if (event.key === "ArrowDown") {
        targetIndex =
          currentIndex >= 0 ? Math.min(currentIndex + 1, sessionRows.length - 1) : 0;
      } else {
        targetIndex =
          currentIndex >= 0 ? Math.max(currentIndex - 1, 0) : sessionRows.length - 1;
      }
      moveFocusTo(targetIndex);
      return;
    }
    if (event.key === "Escape") {
      // 空搜索不拦全局 Esc（大屏退出仍归 AppShell）；有搜索词时先清空。
      if (search === "") return;
      event.preventDefault();
      event.stopPropagation();
      cancelPendingFocus();
      setSearch("");
      searchInputRef.current?.focus();
    }
  }

  function onGroupsFocus(event: ReactFocusEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const rowElement = target.closest<HTMLElement>("[data-session-index]");
    if (!rowElement) return;
    const index = Number(rowElement.dataset.sessionIndex);
    const row = sessionRows[index];
    if (row) setFocusedPath(row.key);
  }

  function onGroupsKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest("input, textarea, select, [contenteditable='true']")) return;
    if (event.key === "Escape") {
      // 列表里处理了 Esc 就到此为止：不让 AppShell 同一次按键又退出大屏。
      event.preventDefault();
      event.stopPropagation();
      cancelPendingFocus();
      if (search !== "") setSearch("");
      searchInputRef.current?.focus();
      return;
    }
    const rowElement = target.closest<HTMLElement>("[data-session-index]");
    if (!rowElement) return;
    if (event.shiftKey) return;
    const currentIndex = Number(rowElement.dataset.sessionIndex);
    if (!Number.isInteger(currentIndex) || currentIndex < 0 || sessionRows.length === 0) return;
    let next: number | null = null;
    if (event.key === "ArrowDown") next = Math.min(currentIndex + 1, sessionRows.length - 1);
    else if (event.key === "ArrowUp") next = Math.max(currentIndex - 1, 0);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = sessionRows.length - 1;
    // Enter / Space 留给行本体与行内真按钮；这里只接管 ↑↓ / Home / End。
    if (next === null) return;
    event.preventDefault();
    if (next !== currentIndex) moveFocusTo(next);
  }

  function onSidebarBlur(event: ReactFocusEvent<HTMLElement>) {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setFocusedPath(null);
  }

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    setScrollTop(element.scrollTop);
    setViewportHeight(element.clientHeight || 480);
  }, []);

  // 目标行渲染出来后立即聚焦（窗口滚动触发的 re-render 走这里）。
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    if (tryFocusSession(pending.index)) {
      pendingFocusRef.current = null;
      if (focusRetryRef.current !== null) {
        globalThis.cancelAnimationFrame(focusRetryRef.current);
        focusRetryRef.current = null;
      }
    }
  });

  // 行集合变了（筛选 / 搜索 / 排序 / 折叠 / 置顶）：作废指向旧列表的待聚焦目标。
  useEffect(() => {
    cancelPendingFocus();
  }, [rows, cancelPendingFocus]);

  // 重新筛选后焦点会话若消失，清掉记录，不把焦点落到不存在的行上。
  useEffect(() => {
    if (focusedPath !== null && !sessionIndexByPath.has(focusedPath)) {
      setFocusedPath(null);
    }
  }, [focusedPath, sessionIndexByPath]);

  useEffect(() => () => cancelPendingFocus(), [cancelPendingFocus]);

  // A new view or search means a new list; keep the scroll position honest.
  useEffect(() => {
    cancelPendingFocus();
    setScrollTop(0);
    if (containerRef.current) containerRef.current.scrollTop = 0;
  }, [search, view, tagFilter, cancelPendingFocus]);

  return (
    <aside className={styles.sidebar} aria-label="会话列表" onBlur={onSidebarBlur}>
      <div className={styles.toolbar}>
        <span className={styles.search}>
          <Icon name="search" size={14} className={styles.searchIcon} />
          <TextInput
            ref={searchInputRef}
            data-probe="session-search"
            title="按 / 快速聚焦"
            value={search}
            aria-label="搜索会话"
            placeholder="搜会话 ID 或目录…"
            onFocus={cancelPendingFocus}
            onChange={(event) => {
              cancelPendingFocus();
              setSearch(event.target.value);
            }}
            onKeyDown={onSearchKeyDown}
          />
        </span>
        <IconButton label="刷新会话列表" onClick={onRefresh}>
          <Icon name="refresh" size={14} />
        </IconButton>
      </div>
      <SegmentedControl
        items={VIEW_ITEMS}
        value={view}
        onChange={setView}
        ariaLabel="列表视图"
        variant="equal"
        className={styles.viewTabs}
      />
      {/* H3 排序选择：六键（§4.3）。放视图分段控件之后、筛选栏之前——
          「怎么看」先于「找什么」。native select 自带键盘与读屏语义，
          不自造 listbox。 */}
      <div className={styles.sortField}>
        <span className={styles.sortLabel} id="session-sort-label">
          排序
        </span>
        <select
          className={styles.sortSelect}
          aria-labelledby="session-sort-label"
          data-probe="session-sort"
          value={sortBy}
          onChange={(event) => {
            const next = event.target.value;
            // option 全部来自 SORT_ITEMS，理论上不会进来别的值；再守一道。
            setSortBy(SORT_ITEMS.some((item) => item.value === next) ? (next as SessionSortKey) : "recent");
          }}
        >
          {SORT_ITEMS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      </div>
      {/* 按标签筛选（Issue #514）：只在当前会话里出现过标签时渲染；
          与搜索框、G2 条件取交集。native select 自带键盘与读屏语义。 */}
      {availableTags.length > 0 ? (
        <div className={styles.sortField} data-probe="session-tag-filter">
          <span className={styles.sortLabel} id="session-tag-filter-label">
            标签
          </span>
          <select
            className={styles.sortSelect}
            aria-labelledby="session-tag-filter-label"
            data-probe="session-tag-filter-select"
            value={tagFilter}
            onChange={(event) => setTagFilter(event.target.value)}
          >
            <option value="">全部标签</option>
            {availableTags.map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {sortHintVisible ? (
        <p className={styles.sortHint}>{`这批会话还没有${
          SORT_ITEMS.find((item) => item.value === sortBy)?.label.replace(/最[多长]$/, "") ?? "该维度"
        }读数，先按时间排`}</p>
      ) : null}
      <SessionQueryBar
        sessions={sessions}
        query={query}
        onChange={setQuery}
        onExpand={onEnsureFacts}
      />
      {/* 出错时只说「什么失败了 + 下一步」，原始错误串收进「详情」。
          它过去被直接当成正文渲染，连同 `/Users/…` 与夹具说明一起端到用户面前。 */}
      {error && !errorShownElsewhere ? (
        <ErrorState
          size="inline"
          title="会话列表读取失败"
          hint="确认本机 ~/.claude/projects 可读后重试。"
          detail={error}
          onRetry={onRefresh}
        />
      ) : null}
      {/* 列表还没到 → 骨架（形状说明一切，不留可见文案）。
          这与下方「标题补全进度」是两件事：那个是列表已有、标题在补的**确定型**进度；
          两者可同时出现，互不冲突。 */}
      {loading ? <Skeleton variant="list" rows={6} label="正在加载会话列表" /> : null}
      {progress && progress.total > 0 ? (
        <div className={styles.progress} role="status" aria-label="建立索引进度">
          <span>
            正在建立索引 {progress.done}/{progress.total}
          </span>
          <progress value={progress.done} max={progress.total} />
        </div>
      ) : null}
      {/* 错误与「没有匹配」不能同屏：扫描失败时列表本来就是空的，
          再说「调整搜索词后重试」是在给一个错的建议。 */}
      {!loading && !error && filtered.length === 0 ? (
        queryActive > 0 ? (
          <EmptyState
            title="没有符合全部条件的会话"
            description="试试去掉一个条件，或清空全部筛选。"
            action={
              <Button type="button" variant="secondary" onClick={() => setQuery({})}>
                {`清空 ${queryActive} 个条件`}
              </Button>
            }
          />
        ) : (
          <EmptyState title="没有匹配的会话" description="调整搜索词后重试。" />
        )
      ) : null}

      <div
        className={styles.groups}
        ref={containerRef}
        onScroll={onScroll}
        onKeyDown={onGroupsKeyDown}
        onFocus={onGroupsFocus}
      >
        {virtualize ? <div style={{ height: window.padTop }} aria-hidden="true" /> : null}
        {visibleRows.map((row) =>
          row.kind === "group" ? (
            <div key={row.key} className={styles.groupRow}>
              <button
                type="button"
                className={styles.groupToggle}
                aria-expanded={!collapsed.has(row.key)}
                onClick={() => toggleGroup(row.key)}
              >
                <span aria-hidden="true">{collapsed.has(row.key) ? "▶" : "▼"}</span>
                <strong>{row.label}</strong>
                <span className={styles.groupCount}>{row.count}</span>
              </button>
            </div>
          ) : (
            <div
              key={row.key}
              className={hasStatusLine(row.session) ? styles.sessionRowWithStatus : styles.sessionRow}
            >
              <SessionButton
                session={row.session}
                index={sessionIndexByPath.get(row.key) ?? -1}
                selected={selected?.path === row.session.path}
                bleedCount={bleedCounts?.get(row.session.path)}
                pinned={pinned.has(row.session.path)}
                note={notesByPath[row.session.path]}
                onTogglePin={togglePin}
                onSelect={onSelect}
                onOpenBleed={onOpenBleed}
              />
            </div>
          )
        )}
        {virtualize ? <div style={{ height: window.padBottom }} aria-hidden="true" /> : null}
      </div>
    </aside>
  );
}

/**
 * 副标题的预览源，必须与标题不同源。
 *
 * `sessionTitle` 的兜底链是 customTitle → agentName → aiTitle → userPrompt →
 * projectLabel；没有前三种时标题就是首条用户消息。此时再把同一条消息渲染成
 * 副标题，用户看到的是「跑一下构建脚本 / 跑一下构建脚本」（Issue #339）。
 * 返回 null 表示没有额外信息——调用点整行不渲染，而不是写一句占位。
 */
function previewDistinctFromTitle(session: SessionMeta) {
  const titleSource =
    session.customTitle ?? session.agentName ?? session.aiTitle ?? session.userPrompt ?? null;
  const previewSource = session.userPrompt ?? session.aiTitle ?? null;
  if (previewSource === null || previewSource === titleSource) return null;
  const preview = firstMessagePreview(previewSource);
  // 同源之外再比一次文本：自定义标题恰好等于首条消息时也不该出现两遍。
  if (preview === null || preview.preview === sessionTitle(session)) return null;
  return preview;
}

function SessionButton({
  session,
  index,
  selected,
  bleedCount,
  pinned,
  note,
  onTogglePin,
  onSelect,
  onOpenBleed
}: {
  session: SessionMeta;
  /** 在可导航会话行中的位置（跳过分组头；供列表键盘导航定位，Issue #547）。 */
  index: number;
  selected: boolean;
  /** 压缩次数；`undefined` 表示尚未算出或读取失败，两者都不渲染徽章。 */
  bleedCount: number | undefined;
  /** 是否已置顶；决定图钉实心与 `aria-pressed`。 */
  pinned: boolean;
  /** 本机会话备注；缺省或两者皆空时不渲染行内指示。 */
  note?: SessionNote;
  onTogglePin: (path: string) => void;
  onSelect: (session: SessionMeta) => void;
  onOpenBleed?: (session: SessionMeta) => void;
}) {
  // `0` 与 `undefined` 都不画徽章，但原因不同（「确认没有」vs「还不知道」）。
  // 只渲染 > 0：用「0」占满列表是一条噪音，不是信息。
  const showBleed = typeof bleedCount === "number" && Number.isFinite(bleedCount) && bleedCount > 0;
  // 预览源：用户首条消息优先，其次 AI 标题（老会话可能没有 userPrompt）。
  // 副标题必须提供标题之外的信息：若标题本身就是这段文本（没有 custom/agent/
  // AI 标题时 `sessionTitle` 会兜底到 userPrompt），再写一遍就是 Issue #339
  // 里「标题与副标题完全相同」的渲染 bug。没有额外信息时整行不渲染。
  const preview = previewDistinctFromTitle(session);
  // 行内最多两枚标签；超过两枚时只留第一枚 + 准确余数（如「回归 +3」），
  // 不把标题挤到只剩一两个字，也不必把第二枚 chip 截成「导出…」。
  const { visible: visibleTags, hiddenCount: hiddenTagCount } = compactSessionTags(
    note?.tags ?? []
  );
  return (
    /* 行的本体是 `role="button"` 的 <div>，不是 <button>——因为出血点徽章是一个**真的
       <button>**，而按钮不能嵌按钮（React 会报 validateDOMNesting，HTML 里也是非法结构）。
       把外层降级成 role=button 之后，徽章就可以是货真价实的按钮（自带焦点与激活语义），
       而不必用 role="button" 在一个 <button> 里伪造第二个按钮。
       代价：<div> 没有原生按钮的键盘行为，所以下面手工补齐 Enter / Space。 */
    <div
      role="button"
      tabIndex={0}
      data-session-index={index}
      aria-current={selected}
      title={session.cwd ?? session.path}
      className={styles.sessionButton}
      onClick={() => onSelect(session)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        // Space 在原生按钮上不滚页；这里要显式挡掉默认滚动。
        event.preventDefault();
        onSelect(session);
      }}
    >
      {/* 标题与归档徽标内联在一行，不新增 grid 行——行高 72px 由虚拟滚动镜像。 */}
      <span className={styles.titleLine}>
        <strong>{sessionTitle(session)}</strong>
        {session.archived ? (
          /* `data-archive-badge` 是给真机探针的稳定锚点：徽标文案会改，
             CSS Module 的类名带哈希，只有数据属性两头都不动。 */
          <span className={styles.archiveTag} data-archive-badge title="来自本地归档副本">
            归档<span className={styles.srOnly}>，来自本地归档副本</span>
          </span>
        ) : null}
        {showBleed ? (
          /* 点徽章进「出血点」标签，点行的其余部分照旧打开会话并留在当前标签。
             `data-bleed-badge` 与 `data-archive-badge` 同理，是给真机探针的稳定锚点；
             文案里的数字会变，数据属性不会。
             无 `onOpenBleed` 时**不渲染**它：徽章不再有独立动作，加它只会白添一个 tab 停靠点。 */
          <button
            type="button"
            className={styles.bleedTag}
            data-bleed-badge
            aria-label={`打开出血点标签，${bleedCount} 次压缩`}
            title={`本会话发生 ${bleedCount} 次压缩，打开出血点标签`}
            onClick={(event) => {
              event.stopPropagation();
              if (onOpenBleed) onOpenBleed(session);
              else onSelect(session);
            }}
          >
            {/* 视觉上只说数字，完整含义留给 aria-label——列表一行装不下整句。 */}
            {bleedCount} 次压缩
          </button>
        ) : null}
        {/* Issue #514：标签（最多 2 枚 + `+N`）与「有备注」小指示内联在标题行，
            高度取 --lh-xs、不新增 grid 行——72px 行高与截断策略原样保持。
            完整标签与备注全文进 title，不在列表里铺开。 */}
        {note && (note.tags.length > 0 || note.note !== "") ? (
          <span
            className={styles.noteHint}
            data-probe="session-note-hint"
            title={sessionNoteHintTitle(note)}
          >
            {note.note !== "" ? (
              <span className={styles.noteMark} role="img" aria-label="有备注" title="有备注">
                <svg viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                  <path
                    d="M8.4 1.6 10.4 3.6 4.2 9.8 1.8 10.2 2.2 7.8 8.4 1.6Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
            ) : null}
            {visibleTags.map((tag) => (
              <span key={tag} className={styles.noteTag}>
                {tag}
              </span>
            ))}
            {hiddenTagCount > 0 ? (
              <span className={styles.noteMore}>{`+${hiddenTagCount}`}</span>
            ) : null}
          </span>
        ) : null}
      </span>
      {session.metadataStatus === "pending" ? <small>补全标题中</small> : null}
      {session.metadataStatus === "failed" ? <small>标题提取失败</small> : null}
      {/* I8 首条消息预览：纯文本，**不能**放按钮——行本体已经是 role=button 的 div，
          再嵌一个 <button> 会构成非法结构（出血点徽章为此才把行降级成 div）。
          预览由模型在生成侧脱敏；这里只负责单行省略与「已脱敏」记号。 */}
      {preview ? (
        <span className={styles.preview} data-probe="session-preview" title={preview.preview}>
          <span className={styles.previewText}>{preview.preview}</span>
          {preview.redacted ? (
            <span className={styles.previewShield} role="img" aria-label="已脱敏" title="已脱敏">
              <svg viewBox="0 0 12 12" aria-hidden="true" focusable="false">
                <path
                  d="M6 1.2 10 2.9v3.2c0 2.3-1.6 4.1-4 4.7-2.4-.6-4-2.4-4-4.7V2.9L6 1.2Z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
          ) : null}
        </span>
      ) : null}
      <span className={styles.meta}>
        {formatRelativeTime(session.mtimeMs)} · {formatBytes(session.sizeBytes)} ·{" "}
        {/* 项目名取会话真实 cwd 的末段；没有 cwd 时退回目录名（去掉编码用的前导 `-`）。 */}
        {formatProjectPath(session.projectLabel, session.cwd)}
      </span>
      {/* 置顶开关绝对定位在行右上角，不参与 grid——多一个网格行会把 72px 的行高撑坏。
          它和出血点徽章一样是真按钮，因此行本体保持 role="button" 的 div。 */}
      <PinButton pinned={pinned} onToggle={() => onTogglePin(session.path)} />
    </div>
  );
}
