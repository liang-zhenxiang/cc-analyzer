import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { snippetOf, sharedSearchIndex, type SearchFilter, type SearchHit } from "./searchIndex";
import { parseSearchQueryPrefix } from "./searchSources";
import type { SearchSource } from "./searchSources";
import { useSearchIndex } from "./useSearchIndex";
import { formatProjectPath, formatRelativeTime } from "../../lib/format";
import { addLocalDays, dayStartOf } from "../usage/usageAggregations";
import { useCodexSessions } from "../usage/useCodexSessions";
import { SegmentedControl, type SegmentedItem } from "../../components/SegmentedControl";
import {
  formatSpanLabel,
  projectDisplayNames,
  SearchDistribution,
  type DistributionMode,
  type DistributionSpan
} from "./SearchDistribution";
import {
  addSavedSearch,
  loadSavedSearches,
  removeSavedSearch,
  SAVED_SEARCHES_MAX,
  type SavedSearch
} from "./savedSearches";
import {
  clearSearchHistory,
  loadSearchHistory,
  recordSearchHistory,
  removeSearchHistory,
  type SearchHistoryEntry
} from "./searchHistory";
import styles from "./SearchPalette.module.css";

/** One flat, keyboard-navigable list item: a hit. */
type FlatItem = { hit: SearchHit; sessionPath: string };

/**
 * 七类来源的可见文案。这张表与 `data-source` 一一对应，e2e 与真机门禁按它逐项
 * 对账——文案与数据脱节时先红的是它们，因此这里不允许出现表外的写法。
 */
const SOURCE_LABELS: Record<SearchSource, string> = {
  user: "我",
  assistant: "助手",
  "tool-output": "工具输出",
  "file-path": "文件路径",
  error: "错误",
  note: "备注与标签",
  codex: "Codex 会话"
};

/** 过滤条的档位顺序；`全部` 是快捷开关，不是第八个来源。 */
const SOURCE_ORDER: readonly SearchSource[] = [
  "user",
  "assistant",
  "tool-output",
  "file-path",
  "error",
  "note",
  "codex"
];

/** 时间档位。`all` 是默认档：不改变「⌘K 能搜到一切」的既有承诺。 */
type RangeKey = "7" | "30" | "90" | "all";

const RANGE_LABELS: Record<RangeKey, string> = {
  "7": "近 7 天",
  "30": "近 30 天",
  "90": "近 90 天",
  all: "全部时间"
};

type StatusState = "idle" | "indexing" | "hits" | "zero" | "filtered-zero";

/** 未输入查询时的状态行原文——状态行的唯一权威在规格 §4.1。 */
const STATUS_IDLE = "搜索会话消息、工具输出与文件路径（⌘K 关闭）";

const chipClass = (selected: boolean) =>
  selected ? `${styles.chip} ${styles.chipActive}` : styles.chip;

type CodexIndexState = {
  scanning: boolean;
  done: number;
  total: number;
};

const EMPTY_CODEX_INDEX: CodexIndexState = {
  scanning: false,
  done: 0,
  total: 0
};

/**
 * 按需索引 Codex 会话（Issue #555）：只在浮层打开时挂载，`open` 为 false 时
 * 整个组件卸载、`useCodexSessions` 的扫描随之中止——不会在关闭状态下后台扫描。
 * 扫描口径与 Codex 会话面板一致（近 90 天、最多 200 个、复用磁盘解析缓存）。
 */
function CodexSearchBridge({
  onIndexed
}: {
  onIndexed: (state: CodexIndexState) => void;
}) {
  const { sessions, scanning, done, total } = useCodexSessions({});
  useEffect(() => {
    sharedSearchIndex.setCodexSessions(sessions);
    onIndexed({ scanning, done, total });
  }, [sessions, scanning, done, total, onIndexed]);
  return null;
}

/** 不依赖 ICU 的字典序——项目下拉的顺序在任何平台都一致。 */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * ⌘K palette: full-text search across every project, grouped 项目 → 会话.
 * The reveal contract is the whole point — CCHV's most-complained defect was
 * results that did not navigate anywhere, so Enter lands the user on the
 * record with its detail panel open.
 */
export function SearchPalette({
  open,
  onClose,
  onReveal,
  onRevealCodex,
  initialQuery = null,
  onInitialQueryHandled
}: {
  open: boolean;
  onClose: () => void;
  onReveal: (sessionPath: string, recordId: string | null) => void;
  /**
   * Codex 会话命中（Issue #555）：跳转到用量页并展开该 Codex 会话。缺省时
   * Codex 行不可跳转（不会退回到 `onReveal`，那会把 rollout 路径当成 Claude
   * 会话去打开）。
   */
  onRevealCodex?: (sessionPath: string) => void;
  /**
   * 命令面板「保存的搜索」的预填请求（Issue #549）：nonce 标识一次新请求，
   * 打开时在常规重置之后应用，避免被「打开即清空」的 effect 盖掉。
   */
  initialQuery?: { query: string; nonce: number } | null;
  /** 请求已消费的信号（AppShell 据此把 `initialQuery` 置回 null）。 */
  onInitialQueryHandled?: () => void;
}) {
  const [query, setQuery] = useState("");
  // I7 保存的搜索：列表只在打开时读一次（存储是缓存，坏了按空列表渲染）。
  const [saved, setSaved] = useState<SavedSearch[]>([]);
  // 搜索历史（Issue #571）：同样只在打开时读一次；最近搜索在前。
  const [history, setHistory] = useState<SearchHistoryEntry[]>([]);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  // 本次打开已记录过的查询：外部关闭（不经过 close()）时避免同一查询重复写盘。
  const recordedQueryRef = useRef<string | null>(null);
  const wasOpenRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  // 默认五个来源全选：⌘K 立刻能搜到一切的既有承诺不变。
  const [sources, setSources] = useState<ReadonlySet<SearchSource>>(() => new Set(SOURCE_ORDER));
  // 时间：默认全部时间；`baseRange` 记住「点柱收窄前」的固定档，取消时回去。
  const [range, setRange] = useState<RangeKey>("all");
  const [baseRange, setBaseRange] = useState<RangeKey>("all");
  const [span, setSpan] = useState<DistributionSpan | null>(null);
  // 项目：默认全部项目（null）。
  const [project, setProject] = useState<string | null>(null);
  const [mode, setMode] = useState<DistributionMode>("day");
  // 「近 N 天」的锚点是本地今天零点；打开时取一次，扫描只在它变化时重跑。
  const [today, setToday] = useState(() => dayStartOf(Date.now()));
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // 已消费过的 seed nonce：父层若没及时清请求，同一请求不会反复覆盖用户输入。
  const consumedSeedRef = useRef<number | null>(null);
  const { indexed, total: sessionTotal, entries, notesRevision } = useSearchIndex();
  // Codex 索引桥的进度与「条目 / 查询」重算信号（Issue #555）。桥只在 open
  // 时挂载；这里保留最近一次扫描状态用于进度行读数。
  const [codexState, setCodexState] = useState<CodexIndexState>(EMPTY_CODEX_INDEX);
  const [codexRevision, setCodexRevision] = useState(0);
  const handleCodexIndexed = useCallback((next: CodexIndexState) => {
    setCodexState(next);
    // setCodexSessions 同步改写了共享索引；revision 让查询 / 分布 / 项目选项重算。
    setCodexRevision((value) => value + 1);
  }, []);

  /**
   * 把当前非空查询记入历史（Issue #571）：只在选择结果 / 关闭面板时调用，
   * 不在每次输入时记录（避免逐键噪音）。空查询不记录、不写盘。
   */
  const recordHistory = () => {
    const trimmed = query.trim();
    if (trimmed === "") return;
    recordedQueryRef.current = trimmed;
    setHistory(recordSearchHistory(window.localStorage, trimmed, Date.now()));
  };

  /** 所有内部关闭路径的统一出口：先记录当前非空查询，再交给父级关闭。 */
  const close = () => {
    recordHistory();
    onClose();
  };

  useEffect(() => {
    if (open) {
      setQuery("");
      // 过滤器不记忆：关闭再打开重置为全部选中，「为什么这次搜不到」比省一次点击贵。
      setSources(new Set(SOURCE_ORDER));
      setRange("all");
      setBaseRange("all");
      setSpan(null);
      setProject(null);
      setMode("day");
      setToday(dayStartOf(Date.now()));
      setActiveIndex(0);
      setSaved(loadSavedSearches(window.localStorage));
      setHistory(loadSearchHistory(window.localStorage));
      setConfirmClearHistory(false);
      recordedQueryRef.current = null;
      wasOpenRef.current = true;
      setSaving(false);
      setSaveName("");
      setSaveError(null);
      // 浮层打开后焦点进输入框——键盘流从第一击就可用。
      inputRef.current?.focus();
    } else if (wasOpenRef.current) {
      // 外部关闭（⌘K 切命令面板 / ⌘1-3 切页 / 进入大屏）不经过 close()：
      // 这里补记一次；已由 close() / reveal() 记过的同一查询不重复写盘。
      wasOpenRef.current = false;
      const trimmed = query.trim();
      if (trimmed !== "" && recordedQueryRef.current !== trimmed) {
        setHistory(recordSearchHistory(window.localStorage, trimmed, Date.now()));
      }
    }
  }, [open]);

  // 查询非空时最近搜索区块隐藏：清掉残留的二次确认态，下次回到空查询是干净的。
  useEffect(() => {
    if (query !== "") setConfirmClearHistory(false);
  }, [query]);

  // seed 应用必须排在重置 effect 之后（同一 commit 内按声明顺序执行）：
  // 重置先把 query 清空，这里再把预填查询写回去；非 seed 打开仍回到空查询。
  useEffect(() => {
    if (!open || !initialQuery) return;
    if (consumedSeedRef.current === initialQuery.nonce) return;
    consumedSeedRef.current = initialQuery.nonce;
    setQuery(initialQuery.query);
    setActiveIndex(0);
    inputRef.current?.focus();
    onInitialQueryHandled?.();
  }, [open, initialQuery, onInitialQueryHandled]);

  /** 固定档 / 自定义区间的半开边界；`全部时间` 不带上下界。 */
  const rangeBounds = useMemo(() => {
    if (span !== null) return { sinceMs: span.startMs, untilMs: span.endMs };
    if (range === "all") return {};
    const days = Number(range);
    return {
      sinceMs: addLocalDays(today, -(days - 1)),
      untilMs: addLocalDays(today, 1)
    };
  }, [span, range, today]);

  const filter: SearchFilter = useMemo(
    () => ({
      sources,
      ...rangeBounds,
      ...(project !== null ? { projectLabels: new Set([project]) } : {})
    }),
    [sources, rangeBounds, project]
  );

  // 结果与分布来自同一个索引与同一个 filter；`indexed/entries` 进依赖让渐进
  // 索引的增长也触发重算，否则分布带会停在半份索引上；`notesRevision` 覆盖
  // 「只改备注文本、条目数不变」的情况；`codexRevision` 覆盖 Codex 按需索引
  // 写入 / 备注重建（它们不经过 useSearchIndex 的 entries 状态）。
  const groups = useMemo(
    () => (open ? sharedSearchIndex.search(query, undefined, filter) : []),
    [open, query, filter, indexed, entries, notesRevision, codexRevision]
  );
  const distribution = useMemo(
    () =>
      open
        ? sharedSearchIndex.distribution(query, filter)
        : { total: 0, byDay: [], byProject: [] },
    [open, query, filter, indexed, entries, notesRevision, codexRevision]
  );
  const flat: FlatItem[] = useMemo(
    () =>
      groups.flatMap((group) =>
        group.sessions.flatMap((session) =>
          session.hits.map((hit) => ({ hit, sessionPath: session.sessionPath }))
        )
      ),
    [groups]
  );

  /**
   * 项目下拉的选项：索引里出现过的全部项目（含零命中），加上当前选中项；
   * 计数口径是「当前查询 + 来源 + 时间，但不含项目筛选」——否则选中一个项目
   * 后其它项目全变 0，下拉就失去了切换能力。
   */
  const projectOptions = useMemo(() => {
    const labels = new Set<string>(sharedSearchIndex.projectLabels());
    if (project !== null) labels.add(project);
    const counts = new Map<string, number>();
    if (query.trim() !== "") {
      const counted =
        project === null
          ? distribution
          : sharedSearchIndex.distribution(query, { sources, ...rangeBounds });
      for (const entry of counted.byProject) counts.set(entry.projectLabel, entry.count);
    }
    const names = projectDisplayNames([...labels]);
    return [...labels]
      .map((label) => ({
        label,
        name: names.get(label) ?? formatProjectPath(label),
        count: counts.get(label) ?? 0
      }))
      .sort(
        (a, b) =>
          b.count - a.count ||
          compareText(a.name, b.name) ||
          compareText(a.label, b.label)
      );
    // indexed/entries 让渐进索引补齐后选项跟着长；codexRevision 覆盖 Codex 条目。
  }, [
    query,
    sources,
    rangeBounds,
    project,
    distribution,
    indexed,
    entries,
    notesRevision,
    codexRevision
  ]);

  useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(0, flat.length - 1)));
  }, [flat.length]);

  // 滚动跟随键盘焦点行。
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-item-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  if (!open) return null;

  const reveal = (item: FlatItem) => {
    if (item.hit.source === "codex") {
      // Codex 命中走「切到用量页 + 展开会话」握手；没有回调时不做任何事，
      // 绝不退回到 onReveal（那会把 rollout 路径当成 Claude 会话）。
      if (!onRevealCodex) return;
      close();
      onRevealCodex(item.sessionPath);
      return;
    }
    close();
    onReveal(item.sessionPath, item.hit.recordId);
  };

  const allSelected = SOURCE_ORDER.every((source) => sources.has(source));
  const toggleAll = () => {
    setSources(allSelected ? new Set() : new Set(SOURCE_ORDER));
    setActiveIndex(0);
  };
  const toggleSource = (source: SearchSource) => {
    setSources((current) => {
      const next = new Set(current);
      if (next.has(source)) next.delete(source);
      else next.add(source);
      return next;
    });
    setActiveIndex(0);
  };

  const changeTime = (value: string) => {
    // span 是 radio：点它不会取消。取消走「再点选中的柱」或任一固定档。
    if (value === "span") return;
    setSpan(null);
    setRange(value as RangeKey);
    setActiveIndex(0);
  };

  const pickDay = (next: DistributionSpan) => {
    const sameSpan =
      span !== null && span.startMs === next.startMs && span.endMs === next.endMs;
    if (sameSpan) {
      setSpan(null);
      setRange(baseRange);
    } else {
      if (span === null) setBaseRange(range);
      setSpan(next);
    }
    setActiveIndex(0);
  };

  const pickProject = (label: string | null) => {
    setProject(label);
    setActiveIndex(0);
  };

  const clearFilters = () => {
    setSources(new Set(SOURCE_ORDER));
    setRange("all");
    setBaseRange("all");
    setSpan(null);
    setProject(null);
    setActiveIndex(0);
    // 按钮随即消失；显式把焦点送回输入框（WKWebView 不显式聚焦会掉到 body）。
    inputRef.current?.focus();
  };

  // 条目口径读共享索引：`useSearchIndex` 的 `entries` 状态只知道 Claude 扫描
  // 与备注变化，Codex 条目由按需桥写入（它用 codexRevision 触发本组件重算）。
  const entryCount = sharedSearchIndex.entryCount.toLocaleString("en-US");
  const hitTotal = distribution.total;
  const hasQuery = query.trim() !== "";
  const filtersActive = !allSelected || range !== "all" || span !== null || project !== null;

  let statusState: StatusState;
  let statusText: string;
  let statusNode: ReactNode;
  if (!hasQuery) {
    statusState = "idle";
    statusText = STATUS_IDLE;
    statusNode = STATUS_IDLE;
  } else if (hitTotal > 0) {
    statusState = "hits";
    statusText = `${hitTotal} 条命中${hitTotal > 50 ? "（显示前 50 条）" : ""} · 已索引 ${entryCount} 条`;
    statusNode = (
      <>
        <span className={styles.statusNumber}>{hitTotal}</span> 条命中
        {hitTotal > 50 ? (
          <>（显示前 <span className={styles.statusNumber}>50</span> 条）</>
        ) : null}{" "}
        · 已索引 <span className={styles.statusNumber}>{entryCount}</span> 条
      </>
    );
  } else if (indexed < sessionTotal) {
    statusState = "indexing";
    statusText = `索引构建中 ${indexed} / ${sessionTotal} 会话 · 已索引 ${entryCount} 条 · 稍后再试或先用已索引部分`;
    statusNode = (
      <>
        索引构建中 <span className={styles.statusNumber}>{indexed}</span> /{" "}
        <span className={styles.statusNumber}>{sessionTotal}</span> 会话 · 已索引{" "}
        <span className={styles.statusNumber}>{entryCount}</span> 条 · 稍后再试或先用已索引部分
      </>
    );
  } else if (filtersActive) {
    statusState = "filtered-zero";
    statusText = "当前筛选下没有命中";
    statusNode = statusText;
  } else {
    statusState = "zero";
    statusText = `没有匹配的记录 · 已索引 ${entryCount} 条`;
    statusNode = (
      <>
        没有匹配的记录 · 已索引 <span className={styles.statusNumber}>{entryCount}</span> 条
      </>
    );
  }

  const showBand = hasQuery && hitTotal > 0;
  const timeValue = span !== null ? "span" : range;
  const spanText = span !== null ? formatSpanLabel(span) : "";
  const timeItems: SegmentedItem<string>[] = [
    { value: "7", label: RANGE_LABELS["7"] },
    { value: "30", label: RANGE_LABELS["30"] },
    { value: "90", label: RANGE_LABELS["90"] }
  ];
  // 自定义区间插在「全部时间」之前；它是 radio，再点不会取消。
  if (span !== null) {
    timeItems.push({
      value: "span",
      label: (
        <>
          <span className={styles.srOnly}>当前自定义区间：</span>
          {spanText}
        </>
      ),
      title: `当前只看 ${spanText}（基于${RANGE_LABELS[baseRange]}）；再点选中的柱或选其他时间档取消。`
    });
  }
  timeItems.push({ value: "all", label: RANGE_LABELS.all });
  const selectedProjectName =
    project === null
      ? "全部项目"
      : projectOptions.find((option) => option.label === project)?.name ??
        formatProjectPath(project);

  let itemIndex = -1;

  return (
    <div
      className={styles.backdrop}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          close();
          return;
        }
        // 焦点在 chip（或结果行）上时 Enter 由原生 button 的 click 负责：
        // 浮层再跳一次就会变成「想切档，结果跳去了另一条会话」。
        if (event.target instanceof HTMLButtonElement) return;
        // 原生 select 的 ↑/↓ 必须留给它自己，否则下拉打不开。
        if (event.target instanceof Element && event.target.closest("select") !== null) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setActiveIndex((current) => Math.min(current + 1, flat.length - 1));
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          setActiveIndex((current) => Math.max(current - 1, 0));
        } else if (event.key === "Enter") {
          const item = flat[activeIndex];
          if (item) reveal(item);
        }
      }}
    >
      {/* Codex 索引桥只在 open 时挂载：关闭即卸载，不保留后台扫描。 */}
      <CodexSearchBridge onIndexed={handleCodexIndexed} />
      <section className={styles.palette} role="dialog" aria-label="全局搜索" aria-modal="true">
        <input
          ref={inputRef}
          /* type 用 text 而不是 search：search 类型的原生清除按钮与
             Enter 默认行为在无表单场景下有引擎差异，v1 不吃这份复杂。 */
          type="text"
          className={styles.input}
          aria-label="搜索会话记录"
          placeholder="搜索消息、工具输出、文件路径、备注、Codex 会话…（Esc 关闭）"
          title="可按来源快速过滤：路径: / 错误: / 我: / 助手: / 输出: / 备注:（同时匹配备注与标签）/ codex:"
          value={query}
          onChange={(event) => {
            const value = event.target.value;
            const prefixed = parseSearchQueryPrefix(value);
            if (prefixed) {
              // 前缀只清到这一类：过滤条随后就显示「只剩这一档」。
              setSources(new Set([prefixed.source]));
              setQuery(prefixed.rest);
            } else {
              setQuery(value);
            }
            setActiveIndex(0);
          }}
        />
        {query.trim() !== "" && !saving ? (
          <button
            type="button"
            className={styles.saveButton}
            data-probe="saved-save"
            onClick={() => {
              setSaving(true);
              setSaveName(query.trim().slice(0, 40));
              setSaveError(null);
            }}
          >
            保存
          </button>
        ) : null}
        {saving ? (
          <form
            className={styles.saveForm}
            onSubmit={(event) => {
              event.preventDefault();
              const name = saveName.trim();
              if (name === "") {
                setSaveError("先给这次搜索起个名字");
                return;
              }
              const result = addSavedSearch(window.localStorage, name, query.trim(), Date.now());
              if (!result.added) {
                setSaveError("已有同名搜索，换个名字保存");
                return;
              }
              setSaved(result.list);
              setSaving(false);
              setSaveName("");
              setSaveError(null);
              inputRef.current?.focus();
            }}
          >
            <input
              className={styles.saveName}
              aria-label="保存的搜索名称"
              placeholder="给这次搜索起个名字"
              maxLength={40}
              autoFocus
              value={saveName}
              onChange={(event) => {
                setSaveName(event.target.value);
                setSaveError(null);
              }}
            />
            <button type="submit" className={styles.saveConfirm}>
              存
            </button>
            <button
              type="button"
              className={styles.saveCancel}
              onClick={() => {
                setSaving(false);
                setSaveError(null);
              }}
            >
              取消
            </button>
            {saveError ? (
              <p className={styles.saveError} role="alert">
                {saveError}
              </p>
            ) : saved.length >= SAVED_SEARCHES_MAX ? (
              <p className={styles.saveHint}>已存 {SAVED_SEARCHES_MAX} 条，保存会先丢掉最旧的一条</p>
            ) : null}
          </form>
        ) : null}
        <div
          className={styles.filters}
          role="group"
          aria-label="按来源过滤搜索结果"
          data-probe="search-filters"
        >
          <button
            type="button"
            className={chipClass(allSelected)}
            data-probe="search-filter-chip"
            data-source="all"
            aria-pressed={allSelected}
            onClick={toggleAll}
          >
            全部
          </button>
          {SOURCE_ORDER.map((source) => (
            <button
              key={source}
              type="button"
              className={chipClass(sources.has(source))}
              data-probe="search-filter-chip"
              data-source={source}
              aria-pressed={sources.has(source)}
              onClick={() => toggleSource(source)}
            >
              {SOURCE_LABELS[source]}
            </button>
          ))}
        </div>
        {/* 范围行：时间（单选分段） + 项目（原生 select）。两者是交集。 */}
        <div className={styles.rangeRow}>
          <div className={styles.timeGroup} data-probe="search-time">
            <SegmentedControl
              items={timeItems}
              value={timeValue}
              onChange={changeTime}
              ariaLabel="时间范围"
              role="radiogroup"
            />
          </div>
          <div
            className={project !== null ? `${styles.projectWrap} ${styles.projectWrapActive}` : styles.projectWrap}
          >
            <select
              className={
                project !== null
                  ? `${styles.projectSelect} ${styles.projectActive}`
                  : styles.projectSelect
              }
              aria-label="按项目过滤搜索结果"
              data-probe="search-project"
              data-project={project ?? "all"}
              title={selectedProjectName}
              value={project ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                setProject(value === "" ? null : value);
                setActiveIndex(0);
              }}
            >
              <option value="">全部项目</option>
              {projectOptions.map((option) => (
                <option key={option.label} value={option.label}>
                  {option.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        {/* 状态行高度固定 33，不随口径控件出现/消失而塌——否则结果区会跳。 */}
        <div className={styles.statusRow}>
          <p
            className={styles.status}
            role="status"
            data-probe="search-status"
            data-state={statusState}
            title={statusText}
          >
            {statusNode}
          </p>
          {codexState.scanning ? (
            <span
              className={styles.codexStatus}
              data-probe="search-codex-status"
              title="正在按需索引近 90 天的 Codex 会话（最多 200 个，复用磁盘解析缓存）"
            >
              {codexState.total > 0
                ? `Codex 会话 ${codexState.done}/${codexState.total}`
                : "Codex 会话扫描中"}
            </span>
          ) : null}
          {statusState === "filtered-zero" ? (
            <button
              type="button"
              className={styles.clearFilters}
              data-probe="search-clear-filters"
              onClick={clearFilters}
            >
              清除筛选
            </button>
          ) : null}
          {showBand ? (
            <div className={styles.modeGroup} data-probe="search-dist-mode">
              <SegmentedControl
                items={[
                  { value: "day", label: "按天" },
                  { value: "project", label: "按项目" }
                ]}
                value={mode}
                onChange={(value) => setMode(value as DistributionMode)}
                ariaLabel="分布口径"
                role="radiogroup"
              />
            </div>
          ) : null}
        </div>
        {showBand ? (
          <SearchDistribution
            mode={mode}
            total={hitTotal}
            byDay={distribution.byDay}
            byProject={distribution.byProject}
            span={span}
            project={project}
            onPickDay={pickDay}
            onPickProject={pickProject}
          />
        ) : null}
        {query === "" && history.length > 0 ? (
          <div className={styles.history} data-probe="search-history">
            <div className={styles.historyHeader}>
              <h3 className={styles.historyTitle}>最近搜索</h3>
              <div className={styles.historyActions}>
                {confirmClearHistory ? (
                  <button
                    type="button"
                    className={styles.historyCancel}
                    data-probe="search-history-clear-cancel"
                    onClick={() => setConfirmClearHistory(false)}
                  >
                    取消
                  </button>
                ) : null}
                <button
                  type="button"
                  className={
                    confirmClearHistory ? styles.historyClearConfirm : styles.historyClear
                  }
                  data-probe="search-history-clear"
                  onClick={() => {
                    if (!confirmClearHistory) {
                      setConfirmClearHistory(true);
                      return;
                    }
                    setHistory(clearSearchHistory(window.localStorage));
                    setConfirmClearHistory(false);
                    // 区块随即消失；焦点送回输入框（WKWebView 不显式聚焦会掉到 body）。
                    inputRef.current?.focus();
                  }}
                >
                  {confirmClearHistory ? "确认清空" : "清空"}
                </button>
              </div>
            </div>
            <ul className={styles.historyList}>
              {history.map((entry) => (
                <li key={entry.query} className={styles.historyItem}>
                  <button
                    type="button"
                    className={styles.historyChip}
                    data-probe="search-history-item"
                    data-query={entry.query}
                    title={entry.query}
                    onClick={() => {
                      // 只回填查询，保留当前来源 / 时间 / 项目筛选。
                      setQuery(entry.query);
                      setActiveIndex(0);
                      inputRef.current?.focus();
                    }}
                  >
                    <span className={styles.historyQuery}>{entry.query}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.historyRemove}
                    aria-label={`删除搜索历史 ${entry.query}`}
                    data-probe="search-history-remove"
                    onClick={(event) => {
                      event.stopPropagation();
                      const next = removeSearchHistory(window.localStorage, entry.query);
                      setHistory(next);
                      if (next.length === 0) {
                        setConfirmClearHistory(false);
                        inputRef.current?.focus();
                      }
                    }}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {query === "" && saved.length > 0 ? (
          <div className={styles.saved} data-probe="saved-searches">
            {saved.map((item) => (
              <div key={`${item.name}-${item.addedAt}`} className={styles.savedItem}>
                <button
                  type="button"
                  className={styles.savedCard}
                  data-probe="saved-search"
                  data-query={item.query}
                  onClick={() => {
                    setQuery(item.query);
                    inputRef.current?.focus();
                  }}
                >
                  <strong className={styles.savedName}>{item.name}</strong>
                  <span className={styles.savedQuery}>{item.query}</span>
                </button>
                <button
                  type="button"
                  className={styles.savedRemove}
                  aria-label={`删除保存的搜索 ${item.name}`}
                  onClick={() => setSaved(removeSavedSearch(window.localStorage, item.name))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <div className={styles.results} ref={listRef} data-probe="search-results">
          {groups.map((group) => (
            <div key={group.projectLabel} className={styles.group}>
              {/* 搜索索引里没有 cwd，分组标题走 formatProjectPath 的降级档：
                  去掉编码前导 `-`；编码名完整进 title，需要溯源时看得到。 */}
              <h3 className={styles.groupTitle} title={group.projectLabel}>
                {formatProjectPath(group.projectLabel)}
              </h3>
              {group.sessions.map((session) => (
                <div key={session.sessionPath} className={styles.session}>
                  {session.hits.map((hit) => {
                    itemIndex += 1;
                    const isActive = itemIndex === activeIndex;
                    const snippet = snippetOf(hit);
                    const isPath = hit.source === "file-path";
                    return (
                      <button
                        key={`${hit.sessionPath}:${hit.recordId ?? "note"}`}
                        type="button"
                        data-item-index={itemIndex}
                        data-probe="search-result"
                        // 相对时间不进可访问名：朗读要短且稳定，来源文案是这条命中
                        // 「为什么在这里」的唯一线索。
                        aria-label={`${SOURCE_LABELS[hit.source]}：${snippet}`}
                        title={snippet}
                        className={isActive ? `${styles.item} ${styles.itemActive}` : styles.item}
                        onClick={() => reveal({ hit, sessionPath: session.sessionPath })}
                        onMouseEnter={() => setActiveIndex(itemIndex)}
                      >
                        <span
                          className={isPath ? `${styles.source} ${styles.sourceFilePath}` : styles.source}
                          data-probe="search-source"
                          data-source={hit.source}
                        >
                          {SOURCE_LABELS[hit.source]}
                        </span>
                        <span
                          className={isPath ? styles.snippetPath : styles.snippet}
                          data-probe="search-snippet"
                        >
                          {snippet}
                        </span>
                        <span className={styles.time}>{formatRelativeTime(hit.timestamp)}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
