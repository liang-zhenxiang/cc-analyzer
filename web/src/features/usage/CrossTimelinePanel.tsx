import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { EmptyState } from "../../components/EmptyState";
import { Panel } from "../../components/Panel";
import { Skeleton } from "../../components/Skeleton";
import { formatFullDate, formatTokenCount } from "../../lib/format";
import { useFontScale } from "../settings/fontScale";
import { dayStartOf, formatDayLabel, type UsageSessionInput } from "./usageAggregations";
import { SOURCE_LABELS } from "./sourceProvenance";
import {
  buildCrossTimeline,
  bucketRangeLabel,
  CROSS_TIMELINE_BUCKET_COUNT,
  CROSS_TIMELINE_BUCKET_MINUTES,
  type CrossTimeline,
  type CrossTimelineDay,
  type CrossTimelineLane
} from "./crossTimeline";
import { cappedAxisTicks } from "./charts/BarChart";
import {
  formatAxisValue,
  GridLine,
  niceAxisMax
} from "./charts/chartPrimitives";
import styles from "./CrossTimelinePanel.module.css";

/**
 * 跨来源统一时间轴（Issue #491）：用量页的全宽面板。
 *
 * 上半泳道 Claude（实色）、下半泳道 Codex（斜纹），共享同一条时间轴与同一个
 * token 刻度。用「上下镜像」而不是两条各自带基线的横条：镜像天然只有一个零线、
 * 一套刻度，两种来源的柱高可以直接比；如果各画一条纵轴，无论怎么解释都会让
 * 人以为两条轨可以各自定标。
 *
 * 颜色只从 `--chart-1` / `--chart-2`（及其 -soft）取，这是本图内部的系列顺序，
 * 与「跨来源对比」一致；不借 `--cat-*`，不用 `--accent` 表示来源。斜纹在这里
 * 表示**来源**（Codex），不是「未定价」——图例与泳道标签都写明。
 */

const WIDTH = 960;
/** 泳道标签槽（Claude / Codex）与纵轴刻度槽。 */
const LABEL_WIDTH = 62;
const TICK_WIDTH = 46;
const PLOT_X = LABEL_WIDTH + TICK_WIDTH;
const PLOT_RIGHT = 12;
const PLOT_TOP = 12;
/** 镜像图每一半的绘图高度；上下两半各占这么多，零线在中间。 */
const HALF_HEIGHT = 104;
const X_AXIS_HEIGHT = 22;
const MIN_BAR_HEIGHT = 1;

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;

function weekdayLabel(dayStart: number): string {
  return `周${WEEKDAYS[new Date(dayStart).getDay()]}`;
}

function dayAriaLabel(
  cell: CrossTimelineDay,
  hasClaude: boolean,
  hasCodex: boolean,
  selected: boolean
): string {
  const parts: string[] = [];
  if (hasClaude) {
    parts.push(
      `${SOURCE_LABELS.claude} ${formatTokenCount(cell.claude.tokens)} token、${cell.claude.sessions} 个会话`
    );
  }
  if (hasCodex) {
    parts.push(
      `${SOURCE_LABELS.codex} ${formatTokenCount(cell.codex.tokens)} token、${cell.codex.sessions} 个会话`
    );
  }
  if (parts.length === 0) parts.push(`没有 token 读数、${cell.sessions} 个会话`);
  return `${formatFullDate(cell.dayStart)}（${weekdayLabel(cell.dayStart)}）${parts.join(
    "，"
  )}，合计 ${formatTokenCount(cell.tokens)} token。${selected ? "已选中。" : ""}`;
}

/** 日期带里每天一格：日期、星期、合计 token、两来源占比条（装饰，读屏读完整句）。 */
function DayCell({
  cell,
  index,
  hasClaude,
  hasCodex,
  selected,
  controls,
  onSelect
}: {
  cell: CrossTimelineDay;
  index: number;
  hasClaude: boolean;
  hasCodex: boolean;
  selected: boolean;
  controls: string;
  onSelect: () => void;
}) {
  const total = cell.tokens;
  const claudeShare = total > 0 ? (cell.claude.tokens / total) * 100 : 0;
  const codexShare = total > 0 ? (cell.codex.tokens / total) * 100 : 0;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls={controls}
      aria-label={dayAriaLabel(cell, hasClaude, hasCodex, selected)}
      title={dayAriaLabel(cell, hasClaude, hasCodex, selected)}
      tabIndex={selected ? 0 : -1}
      data-probe="cross-timeline-day"
      data-day-index={index}
      data-day-start={cell.dayStart}
      data-selected={selected ? "true" : "false"}
      className={styles.day}
      onClick={onSelect}
    >
      <span className={styles.dayTop}>
        <span className={styles.dayDate}>{formatDayLabel(cell.dayStart)}</span>
        <span className={styles.dayWeekday}>{weekdayLabel(cell.dayStart)}</span>
      </span>
      <span className={styles.dayTokens}>{formatTokenCount(total)}</span>
      <span className={styles.daySessions}>
        {cell.sessions > 0 ? `${cell.sessions} 个会话` : "—"}
      </span>
      <span className={styles.daySplit} aria-hidden="true">
        {claudeShare > 0 ? (
          <span
            className={styles.daySplitClaude}
            style={{ width: `${claudeShare}%` }}
          />
        ) : null}
        {codexShare > 0 ? (
          <span
            className={styles.daySplitCodex}
            style={{ width: `${codexShare}%` }}
          />
        ) : null}
      </span>
    </button>
  );
}

/**
 * 主图 + 常显读数。`key` 由选中日决定：切日时整块重挂，键盘游标与读数一起
 * 回到新一天的峰值，不会带着上一天的下标指到无意义的桶。
 */
function TimelineBody({
  timeline,
  regionId
}: {
  timeline: CrossTimeline;
  regionId: string;
}) {
  const fontScale = useFontScale();
  const hatchId = `cross-timeline-hatch-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const readoutId = `cross-timeline-readout-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [cursor, setCursor] = useState<number | null>(null);

  const lanes: CrossTimelineLane[] = [];
  if (timeline.hasClaude) lanes.push(timeline.claude);
  if (timeline.hasCodex) lanes.push(timeline.codex);

  const axisMax = timeline.maxTokens > 0 ? niceAxisMax(timeline.maxTokens) : 0;
  const ticks = axisMax > 0 ? cappedAxisTicks(axisMax, 3) : [0];
  const plotWidth = WIDTH - PLOT_X - PLOT_RIGHT;
  const slot = plotWidth / CROSS_TIMELINE_BUCKET_COUNT;
  const barWidth = Math.max(1, Math.min(slot * 0.72, 8));
  const both = timeline.hasClaude && timeline.hasCodex;
  // 双来源是上下镜像（零线居中）；单来源只画一条向上的泳道，不留下半张空图。
  const zeroY = PLOT_TOP + HALF_HEIGHT;
  const bottomY = both ? zeroY + HALF_HEIGHT : zeroY;
  const height = bottomY + X_AXIS_HEIGHT;

  // 刻度文字只画在上半区（共用的一套）；下半区只镜像网格线，不重复标签。
  // 选中日没有 token 时只留一条 0 线，不给一个「0 / 1」的假刻度。
  const yOf = (value: number) =>
    axisMax > 0 ? zeroY - (Math.min(1, value / axisMax) * HALF_HEIGHT) : zeroY;
  const mirroredYOf = (value: number) =>
    axisMax > 0 ? zeroY + Math.min(1, value / axisMax) * HALF_HEIGHT : zeroY;

  const activeIndex =
    cursor ?? timeline.peakBucketIndex ?? 0;
  const claudeBucket = timeline.claude.buckets[activeIndex];
  const codexBucket = timeline.codex.buckets[activeIndex];

  const barX = (index: number) => PLOT_X + index * slot + (slot - barWidth) / 2;

  const hourStep = fontScale > 1.2 ? 6 : 3;
  const hourTicks: number[] = [];
  for (let hour = 0; hour <= 24; hour += hourStep) hourTicks.push(hour);
  if (hourTicks[hourTicks.length - 1] !== 24) hourTicks.push(24);

  const laneAria =
    lanes.length === 2
      ? "上半泳道 Claude 实色，下半泳道 Codex 斜纹"
      : lanes[0]?.source === "claude"
        ? "只有 Claude 一条泳道"
        : "只有 Codex 一条泳道";
  const peakText =
    timeline.peakBucketIndex === null
      ? "选中日没有 token 读数"
      : `峰值时段 ${bucketRangeLabel(timeline.peakBucketIndex)}，合计 ${formatTokenCount(
          timeline.peakTokens
        )} token`;
  const summary = `选中日期 ${formatFullDate(
    timeline.selectedDayStart
  )} 的 24 小时 token 时间轴；${laneAria}${
    lanes.length === 2 ? "，两条泳道共用同一刻度" : ""
  }；${peakText}。左右方向键查看各时段读数。`;

  function stepCursor(delta: number) {
    setCursor((previous) => {
      const base = previous ?? timeline.peakBucketIndex ?? 0;
      return Math.min(CROSS_TIMELINE_BUCKET_COUNT - 1, Math.max(0, base + delta));
    });
  }

  function jumpCursor(index: number) {
    setCursor(Math.min(CROSS_TIMELINE_BUCKET_COUNT - 1, Math.max(0, index)));
  }

  function onChartKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    const step = event.shiftKey ? 6 : 1;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepCursor(-step);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepCursor(step);
    } else if (event.key === "Home") {
      event.preventDefault();
      jumpCursor(0);
    } else if (event.key === "End") {
      event.preventDefault();
      jumpCursor(CROSS_TIMELINE_BUCKET_COUNT - 1);
    }
  }

  return (
    <div id={regionId} role="tabpanel" aria-label={`${formatFullDate(timeline.selectedDayStart)} 的时间轴`}>
      <div className={styles.chartHead}>
        <span className={styles.chartTitle}>选中日 24 小时</span>
        <span className={styles.chartMeta}>
          {lanes.length === 2
            ? "上半 Claude 实色（向上） · 下半 Codex 斜纹（向下） · 共用左侧刻度"
            : lanes[0]?.source === "claude"
              ? "Claude 实色 · 暂无可比来源"
              : "Codex 斜纹 · 暂无可比来源"}
        </span>
      </div>

      <svg
        viewBox={`0 0 ${WIDTH} ${height}`}
        role="img"
        aria-label={summary}
        aria-describedby={readoutId}
        tabIndex={0}
        className={styles.chart}
        data-probe="cross-timeline-chart"
        onKeyDown={onChartKeyDown}
      >
        <defs>
          <pattern
            id={hatchId}
            patternUnits="userSpaceOnUse"
            width="5"
            height="5"
            patternTransform="rotate(45)"
          >
            <rect width="5" height="5" className={styles.hatchBase} />
            <line x1="0" y1="0" x2="0" y2="5" className={styles.hatchLine} />
          </pattern>
        </defs>

        {ticks.map((tick) => (
          <g key={`tick-${tick}`}>
            <GridLine
              x1={PLOT_X}
              x2={WIDTH - PLOT_RIGHT}
              y={yOf(tick)}
              label={formatAxisValue(tick)}
              strong={tick === 0}
            />
            {both && tick > 0 ? (
              <GridLine
                x1={PLOT_X}
                x2={WIDTH - PLOT_RIGHT}
                y={mirroredYOf(tick)}
              />
            ) : null}
          </g>
        ))}

        {/* 泳道标签：文字 + 形状两通道；颜色只是第二通道。x=4 给字形左缘留
            一点余量，避免贴边被 viewBox 裁掉。 */}
        {both ? (
          <>
            <text x={4} y={PLOT_TOP + 16} className={styles.laneLabel}>
              Claude
            </text>
            <text x={4} y={PLOT_TOP + 32} className={styles.laneMeta}>
              向上 · 实色
            </text>
            <rect
              x={4}
              y={PLOT_TOP + 40}
              width={10}
              height={10}
              className={styles.laneSwatchClaude}
              aria-hidden="true"
            />
            <text x={4} y={bottomY - 34} className={styles.laneLabel}>
              Codex
            </text>
            <text x={4} y={bottomY - 18} className={styles.laneMeta}>
              向下 · 斜纹
            </text>
            <rect
              x={4}
              y={bottomY - 10}
              width={10}
              height={10}
              className={styles.laneSwatchCodex}
              fill={`url(#${hatchId})`}
              aria-hidden="true"
            />
          </>
        ) : (
          <>
            <text x={4} y={PLOT_TOP + 16} className={styles.laneLabel}>
              {lanes[0]?.label}
            </text>
            <text x={4} y={PLOT_TOP + 32} className={styles.laneMeta}>
              {lanes[0]?.source === "claude" ? "实色" : "斜纹"}
            </text>
            <rect
              x={4}
              y={PLOT_TOP + 40}
              width={10}
              height={10}
              className={
                lanes[0]?.source === "claude"
                  ? styles.laneSwatchClaude
                  : styles.laneSwatchCodex
              }
              fill={
                lanes[0]?.source === "codex" ? `url(#${hatchId})` : undefined
              }
              aria-hidden="true"
            />
          </>
        )}

        {/* 数据柱：上半向上、下半向下，同 token 同高度。 */}
        {timeline.hasClaude
          ? timeline.claude.buckets.map((bucket, index) => {
              if (bucket.tokens <= 0) return null;
              const barHeight = Math.max(
                (bucket.tokens / axisMax) * HALF_HEIGHT,
                MIN_BAR_HEIGHT
              );
              return (
                <rect
                  key={`claude-${index}`}
                  x={barX(index)}
                  y={zeroY - barHeight}
                  width={barWidth}
                  height={barHeight}
                  className={styles.barClaude}
                  data-probe="cross-timeline-bar"
                  data-source="claude"
                />
              );
            })
          : null}
        {timeline.hasCodex
          ? timeline.codex.buckets.map((bucket, index) => {
              if (bucket.tokens <= 0) return null;
              const barHeight = Math.max(
                (bucket.tokens / axisMax) * HALF_HEIGHT,
                MIN_BAR_HEIGHT
              );
              return (
                <rect
                  key={`codex-${index}`}
                  x={barX(index)}
                  y={zeroY}
                  width={barWidth}
                  height={barHeight}
                  className={styles.barCodex}
                  fill={`url(#${hatchId})`}
                  data-probe="cross-timeline-bar"
                  data-source="codex"
                />
              );
            })
          : null}

        {/* 游标：竖带 + 中线；读数在下方常显。 */}
        <g aria-hidden="true" pointerEvents="none">
          <rect
            x={PLOT_X + activeIndex * slot}
            y={PLOT_TOP}
            width={slot}
            height={bottomY - PLOT_TOP}
            className={styles.cursorBand}
          />
          <line
            x1={PLOT_X + activeIndex * slot + slot / 2}
            x2={PLOT_X + activeIndex * slot + slot / 2}
            y1={PLOT_TOP}
            y2={bottomY}
            className={styles.cursorLine}
          />
        </g>

        {/* 鼠标 / 触控命中区：每个时间列一条，覆盖上下两条泳道。 */}
        <g
          aria-hidden="true"
          onPointerLeave={() => setCursor(null)}
        >
          {Array.from({ length: CROSS_TIMELINE_BUCKET_COUNT }, (_, index) => (
            <rect
              key={`hit-${index}`}
              x={PLOT_X + index * slot}
              y={PLOT_TOP}
              width={slot}
              height={bottomY - PLOT_TOP}
              className={styles.hit}
              data-probe="cross-timeline-bucket"
              data-bucket-index={index}
              onPointerEnter={() => setCursor(index)}
              onPointerDown={() => setCursor(index)}
            />
          ))}
        </g>

        {/* 时间轴：24 个整点，字大时抽稀。 */}
        {hourTicks.map((hour) => (
          <text
            key={`hour-${hour}`}
            x={PLOT_X + (hour / 24) * plotWidth}
            y={height - 5}
            textAnchor={hour === 0 ? "start" : hour === 24 ? "end" : "middle"}
            className={styles.hourTick}
          >
            {String(hour).padStart(2, "0")}
          </text>
        ))}
      </svg>

      <div
        id={readoutId}
        className={styles.readout}
        data-probe="cross-timeline-readout"
        aria-live="polite"
      >
        <span className={styles.readoutWhen}>
          <span className={styles.readoutDay}>{formatDayLabel(timeline.selectedDayStart)}</span>
          <span className={styles.readoutRange}>{bucketRangeLabel(activeIndex)}</span>
          <span className={styles.readoutHint}>
            {cursor === null
              ? timeline.peakBucketIndex === null
                ? "无读数"
                : "峰值时段"
              : "所选时段"}
          </span>
        </span>
        <span className={styles.readoutSources}>
          {timeline.hasClaude ? (
            <span
              className={styles.readoutSource}
              data-probe="cross-timeline-readout-source"
              data-source="claude"
            >
              <span className={styles.swatchClaude} aria-hidden="true" />
              <span className={styles.readoutSourceName}>{timeline.claude.label}</span>
              <span className={styles.readoutValue}>
                {formatTokenCount(claudeBucket.tokens)}
              </span>
              <span className={styles.readoutUnit}>token</span>
              <span className={styles.readoutSessions}>{`${claudeBucket.sessions} 个会话`}</span>
            </span>
          ) : null}
          {timeline.hasCodex ? (
            <span
              className={styles.readoutSource}
              data-probe="cross-timeline-readout-source"
              data-source="codex"
            >
              <span className={styles.swatchCodex} aria-hidden="true" />
              <span className={styles.readoutSourceName}>{timeline.codex.label}</span>
              <span className={styles.readoutValue}>
                {formatTokenCount(codexBucket.tokens)}
              </span>
              <span className={styles.readoutUnit}>token</span>
              <span className={styles.readoutSessions}>{`${codexBucket.sessions} 个会话`}</span>
            </span>
          ) : null}
        </span>
      </div>

      <div className={styles.legendRow}>
        <ul className={styles.legend} aria-label="来源图例">
          {timeline.hasClaude ? (
            <li>
              <span className={styles.swatchClaude} aria-hidden="true" />
              <span>Claude · 实色</span>
            </li>
          ) : null}
          {timeline.hasCodex ? (
            <li>
              <span className={styles.swatchCodex} aria-hidden="true" />
              <span>Codex · 斜纹</span>
            </li>
          ) : null}
        </ul>
        <span className={styles.legendMeta}>
          {lanes.length === 2
            ? "10 分钟 / 柱 · 两条泳道共用左侧刻度"
            : "10 分钟 / 柱 · 单泳道降级"}
        </span>
      </div>

      {timeline.hasClaude !== timeline.hasCodex ? (
        <p className={styles.singleNote} data-probe="cross-timeline-single-note">
          {timeline.hasClaude
            ? "本窗口只有 Claude 数据，暂无可比来源。"
            : "本窗口只有 Codex 数据，暂无可比来源。"}
        </p>
      ) : null}

      <p className={styles.footnote}>
        {`时间桶 ${CROSS_TIMELINE_BUCKET_MINUTES} 分钟；柱高 = 该时段四类 token 之和，按选中日所有桶的最大值定标（双来源时两条泳道共用，不按来源各自归一化）。记录按本地时刻分桶，跨午夜只落当天那段；会话数含没有 usage 的对话记录。`}
      </p>
      <p className={styles.footnote}>
        {"斜纹在这里表示来源（Codex），不是「未定价」；估算成本不在此图。切换日期会按当天泳道重新定标，跨日比较请看日期带合计。"}
      </p>
    </div>
  );
}

/**
 * 跨来源时间轴面板。纯 Claude / 纯 Codex 不隐藏面板：单泳道如实降级并说明，
 * 因为「另一来源为 0」本身也是这条时间轴要回答的事实之一。
 */
export function CrossTimelinePanel({
  inputs,
  days,
  now,
  scanning = false
}: {
  inputs: readonly UsageSessionInput[];
  days: number;
  /** 页面唯一的读数时钟；与 KPI、跨来源对比同源。 */
  now: number;
  /** 渐进扫描中沿用页面骨架，避免把半份数据画成「这一天只有这些」。 */
  scanning?: boolean;
}) {
  const [selectedDayStart, setSelectedDayStart] = useState<number | null>(null);
  const bandRef = useRef<HTMLDivElement>(null);
  const regionId = useId();

  // 只按本地日取整：读数时钟每 30 秒跳动时，面板只在跨日时重算。
  const today = dayStartOf(now);
  const timeline = useMemo(
    () => buildCrossTimeline(inputs, days, today, selectedDayStart ?? undefined),
    [inputs, days, today, selectedDayStart]
  );

  // 区间切换后旧选中日可能已经离场：跟随模型回退到窗口里的最近有读数日。
  useEffect(() => {
    if (selectedDayStart !== null && !timeline.dayStarts.includes(selectedDayStart)) {
      setSelectedDayStart(timeline.selectedDayStart);
    }
  }, [selectedDayStart, timeline.dayStarts, timeline.selectedDayStart]);

  // 90 天时日期带横向滚动，并默认把选中日（默认今天或最近有读数日）滚进视野。
  // 用 scrollLeft 而不是 scrollIntoView：后者会连带滚动页面本身。
  useEffect(() => {
    const container = bandRef.current;
    if (!container) return;
    const index = timeline.dayStarts.indexOf(timeline.selectedDayStart);
    if (index === -1) return;
    const target = container.querySelector<HTMLButtonElement>(
      `[data-day-index="${index}"]`
    );
    if (!target) return;
    const left = target.offsetLeft - (container.clientWidth - target.offsetWidth) / 2;
    container.scrollLeft = Math.max(0, left);
  }, [timeline.selectedDayStart, timeline.dayStarts]);

  const selectedIndex = timeline.dayStarts.indexOf(timeline.selectedDayStart);

  function selectDay(index: number) {
    const day = timeline.dayStarts[index];
    if (day === undefined) return;
    setSelectedDayStart(day);
  }

  function onBandKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const current = selectedIndex === -1 ? timeline.dayStarts.length - 1 : selectedIndex;
    let next = current;
    if (event.key === "ArrowLeft") next = Math.max(0, current - 1);
    else if (event.key === "ArrowRight") next = Math.min(timeline.dayStarts.length - 1, current + 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = timeline.dayStarts.length - 1;
    selectDay(next);
    // 日期格已经全部在 DOM 里：先移焦点，选中态在下一帧重渲染。
    bandRef.current
      ?.querySelector<HTMLButtonElement>(`[data-day-index="${next}"]`)
      ?.focus();
  }

  const scope = <span className={styles.scope}>{`近 ${timeline.days} 天`}</span>;

  if (scanning) {
    return (
      <div className={styles.root} data-probe="cross-timeline-panel">
        <Panel title="跨来源时间轴" ariaLabel="跨来源时间轴" actions={scope}>
          <Skeleton
            variant="table"
            rows={4}
            label="正在读取会话，准备跨来源时间轴"
          />
        </Panel>
      </div>
    );
  }

  if (!timeline.hasAnyRecords) {
    return (
      <div className={styles.root} data-probe="cross-timeline-panel">
        <Panel title="跨来源时间轴" ariaLabel="跨来源时间轴" actions={scope}>
          <EmptyState
            title="所选区间没有会话记录"
            description={`近 ${timeline.days} 天的本地日志里没有可画的记录；换一个更长的区间，或先产生新的会话。`}
          />
        </Panel>
      </div>
    );
  }

  if (!timeline.hasClaude && !timeline.hasCodex) {
    return (
      <div className={styles.root} data-probe="cross-timeline-panel">
        <Panel title="跨来源时间轴" ariaLabel="跨来源时间轴" actions={scope}>
          <EmptyState
            title="所选区间没有 token 读数"
            description="这些会话只有对话记录、没有携带 usage；token 不会被记成 0，时间轴因此不画。"
          />
        </Panel>
      </div>
    );
  }

  return (
    <div className={styles.root} data-probe="cross-timeline-panel">
      <Panel title="跨来源时间轴" ariaLabel="跨来源时间轴" actions={scope}>
        <div className={styles.content}>
          <div className={styles.intro}>
            <p className={styles.introTitle}>同一天里 Claude 与 Codex 怎么交替</p>
            <p className={styles.introMeta}>
              {timeline.hasClaude && timeline.hasCodex
                ? "先选一天，再看 24 小时里两个来源的 10 分钟 token 柱；两条泳道共用左侧刻度。"
                : "先选一天，再看 24 小时里这个来源的 10 分钟 token 柱；单泳道如实降级。"}
            </p>
          </div>

          <div className={styles.bandBlock}>
            <div className={styles.bandHead}>
              <span className={styles.bandTitle}>按日选择</span>
              <span className={styles.bandMeta}>每天一格 · 合计 token</span>
            </div>
            <div
              className={styles.band}
              role="tablist"
              aria-label="选择日期"
              ref={bandRef}
              onKeyDown={onBandKeyDown}
            >
              {timeline.cells.map((cell, index) => (
                <DayCell
                  key={cell.dayStart}
                  cell={cell}
                  index={index}
                  hasClaude={timeline.hasClaude}
                  hasCodex={timeline.hasCodex}
                  selected={index === selectedIndex}
                  controls={regionId}
                  onSelect={() => selectDay(index)}
                />
              ))}
            </div>
          </div>

          <TimelineBody
            key={timeline.selectedDayStart}
            timeline={timeline}
            regionId={regionId}
          />
        </div>
      </Panel>
    </div>
  );
}
