import {
  useEffect,
  useId,
  useMemo,
  useState,
  type KeyboardEvent
} from "react";
import { EmptyState } from "../../components/EmptyState";
import { Panel } from "../../components/Panel";
import { Skeleton } from "../../components/Skeleton";
import {
  formatModelId,
  formatTokenCount,
  formatUsd
} from "../../lib/format";
import { useFontScale } from "../settings/fontScale";
import { ProvenanceBadge } from "./ProvenanceBadge";
import { useCustomPricing } from "./customPricing";
import { PRICING_AS_OF } from "./pricingSnapshot";
import {
  dayStartOf,
  formatDayLabel,
  isoDayOf,
  type UsageSessionInput
} from "./usageAggregations";
import {
  buildModelCostTrend,
  type ModelCostTrend,
  type ModelCostTrendDay,
  type ModelCostTrendModel
} from "./modelCostTrend";
import { cappedAxisTicks } from "./charts/BarChart";
import { GridLine, niceAxisMax } from "./charts/chartPrimitives";
import styles from "./ModelCostTrendPanel.module.css";

/**
 * 模型成本构成趋势（Issue #575）：用量页全宽面板，每日按模型堆叠的估算成本
 * 面积图，回答「每天的钱花在哪个模型上、构成怎么变」。
 *
 * 视觉与数据纪律：
 * - 颜色只从 `--chart-1..6`（及其 `-soft`）取，按窗口成本降序循环分配；不借
 *   `--cat-*`，不硬编码色值。大面积填充只用 `-soft`，实色只给描边 / 图例
 *   色块 / 游标点；
 * - 未定价模型绝不按 $0 计：不画进面积，图例单列「未定价 · 不计入金额」，
 *   含未定价 token 的日期在轴下画斜纹短条并在读数 / 脚注里说明；
 * - 0 值日不伪造高度（堆叠路径按真实值落回基线），窗口连续补零；
 * - 成本是估算：面板头挂 `ProvenanceBadge`（定价快照日期），脚注写明不是账单。
 *
 * 交互：整张图一个 Tab 停点（`tabIndex=0`）；悬停或 ←/→ 移动日期，Home/End
 * 跳首尾，Esc 回到默认（最近有消耗的一天）；所有读数写进下方常显区，颜色
 * 不是唯一的信息载体。`prefers-reduced-motion` 下没有动画（本图本就不加过渡）。
 */

const PANEL_TITLE = "模型成本构成趋势";

const WIDTH = 960;
const PLOT_RIGHT = 12;
const PLOT_TOP = 10;
const PLOT_HEIGHT = 176;
const MARKER_HEIGHT = 6;
const X_AXIS_HEIGHT = 30;
const HEIGHT = PLOT_TOP + PLOT_HEIGHT + X_AXIS_HEIGHT;
const BASELINE_Y = PLOT_TOP + PLOT_HEIGHT;

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;

function fullDateText(dayStart: number): string {
  const date = new Date(dayStart);
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function weekdayText(dayStart: number): string {
  return `周${WEEKDAYS[new Date(dayStart).getDay()]}`;
}

/** Y 轴刻度金额：0 写 `$0`（基线，不是读数），其余按可读精度取整。 */
function formatUsdTick(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0";
  const rounded = Math.round(value * 100) / 100;
  if (rounded >= 1000) {
    const thousands = rounded / 1000;
    const text =
      Number.isInteger(thousands) || thousands >= 10
        ? thousands.toFixed(0)
        : thousands.toFixed(1).replace(/\.0$/, "");
    return `$${text}k`;
  }
  if (Number.isInteger(rounded)) return `$${rounded}`;
  return `$${rounded.toFixed(2)}`;
}

function shareTextOf(model: ModelCostTrendModel): string {
  if (model.costUsd > 0 && model.share * 100 < 0.05) return "<0.1%";
  return `${(model.share * 100).toFixed(1)}%`;
}

type AxisLabel = { index: number; label: string };

/** 估算标签字符宽（px @ 100%）：11px 系统字体下数字 / 斜杠的保守上限。 */
const LABEL_CHAR_PX = 6.4;
/** 相邻标签之间至少留出的像素间隙（130% 下约 6px，取 8px 留余量）。 */
const LABEL_GAP_PX = 8;

function labelTextOf(day: number, withYear: boolean): string {
  if (!withYear) return formatDayLabel(day);
  const date = new Date(day);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

/**
 * 该位置是否可能带年号（用于宽度估算，取保守上限）：首列必带；窗口起点之后
 * 的年份与起点不同时，它可能是跨年后第一个被保留的标签，因此也按带年号估宽。
 * 真正是否印年号由最终保留的标签顺序决定（跨年处第一个带年号）。
 */
function widthNeedsYear(dayStarts: readonly number[], index: number): boolean {
  if (index === 0) return true;
  return (
    new Date(dayStarts[index]!).getFullYear() !==
    new Date(dayStarts[0]!).getFullYear()
  );
}

/**
 * 日期轴标签：按窗口长度取步长，候选按「今天 → 首列 → 步长 → 月首 / 跨年」
 * 的优先级贪心保留；碰撞按估算像素宽度（字号、窗口索引间距）判定，而非固定
 * 索引间距——90 天窗口在 960 窗口下每个索引只有约 10px，130% 字号时月首标签
 * 「12/1」与步长标签「12/4」只隔 3 个索引（约 29px）会粘成「12/112/4」，
 * 必须让月首标记让位给步长标签。跨年处第一个被保留的标签带年号。
 */
export function axisLabelsOf(
  dayStarts: readonly number[],
  fontScale: number,
  slotPx: number
): AxisLabel[] {
  const count = dayStarts.length;
  if (count === 0) return [];
  if (count === 1) {
    return [{ index: 0, label: labelTextOf(dayStarts[0]!, true) }];
  }
  const stride =
    count <= 7
      ? 1
      : fontScale > 1.2
        ? count <= 30
          ? 6
          : 20
        : count <= 14
          ? 2
          : count <= 30
            ? 5
            : 15;

  const safeSlot = Math.max(1, slotPx);
  const plotWidth = safeSlot * count;
  const charPx = LABEL_CHAR_PX * Math.max(1, fontScale);
  const spanOf = (index: number): { start: number; end: number } => {
    const text = labelTextOf(dayStarts[index]!, widthNeedsYear(dayStarts, index));
    const width = text.length * charPx;
    if (index === 0) return { start: 2, end: 2 + width };
    if (index === count - 1) {
      return { start: plotWidth - 2 - width, end: plotWidth - 2 };
    }
    const center = (index + 0.5) * safeSlot;
    return { start: center - width / 2, end: center + width / 2 };
  };

  // 候选优先级：今天（末列）> 首列 > 步长标签 > 月首 / 跨年标记。
  const candidates: Array<{ index: number; priority: number }> = [];
  const push = (index: number, priority: number) => {
    if (index < 0 || index >= count) return;
    candidates.push({ index, priority });
  };
  push(count - 1, 0);
  push(0, 1);
  for (let index = 0; index < count; index += stride) push(index, 2);
  for (let index = 1; index < count; index += 1) {
    const current = new Date(dayStarts[index]!);
    const previous = new Date(dayStarts[index - 1]!);
    if (
      current.getMonth() !== previous.getMonth() ||
      current.getFullYear() !== previous.getFullYear()
    ) {
      push(index, 3);
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.index - b.index);

  const decided = new Set<number>();
  const accepted: Array<{ index: number; start: number; end: number }> = [];
  for (const candidate of candidates) {
    if (decided.has(candidate.index)) continue;
    decided.add(candidate.index);
    const span = spanOf(candidate.index);
    const collides = accepted.some(
      (other) =>
        span.start < other.end + LABEL_GAP_PX &&
        other.start < span.end + LABEL_GAP_PX
    );
    if (!collides) accepted.push({ index: candidate.index, ...span });
  }
  accepted.sort((a, b) => a.index - b.index);

  let previousYear: number | null = null;
  return accepted.map(({ index }) => {
    const date = new Date(dayStarts[index]!);
    const year = date.getFullYear();
    const withYear = previousYear === null || previousYear !== year;
    previousYear = year;
    return {
      index,
      label: labelTextOf(dayStarts[index]!, withYear)
    };
  });
}

function dayTotalText(day: ModelCostTrendDay): string {
  if (day.costUsd > 0) {
    return `当日合计 ${formatUsd(day.costUsd)}${day.hasUnpriced ? "（含未定价）" : ""}`;
  }
  if (day.hasUnpriced) return "当日合计 未定价";
  if (day.tokens > 0) return "当日有 token，成本为 $0.00";
  return "当日无消耗";
}

function chartSummaryOf(trend: ModelCostTrend): string {
  const priced = trend.models.filter((model) => !model.unpriced && model.costUsd > 0);
  const unpriced = trend.models.filter((model) => model.unpriced);
  const parts = [
    `${PANEL_TITLE}：近 ${trend.windowDays} 天每日按模型的估算成本堆叠面积图`,
    `合计 ${formatUsd(trend.totals.costUsd)}（定价快照 ${PRICING_AS_OF}）`,
    `${priced.length} 个已定价模型`
  ];
  if (unpriced.length > 0) parts.push(`另有 ${unpriced.length} 个未定价模型`);
  if (trend.totals.hasUnpriced) {
    parts.push(`约 ${formatTokenCount(trend.totals.unpricedTokens)} token 未计入金额`);
  }
  return `${parts.join("；")}。左右方向键查看各日读数，Home / End 跳到首尾，Esc 回到默认日期。`;
}

function ChartBody({
  trend,
  todayStart
}: {
  trend: ModelCostTrend;
  todayStart: number;
}) {
  const fontScale = useFontScale();
  const hatchId = `model-cost-trend-hatch-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const readoutId = `model-cost-trend-readout-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [cursor, setCursor] = useState<number | null>(null);

  const dayCount = trend.days.length;
  const plotLeft = fontScale > 1.2 ? 68 : 58;
  const plotWidth = WIDTH - plotLeft - PLOT_RIGHT;
  const slot = dayCount > 0 ? plotWidth / dayCount : plotWidth;
  const slotX = (index: number) => plotLeft + index * slot;
  const centerX = (index: number) => plotLeft + (index + 0.5) * slot;

  const maxCost = trend.days.reduce((max, day) => Math.max(max, day.costUsd), 0);
  const axisMax = niceAxisMax(maxCost);
  const ticks = cappedAxisTicks(axisMax, fontScale > 1.2 ? 3 : 4);
  const yOf = (value: number) =>
    BASELINE_Y - Math.min(1, Math.max(0, value / axisMax)) * PLOT_HEIGHT;

  const defaultIndex = useMemo(() => {
    for (let index = trend.days.length - 1; index >= 0; index -= 1) {
      const day = trend.days[index]!;
      if (day.costUsd > 0 || day.unpricedTokens > 0) return index;
    }
    return Math.max(0, trend.days.length - 1);
  }, [trend.days]);
  const activeIndex = Math.min(cursor ?? defaultIndex, Math.max(0, dayCount - 1));
  const activeDay = trend.days[activeIndex];

  // 窗口变化（切换 7/30/90 或跨日）时收掉游标，回到新窗口的默认日。
  useEffect(() => {
    setCursor(null);
  }, [trend.windowDays, trend.windowStart]);

  const pricedModels = trend.models.filter((model) => !model.unpriced && model.costUsd > 0);

  const bands = pricedModels.map((model) => {
    let cumulative = 0;
    const top: Array<[number, number]> = [];
    const bottom: Array<[number, number]> = [];
    // 上边界只在连续非零区间描线：零值日若沿基线画一条彩线，会让人误以为
    // 那天「有这个模型的一点点消耗」——0 值日不伪造高度，也不伪造描边。
    const runs: Array<Array<[number, number]>> = [];
    let run: Array<[number, number]> = [];
    for (let index = 0; index < trend.days.length; index += 1) {
      const day = trend.days[index]!;
      const cost = day.modelCosts.get(model.id) ?? 0;
      const lower = cumulative;
      cumulative += cost;
      const x = centerX(index);
      top.push([x, yOf(cumulative)]);
      bottom.push([x, yOf(lower)]);
      if (cost > 0) {
        run.push([x, yOf(cumulative)]);
      } else if (run.length > 0) {
        runs.push(run);
        run = [];
      }
    }
    if (run.length > 0) runs.push(run);
    const toPoint = ([x, y]: [number, number]) => `${x.toFixed(1)} ${y.toFixed(1)}`;
    const topText = top.map(toPoint).join(" L ");
    const bottomText = [...bottom].reverse().map(toPoint).join(" L ");
    // 单日峰只画一小段水平帽线（零长路径在某些引擎里不可见）。
    const linePath = runs
      .map((segment) => {
        if (segment.length === 1) {
          const [x, y] = segment[0]!;
          return `M ${(x - 3).toFixed(1)} ${y.toFixed(1)} L ${(x + 3).toFixed(1)} ${y.toFixed(1)}`;
        }
        return `M ${segment.map(toPoint).join(" L ")}`;
      })
      .join(" ");
    return {
      model,
      path: `M ${topText} L ${bottomText} Z`,
      linePath
    };
  });

  const activeModels = activeDay
    ? trend.models.filter(
        (model) =>
          activeDay.modelCosts.has(model.id) ||
          activeDay.unpricedModelIds.includes(model.id)
      )
    : [];
  const activeTotalY = activeDay && activeDay.costUsd > 0 ? yOf(activeDay.costUsd) : null;

  function stepCursor(delta: number) {
    setCursor(Math.min(dayCount - 1, Math.max(0, activeIndex + delta)));
  }

  function jumpCursor(index: number) {
    setCursor(Math.min(dayCount - 1, Math.max(0, index)));
  }

  function onChartKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        stepCursor(-1);
        break;
      case "ArrowRight":
        event.preventDefault();
        stepCursor(1);
        break;
      case "Home":
        event.preventDefault();
        jumpCursor(0);
        break;
      case "End":
        event.preventDefault();
        jumpCursor(dayCount - 1);
        break;
      case "Escape":
        event.preventDefault();
        setCursor(null);
        break;
      default:
        break;
    }
  }

  const labels = axisLabelsOf(trend.dayStarts, fontScale, slot);

  return (
    <>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={chartSummaryOf(trend)}
        aria-describedby={readoutId}
        tabIndex={0}
        className={styles.chart}
        data-probe="model-cost-trend-chart"
        data-days={trend.windowDays}
        data-models={trend.models.length}
        onKeyDown={onChartKeyDown}
      >
        <defs>
          <pattern
            id={hatchId}
            patternUnits="userSpaceOnUse"
            width="4"
            height="4"
            patternTransform="rotate(45)"
          >
            <rect width="4" height="4" className={styles.hatchBase} />
            <line x1="0" y1="0" x2="0" y2="4" className={styles.hatchLine} />
          </pattern>
        </defs>

        {ticks.map((tick) => (
          <GridLine
            key={`tick-${tick}`}
            x1={plotLeft}
            x2={WIDTH - PLOT_RIGHT}
            y={yOf(tick)}
            label={formatUsdTick(tick)}
            strong={tick === 0}
          />
        ))}

        {/* 堆叠面积：底层是窗口成本最高的模型；每层只填 -soft，实色只画上边界线。 */}
        {bands.map(({ model, path, linePath }) => (
          <g key={model.id} data-probe="model-cost-trend-band" data-model={model.id}>
            <path
              d={path}
              className={styles.area}
              style={{
                fill: `var(--chart-${model.colorIndex + 1}-soft, var(--accent-soft))`
              }}
              data-probe="model-cost-trend-area"
              data-model={model.id}
              data-cost={model.costUsd}
              data-color-index={model.colorIndex}
            />
            <path
              d={linePath}
              className={styles.areaLine}
              style={{
                stroke: `var(--chart-${model.colorIndex + 1}, var(--accent))`
              }}
              aria-hidden="true"
            />
          </g>
        ))}

        {/* 游标：竖带 + 中线 + 当日合计点。 */}
        {activeDay ? (
          <g aria-hidden="true" pointerEvents="none">
            <rect
              x={slotX(activeIndex)}
              y={PLOT_TOP}
              width={slot}
              height={PLOT_HEIGHT}
              className={styles.cursorBand}
            />
            <line
              x1={centerX(activeIndex)}
              x2={centerX(activeIndex)}
              y1={PLOT_TOP}
              y2={BASELINE_Y}
              className={styles.cursorLine}
            />
            {activeTotalY !== null ? (
              <circle
                cx={centerX(activeIndex)}
                cy={activeTotalY}
                r={3}
                className={styles.cursorDot}
              />
            ) : null}
          </g>
        ) : null}

        {/* 未定价日标记：轴下短斜纹条，不画成 $0 的面积。 */}
        {trend.days.map((day, index) =>
          day.hasUnpriced ? (
            <rect
              key={`unpriced-${day.dayStart}`}
              x={centerX(index) - 4}
              y={BASELINE_Y + 4}
              width={8}
              height={MARKER_HEIGHT}
              fill={`url(#${hatchId})`}
              className={styles.unpricedMarker}
              data-probe="model-cost-trend-unpriced-day"
              data-day={isoDayOf(day.dayStart)}
              data-day-index={index}
              aria-hidden="true"
            />
          ) : null
        )}

        {labels.map(({ index, label }) => (
          <text
            key={`label-${index}`}
            x={
              index === 0
                ? plotLeft + 2
                : index === dayCount - 1
                  ? WIDTH - PLOT_RIGHT - 2
                  : centerX(index)
            }
            y={BASELINE_Y + 24}
            textAnchor={
              index === 0 ? "start" : index === dayCount - 1 ? "end" : "middle"
            }
            className={`${styles.axisText}${
              index === dayCount - 1 ? ` ${styles.axisTextToday}` : ""
            }`}
            data-probe="model-cost-trend-axis-label"
            data-day-index={index}
          >
            {label}
          </text>
        ))}

        {/* 命中区：每天一列，覆盖绘图区与轴下标记；悬停 / 触摸都写进读数。 */}
        <g aria-hidden="true" onPointerLeave={() => setCursor(null)}>
          {trend.days.map((day, index) => (
            <rect
              key={`hit-${day.dayStart}`}
              x={slotX(index)}
              y={PLOT_TOP}
              width={slot}
              height={PLOT_HEIGHT + X_AXIS_HEIGHT}
              className={styles.hit}
              data-probe="model-cost-trend-day"
              data-day={isoDayOf(day.dayStart)}
              data-day-index={index}
              data-cost={day.costUsd}
              data-tokens={day.tokens}
              data-unpriced-tokens={day.unpricedTokens}
              data-unpriced={day.hasUnpriced ? "true" : "false"}
              onPointerEnter={() => setCursor(index)}
              onPointerDown={() => setCursor(index)}
            />
          ))}
        </g>
      </svg>

      <div
        id={readoutId}
        className={styles.readout}
        data-probe="model-cost-trend-readout"
        data-day={activeDay ? isoDayOf(activeDay.dayStart) : ""}
        data-active-index={activeIndex}
        data-cursor={cursor === null ? "default" : "selected"}
        aria-live="polite"
      >
        {activeDay ? (
          <>
            <div className={styles.readoutHead}>
              <span className={styles.readoutDate}>
                {`${fullDateText(activeDay.dayStart)}（${weekdayText(activeDay.dayStart)}）${
                  activeDay.dayStart === todayStart ? "，今天" : ""
                }`}
              </span>
              <span className={styles.readoutHint}>
                {cursor === null ? "最近有消耗的一天" : "所选日期"}
              </span>
              <span
                className={styles.readoutTotal}
                data-probe="model-cost-trend-readout-total"
              >
                {dayTotalText(activeDay)}
              </span>
            </div>
            {activeModels.length > 0 ? (
              <ul className={styles.readoutModels} aria-label="当日各模型成本">
                {activeModels.map((model) => {
                  const dayCost = activeDay.modelCosts.get(model.id);
                  const isUnpriced = !activeDay.modelCosts.has(model.id);
                  return (
                    <li
                      key={model.id}
                      className={styles.readoutModel}
                      data-probe="model-cost-trend-readout-model"
                      data-model={model.id}
                      data-unpriced={isUnpriced ? "true" : "false"}
                    >
                      <span
                        className={`${styles.swatch}${
                          isUnpriced ? ` ${styles.unpricedSwatch}` : ""
                        }`}
                        style={
                          isUnpriced
                            ? undefined
                            : {
                                background: `var(--chart-${model.colorIndex + 1}, var(--accent))`
                              }
                        }
                        aria-hidden="true"
                      />
                      <span className={styles.readoutModelName} title={model.id}>
                        {formatModelId(model.id)}
                      </span>
                      <span
                        className={
                          isUnpriced ? styles.unpricedValue : styles.readoutModelValue
                        }
                      >
                        {isUnpriced ? "未定价" : formatUsd(dayCost ?? 0)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {activeDay.unpricedTokens > 0 ? (
              <p
                className={styles.unpricedNote}
                data-probe="model-cost-trend-readout-unpriced"
              >
                {`未定价 token：约 ${formatTokenCount(activeDay.unpricedTokens)}，未计入金额`}
              </p>
            ) : null}
          </>
        ) : (
          <span className={styles.readoutHint}>悬停或用方向键查看每一天</span>
        )}
      </div>
    </>
  );
}

export function ModelCostTrendPanel({
  inputs,
  days,
  now,
  scanning = false
}: {
  inputs: readonly UsageSessionInput[];
  /** 页面区间选择器：近 7 / 30 / 90 天。 */
  days: number;
  /** 页面读数时钟；按本地日取整，30 秒 tick 不会重算。 */
  now: number;
  /** 扫描中：沿用页面骨架，不画半份数据。 */
  scanning?: boolean;
}) {
  // 只按本地日取整：页面 `readouts.now` 每 30 秒 tick 一次，但同一自然日内
  // `todayStart` 是同一个数值——memo 依赖它而不是原始 `now`，趋势不会随 tick
  // 重算；`dayStartOf` 幂等，窗口口径不变。
  const todayStart = useMemo(() => dayStartOf(now), [now]);
  const customPricing = useCustomPricing();
  const trend = useMemo(
    () => buildModelCostTrend(inputs, days, todayStart),
    [inputs, days, todayStart, customPricing]
  );

  const scopeActions = (
    <span className={styles.actions}>
      <span className={styles.scope}>{`近 ${trend.windowDays} 天`}</span>
      <ProvenanceBadge provenance="estimated" detail={`定价快照 ${PRICING_AS_OF}`} />
    </span>
  );

  if (scanning) {
    return (
      <div data-probe="model-cost-trend">
        <Panel title={PANEL_TITLE} ariaLabel={PANEL_TITLE} actions={scopeActions}>
          <Skeleton
            variant="table"
            rows={4}
            label="正在读取会话，准备模型成本趋势"
          />
        </Panel>
      </div>
    );
  }

  if (!trend.hasAnyRecords) {
    return (
      <div data-probe="model-cost-trend">
        <Panel title={PANEL_TITLE} ariaLabel={PANEL_TITLE} actions={scopeActions}>
          <div data-probe="model-cost-trend-empty" data-reason="no-records">
            <EmptyState
              title="所选区间没有会话记录"
              description={`近 ${trend.windowDays} 天的本地日志里没有可画的记录；换一个更长的区间，或先产生新的会话。`}
            />
          </div>
        </Panel>
      </div>
    );
  }

  if (!trend.hasAnyTokens) {
    return (
      <div data-probe="model-cost-trend">
        <Panel title={PANEL_TITLE} ariaLabel={PANEL_TITLE} actions={scopeActions}>
          <div data-probe="model-cost-trend-empty" data-reason="no-tokens">
            <EmptyState
              title="所选区间没有 token 读数"
              description="这些会话只有对话记录、没有携带 usage；成本趋势因此不画，token 与成本都不会被记成 0。"
            />
          </div>
        </Panel>
      </div>
    );
  }

  if (!trend.hasAnyCost) {
    const unpricedNames = trend.models
      .filter((model) => model.unpriced)
      .map((model) => formatModelId(model.id))
      .join("、");
    if (trend.allUnpriced) {
      return (
        <div data-probe="model-cost-trend">
          <Panel title={PANEL_TITLE} ariaLabel={PANEL_TITLE} actions={scopeActions}>
            <div data-probe="model-cost-trend-empty" data-reason="all-unpriced">
              <EmptyState
                title="全部模型未定价，无法计算成本趋势"
                description={`近 ${trend.windowDays} 天有约 ${formatTokenCount(
                  trend.totals.tokens
                )} token 消耗，但涉及的模型${
                  unpricedNames ? `（${unpricedNames}）` : ""
                }都不在定价快照里，也没有自定义价；成本无法折算，因此不画面积图，也不把成本记成 0。可在设置中为这些模型填写自定义单价后重算。`}
              />
            </div>
          </Panel>
        </div>
      );
    }
    return (
      <div data-probe="model-cost-trend">
        <Panel title={PANEL_TITLE} ariaLabel={PANEL_TITLE} actions={scopeActions}>
          <div data-probe="model-cost-trend-empty" data-reason="zero-cost">
            <EmptyState
              title="所选区间没有可估算的成本"
              description={`近 ${trend.windowDays} 天有约 ${formatTokenCount(
                trend.totals.tokens
              )} token 消耗，但按当前定价（含自定义价）折算为 $0.00，没有可画的面积。`}
            />
          </div>
        </Panel>
      </div>
    );
  }

  const pricedModels = trend.models.filter((model) => !model.unpriced);
  const unpricedModels = trend.models.filter((model) => model.unpriced);
  const footnoteParts = [
    `窗口跟随上方区间选择器（近 ${trend.windowDays} 天），与消耗日历固定 365 天不同；最右一天是今天，0 值日不伪造高度。`,
    `成本按定价快照（${PRICING_AS_OF}）逐模型折算（自定义价优先），是估算不是账单；图例色块与堆叠面积同序（窗口内成本降序）。`
  ];

  return (
    <div data-probe="model-cost-trend">
      <Panel title={PANEL_TITLE} ariaLabel={PANEL_TITLE} actions={scopeActions}>
        <div className={styles.root}>
          <div className={styles.head}>
            <p className={styles.caliber}>
              每日 × 模型 · 堆叠高度 = 已定价估算成本 · 斜纹 = 含未定价 token
            </p>
            <div className={styles.total} data-probe="model-cost-trend-total">
              <span className={styles.totalLabel}>窗口合计</span>
              <span className={styles.totalValue}>
                {formatUsd(trend.totals.costUsd)}
              </span>
              {trend.totals.hasUnpriced ? (
                <span className={styles.unpricedMark}>未定价</span>
              ) : null}
            </div>
          </div>

          <ChartBody trend={trend} todayStart={todayStart} />

          <div className={styles.legendBlock} data-probe="model-cost-trend-legend">
            <ul className={styles.legendList} aria-label="模型图例">
              {pricedModels.map((model) => (
                <li
                  key={model.id}
                  className={styles.legendItem}
                  data-probe="model-cost-trend-legend-item"
                  data-model={model.id}
                >
                  <span
                    className={styles.swatch}
                    style={{
                      background: `var(--chart-${model.colorIndex + 1}, var(--accent))`
                    }}
                    aria-hidden="true"
                  />
                  <span className={styles.legendName} title={model.id}>
                    {formatModelId(model.id)}
                  </span>
                  <span className={styles.legendValue}>
                    {formatUsd(model.costUsd)}
                  </span>
                  <span className={styles.legendShare}>{shareTextOf(model)}</span>
                </li>
              ))}
            </ul>
            {unpricedModels.length > 0 ? (
              <ul className={styles.legendList} aria-label="未定价模型">
                {unpricedModels.map((model) => (
                  <li
                    key={model.id}
                    className={styles.legendItem}
                    data-probe="model-cost-trend-unpriced-model"
                    data-model={model.id}
                  >
                    <span
                      className={`${styles.swatch} ${styles.unpricedSwatch}`}
                      aria-hidden="true"
                    />
                    <span className={styles.legendName} title={model.id}>
                      {formatModelId(model.id)}
                    </span>
                    <span className={styles.unpricedValue}>未定价 · 不计入金额</span>
                    <span className={styles.legendShare}>
                      {`${formatTokenCount(model.unpricedTokens)} token`}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {trend.totals.hasUnpriced ? (
            <p
              className={styles.unpricedNote}
              data-probe="model-cost-trend-unpriced-note"
            >
              斜纹短条标出含未定价 token 的日期：这些 token 计入读数，但不计入金额，也不画成面积。
            </p>
          ) : null}

          <p className={styles.footnote} data-probe="model-cost-trend-footnote">
            {footnoteParts.join(" ")}
          </p>
        </div>
      </Panel>
    </div>
  );
}
