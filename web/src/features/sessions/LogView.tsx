import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type UIEvent
} from "react";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { AnsiText } from "../../components/AnsiText";
import type { SessionRecord } from "./types";
import type { CompactRowData, LogRow } from "./logRows";
import { toRow, triggerLabel } from "./logRows";
import { formatInputValue, structuredResultLines } from "./structuredResultLines";
import { focusRowIn, useRowNavigation } from "./useRowNavigation";
import { useMeasuredRowHeights } from "./measuredRows";
import { buildRowOffsets, computeSizedWindow } from "./virtualWindow";
import type { TimeRange } from "./filters";
import { formatClock, formatDateTime, formatDurationCompact } from "../../lib/format";
import { safeStringify } from "../../lib/json";
import { useThresholds } from "../settings/thresholds";
import { useFontScale } from "../settings/fontScale";
import { ScrollArea } from "../../components/ScrollArea";
import styles from "./LogView.module.css";
import type { DecisionPoint } from "./decisionPoints";

type DecisionReason = DecisionPoint["reason"];

type Panel = { label: string; meta?: string; body: string };
type Axis = { lo: number; total: number };

const ROW_HEIGHT = 30;
const EXPANDED_PANEL_HEIGHT = 320;

/** Where a row sits on the session timeline. */
function rowInterval(row: LogRow): { start: number; end: number } {
  // Model rows and compact bands both end at their timestamp: a response's
  // span reaches back over its thinking time, and compaction's durationMs
  // elapsed before the boundary was written.
  return row.kind === "llm" || row.kind === "compact"
    ? { start: row.timestamp - row.durationMs, end: row.timestamp }
    : { start: row.timestamp, end: row.timestamp + row.durationMs };
}

/**
 * Whether a row answers to a record id. Compact band rows carry no `records`
 * (the boundary is synthesized from `compactEvents`); their id is the boundary
 * event id — the same id the detail panel shows as `fullId` (Issue #561, so a
 * bookmark on a compact boundary can scroll back and highlight).
 */
function rowMatchesId(row: LogRow, id: string): boolean {
  return row.compact
    ? row.compact.event.id === id
    : row.records.some((record) => record.fullId === id);
}

function computeAxis(rows: LogRow[], selection: TimeRange | null): Axis {
  if (selection && selection.end > selection.start) {
    return { lo: selection.start, total: selection.end - selection.start };
  }
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const interval = rowInterval(row);
    lo = Math.min(lo, interval.start);
    hi = Math.max(hi, interval.end);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return { lo: 0, total: 1 };
  return { lo, total: hi - lo };
}

function shareRatio(ms: number, axis: Axis): number {
  if (axis.total <= 0 || ms <= 0) return 0;
  return Math.min(1, ms / axis.total);
}

function shareLabel(ms: number, axis: Axis): string {
  if (axis.total <= 0) return "0.0%";
  return `${((ms / axis.total) * 100).toFixed(1)}%`;
}

/**
 * Hover text for the token column, spelling out which counters the single
 * "提示词" figure is made of. Without it the column is a number nobody can
 * attribute — the exact complaint the four-counter panel exists to answer.
 */
function promptBreakdown(row: LogRow): string | undefined {
  if (!row.tokens) return undefined;
  const record = [...row.records].reverse().find((item) => item.usage);
  const usage = record?.usage;
  if (!usage) return undefined;
  return [
    `输入 ${usage.inputTokens ?? 0}`,
    `+ 缓存写入 ${usage.cacheCreationTokens ?? 0}`,
    `+ 缓存读取 ${usage.cacheReadTokens ?? 0}`,
    `= 提示词 ${row.tokens.prompt}`,
    `· 输出 ${row.tokens.output}`
  ].join(" ");
}

function durationClass(ms: number): "durationMs" | "durationS" | "durationM" {
  if (ms < 1000) return "durationMs";
  if (ms < 60_000) return "durationS";
  return "durationM";
}

/**
 * 占比单元格的悬停说明：把被删掉的 waterfall 列**唯一独占**的信息（这一行落在
 * 时间轴的哪一段——位置，不只是跨度）落回零宽度的地方。
 *
 * 原来那 129px 换来的是一条 10px 高、无轴无标签的微缩图：位置信息读者拿不到，
 * 宽度还与占比重复。现在摘要列多出这 129px，而「位置 + 跨度 + 占比」一条没丢；
 * `占比` 那格只写数字，这里的「（占整会话）」把它标注的分母说清楚。
 */
function shareTitle(row: LogRow, axis: Axis): string {
  const interval = rowInterval(row);
  return [
    `${formatDateTime(interval.start)} → ${formatDateTime(interval.end)}`,
    formatDurationCompact(row.durationMs),
    `${shareLabel(row.durationMs, axis)}（占整会话）`
  ].join(" · ");
}

/** 三个 reason 的中文小标（规格 §4.5：各 2 字，与 30px 行高不冲突）。 */
const DECISION_LABELS: Record<DecisionReason, string> = {
  redirect: "换题",
  escalate: "加码",
  restart: "转折"
};

export function LogView({
  rows,
  selectedId,
  highlightId,
  timeRange,
  onSelect,
  onLocateInTree,
  onLocateInContext,
  decisionReasons
}: {
  rows: LogRow[];
  selectedId: string | null;
  highlightId: string | null;
  timeRange?: TimeRange | null;
  onSelect: (record: SessionRecord) => void;
  onLocateInTree: (recordId: string) => void;
  /** 切到上下文标签页并选中该压缩事件（带行展开区的「在上下文视图定位」）。 */
  onLocateInContext: (eventId: string) => void;
  /** I6：决策点帧的 reason（按行 id），在 kind 列旁加一枚文字小标。 */
  decisionReasons?: ReadonlyMap<string, "redirect" | "escalate" | "restart">;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const highlightRef = useRef<HTMLTableRowElement | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const { logWindowRows } = useThresholds();
  // ROW_HEIGHT 是 100% 下的基准，回退估计随档位缩放；resetKey 用当前档位，
  // 切档后清掉实测缓存，首屏无需滚动即按新行高重排。
  const fontScale = useFontScale();
  const { extras, heights, estimate, measureRow, measureExtra, version } = useMeasuredRowHeights(
    Math.round(ROW_HEIGHT * fontScale),
    fontScale
  );

  const virtualize = rows.length > logWindowRows;
  const axis = useMemo(() => computeAxis(rows, timeRange ?? null), [rows, timeRange]);
  const sizes = useMemo(
    () =>
      rows.map(
        (row) =>
          (heights.get(row.id) ?? Math.round(estimate)) +
          (expandedId === row.id ? extras.get(row.id) ?? EXPANDED_PANEL_HEIGHT : 0)
      ),
    // `version` changes whenever a measurement lands; `heights` is a mutable cache.
    [estimate, expandedId, rows, version]
  );
  const offsets = useMemo(() => buildRowOffsets(sizes), [sizes]);
  const virtualWindow = useMemo(
    () =>
      virtualize
        ? computeSizedWindow({ offsets, scrollTop, viewportHeight })
        : { start: 0, end: rows.length, padTop: 0, padBottom: 0 },
    [offsets, rows.length, scrollTop, viewportHeight, virtualize]
  );
  const start = virtualize ? virtualWindow.start : 0;
  const end = virtualize ? virtualWindow.end : rows.length;
  const visibleRows = virtualize ? rows.slice(start, end) : rows;

  // 行级键盘导航（评审 #3）：与 RecordTable/TreeView 共用 useRowNavigation。
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const focusRow = useCallback(
    (index: number) => focusRowIn(tbodyRef.current, "tr", index),
    []
  );
  const { activeIndex, setActiveIndex, onKeyDown: onRowKeyDown } = useRowNavigation({
    count: visibleRows.length,
    onActivate: (index) => {
      // Compact band rows select their synthesized boundary record (design §3:
      // 「与消息行完全同权」); message rows select their last record.
      const row = visibleRows[index];
      const primary = row?.compact ? row.compact.record : row?.records[row.records.length - 1];
      if (primary) onSelect(primary);
    },
    focusRow
  });

  useEffect(() => {
    if (!highlightId || !highlightRef.current) return;
    highlightRef.current.scrollIntoView({ block: "center" });
  }, [highlightId]);

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    setScrollTop(element.scrollTop);
    setViewportHeight(element.clientHeight || 480);
  }, []);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (element) setViewportHeight(element.clientHeight || 480);
  }, [rows.length]);

  useEffect(() => {
    if (!highlightId) return;
    const index = rows.findIndex((row) => rowMatchesId(row, highlightId));
    if (index < 0 || !containerRef.current || !virtualize) return;
    containerRef.current.scrollTop = Math.max(0, offsets[index] - 160);
  }, [highlightId, offsets, rows, virtualize]);

  return (
    <ScrollArea scrollerRef={containerRef} className={styles.container} onScroll={onScroll}>
      {/* data-probe="record-table"：真机门禁「末列可达」检查的锚点（主日志表）。
          此前探针是裸 querySelector('table')，依赖「文档第一个 table 恰是这张表」
          的旧假设——消耗日历（Round V）给用量页带来了 table，探针在用量页误捕
          它（日历无 thead → lastColumnRight 为 null → 误报「末列被裁切」）。
          锚点收紧后检查只认这张表，侧栏 / 浮层里的小表本就不在意图内。 */}
      <table data-probe="record-table">
        {/* 列预算（令牌见 tokens.css）：除「操作 / 摘要」外每一列都写死宽度，
            筛选前后列位置因此不动。 */}
        <colgroup>
          <col className={styles.colTime} />
          <col className={styles.colType} />
          <col />
          <col className={styles.colTokens} />
          <col className={styles.colNum} />
          <col className={styles.colShare} />
          <col className={styles.colStatus} />
          <col className={styles.colActions} />
        </colgroup>
        <thead>
          <tr>
            <th>时间</th>
            <th>类型</th>
            <th>操作 / 摘要</th>
            {/* 列头必须说清它装的是什么：这个数是提示词总量（含缓存），
                不是 input_tokens——缓存命中时两者能差一个数量级。
                标题留在 tooltip 里，表头文字收短——它原本撑宽了整个列。 */}
            <th title="提示词 = input_tokens + 缓存写入 + 缓存读取">提示词 / 输出</th>
            <th>耗时</th>
            <th>占比</th>
            <th>状态</th>
            <th aria-label="行操作" />
          </tr>
        </thead>
        <tbody ref={tbodyRef} onKeyDown={onRowKeyDown}>
          {start > 0 ? (
            <tr aria-hidden="true" style={{ height: virtualWindow.padTop }} />
          ) : null}
          {visibleRows.map((row, index) => {
            const primary = row.compact ? row.compact.record : row.records[row.records.length - 1];
            const selected = row.compact
              ? row.compact.event.id === selectedId
              : row.records.some((record) => record.fullId === selectedId);
            const expanded = expandedId === row.id;
            const highlighted = highlightId ? rowMatchesId(row, highlightId) : false;
            return (
              <Fragment
                key={row.id}
                row={row}
                primary={primary}
                navIndex={index}
                navActive={index === activeIndex}
                onNavFocus={setActiveIndex}
                selected={selected}
                expanded={expanded}
                highlighted={highlighted}
                rowRef={highlighted ? highlightRef : undefined}
                rowMeasure={(element) => measureRow(row.id, element)}
                panelMeasure={(element) => measureExtra(row.id, element)}
                axis={axis}
                onSelect={onSelect}
                onLocateInTree={onLocateInTree}
                onLocateInContext={onLocateInContext}
                decisionReasons={decisionReasons}
                onToggle={() => setExpandedId((current) => (current === row.id ? null : row.id))}
              />
            );
          })}
          {end < rows.length ? (
            <tr aria-hidden="true" style={{ height: virtualWindow.padBottom }} />
          ) : null}
        </tbody>
      </table>
      {rows.length === 0 ? (
        <EmptyState size="inline" title="没有符合筛选条件的记录" />
      ) : null}
    </ScrollArea>
  );
}

function Fragment({
  row,
  primary,
  navIndex,
  navActive,
  onNavFocus,
  selected,
  expanded,
  highlighted,
  rowRef,
  rowMeasure,
  panelMeasure,
  axis,
  onSelect,
  onLocateInTree,
  onLocateInContext,
  decisionReasons,
  onToggle
}: {
  row: LogRow;
  primary: SessionRecord | undefined;
  navIndex: number;
  navActive: boolean;
  onNavFocus: (index: number) => void;
  selected: boolean;
  expanded: boolean;
  highlighted: boolean;
  rowRef?: MutableRefObject<HTMLTableRowElement | null>;
  rowMeasure: (element: HTMLTableRowElement | null) => void;
  panelMeasure: (element: HTMLTableRowElement | null) => void;
  axis: Axis;
  onSelect: (record: SessionRecord) => void;
  onLocateInTree: (recordId: string) => void;
  onLocateInContext: (eventId: string) => void;
  /** I6：决策点帧的 reason（按行 id），在 kind 列旁加一枚文字小标。 */
  decisionReasons?: ReadonlyMap<string, "redirect" | "escalate" | "restart">;
  onToggle: () => void;
}) {
  const panels = row.gap
    ? [
        {
          label: "等待区间",
          meta: `${formatDateTime(row.gap.start)} → ${formatDateTime(row.gap.end)}`,
          body: "轮间间隙：上一条活动结束 → 下一条用户输入"
        }
      ]
    : row.records.flatMap((record) => recordPanels(record));
  return (
    <>
      {row.compact ? (
        <CompactBandRow
          compact={row.compact}
          selected={selected}
          highlighted={highlighted}
          expanded={expanded}
          navIndex={navIndex}
          navActive={navActive}
          rowRef={rowRef}
          onNavFocus={onNavFocus}
          rowMeasure={rowMeasure}
          onSelect={onSelect}
          onToggle={onToggle}
        />
      ) : (
        <tr
          ref={(element) => {
            rowMeasure(element);
            if (rowRef) rowRef.current = element;
          }}
          className={[
            styles[row.kind],
            selected ? styles.selected : "",
            highlighted ? styles.highlight : ""
          ].filter(Boolean).join(" ")}
          data-row-index={navIndex}
          tabIndex={navActive ? 0 : -1}
          onFocus={() => onNavFocus(navIndex)}
          onClick={() => {
            if (primary) onSelect(primary);
          }}
        >
          <td>{formatDateTime(row.timestamp)}</td>
          <td>
            <span className={styles.kind}>{row.label}</span>
            {decisionReasons?.has(row.id) ? (
              <span className={styles.decisionTag} data-probe="decision-tag">
                {DECISION_LABELS[decisionReasons.get(row.id) as DecisionReason]}
              </span>
            ) : null}
          </td>
          <td>
            {/* 摘要列是唯一没写宽度的列：它在固定布局里吸收剩余宽度（130% 档实测
                ~404px）。截断交给这一行自己——列宽不再由内容决定。 */}
            <span
              className={styles.detailLine}
              title={row.summary ? `${row.action} · ${row.summary}` : row.action}
            >
              <strong>{row.action}</strong>
              {row.summary ? ` · ${row.summary}` : ""}
            </span>
          </td>
          <td className={styles.tokens} title={promptBreakdown(row)}>
            {row.tokens ? `${row.tokens.prompt} / ${row.tokens.output}` : "—"}
          </td>
          <td className={styles[durationClass(row.durationMs)]}>
            {row.durationMs > 0 ? formatDurationCompact(row.durationMs) : "—"}
          </td>
          <td className={styles.share} title={shareTitle(row, axis)}>
            <span className={styles.shareTrack}>
              <span
                className={styles.shareFill}
                style={{ width: `${shareRatio(row.durationMs, axis) * 100}%` }}
              />
            </span>
            <span className={styles.shareText}>{shareLabel(row.durationMs, axis)}</span>
          </td>
          <td className={row.status === "error" ? styles.error : styles.statusMuted}>
            {statusLabel(row.status)}
          </td>
          <td className={styles.actions}>
            <button
              type="button"
              className={styles.toggle}
              aria-expanded={expanded}
              aria-label={expanded ? "收起" : "展开"}
              title={expanded ? "收起" : "展开"}
              onClick={(event) => {
                event.stopPropagation();
                onToggle();
              }}
            >
              <span aria-hidden="true">{expanded ? "▼" : "▶"}</span>
            </button>
          </td>
        </tr>
      )}
      {expanded ? (
        row.compact ? (
          <CompactExpandedRow
            compact={row.compact}
            panelMeasure={panelMeasure}
            onLocateInContext={onLocateInContext}
          />
        ) : (
          <tr className={styles.expanded} ref={panelMeasure}>
            <td colSpan={8}>
              {/* 低频动作移入展开区顶部、右对齐：与右栏详情里那颗完全同款。
                  仅当该行有记录时渲染——「等用户」这类无记录行展开后不出现。 */}
              {primary ? (
                <div className={styles.expandActions}>
                  <Button type="button" onClick={() => onLocateInTree(primary.fullId)}>
                    在树视图定位
                  </Button>
                </div>
              ) : null}
              {panels.map((panel, index) => (
                <section key={`${panel.label}-${index}`} aria-label={panel.label}>
                  <h4>
                    {panel.label}
                    {panel.meta ? <span className={styles.panelMeta}>{panel.meta}</span> : null}
                  </h4>
                  {/* 终端输出按原色渲染：`panel.body` 里可能就是 Claude Code 抓到的
                      带 SGR 序列的 stdout，原样打印只会得到 `[31m` 乱码。 */}
                  <pre>
                    <AnsiText text={panel.body} />
                  </pre>
                </section>
              ))}
            </td>
          </tr>
        )
      ) : null}
    </>
  );
}

/**
 * 压缩边界带行（design §3）：全表唯一一种通栏行——`colspan=8`、`--bg-inset`
 * 台阶底、上边框比行分隔线强一级（「在此切开」）。身份由几何（通栏）+ 形状
 * （◆）+ 文字承载，不占类别色；hover / 点击选中 / 键盘导航与消息行完全同权。
 */
function CompactBandRow({
  compact,
  selected,
  highlighted,
  expanded,
  navIndex,
  navActive,
  rowRef,
  onNavFocus,
  rowMeasure,
  onSelect,
  onToggle
}: {
  compact: CompactRowData;
  selected: boolean;
  highlighted: boolean;
  expanded: boolean;
  navIndex: number;
  navActive: boolean;
  rowRef?: MutableRefObject<HTMLTableRowElement | null>;
  onNavFocus: (index: number) => void;
  rowMeasure: (element: HTMLTableRowElement | null) => void;
  onSelect: (record: SessionRecord) => void;
  onToggle: () => void;
}) {
  const { event, ordinal } = compact;
  const title = `压缩 #${ordinal}（${triggerLabel(event.trigger)}） · ${compactNumbers(event)}`;
  return (
    <tr
      ref={(element) => {
        rowMeasure(element);
        if (rowRef) rowRef.current = element;
      }}
      className={[
        styles.compactRow,
        selected ? styles.selected : "",
        highlighted ? styles.highlight : ""
      ]
        .filter(Boolean)
        .join(" ")}
      data-row-index={navIndex}
      tabIndex={navActive ? 0 : -1}
      onFocus={() => onNavFocus(navIndex)}
      onClick={() => onSelect(compact.record)}
    >
      <td colSpan={8}>
        <span className={styles.compactLine} title={title}>
          <time className={styles.compactTime}>{formatDateTime(event.timestamp)}</time>
          <strong className={styles.compactTitle}>
            <span aria-hidden="true">◆</span>
            {` 压缩 #${ordinal}（${triggerLabel(event.trigger)}）`}
          </strong>
          <span className={styles.compactNumbers}>{compactNumbers(event)}</span>
          <span className={styles.compactActions}>
            <button
              type="button"
              className={styles.toggle}
              aria-expanded={expanded}
              aria-label={expanded ? "收起压缩行" : "展开压缩行"}
              title={expanded ? "收起" : "展开"}
              onClick={(event2) => {
                event2.stopPropagation();
                onToggle();
              }}
            >
              <span aria-hidden="true">{expanded ? "▼" : "▶"}</span>
            </button>
          </span>
        </span>
      </td>
    </tr>
  );
}

/** The band row's number run: `422,858 → 11,359 token · 丢弃 411,499 · 37.5s`. */
function compactNumbers(event: CompactRowData["event"]): string {
  const parts: string[] = [];
  if (event.preTokens !== null && event.postTokens !== null) {
    parts.push(
      `${event.preTokens.toLocaleString("en-US")} → ${event.postTokens.toLocaleString("en-US")} token · 丢弃 ${(
        event.preTokens - event.postTokens
      ).toLocaleString("en-US")}`
    );
  }
  if (event.durationMs !== null) parts.push(formatDurationCompact(event.durationMs));
  return parts.join(" · ");
}

/**
 * 压缩带行的展开区（design §3）：压缩摘要（模型重写）/ 幸存消息 / 原始事件
 * 三块，沿用 recordPanels 的 section 惯例；顶部动作位是「在上下文视图定位」。
 */
function CompactExpandedRow({
  compact,
  panelMeasure,
  onLocateInContext
}: {
  compact: CompactRowData;
  panelMeasure: (element: HTMLTableRowElement | null) => void;
  onLocateInContext: (eventId: string) => void;
  /** I6：决策点帧的 reason（按行 id），在 kind 列旁加一枚文字小标。 */
  decisionReasons?: ReadonlyMap<string, "redirect" | "escalate" | "restart">;
}) {
  const summaryBody = compact.summaryRecord
    ? compact.summaryRecord.text || "（空）"
    : compact.event.summaryText ?? "（该边界没有摘要消息）";
  // 幸存清单复用日志表的行语言（toRow 的截断/剥转义规则），与本会话其余清单同构。
  const survivorRows = compact.survivors.map((record) => ({ record, row: toRow(record) }));
  return (
    <tr className={styles.expanded} ref={panelMeasure}>
      <td colSpan={8}>
        <div className={styles.expandActions}>
          <Button type="button" onClick={() => onLocateInContext(compact.event.id)}>
            在上下文视图定位
          </Button>
        </div>
        <section aria-label="压缩摘要（模型重写）">
          <h4>压缩摘要（模型重写）</h4>
          <pre>
            <AnsiText text={summaryBody} />
          </pre>
        </section>
        <section aria-label="幸存消息">
          <h4>
            幸存消息
            <span className={styles.panelMeta}>{compact.survivors.length} 条</span>
          </h4>
          {survivorRows.length > 0 ? (
            <ul className={styles.compactSurvivors}>
              {survivorRows.map(({ record, row }) => (
                <li
                  key={record.fullId}
                  title={row.summary ? `${row.action} · ${row.summary}` : row.action}
                >
                  <time>{formatClock(record.timestamp, true)}</time>
                  {row.action}
                  {row.summary ? ` · ${row.summary}` : ""}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.compactSurvivorsEmpty}>（该边界未记录幸存清单）</p>
          )}
        </section>
        <section aria-label="原始事件">
          <h4>原始事件</h4>
          <pre>{safeStringify(compact.event.raw ?? compact.event, 2)}</pre>
        </section>
      </td>
    </tr>
  );
}

function statusLabel(status: LogRow["status"]): string {
  if (status === "error") return "失败";
  if (status === "na") return "—";
  return "正常";
}

function recordPanels(record: SessionRecord): Panel[] {
  const panels: Panel[] = [];
  if (record.kind === "user" || record.kind === "wait") {
    panels.push({ label: "记录内容", body: record.text || "（空）" });
  }
  if (record.kind === "assistant") {
    const thinking = (record.contentBlocks ?? [])
      .map((block) => block.thinking ?? "")
      .filter(Boolean)
      .join("\n\n");
    const text = (record.contentBlocks ?? [])
      .map((block) => block.text ?? "")
      .filter(Boolean)
      .join("\n\n");
    const tools = (record.contentBlocks ?? [])
      .filter((block) => block.type === "tool_use")
      .map((block) => block.name ?? "(未命名工具)");
    if (thinking) panels.push({ label: "模型思考", body: thinking });
    panels.push({ label: "模型输出", body: text || "（无文本输出）" });
    if (tools.length > 0) {
      panels.push({ label: "本轮工具调用", body: tools.join("\n") });
    }
    if (record.usage) {
      panels.push({
        label: "Token",
        body: [
          `输入           ${record.usage.inputTokens ?? 0}`,
          `缓存写入       ${record.usage.cacheCreationTokens ?? 0}`,
          `缓存读取       ${record.usage.cacheReadTokens ?? 0}`,
          `输出           ${record.usage.outputTokens ?? 0}`
        ].join("\n")
      });
    }
    if (record.apiError) {
      panels.push({
        label: "API 错误",
        body: `${record.apiError.kind ?? "未知"}${record.apiError.status == null ? "" : ` (${record.apiError.status})`}`
      });
    }
  }
  if (record.toolName) {
    panels.push({
      label: "工具输入",
      meta: record.toolName,
      body: formatInputValue(record.toolInput)
    });
    panels.push({
      label: "工具输出",
      meta: record.resultTruncated ? "已截断" : undefined,
      body: record.toolResult ?? "（无输出）"
    });
    const structured = structuredResultLines(record);
    if (structured.length > 0) {
      panels.push({
        label: "结构化结果",
        meta: record.structuredResult?.toolName ?? "",
        body: structured.join("\n")
      });
    }
  }
  if (record.workflowRun) {
    panels.push({
      label: "Workflow",
      meta: record.workflowRun.workflowName || record.workflowRun.runId,
      body: [
        `状态         ${record.workflowRun.status || "未知"}`,
        `子 agent     ${record.workflowRun.agentCount} 个`,
        `运行时长     ${formatDurationCompact(record.workflowRun.durationMs)}`,
        `token        ${record.workflowRun.totalTokens ?? "—"}`,
        `工具调用     ${record.workflowRun.totalToolCalls ?? "—"} 次`,
        `阶段         ${record.workflowRun.phases.join(" → ") || "—"}`,
        ...record.workflowRun.logs
      ].join("\n")
    });
  }
  panels.push({ label: "原始事件", body: safeStringify(record.raw, 2) });
  return panels;
}
