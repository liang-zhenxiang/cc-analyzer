import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent
} from "react";
import type { SearchDaySlot, SearchProjectSlot } from "./searchIndex";
import { addLocalDays, dayStartOf } from "../usage/usageAggregations";
import { formatProjectPath } from "../../lib/format";
import styles from "./SearchDistribution.module.css";

/**
 * 命中分布带：按天（可合并成桶）或按项目画命中数。
 *
 * 纯展示组件——扫描与聚合在 `searchIndex.searchDistribution`，这里只决定
 * 「怎么画、怎么读、怎么点」。两条纪律写在类型与样式里，不靠注释维系：
 * 所有柱是**同一序列的不同时间点**，只用 `--chart-1` / `--chart-1-soft` 一个
 * 色相；选中才引入 `--accent`。项目身份由名字、悬停与可访问名承担。
 */

/** 时间筛选的收窄区间，半开 `[startMs, endMs)`——与 `SearchFilter` 同一口径。 */
export type DistributionSpan = { startMs: number; endMs: number };

export type DistributionMode = "day" | "project";

/** 柱区最多 56 个槽位；超出的天数按相邻本地自然日合并。 */
export const DAY_SLOT_LIMIT = 56;
/** 柱区高 30，柱最大高 29——留 1px 给基线。 */
const BAR_MAX_H = 29;
/** 非零命中的最小可见高；零命中没有柱。 */
const BAR_MIN_H = 2;
/** 段宽不足 12% 时不印可见名字（aria 里仍有）。 */
const LABEL_MIN_SHARE = 0.12;

type DayBucket = {
  startMs: number;
  /** 半开上界：最后一日的次日零点。 */
  endMs: number;
  count: number;
  days: SearchDaySlot[];
};

/** 按 `DAY_SLOT_LIMIT` 把相邻日槽合并成等宽桶；桶从域左界起连续切。 */
export function buildDayBuckets(byDay: readonly SearchDaySlot[]): DayBucket[] {
  if (byDay.length === 0) return [];
  const width = bucketWidthDays(byDay.length);
  const buckets: DayBucket[] = [];
  for (let index = 0; index < byDay.length; index += width) {
    const days = byDay.slice(index, index + width);
    const last = days[days.length - 1];
    buckets.push({
      startMs: days[0].dayStart,
      endMs: addLocalDays(last.dayStart, 1),
      count: days.reduce((sum, slot) => sum + slot.count, 0),
      days
    });
  }
  return buckets;
}

/** 每柱覆盖多少个本地自然日；≤56 天时恒为 1。 */
export function bucketWidthDays(dayCount: number): number {
  return Math.max(1, Math.ceil(dayCount / DAY_SLOT_LIMIT));
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function dayParts(dayStart: number): { year: number; month: number; day: number } {
  const date = new Date(dayStart);
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
}

/** 图表轴口径的短标签 `M/D`；跨年文案另加年份。 */
function dayLabel(dayStart: number, withYear = false): string {
  const parts = dayParts(dayStart);
  return withYear
    ? `${parts.year}/${parts.month}/${parts.day}`
    : `${parts.month}/${parts.day}`;
}

/** `data-day` 锚点用本地日历日；刻意不经过 UTC，避免东八区跨日。 */
function isoDay(dayStart: number): string {
  const parts = dayParts(dayStart);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

/** 半开区间覆盖的本地自然日数；用日键推进，`+86_400_000` 会在 DST 日错一天。 */
function localDayCount(endMs: number, startMs: number): number {
  let count = 0;
  for (let day = dayStartOf(startMs); day < endMs; day = addLocalDays(day, 1)) {
    count += 1;
  }
  return Math.max(1, count);
}

/** 区间文案：单日 `11/28`、≤31 天 `11/27–11/28`、更宽 `11/27 起 45 天`。 */
function rangeLabel(startMs: number, endMs: number): string {
  const days = localDayCount(endMs, startMs);
  const first = dayLabel(dayStartOf(startMs));
  if (days <= 1) return first;
  if (days <= 31) return `${first}–${dayLabel(dayStartOf(endMs - 1))}`;
  return `${first} 起 ${days} 天`;
}

/** 时间档里自定义区间项的可见文案（导出给面板的分段控件用）。 */
export function formatSpanLabel(span: DistributionSpan): string {
  return rangeLabel(span.startMs, span.endMs);
}

/** 同名项目按 `projectLabel` 字典序追加 `（2）`、`（3）`，不显示编码目录名。 */
export function projectDisplayNames(labels: readonly string[]): Map<string, string> {
  const groups = new Map<string, string[]>();
  for (const label of labels) {
    const name = formatProjectPath(label);
    groups.set(name, [...(groups.get(name) ?? []), label]);
  }
  const names = new Map<string, string>();
  for (const [name, sameName] of groups) {
    const sorted = [...sameName].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    sorted.forEach((label, index) => {
      names.set(label, index === 0 ? name : `${name}（${index + 1}）`);
    });
  }
  return names;
}

function percentOf(count: number, total: number): number {
  return total === 0 ? 0 : (count / total) * 100;
}

/** 取整到百分数；有命中却不到 1% 时写 `<1%`——把「很小」与「没有」分开。 */
function percentText(count: number, total: number): string {
  const rounded = Math.round(percentOf(count, total));
  return count > 0 && rounded === 0 ? "<1%" : `${rounded}%`;
}

function barHeight(count: number, maxCount: number): number {
  if (count === 0 || maxCount === 0) return 0;
  return Math.max(BAR_MIN_H, Math.round((BAR_MAX_H * count) / maxCount));
}

function dayRangeText(bucket: DayBucket): string {
  return rangeLabel(bucket.startMs, bucket.endMs);
}

function dayAriaLabel(bucket: DayBucket, selected: boolean): string {
  const range =
    bucket.days.length <= 1
      ? dayLabel(bucket.startMs)
      : `${dayLabel(bucket.startMs)} 至 ${dayLabel(dayStartOf(bucket.endMs - 1))}`;
  const noun = bucket.days.length <= 1 ? "这一天" : bucket.days.length === 2 ? "这两天" : "这几天";
  const base = `${range}，${bucket.count} 条命中，按 Enter 只看${noun}`;
  return selected ? `${base}，当前已选中，按 Enter 取消` : base;
}

function dayTitle(bucket: DayBucket): string {
  return `${dayRangeText(bucket)} · ${bucket.count} 条命中`;
}

function segmentAriaLabel(
  name: string,
  count: number,
  total: number,
  selected: boolean
): string {
  const base = `${name}，${count} 条命中，占 ${percentText(count, total)}，按 Enter 只看这个项目`;
  return selected ? `${base}，当前已选中，按 Enter 取消` : base;
}

function segmentTitle(name: string, count: number, total: number): string {
  return `${name} · ${count} 条命中（${percentText(count, total)}）`;
}

export function SearchDistribution({
  mode,
  total,
  byDay,
  byProject,
  span,
  project,
  onPickDay,
  onPickProject
}: {
  mode: DistributionMode;
  total: number;
  byDay: readonly SearchDaySlot[];
  byProject: readonly SearchProjectSlot[];
  span: DistributionSpan | null;
  project: string | null;
  onPickDay: (span: DistributionSpan) => void;
  onPickProject: (projectLabel: string | null) => void;
}) {
  const captionId = useId();
  const buckets = useMemo(() => buildDayBuckets(byDay), [byDay]);
  const widthDays = bucketWidthDays(byDay.length);
  const names = useMemo(
    () => projectDisplayNames(byProject.map((entry) => entry.projectLabel)),
    [byProject]
  );
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingStart = useRef<number | null>(null);
  const pendingProject = useRef<string | null>(null);
  const restoreFocus = useRef(false);
  const [focused, setFocused] = useState(-1);

  // 口径切换后旧的索引没有意义：交给下面的「默认落点」重新算。
  useEffect(() => {
    setFocused(-1);
  }, [mode]);

  const nonEmptyBuckets = useMemo(
    () => buckets.reduce<number[]>((list, bucket, index) => {
      if (bucket.count > 0) list.push(index);
      return list;
    }, []),
    [buckets]
  );

  /** 进入带时的默认落点：选中项 → 最后一根有命中的柱 → 第一根。 */
  const preferredIndex = useMemo(() => {
    if (mode === "project") {
      const selected = byProject.findIndex((entry) => entry.projectLabel === project);
      return selected >= 0 ? selected : byProject.length > 0 ? 0 : -1;
    }
    const selected =
      span === null
        ? -1
        : buckets.findIndex(
            (bucket) => bucket.startMs === span.startMs && bucket.endMs === span.endMs
          );
    if (selected >= 0) return selected;
    return nonEmptyBuckets.length > 0 ? nonEmptyBuckets[nonEmptyBuckets.length - 1] : -1;
  }, [mode, byProject, project, buckets, span, nonEmptyBuckets]);

  const focusableCount = mode === "project" ? byProject.length : buckets.length;
  const activeIndex =
    focused >= 0 && focused < focusableCount && (mode === "project" || buckets[focused].count > 0)
      ? focused
      : preferredIndex;

  // 键盘应用筛选后，柱集合可能整体换掉；把焦点放回同一根柱（或第一根非空柱），
  // 绝不让它掉到 <body>（WKWebView 里那等于键盘流断掉）。
  useEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    if (mode === "project") {
      const index = byProject.findIndex(
        (entry) => entry.projectLabel === pendingProject.current
      );
      (buttonRefs.current[index >= 0 ? index : 0] ?? null)?.focus();
      return;
    }
    if (pendingStart.current !== null) {
      const containing = buckets.findIndex(
        (bucket) =>
          bucket.startMs <= pendingStart.current! && pendingStart.current! < bucket.endMs
      );
      const target = containing >= 0 ? containing : nonEmptyBuckets[0];
      if (target !== undefined && buttonRefs.current[target]) {
        buttonRefs.current[target]!.focus();
        return;
      }
    }
    buttonRefs.current[nonEmptyBuckets[0] ?? -1]?.focus();
  }, [buckets, byProject, mode, nonEmptyBuckets]);

  if (total === 0 || (mode === "day" ? buckets.length === 0 : byProject.length === 0)) {
    return null;
  }

  const moveFocus = (key: string, event: KeyboardEvent<HTMLDivElement>) => {
    const list = mode === "project" ? byProject.map((_, index) => index) : nonEmptyBuckets;
    if (list.length === 0) return;
    const position = Math.max(0, list.indexOf(activeIndex));
    let next: number;
    if (key === "ArrowLeft") next = list[(position - 1 + list.length) % list.length];
    else if (key === "ArrowRight") next = list[(position + 1) % list.length];
    else if (key === "Home") next = list[0];
    else next = list[list.length - 1];
    event.preventDefault();
    setFocused(next);
    buttonRefs.current[next]?.focus();
  };

  const onBandKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      moveFocus(event.key, event);
    }
  };

  const rememberFocus = (event: MouseEvent<HTMLButtonElement>) => {
    // 指针点击不抢焦点（onMouseDown 已 preventDefault）；只有键盘激活才回焦。
    restoreFocus.current = event.detail === 0;
  };

  const firstDay = byDay[0].dayStart;
  const lastDay = byDay[byDay.length - 1].dayStart;
  const firstYear = new Date(firstDay).getFullYear();
  const lastYear = new Date(lastDay).getFullYear();
  const currentYear = new Date().getFullYear();
  const withYear = firstYear !== lastYear || firstYear !== currentYear;

  let bandAria: string;
  let captionLeft: string;
  let captionMiddle: string;
  let captionRight: string;
  let captionAria: string;

  if (mode === "day") {
    const domain =
      firstDay === lastDay
        ? dayLabel(firstDay, withYear)
        : `${dayLabel(firstDay, withYear)} 至 ${dayLabel(lastDay, withYear)}`;
    const bucketNote = widthDays > 1 ? `，每柱 ${widthDays} 天` : "";
    bandAria = `命中分布（按天）：${domain}${bucketNote}，共 ${total} 条命中`;
    captionLeft = dayLabel(firstDay, withYear);
    captionMiddle = widthDays > 1 ? `每柱 ${widthDays} 天` : "";
    captionRight = firstDay === lastDay ? "" : dayLabel(lastDay, withYear);
    captionAria = `按天分布：${domain}${bucketNote ? `，每柱 ${widthDays} 天` : ""}，共 ${total} 条命中`;
  } else {
    bandAria = `命中分布（按项目）：${byProject.length} 个项目，共 ${total} 条命中`;
    captionLeft = `${byProject.length} 个项目`;
    captionMiddle = "";
    captionRight = "条块长度 = 命中占比";
    captionAria = `按项目分布：${byProject.length} 个项目，共 ${total} 条命中，条块长度等于命中占比`;
  }

  const maxCount = Math.max(1, ...buckets.map((bucket) => bucket.count));

  return (
    <div
      className={styles.band}
      role="toolbar"
      aria-orientation="horizontal"
      aria-label={bandAria}
      aria-describedby={captionId}
      data-probe="search-distribution"
      data-mode={mode}
      data-total={total}
      data-buckets={mode === "day" ? buckets.length : byProject.length}
      tabIndex={-1}
      onKeyDown={onBandKeyDown}
    >
      <div className={mode === "day" ? `${styles.plot} ${styles.plotDay}` : styles.plot}>
        {mode === "day"
          ? buckets.map((bucket, index) => {
              const selected =
                span !== null &&
                span.startMs === bucket.startMs &&
                span.endMs === bucket.endMs;
              if (bucket.count === 0) {
                return (
                  <div
                    key={bucket.startMs}
                    className={styles.emptySlot}
                    data-probe="search-dist-slot"
                    data-day={isoDay(bucket.startMs)}
                  />
                );
              }
              return (
                <button
                  key={bucket.startMs}
                  type="button"
                  ref={(node) => {
                    buttonRefs.current[index] = node;
                  }}
                  className={
                    selected ? `${styles.barSlot} ${styles.barSlotSelected}` : styles.barSlot
                  }
                  data-probe="search-dist-bar"
                  data-day={isoDay(bucket.startMs)}
                  data-day-end={isoDay(dayStartOf(bucket.endMs - 1))}
                  data-count={bucket.count}
                  data-selected={selected ? "true" : "false"}
                  aria-pressed={selected}
                  aria-label={dayAriaLabel(bucket, selected)}
                  title={dayTitle(bucket)}
                  tabIndex={index === activeIndex ? 0 : -1}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    pendingStart.current = bucket.startMs;
                    rememberFocus(event);
                    onPickDay({ startMs: bucket.startMs, endMs: bucket.endMs });
                  }}
                >
                  <span
                    className={selected ? `${styles.bar} ${styles.barSelected}` : styles.bar}
                    style={{ height: `${barHeight(bucket.count, maxCount)}px` }}
                  />
                </button>
              );
            })
          : (
            <div className={styles.projectBar}>
              {byProject.map((entry, index) => {
                const selected = project === entry.projectLabel;
                const name = names.get(entry.projectLabel) ?? entry.projectLabel;
                const width = percentOf(entry.count, total);
                return (
                  <button
                    key={entry.projectLabel}
                    type="button"
                    ref={(node) => {
                      buttonRefs.current[index] = node;
                    }}
                    className={
                      selected ? `${styles.segment} ${styles.segmentSelected}` : styles.segment
                    }
                    style={{ flex: `${entry.count} 1 0` }}
                    data-probe="search-dist-segment"
                    data-project={entry.projectLabel}
                    data-count={entry.count}
                    data-selected={selected ? "true" : "false"}
                    aria-pressed={selected}
                    aria-label={segmentAriaLabel(name, entry.count, total, selected)}
                    title={segmentTitle(name, entry.count, total)}
                    tabIndex={index === activeIndex ? 0 : -1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      pendingProject.current = entry.projectLabel;
                      rememberFocus(event);
                      onPickProject(selected ? null : entry.projectLabel);
                    }}
                  >
                    {width >= LABEL_MIN_SHARE * 100 ? (
                      <span className={styles.segmentLabel}>{name}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
      </div>
      <div
        className={styles.caption}
        id={captionId}
        data-probe="search-dist-caption"
        aria-label={captionAria}
      >
        <span className={styles.captionLeft}>{captionLeft}</span>
        <span className={styles.captionMiddle}>{captionMiddle}</span>
        <span className={styles.captionRight}>{captionRight}</span>
      </div>
    </div>
  );
}
