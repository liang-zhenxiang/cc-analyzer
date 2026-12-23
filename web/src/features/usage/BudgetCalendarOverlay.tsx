import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import { Button } from "../../components/Button";
import { TextInput } from "../../components/TextInput";
import { formatUsd } from "../../lib/format";
import { PRICING_AS_OF } from "./pricingSnapshot";
import {
  BUDGET_FORECAST_METHOD_NOTE,
  buildBudgetForecast,
  clearMonthlyBudget,
  monthLabelOf,
  parseMonthlyBudgetInput,
  setMonthlyBudget,
  shiftMonthStart,
  type BudgetCalendar,
  type BudgetCalendarDay,
  type BudgetForecast
} from "./budgetCalendar";
import styles from "./BudgetCalendarOverlay.module.css";

/**
 * 预算日历叠加层（Issue #505）：本机月预算 → 当月每日成本柱 + 每日额度线 +
 * 超额度日标记 + 当月累计 / 剩余。
 *
 * 视觉语言与既有预算面板一致：
 * - 超额度**不着红**：用加粗墨色描边 + 柱顶实心圆点 + 文字图例；
 * - 未定价用斜纹（与项目预算进度条的斜线同一语汇）标注，不把未知价当 0，
 *   也不对有未定价模型的日子判超额度；
 * - 额度线用墨色水平虚线（同预算跑道的预算线）。
 *
 * 图整块只做一个 Tab 停点：方向键在日期之间移动，常显读数跟随悬停 / 键盘。
 */

const VIEW_WIDTH = 720;
const VIEW_HEIGHT = 200;
const PAD_LEFT = 52;
const PAD_RIGHT = 12;
const PAD_TOP = 28;
const PAD_BOTTOM = 30;
const PLOT_WIDTH = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_HEIGHT = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM;
const BASELINE_Y = PAD_TOP + PLOT_HEIGHT;

/** 把轴上限抬到 1 / 2 / 2.5 / 5 / 10 × 10ⁿ 的整步长上（同 nice 刻度的既有做法）。 */
function axisScaleOf(rawMax: number): { max: number; ticks: number[]; step: number } {
  const raw = Math.max(rawMax, 0.01);
  const rough = raw / 3;
  const exponent = Math.floor(Math.log10(rough));
  const base = 10 ** exponent;
  const mantissa = rough / base;
  const nice =
    mantissa <= 1 ? 1 : mantissa <= 2 ? 2 : mantissa <= 2.5 ? 2.5 : mantissa <= 5 ? 5 : 10;
  const step = nice * base;
  const max = Math.ceil(raw / step - 1e-9) * step;
  const count = Math.max(1, Math.round(max / step));
  const ticks = Array.from({ length: count + 1 }, (_, index) =>
    Number((index * step).toFixed(6))
  );
  return { max, ticks, step };
}

function trimZeros(text: string): string {
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/** y 轴美元刻度：够读就行（`$0` / `$2.5` / `$1k`），不在轴上塞满两位小数。 */
function formatAxisUsd(value: number, step: number): string {
  if (value === 0) return "$0";
  if (value >= 1000) {
    const k = value / 1000;
    return `$${trimZeros(k.toFixed(k < 10 ? 1 : 0))}k`;
  }
  const decimals = step >= 0.1 ? 2 : 3;
  return `$${trimZeros(value.toFixed(decimals))}`;
}

/** 单日常显读数：日期、当日成本、每日额度、倍数；未来日 / 未定价如实说明。 */
export function dayReadoutOf(
  day: BudgetCalendarDay,
  dailyAllowance: number | null
): string {
  const date = new Date(day.dayStart);
  const dateText = `${date.getMonth() + 1}月${date.getDate()}日`;
  if (day.isFuture) return `${dateText} · 未来日，尚无消耗`;

  const parts: string[] = [dateText];
  if (day.hasUnknownCost) {
    if (day.costUsd > 0) {
      parts.push(`当日 ${formatUsd(day.costUsd)}（仅计已定价部分）`);
    } else {
      parts.push("未定价，无法估算当日成本");
    }
    if (dailyAllowance !== null) {
      parts.push(`每日额度 ${formatUsd(dailyAllowance)}`);
      if (day.costUsd > 0) {
        parts.push(`已计部分 ${(day.costUsd / dailyAllowance).toFixed(1)}× 额度`);
      }
    }
  } else {
    parts.push(`当日 ${formatUsd(day.costUsd)}`);
    if (dailyAllowance !== null) {
      parts.push(`每日额度 ${formatUsd(dailyAllowance)}`);
      parts.push(`${(day.costUsd / dailyAllowance).toFixed(1)}× 额度`);
      if (day.overAllowance) parts.push("超每日额度");
    }
  }
  if (day.isToday) parts.push("今天");
  return parts.join(" · ");
}

/** 月底预测行文案（Issue #533）：只说推算，不把未知价写成 $0.00。 */
export function forecastReadoutOf(forecast: BudgetForecast): string {
  if (forecast.unpricedOnly) return "月底预测 · 未定价，无法推算";
  if (forecast.insufficient) return "月底预测 · 已过不足 2 天，暂不推算";
  const parts = [
    "月底预测（推算）",
    `按已过 ${forecast.elapsedDays} 天日均 ${formatUsd(forecast.dailyAverageUsd ?? 0)} 推算，月底约 ${formatUsd(forecast.projectedUsd ?? 0)}`
  ];
  if (forecast.hasUnknownCost) parts.push("仅计已定价部分");
  if (forecast.monthlyUsd !== null) {
    parts.push(
      forecast.projectedOver
        ? `预计超出 ${formatUsd(Math.max(0, -(forecast.projectedRemainingUsd ?? 0)))}`
        : `预计剩余 ${formatUsd(Math.max(0, forecast.projectedRemainingUsd ?? 0))}`
    );
  } else {
    parts.push("未设月预算");
  }
  return parts.join(" · ");
}

type Props = {
  calendar: BudgetCalendar;
  /** 当前时刻：用于判断当前月与已过天数，过去 / 未来月不显示预测。 */
  now: number;
  /** 可切换月份窗口（近 12 个月）的最早月份（月初）。 */
  monthMin: number;
  /** 可切换月份窗口的上界 = 当前月（月初，不向未来翻）。 */
  monthMax: number;
  onMonthChange: (monthStart: number) => void;
};

export function BudgetCalendarOverlay({
  calendar,
  now,
  monthMin,
  monthMax,
  onMonthChange
}: Props) {
  const hatchId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const errorId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const days = calendar.days;
  const monthlyUsd = calendar.monthlyUsd;
  const dailyAllowance = calendar.dailyAllowance;
  const fullyUnpriced = calendar.hasUnknownCost && calendar.monthToDateUsd <= 0;
  const hasAnyUnpriced = days.some((day) => !day.isFuture && day.hasUnknownCost);
  const hasAnyOver = days.some((day) => day.overAllowance);
  // 月底预测（Issue #533）：只对当前月生效；calendar 已随自定义价重建，这里
  // 只需在 calendar / now 变化时重算。
  const forecast = useMemo(
    () => buildBudgetForecast(calendar, now),
    [calendar, now]
  );
  const forecastText = forecast ? forecastReadoutOf(forecast) : null;
  const forecastState =
    forecast === null
      ? null
      : forecast.unpricedOnly
        ? "unpriced"
        : forecast.insufficient
          ? "insufficient"
          : "projected";

  const defaultIndex = useMemo(() => {
    const todayIndex = days.findIndex((day) => day.isToday);
    return todayIndex >= 0 ? todayIndex : days.length - 1;
  }, [days]);

  const clampedSelected =
    selectedIndex !== null && selectedIndex >= 0 && selectedIndex < days.length
      ? selectedIndex
      : null;
  const activeIndex = hoverIndex ?? clampedSelected ?? defaultIndex;
  const activeDay = days[Math.min(Math.max(activeIndex, 0), days.length - 1)];

  // 换月时把键盘 / 悬停选中的日期收回默认位置（当月回到今天，过去月落在末日）。
  useEffect(() => {
    setSelectedIndex(null);
    setHoverIndex(null);
  }, [calendar.monthStart]);

  const openEditor = (): void => {
    setDraft(monthlyUsd !== null ? String(monthlyUsd) : "");
    setError(null);
    setEditing(true);
  };

  const closeEditor = (): void => {
    setEditing(false);
    setError(null);
  };

  const submitBudget = (): void => {
    const parsed = parseMonthlyBudgetInput(draft);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    if (!setMonthlyBudget(parsed.usd)) {
      setError("保存失败，请检查预算金额");
      return;
    }
    closeEditor();
  };

  const clearBudget = (): void => {
    clearMonthlyBudget();
    setDraft("");
    closeEditor();
  };

  const onChartKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const currentIndex = Math.min(Math.max(activeIndex, 0), days.length - 1);
    switch (event.key) {
      case "ArrowLeft":
        setHoverIndex(null);
        setSelectedIndex(Math.max(0, currentIndex - 1));
        break;
      case "ArrowRight":
        setHoverIndex(null);
        setSelectedIndex(Math.min(days.length - 1, currentIndex + 1));
        break;
      case "Home":
        setHoverIndex(null);
        setSelectedIndex(0);
        break;
      case "End":
        setHoverIndex(null);
        setSelectedIndex(days.length - 1);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const summaryParts = [`预算日历：${monthLabelOf(calendar.monthStart)}`];
  if (monthlyUsd === null) {
    summaryParts.push(
      fullyUnpriced
        ? "本月累计未定价（未设月预算）"
        : `本月累计 ${formatUsd(calendar.monthToDateUsd)}（未设月预算）`
    );
  } else if (fullyUnpriced) {
    summaryParts.push(
      `本月预算 ${formatUsd(monthlyUsd)}，未定价，无法计算进度`
    );
  } else {
    summaryParts.push(
      `本月累计 ${formatUsd(calendar.monthToDateUsd)}，预算 ${formatUsd(monthlyUsd)}`,
      calendar.overBudget
        ? `超出 ${formatUsd(Math.max(0, -(calendar.remainingUsd ?? 0)))}`
        : `剩余 ${formatUsd(Math.max(0, calendar.remainingUsd ?? 0))}`
    );
    if (calendar.hasUnknownCost) summaryParts.push("仅计已定价部分");
  }
  if (dailyAllowance !== null) {
    summaryParts.push(`每日额度 ${formatUsd(dailyAllowance)}`);
  }

  const rawMax = Math.max(
    0.01,
    dailyAllowance ?? 0,
    ...days.map((day) => (day.isFuture ? 0 : day.costUsd))
  );
  const scale = axisScaleOf(rawMax);
  const slot = PLOT_WIDTH / days.length;
  const barWidth = Math.max(2, Math.min(slot * 0.62, 16));
  const yOf = (value: number): number =>
    PAD_TOP + PLOT_HEIGHT - Math.min(1, Math.max(0, value / scale.max)) * PLOT_HEIGHT;
  const allowanceY = dailyAllowance !== null ? yOf(dailyAllowance) : null;

  return (
    <section
      className={styles.overlay}
      aria-label="预算日历叠加层"
      data-probe="budget-calendar-overlay"
    >
      <div className={styles.header}>
        <div className={styles.monthNav}>
          <button
            type="button"
            className={styles.monthButton}
            data-probe="budget-calendar-prev"
            aria-label="上一月"
            title="上一月"
            disabled={calendar.monthStart <= monthMin}
            onClick={() => onMonthChange(shiftMonthStart(calendar.monthStart, -1))}
          >
            ‹
          </button>
          <span
            className={styles.monthLabel}
            data-probe="budget-calendar-month"
            aria-live="polite"
          >
            {monthLabelOf(calendar.monthStart)}
          </span>
          <button
            type="button"
            className={styles.monthButton}
            data-probe="budget-calendar-next"
            aria-label="下一月"
            title="下一月"
            disabled={calendar.monthStart >= monthMax}
            onClick={() => onMonthChange(shiftMonthStart(calendar.monthStart, 1))}
          >
            ›
          </button>
        </div>

        <div className={styles.editorArea}>
          {editing ? (
            <form
              className={styles.budgetForm}
              data-probe="budget-calendar-form"
              onSubmit={(event) => {
                event.preventDefault();
                submitBudget();
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                closeEditor();
              }}
            >
              <label className={styles.amountField}>
                <span className={styles.currency} aria-hidden="true">
                  $
                </span>
                <TextInput
                  className={styles.amountInput}
                  aria-label="月度预算（USD）"
                  aria-invalid={error !== null ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  inputMode="decimal"
                  placeholder="月度预算（USD）"
                  value={draft}
                  autoFocus
                  onChange={(event) => {
                    setDraft(event.target.value);
                    if (error) setError(null);
                  }}
                />
              </label>
              <div className={styles.formActions}>
                <Button type="submit" variant="primary" className={styles.smallButton}>
                  保存
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  className={styles.smallButton}
                  onClick={clearBudget}
                >
                  清空
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  className={styles.smallButton}
                  onClick={closeEditor}
                >
                  取消
                </Button>
              </div>
              {error ? (
                <p
                  className={styles.formError}
                  id={errorId}
                  role="alert"
                >
                  {error}
                </p>
              ) : null}
            </form>
          ) : (
            <div className={styles.editorTrigger}>
              <span className={styles.budgetCurrent}>
                {monthlyUsd !== null ? `月预算 ${formatUsd(monthlyUsd)}` : "未设月预算"}
              </span>
              <Button
                type="button"
                variant="ghost"
                className={styles.smallButton}
                data-probe="budget-calendar-edit"
                onClick={openEditor}
              >
                {monthlyUsd !== null ? "改预算" : "设预算"}
              </Button>
            </div>
          )}
        </div>
      </div>

      <div className={styles.readout} data-probe="budget-calendar-readout">
        {monthlyUsd === null ? (
          <>
            <span className={styles.readoutMain}>
              本月累计{" "}
              <strong className={styles.readoutValue} data-probe="budget-calendar-total">
                {fullyUnpriced ? "未定价" : formatUsd(calendar.monthToDateUsd)}
              </strong>
              <span className={styles.readoutMuted}> / 未设月预算</span>
            </span>
            {calendar.hasUnknownCost && !fullyUnpriced ? (
              <span className={styles.budgetNote}>仅计已定价部分</span>
            ) : null}
            <span className={styles.budgetHint} data-probe="budget-calendar-hint">
              设一个月度预算后显示每日额度线与超支日
            </span>
          </>
        ) : fullyUnpriced ? (
          <span className={styles.readoutMain}>
            本月累计{" "}
            <strong className={styles.readoutValue} data-probe="budget-calendar-total">
              未定价
            </strong>
            <span className={styles.readoutMuted}> / 预算 </span>
            <strong className={styles.readoutValue}>{formatUsd(monthlyUsd)}</strong>
            <span className={styles.budgetNote}>未定价，无法计算进度</span>
          </span>
        ) : (
          <>
            <span className={styles.readoutMain}>
              本月累计{" "}
              <strong className={styles.readoutValue} data-probe="budget-calendar-total">
                {formatUsd(calendar.monthToDateUsd)}
              </strong>
              <span className={styles.readoutMuted}> / 预算 </span>
              <strong className={styles.readoutValue} data-probe="budget-calendar-budget">
                {formatUsd(monthlyUsd)}
              </strong>
            </span>
            <span
              className={calendar.overBudget ? styles.budgetOverText : styles.budgetRemaining}
              data-probe="budget-calendar-delta"
            >
              {calendar.overBudget
                ? `超出 ${formatUsd(Math.max(0, -(calendar.remainingUsd ?? 0)))}`
                : `剩余 ${formatUsd(Math.max(0, calendar.remainingUsd ?? 0))}`}
            </span>
            {calendar.hasUnknownCost ? (
              <span className={styles.budgetNote}>仅计已定价部分</span>
            ) : null}
          </>
        )}
      </div>

      {forecast && forecastText !== null ? (
        <p
          className={styles.forecast}
          role="note"
          aria-label={`${forecastText}。${BUDGET_FORECAST_METHOD_NOTE}`}
          title={`${forecastText}。${BUDGET_FORECAST_METHOD_NOTE}`}
          data-probe="budget-calendar-forecast"
          data-forecast-state={forecastState}
          data-elapsed-days={forecast.elapsedDays}
          data-projected-usd={forecast.projectedUsd ?? undefined}
        >
          {forecastText}
        </p>
      ) : null}

      <div
        className={styles.chartWrap}
        tabIndex={0}
        role="group"
        aria-label={`${summaryParts.join("，")}；左右方向键切换日期读数`}
        data-probe="budget-calendar-chart"
        onKeyDown={onChartKeyDown}
        onMouseLeave={() => setHoverIndex(null)}
        onBlur={() => setHoverIndex(null)}
      >
        <svg
          className={styles.chart}
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          aria-hidden="true"
        >
          <defs>
            <pattern
              id={hatchId}
              width="4"
              height="4"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1="0" y1="0" x2="0" y2="4" className={styles.hatchLine} />
            </pattern>
          </defs>

          {days.map((day, index) =>
            day.isToday ? (
              <rect
                key={`today-${day.dayStart}`}
                x={PAD_LEFT + index * slot}
                y={PAD_TOP}
                width={slot}
                height={PLOT_HEIGHT}
                className={styles.todayBand}
              />
            ) : null
          )}

          {scale.ticks.map((tick) => {
            const y = yOf(tick);
            return (
              <g key={tick}>
                <line
                  x1={PAD_LEFT}
                  x2={VIEW_WIDTH - PAD_RIGHT}
                  y1={y}
                  y2={y}
                  className={tick === 0 ? styles.axisLine : styles.gridLine}
                />
                <text
                  x={PAD_LEFT - 6}
                  y={y + 4}
                  textAnchor="end"
                  className={`${styles.tickText} ${styles.tickNumeric}`}
                >
                  {formatAxisUsd(tick, scale.step)}
                </text>
              </g>
            );
          })}

          {allowanceY !== null ? (
            <line
              x1={PAD_LEFT}
              x2={VIEW_WIDTH - PAD_RIGHT}
              y1={allowanceY}
              y2={allowanceY}
              className={styles.allowanceLine}
              data-probe="budget-calendar-allowance"
            />
          ) : null}

          {days.map((day, index) => {
            const slotX = PAD_LEFT + index * slot;
            const centerX = slotX + slot / 2;
            const barX = centerX - barWidth / 2;
            const barHeight = Math.max(
              (day.isFuture ? 0 : day.costUsd / scale.max) * PLOT_HEIGHT,
              1.5
            );
            const barY = BASELINE_Y - barHeight;
            const hatchHeight = Math.max(barHeight, 6);
            const hatchY = BASELINE_Y - hatchHeight;
            return (
              <g
                key={day.dayStart}
                data-probe="budget-calendar-day"
                data-day-index={index}
                data-day={index + 1}
                data-cost-usd={day.costUsd}
                data-over={day.overAllowance ? "true" : "false"}
                data-unpriced={day.hasUnknownCost ? "true" : "false"}
                data-future={day.isFuture ? "true" : "false"}
                data-today={day.isToday ? "true" : "false"}
              >
                {!day.isFuture ? (
                  <>
                    <rect
                      x={barX}
                      y={barY}
                      width={barWidth}
                      height={barHeight}
                      className={`${styles.bar}${day.overAllowance ? ` ${styles.barOver}` : ""}`}
                    />
                    {day.hasUnknownCost ? (
                      <rect
                        x={barX}
                        y={hatchY}
                        width={barWidth}
                        height={hatchHeight}
                        className={styles.unpricedHatch}
                        fill={`url(#${hatchId})`}
                      />
                    ) : null}
                    {day.overAllowance ? (
                      <circle
                        cx={centerX}
                        cy={barY - 5}
                        r={3}
                        className={styles.overDot}
                      />
                    ) : null}
                  </>
                ) : null}
                <rect
                  x={slotX}
                  y={PAD_TOP}
                  width={slot}
                  height={PLOT_HEIGHT}
                  className={styles.hit}
                  data-probe="budget-calendar-hit"
                  onMouseEnter={() => setHoverIndex(index)}
                >
                  <title>{dayReadoutOf(day, dailyAllowance)}</title>
                </rect>
              </g>
            );
          })}

          {allowanceY !== null && dailyAllowance !== null ? (
            <text
              x={VIEW_WIDTH - PAD_RIGHT}
              y={Math.max(PAD_TOP - 8, allowanceY - 5)}
              textAnchor="end"
              className={styles.allowanceLabel}
              data-probe="budget-calendar-allowance-label"
            >
              {`每日额度 ${formatUsd(dailyAllowance)}`}
            </text>
          ) : null}

          {days.map((day, index) => {
            const dayNumber = index + 1;
            const isToday = day.isToday;
            const showNumber =
              dayNumber === 1 || dayNumber % 5 === 0 || index === days.length - 1;
            if (!isToday && !showNumber) return null;
            return (
              <text
                key={`label-${day.dayStart}`}
                x={PAD_LEFT + index * slot + slot / 2}
                y={VIEW_HEIGHT - 8}
                textAnchor="middle"
                className={isToday ? styles.todayLabel : styles.tickText}
                {...(isToday ? { "data-probe": "budget-calendar-today-label" } : {})}
              >
                {isToday ? "今天" : dayNumber}
              </text>
            );
          })}
        </svg>
      </div>

      {activeDay ? (
        <p
          className={styles.dayReadout}
          data-probe="budget-calendar-day-readout"
          aria-live="polite"
        >
          {dayReadoutOf(activeDay, dailyAllowance)}
        </p>
      ) : null}

      <div className={styles.legend} data-probe="budget-calendar-legend">
        {dailyAllowance !== null ? (
          <span className={styles.legendItem} data-legend-key="allowance">
            <span className={styles.legendLine} aria-hidden="true" />
            每日额度 {formatUsd(dailyAllowance)}
          </span>
        ) : null}
        {dailyAllowance !== null ? (
          <span className={styles.legendItem} data-legend-key="over">
            <span className={styles.legendDot} aria-hidden="true" />
            超每日额度{hasAnyOver ? "" : "（本月暂无）"}
          </span>
        ) : null}
        {hasAnyUnpriced ? (
          <span className={styles.legendItem} data-legend-key="unpriced">
            <span className={styles.legendHatch} aria-hidden="true" />
            斜纹 = 含未定价模型
          </span>
        ) : null}
        <span className={styles.legendItem} data-legend-key="today">
          <span className={styles.legendToday} aria-hidden="true" />
          今天
        </span>
      </div>

      <p className={styles.footnote} data-probe="budget-calendar-footnote">
        {`每日额度 = 月预算 ÷ 当月天数；当日超过额度不等于当月超支。成本为估算值（定价快照 ${PRICING_AS_OF}；自定义价优先），未定价模型不计入成本估算，有未定价模型的日子不判超额度。`}
      </p>
    </section>
  );
}
