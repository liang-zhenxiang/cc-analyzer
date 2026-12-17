import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from "react";
import { EmptyState } from "../../components/EmptyState";
import { Panel } from "../../components/Panel";
import { Skeleton } from "../../components/Skeleton";
import {
  formatProjectPath,
  formatShareText,
  formatTokenCount,
  formatUsd
} from "../../lib/format";
import type { SessionMeta } from "../sessions/metadataCache";
import { PRICING_AS_OF } from "./pricingSnapshot";
import { useCustomPricing } from "./customPricing";
import {
  budgetAriaText,
  budgetHeatmapMark,
  buildProjectBudgetStatus,
  useProjectBudgets,
  type ProjectBudgetStatus
} from "./projectBudgets";
import { ProvenanceBadge } from "./ProvenanceBadge";
import {
  buildCostHeatmap,
  costHeatmapCellSessionsOf,
  type CostHeatmapCell,
  type CostHeatmapRow,
  type CostHeatmapSessionRow
} from "./costHeatmap";
import {
  dayStartOf,
  isoDayOf,
  type UsageSessionInput
} from "./usageAggregations";
import styles from "./CostHeatmapPanel.module.css";

/**
 * 成本热点日历（Issue #476）：**日 × 项目** 的估算成本热力网格。
 *
 * 信息层级：标题 → 一句口径 → 网格 → 图例 → 展开区 → 脚注。网格是主角：
 * 面板外只有选中态与焦点环用颜色，项目在行标签里是文字，不借类别色。
 *
 * 交互与消耗日历同一套语言：格子是按钮（roving tabindex：整张网格一个 Tab
 * 止点），方向键 / Home / End 移动，Enter 展开，Escape 收起并把焦点还给格子。
 * 悬停与聚焦都写进网格下方那行常显读数——颜色不是唯一的信息载体。
 *
 * 诚实性：含未收录定价的格子显式带斜纹，未定价 token 不计入金额（成本档位只按
 * 已定价部分）；全窗都未定价时网格照画（token 是真实读数），但金额写「未定价」，
 * 绝不印 $0.00。
 */

const SCOPE_LABEL = "成本热点日历";
const ROW_LABEL = "项目";
const TOTAL_LABEL = "合计";

function fullDateText(dayStart: number): string {
  const date = new Date(dayStart);
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function projectNameOf(label: string, path?: string): string {
  return formatProjectPath(label, path) || "未知项目";
}

function rowNameOf(row: CostHeatmapRow): string {
  return row.isOther ? row.label : projectNameOf(row.label, row.path);
}

/**
 * 格子的可访问名 / 悬停说明 / 常显读数——一份格式函数三处用，不许分叉。
 * 日期永远带年（跨年窗口里它是唯一可靠的年号来源）；行序固定：日期 → 项目 →
 * 成本 → token → 会话数 → 未定价或缺少读数的限定。
 */
function cellLabelOf(
  cell: CostHeatmapCell,
  row: CostHeatmapRow,
  todayStart: number
): string {
  const dateText = fullDateText(cell.dayStart);
  const prefix = `${dateText}${cell.dayStart === todayStart ? "，今天" : ""} · ${rowNameOf(row)}`;
  if (cell.sessions === 0) return `${prefix} · 无消耗`;
  if (cell.costUsd > 0) {
    const parts = [
      prefix,
      `估算成本 ${formatUsd(cell.costUsd)}`,
      `${formatTokenCount(cell.tokens)} token`,
      `${cell.sessions} 个会话`
    ];
    if (cell.unpriced) parts.push("部分 token 未收录定价");
    return parts.join(" · ");
  }
  if (cell.tokens > 0) {
    return `${prefix} · ${formatTokenCount(cell.tokens)} token · ${cell.sessions} 个会话 · 未收录定价，成本不可得`;
  }
  return `${prefix} · ${cell.sessions} 个会话 · 有记录，没有 token 读数`;
}

function rowTotalTitle(row: CostHeatmapRow): string {
  if (row.costUsd > 0) {
    const unpriced =
      row.unpricedTokens > 0
        ? `；另有约 ${formatTokenCount(row.unpricedTokens)} token 未收录定价，未计入金额`
        : "";
    return `行合计 ${formatUsd(row.costUsd)}（定价快照 ${PRICING_AS_OF}）${unpriced}`;
  }
  if (row.unpricedTokens > 0) {
    return `未收录定价的 token 约 ${formatTokenCount(row.unpricedTokens)}，金额不可得`;
  }
  return "这一行有记录，但没有 token 读数";
}

function rowTotalNode(row: CostHeatmapRow): ReactNode {
  if (row.costUsd > 0) {
    return (
      <>
        <span className={styles.rowTotalValue}>{formatUsd(row.costUsd)}</span>
        {row.unpricedTokens > 0 ? (
          <span className={styles.unpricedMark}>未定价</span>
        ) : null}
      </>
    );
  }
  if (row.unpricedTokens > 0) {
    return <span className={`${styles.rowTotalValue} ${styles.unpricedText}`}>未定价</span>;
  }
  return <span className={styles.rowTotalValue}>—</span>;
}

function rowTitleOf(row: CostHeatmapRow, budget?: ProjectBudgetStatus): string {
  if (!row.isOther) {
    const name = rowNameOf(row);
    return budget ? `${name}；${budgetAriaText(budget)}` : name;
  }
  const lines = row.foldedProjects.map((project) => {
    const name = projectNameOf(project.label, project.path);
    if (project.costUsd > 0) {
      const extra = project.unpricedTokens > 0 ? "（含未定价 token）" : "";
      return `${name} · ${formatUsd(project.costUsd)}${extra}`;
    }
    if (project.unpricedTokens > 0) return `${name} · 未定价`;
    return `${name} · 无 token 读数`;
  });
  return `被并入的 ${row.foldedProjects.length} 个项目：\n${lines.join("\n")}`;
}

type MonthGroup = { key: string; label: string; span: number };

/**
 * 月份带：把连续同月的列折成一段。首段与跨年段在列宽足够时带年号；列宽不足以
 * 放「YYYY年M月」时退成「M月」——日期标签本身仍会在跨年处带年，年号不会丢。
 */
function monthGroupsOf(dayStarts: readonly number[]): MonthGroup[] {
  const groups: MonthGroup[] = [];
  for (const day of dayStarts) {
    const date = new Date(day);
    const key = `${date.getFullYear()}-${date.getMonth() + 1}`;
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.span += 1;
    } else {
      groups.push({ key, label: "", span: 1 });
    }
  }
  let previousYear: number | null = null;
  groups.forEach((group, index) => {
    const [yearText, monthText] = group.key.split("-");
    const year = Number(yearText);
    const month = Number(monthText);
    const withYear = index === 0 || (previousYear !== null && previousYear !== year);
    group.label =
      withYear && group.span >= 6 ? `${year}年${month}月` : group.span >= 3 ? `${month}月` : "";
    previousYear = year;
  });
  return groups;
}

type DayHeader = { dayStart: number; label: string; isToday: boolean };

/**
 * 日期刻度：稀疏标注，按窗口长度选步长，并强制标出首列、末列（今天）与每月
 * 第一天；与已标列太近的步长刻度会被跳过，避免标签互相压字。跨年处的第一个
 * 标签带年号——「需要区分时才带年」与日历洞察句同一精神。
 */
function dayHeadersOf(
  dayStarts: readonly number[],
  todayStart: number,
  days: number
): DayHeader[] {
  const count = dayStarts.length;
  const stride = days <= 7 ? 1 : days <= 14 ? 2 : days <= 30 ? 4 : 14;
  const minGap = days <= 7 ? 1 : days <= 30 ? 2 : 4;
  const marked = new Array<boolean>(count).fill(false);
  if (count > 0) {
    marked[0] = true;
    marked[count - 1] = true;
    for (let index = 1; index < count; index += 1) {
      const date = new Date(dayStarts[index]!);
      const previous = new Date(dayStarts[index - 1]!);
      if (date.getMonth() !== previous.getMonth() || date.getFullYear() !== previous.getFullYear()) {
        marked[index] = true;
      }
    }
    for (let index = 0; index < count; index += stride) {
      if (marked[index]) continue;
      let tooClose = false;
      for (let offset = 1; offset < minGap; offset += 1) {
        if (marked[index - offset] || marked[index + offset]) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) marked[index] = true;
    }
  }

  let previousLabeledYear: number | null = null;
  return dayStarts.map((day, index) => {
    const date = new Date(day);
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const dayOfMonth = date.getDate();
    let label = "";
    if (marked[index]) {
      label =
        previousLabeledYear === null || previousLabeledYear !== year
          ? `${year}/${month}/${dayOfMonth}`
          : `${month}/${dayOfMonth}`;
      previousLabeledYear = year;
    }
    return { dayStart: day, isToday: day === todayStart, label };
  });
}

export function CostHeatmapPanel({
  inputs,
  days,
  now,
  scanning = false,
  onOpenSession
}: {
  inputs: readonly UsageSessionInput[];
  /** 页面区间选择器：近 7 / 30 / 90 天。 */
  days: number;
  /** 页面读数时钟；面板按本地日取整，30 秒 tick 不会重算。 */
  now: number;
  /** 扫描中：沿用页面的骨架机制，不印假 0。 */
  scanning?: boolean;
  /** 展开区会话行的「打开会话」回调；缺省时行仍列出，只是不可点。 */
  onOpenSession?: (session: SessionMeta) => void;
}) {
  const todayStart = useMemo(() => dayStartOf(now), [now]);
  const customPricing = useCustomPricing();
  const heatmap = useMemo(
    () => buildCostHeatmap(inputs, days, todayStart),
    [inputs, days, todayStart, customPricing]
  );
  const projectBudgets = useProjectBudgets();
  const budgetByLabel = useMemo(() => {
    const map = new Map<string, ProjectBudgetStatus>();
    for (const status of buildProjectBudgetStatus(inputs, projectBudgets, now)) {
      map.set(status.projectLabel, status);
    }
    return map;
    // 自定义价改变时，本月预算的已花金额也要立刻重算。
  }, [inputs, projectBudgets, now, customPricing]);

  const rowCount = heatmap.rows.length;
  const colCount = heatmap.dayStarts.length;
  const [hovered, setHovered] = useState<{ row: number; col: number } | null>(null);
  const [focus, setFocus] = useState({ row: 0, col: Math.max(0, colCount - 1) });
  const [selected, setSelected] = useState<{ rowKey: string; dayStart: number } | null>(null);
  const cellRefs = useRef(new Map<string, HTMLButtonElement>());
  const scrollRef = useRef<HTMLDivElement>(null);

  const gridReady = !scanning && heatmap.hasAnySessions && heatmap.hasAnyTokens;

  // 窗口变化时把 roving 焦点放回「今天 + 首行」；行数变化时只收口行号。
  useEffect(() => {
    setFocus({ row: 0, col: Math.max(0, colCount - 1) });
    setHovered(null);
  }, [colCount]);
  useEffect(() => {
    setFocus((current) => ({
      ...current,
      row: Math.min(current.row, Math.max(0, rowCount - 1))
    }));
  }, [rowCount]);

  // 90 天时网格比容器宽：默认滚到最右端（今天），否则打开面板先看到的是一屏
  // 历史空白，最近几天的花费要手动滚很久才能找到。首列 / 末列是 sticky 的，
  // 滚到右边时项目名与行合计仍留在视野里。
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !gridReady) return;
    element.scrollLeft = element.scrollWidth;
  }, [colCount, gridReady]);

  // 数据刷新后选中的行 / 日可能已不在网格里（例如区间缩短）：收掉，不留悬空态。
  useEffect(() => {
    if (!selected) return;
    const row = heatmap.rows.find((entry) => entry.key === selected.rowKey);
    const cell = row?.cells.find((entry) => entry.dayStart === selected.dayStart);
    if (!row || !cell || cell.sessions === 0) setSelected(null);
  }, [heatmap, selected]);

  const sessionsByPath = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const input of inputs) {
      const session = input.session;
      if (session && !map.has(session.path)) map.set(session.path, session);
    }
    return map;
  }, [inputs]);

  const drill = useMemo(() => {
    if (!selected) return null;
    const row = heatmap.rows.find((entry) => entry.key === selected.rowKey);
    const cell = row?.cells.find((entry) => entry.dayStart === selected.dayStart);
    if (!row || !cell || cell.sessions === 0) return null;
    return {
      row,
      cell,
      sessions: costHeatmapCellSessionsOf(inputs, cell.dayStart, row.projectLabels)
    };
  }, [heatmap, inputs, selected]);

  const focusRow = Math.min(focus.row, Math.max(0, rowCount - 1));
  const focusCol = Math.min(focus.col, Math.max(0, colCount - 1));
  const inspectedRow = heatmap.rows[hovered?.row ?? focusRow];
  const inspectedCell = inspectedRow?.cells[hovered?.col ?? focusCol];
  const readout =
    inspectedRow && inspectedCell
      ? cellLabelOf(inspectedCell, inspectedRow, todayStart)
      : "悬停或用方向键查看每一格";

  const cellKey = (rowIndex: number, colIndex: number): string =>
    `${rowIndex}:${colIndex}`;

  const moveFocus = (rowIndex: number, colIndex: number): void => {
    const nextRow = Math.min(Math.max(0, rowIndex), Math.max(0, rowCount - 1));
    const nextCol = Math.min(Math.max(0, colIndex), Math.max(0, colCount - 1));
    setFocus({ row: nextRow, col: nextCol });
    const button = cellRefs.current.get(cellKey(nextRow, nextCol));
    button?.focus();
    if (button && typeof button.scrollIntoView === "function") {
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  const closeDrill = (): void => {
    const current = selected;
    setSelected(null);
    if (!current) return;
    const rowIndex = heatmap.rows.findIndex((row) => row.key === current.rowKey);
    const colIndex = heatmap.dayStarts.indexOf(current.dayStart);
    if (rowIndex < 0 || colIndex < 0) return;
    setFocus({ row: rowIndex, col: colIndex });
    cellRefs.current.get(cellKey(rowIndex, colIndex))?.focus();
  };

  const onCellClick = (
    rowIndex: number,
    colIndex: number,
    row: CostHeatmapRow,
    cell: CostHeatmapCell
  ): void => {
    setFocus({ row: rowIndex, col: colIndex });
    // macOS WKWebView（Safari）里鼠标点击按钮默认**不**给它焦点；不显式 focus 的话，
    // 点开展开区后按 Escape 事件会落在 body 上，收起不了。键盘与鼠标走同一条路。
    cellRefs.current.get(cellKey(rowIndex, colIndex))?.focus();
    if (cell.sessions === 0) return;
    setSelected((current) =>
      current && current.rowKey === row.key && current.dayStart === cell.dayStart
        ? null
        : { rowKey: row.key, dayStart: cell.dayStart }
    );
  };

  const onCellKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    rowIndex: number,
    colIndex: number
  ): void => {
    switch (event.key) {
      case "ArrowLeft":
        moveFocus(rowIndex, colIndex - 1);
        break;
      case "ArrowRight":
        moveFocus(rowIndex, colIndex + 1);
        break;
      case "ArrowUp":
        moveFocus(rowIndex - 1, colIndex);
        break;
      case "ArrowDown":
        moveFocus(rowIndex + 1, colIndex);
        break;
      case "Home":
        moveFocus(rowIndex, 0);
        break;
      case "End":
        moveFocus(rowIndex, colCount - 1);
        break;
      case "Enter":
        onCellClick(rowIndex, colIndex, heatmap.rows[rowIndex]!, heatmap.rows[rowIndex]!.cells[colIndex]!);
        break;
      case "Escape":
        if (selected) setSelected(null);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const scopeActions = (
    <span className={styles.actions}>
      <span className={styles.scope}>{`近 ${heatmap.windowDays} 天`}</span>
      <ProvenanceBadge provenance="estimated" detail={`定价快照 ${PRICING_AS_OF}`} />
    </span>
  );

  if (scanning) {
    return (
      <div data-probe="cost-heatmap">
        <Panel title={SCOPE_LABEL} ariaLabel={SCOPE_LABEL} actions={scopeActions}>
          <Skeleton variant="table" rows={4} label="正在读取会话，准备成本网格" />
        </Panel>
      </div>
    );
  }

  if (!heatmap.hasAnySessions) {
    return (
      <div data-probe="cost-heatmap">
        <Panel title={SCOPE_LABEL} ariaLabel={SCOPE_LABEL} actions={scopeActions}>
          <EmptyState
            title="所选区间没有会话记录"
            description={`近 ${heatmap.windowDays} 天的本地日志里没有可归因到项目的会话；换一个更长的区间，或先产生新的会话。`}
          />
        </Panel>
      </div>
    );
  }

  if (!heatmap.hasAnyTokens) {
    return (
      <div data-probe="cost-heatmap">
        <Panel title={SCOPE_LABEL} ariaLabel={SCOPE_LABEL} actions={scopeActions}>
          <EmptyState
            title="所选区间没有 token 读数"
            description="这些会话只有对话记录、没有携带 usage；成本无法估算，因此不画网格。token 与成本都不会被记成 0。"
          />
        </Panel>
      </div>
    );
  }

  const monthGroups = monthGroupsOf(heatmap.dayStarts);
  const dayHeaders = dayHeadersOf(heatmap.dayStarts, todayStart, heatmap.windowDays);
  const columnTemplate = `var(--heat-label) repeat(${colCount}, minmax(var(--heat-cell-min), 1fr)) var(--heat-total)`;
  // 网格的最小宽度 = 标签列 + 合计列 + 每格最小宽 + 列缝。写在 .grid 上，
  // 行因此与网格同宽；90 天溢出时首列 / 末列才能在整个滚动范围内 sticky。
  const gridMinWidth = `calc(var(--heat-label) + var(--heat-total) + ${colCount} * var(--heat-cell-min) + ${colCount + 1} * var(--heat-gap))`;
  const allUnpriced = !heatmap.hasAnyCost && heatmap.totals.unpricedTokens > 0;
  const hasUnpriced = heatmap.totals.unpricedTokens > 0;
  const hasBudgetRows = heatmap.rows.some(
    (row) => !row.isOther && budgetByLabel.has(row.key)
  );

  const totalTitle =
    heatmap.totals.costUsd > 0
      ? `窗口估算成本 ${formatUsd(heatmap.totals.costUsd)}（定价快照 ${PRICING_AS_OF}）${
          hasUnpriced
            ? `；另有约 ${formatTokenCount(heatmap.totals.unpricedTokens)} token 未收录定价，未计入金额`
            : ""
        }`
      : `本窗口的模型都未收录定价，成本不可得；token 合计 ${formatTokenCount(
          heatmap.totals.tokens
        )}`;

  const windowTotal =
    heatmap.totals.costUsd > 0 ? (
      <>
        <span className={styles.totalValue}>{formatUsd(heatmap.totals.costUsd)}</span>
        {hasUnpriced ? <span className={styles.unpricedMark}>未定价</span> : null}
      </>
    ) : (
      <span className={`${styles.totalValue} ${styles.unpricedText}`}>未定价</span>
    );

  const footnoteParts = [
    `窗口跟随上方区间选择器（近 ${heatmap.windowDays} 天），与消耗日历固定 365 天不同；最右一列是今天。`,
    `色深 = 已定价成本的四分位（0 成本格不进档位）；成本按定价快照（${PRICING_AS_OF}）逐模型折算，不是账单。`
  ];
  if (hasUnpriced) {
    footnoteParts.push(
      "斜纹格含未收录定价的模型：其 token 计入读数，但不计入金额；行合计里的「未定价」指这些 token。"
    );
  }
  if (allUnpriced) {
    footnoteParts.push(
      "本窗口的模型都不在定价快照里：网格仍按 token 展示消耗，但成本不可得，不打印 $0.00。"
    );
  }

  return (
    <div data-probe="cost-heatmap">
      <Panel title={SCOPE_LABEL} ariaLabel={SCOPE_LABEL} actions={scopeActions}>
        <div className={styles.root}>
          <div className={styles.head}>
            <p className={styles.caliber}>
              日 × 项目 · 色深 = 估算成本四分位 · 斜纹 = 含未收录定价
            </p>
            <div className={styles.total} data-probe="cost-heatmap-total" title={totalTitle}>
              <span className={styles.totalLabel}>窗口合计</span>
              {windowTotal}
            </div>
          </div>

          {allUnpriced ? (
            <p className={styles.costUnavailable} data-probe="cost-heatmap-unpriced-note">
              本窗口的模型都未收录定价：成本不可得，网格只表示 token 消耗。
            </p>
          ) : null}

          <div className={styles.scroll} data-probe="cost-heatmap-scroll" ref={scrollRef}>
            <div
              className={styles.grid}
              role="grid"
              aria-label={`${SCOPE_LABEL}：近 ${heatmap.windowDays} 天，日 × 项目估算成本`}
              data-days={heatmap.windowDays}
              {...(hasBudgetRows ? { "data-has-budgets": "true" } : {})}
              style={{ minWidth: gridMinWidth }}
            >
              <div
                className={styles.monthRow}
                role="row"
                style={{ gridTemplateColumns: columnTemplate }}
              >
                <div role="columnheader" aria-hidden="true" className={styles.corner} />
                {monthGroups.map((group) => (
                  <div
                    key={group.key}
                    role="columnheader"
                    className={styles.monthMark}
                    style={{ gridColumn: `span ${group.span}` }}
                    title={group.label || undefined}
                  >
                    {group.label}
                  </div>
                ))}
              </div>

              <div
                className={styles.dateRow}
                role="row"
                style={{ gridTemplateColumns: columnTemplate }}
              >
                <div role="columnheader" className={`${styles.axisLabel} ${styles.axisLabelStart}`}>
                  {ROW_LABEL}
                </div>
                {dayHeaders.map((header, colIndex) => (
                  <div
                    key={header.dayStart}
                    role="columnheader"
                    className={`${styles.dayHead}${header.isToday ? ` ${styles.todayHead}` : ""}${
                      colIndex === colCount - 1 ? ` ${styles.dayHeadEnd}` : ""
                    }`}
                    aria-label={`${fullDateText(header.dayStart)}${header.isToday ? "，今天" : ""}`}
                    title={`${fullDateText(header.dayStart)}${header.isToday ? "（今天）" : ""}`}
                  >
                    {header.label ? <span className={styles.dayLabel}>{header.label}</span> : null}
                    {header.isToday ? <span className={styles.todayDot} aria-hidden="true" /> : null}
                  </div>
                ))}
                <div role="columnheader" className={`${styles.axisLabel} ${styles.totalAxis}`}>
                  {TOTAL_LABEL}
                </div>
              </div>

              {heatmap.rows.map((row, rowIndex) => {
                const budget = row.isOther ? undefined : budgetByLabel.get(row.key);
                return (
                <div
                  key={row.key}
                  role="row"
                  className={styles.gridRow}
                  data-probe="cost-heatmap-row"
                  data-project={row.key}
                  {...(row.isOther ? { "data-other": "true" } : {})}
                  style={{ gridTemplateColumns: columnTemplate }}
                >
                  <div role="rowheader" className={styles.rowLabel} title={rowTitleOf(row, budget)}>
                    <span className={styles.projectName}>{rowNameOf(row)}</span>
                    {budget ? (
                      <span
                        className={styles.budgetMark}
                        data-probe="heat-budget-mark"
                        data-over={budget.over ? "true" : "false"}
                      >
                        {budgetHeatmapMark(budget)}
                      </span>
                    ) : null}
                  </div>
                  {row.cells.map((cell, colIndex) => {
                    const isSelected =
                      selected?.rowKey === row.key && selected.dayStart === cell.dayStart;
                    const canExpand = cell.sessions > 0;
                    const label = cellLabelOf(cell, row, todayStart);
                    return (
                      <div key={cell.dayStart} role="gridcell" className={styles.cellWrap}>
                        <button
                          type="button"
                          ref={(element) => {
                            const key = cellKey(rowIndex, colIndex);
                            if (element) cellRefs.current.set(key, element);
                            else cellRefs.current.delete(key);
                          }}
                          className={styles.cell}
                          data-probe="cost-heatmap-cell"
                          data-day={isoDayOf(cell.dayStart)}
                          data-project={row.key}
                          data-level={cell.level}
                          data-cost={cell.costUsd}
                          data-tokens={cell.tokens}
                          data-unpriced={cell.unpriced ? "true" : "false"}
                          data-sessions={cell.sessions}
                          data-today={cell.dayStart === todayStart ? "true" : "false"}
                          title={label}
                          aria-label={label}
                          {...(canExpand ? { "aria-expanded": isSelected } : {})}
                          tabIndex={
                            focusRow === rowIndex && focusCol === colIndex ? 0 : -1
                          }
                          onClick={() => onCellClick(rowIndex, colIndex, row, cell)}
                          onKeyDown={(event) => onCellKeyDown(event, rowIndex, colIndex)}
                          onMouseEnter={() => setHovered({ row: rowIndex, col: colIndex })}
                          onMouseLeave={() => setHovered(null)}
                          onFocus={() => setFocus({ row: rowIndex, col: colIndex })}
                        >
                          <span className={styles.swatch} aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                  <div role="gridcell" className={styles.rowTotal} title={rowTotalTitle(row)}>
                    {rowTotalNode(row)}
                  </div>
                </div>
                );
              })}
            </div>
          </div>

          <p className={styles.readout} data-probe="cost-heatmap-readout">
            {readout}
          </p>

          <div
            className={styles.legend}
            data-probe="cost-heatmap-legend"
            aria-label="成本色阶图例"
          >
            <span className={styles.legendText}>无消耗</span>
            <span
              className={styles.legendCell}
              data-legend-kind="empty"
              title="无消耗"
              aria-hidden="true"
            />
            <span className={styles.legendText}>少</span>
            {[1, 2, 3, 4].map((level) => (
              <span
                key={level}
                className={styles.legendCell}
                data-legend-kind="level"
                data-legend-level={level}
                title={`成本档位 ${level}`}
                aria-hidden="true"
              />
            ))}
            <span className={styles.legendText}>多</span>
            <span className={styles.legendSep} aria-hidden="true" />
            <span
              className={styles.legendCell}
              data-legend-kind="unpriced"
              title="含未收录定价的模型（token 计入、金额不计入）"
              aria-hidden="true"
            />
            <span className={styles.legendText}>未定价</span>
          </div>

          {drill ? (
            <DrillDown
              row={drill.row}
              cell={drill.cell}
              sessions={drill.sessions}
              sessionsByPath={sessionsByPath}
              onOpenSession={onOpenSession}
              onClose={closeDrill}
            />
          ) : null}

          <p className={styles.footnote} data-probe="cost-heatmap-footnote">
            {footnoteParts.join(" ")}
          </p>
        </div>
      </Panel>
    </div>
  );
}

/**
 * 展开区（当天该项目的会话清单）：标题 / 当日该项目 token / 估算成本（或
 * 「未定价」）/ 占该格比例。占比按 token 计算——成本有未定价破洞，不能当分母。
 * Escape 在展开区内任意焦点处都能收起并把焦点还给格子（容器上的一个处理器）。
 */
function DrillDown({
  row,
  cell,
  sessions,
  sessionsByPath,
  onOpenSession,
  onClose
}: {
  row: CostHeatmapRow;
  cell: CostHeatmapCell;
  sessions: ReturnType<typeof costHeatmapCellSessionsOf>;
  sessionsByPath: ReadonlyMap<string, SessionMeta>;
  onOpenSession?: (session: SessionMeta) => void;
  onClose: () => void;
}) {
  const metaParts: string[] = [];
  if (cell.tokens === 0) {
    metaParts.push("无 token 读数");
  } else {
    metaParts.push(cell.costUsd > 0 ? `估算成本 ${formatUsd(cell.costUsd)}` : "成本不可得");
    metaParts.push(`${formatTokenCount(cell.tokens)} token`);
  }
  metaParts.push(`${cell.sessions} 个会话`);
  if (row.isOther) metaParts.push(`含 ${row.foldedProjects.length} 个项目`);

  const sessionReadoutOf = (session: CostHeatmapSessionRow): string => {
    // 该格没有 token 时不存在分母，不写「占该格 0.0%」——那是编出来的比例。
    const share =
      cell.tokens > 0 ? ` · 占该格 ${formatShareText(session)}` : "";
    if (session.costUsd > 0) {
      const unpriced = session.unpricedTokens > 0 ? " · 部分未定价" : "";
      return `${formatUsd(session.costUsd)} · ${formatTokenCount(
        session.tokens
      )} token${share}${unpriced}`;
    }
    if (session.tokens > 0) {
      return `未定价 · ${formatTokenCount(session.tokens)} token${share}`;
    }
    return "无 token 读数";
  };

  return (
    <section
      className={styles.drill}
      data-probe="cost-heatmap-drill"
      aria-label={`${fullDateText(cell.dayStart)} · ${rowNameOf(row)} 会话清单`}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className={styles.drillHead}>
        <div className={styles.drillHeading}>
          <span className={styles.drillTitle}>
            {`${fullDateText(cell.dayStart)} · ${rowNameOf(row)}`}
          </span>
          <span className={styles.drillMeta}>{metaParts.join(" · ")}</span>
        </div>
        <button type="button" className={styles.clear} onClick={onClose}>
          × 收起
        </button>
      </div>

      {cell.unpriced ? (
        <p className={styles.unpricedNote}>
          部分或全部 token 未收录定价：token 是读数，成本只统计已知部分。
        </p>
      ) : null}

      {sessions.rows.length === 0 ? (
        <p className={styles.drillEmpty}>这个格子里没有会话记录。</p>
      ) : (
        <ul
          className={styles.drillList}
          aria-label={`${fullDateText(cell.dayStart)} · ${rowNameOf(row)} 会话`}
        >
          {sessions.rows.map((sessionRow, index) => {
            const session = sessionsByPath.get(sessionRow.path);
            const canOpen =
              sessionRow.path !== "" && session !== undefined && onOpenSession !== undefined;
            const project = projectNameOf(sessionRow.projectLabel, sessionRow.projectPath);
            const readout = sessionReadoutOf(sessionRow);
            const spoken = `${sessionRow.title}（项目：${project}）· ${readout}`;
            const label = canOpen ? `打开会话：${spoken}` : `${spoken} · 当前不可打开`;
            return (
              <li key={sessionRow.path === "" ? `anonymous:${index}` : sessionRow.path}>
                <button
                  type="button"
                  className={styles.drillRow}
                  data-probe="cost-heatmap-drill-session"
                  data-session-path={sessionRow.path}
                  title={label}
                  aria-label={label}
                  disabled={!canOpen}
                  onClick={
                    canOpen
                      ? () => {
                          onOpenSession(session);
                        }
                      : undefined
                  }
                >
                  <span className={styles.drillRowTitle}>{sessionRow.title}</span>
                  <span className={styles.drillRowRead}>{readout}</span>
                  {row.isOther ? (
                    <span className={styles.drillRowProject}>{project}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <p className={styles.drillFootnote}>
        {`占比按 token 计算（成本有未定价缺口，不能当分母）；成本按定价快照（${PRICING_AS_OF}）折算。`}
      </p>
    </section>
  );
}
