import type { SessionUsage } from "../sessions/types";
import {
  addLocalDays,
  dayStartOf,
  type UsageSessionInput,
  type UsageSource
} from "./usageAggregations";
import { SOURCE_LABELS } from "./sourceProvenance";

/**
 * 跨来源统一时间轴（Issue #491）。
 *
 * 回答的是「同一天里 Claude 与 Codex 怎么交替使用」：把窗口内两个来源的记录
 * 按**本地时刻**折成一条 24 小时时间轴，选中日再拆成 10 分钟桶。
 *
 * 口径纪律：
 * - 来源只认 `input.source === "codex"`，其余（含缺省）一律 Claude——与全站
 *   `UsageSessionInput.source` 的口径一致。
 * - token = 四类计数器之和，只来自带 `usage` 的记录；没有 usage 的记录不贡献
 *   token，也不被记成 0（那是两件事）。
 * - 会话数 = 该时段里有任意记录的**不同会话**。一条会话跨午夜时，两天各算
 *   一次；同一会话在同一时段的多条记录只算一次。
 * - 日带与桶都按记录自己的本地日 / 本地时刻分桶；跨午夜的记录只落当天那段，
 *   与日历、热力图同口径。今天之后没有格子。
 * - 两条泳道共用同一个 `maxTokens`（选中日两条泳道所有桶的最大值），绝不各自
 *   归一化。
 *
 * 纯函数、无 IO、无 `Date.now()`：`now` 由页面唯一读数时钟传入。
 */

/** 时间桶宽度（分钟）。 */
export const CROSS_TIMELINE_BUCKET_MINUTES = 10;

/** 一天固定 144 个 10 分钟桶。 */
export const CROSS_TIMELINE_BUCKET_COUNT = (24 * 60) / CROSS_TIMELINE_BUCKET_MINUTES;

/** 一个来源在一个时段里的读数。 */
export type CrossTimelineSourceStats = {
  /** 四类 token 之和。 */
  tokens: number;
  /** 该时段里有任意记录的不同会话数。 */
  sessions: number;
};

/** 一个 10 分钟桶。 */
export type CrossTimelineBucket = CrossTimelineSourceStats & {
  /** 桶起点的本地毫秒（桶边界整点，用于读数与 title）。 */
  start: number;
};

/** 日期带上的一格：一个本地日的两来源合计。 */
export type CrossTimelineDay = {
  dayStart: number;
  claude: CrossTimelineSourceStats;
  codex: CrossTimelineSourceStats;
  /** 两来源合计 token。 */
  tokens: number;
  /** 两来源合计会话数（同一会话只属于一个来源，因此可直接相加）。 */
  sessions: number;
};

/** 一条泳道：一个来源在选中日的 144 个桶。 */
export type CrossTimelineLane = {
  source: UsageSource;
  label: string;
  buckets: CrossTimelineBucket[];
  /** 选中日的该来源 token 合计。 */
  tokens: number;
  /** 选中日的该来源会话数。 */
  sessions: number;
};

export type CrossTimeline = {
  /** 归一后的窗口天数。 */
  days: number;
  /** 窗口内本地日键，升序、含今天；长度恒为 `days`。 */
  dayStarts: number[];
  /** 与 `dayStarts` 等长、顺序一致。 */
  cells: CrossTimelineDay[];
  /** 当前选中日的本地日键（一定在 `dayStarts` 里）。 */
  selectedDayStart: number;
  /** 当前选中日的格子。 */
  selected: CrossTimelineDay;
  claude: CrossTimelineLane;
  codex: CrossTimelineLane;
  /**
   * 选中日两条泳道所有桶的最大 token 数。两车道共用这个刻度；
   * 没有 token 时为 0。
   */
  maxTokens: number;
  /** 选中日合计 token 最大的桶；没有 token 时为 null。 */
  peakBucketIndex: number | null;
  /** 峰值桶的合计 token（Claude + Codex）。 */
  peakTokens: number;
  /** 窗口内任一 Claude 记录带 usage。 */
  hasClaude: boolean;
  /** 窗口内任一 Codex 记录带 usage。 */
  hasCodex: boolean;
  /** 窗口内是否有任意记录（含无 usage 的对话记录）。 */
  hasAnyRecords: boolean;
};

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 四类 token 之和；缺失 / 负数 / 非有限值按 0。 */
export function usageTokens(usage: SessionUsage): number {
  return (
    nonNegative(usage.inputTokens) +
    nonNegative(usage.outputTokens) +
    nonNegative(usage.cacheCreationTokens) +
    nonNegative(usage.cacheReadTokens)
  );
}

function sourceOf(input: UsageSessionInput): UsageSource {
  return input.source === "codex" ? "codex" : "claude";
}

/**
 * 桶起点的本地毫秒。用日历分量构造而不是 `dayStart + index * 10 分钟`：
 * 夏令时切换日的一天不是固定 24 小时，整毫秒相加会把「09:00」漂成「08:00」。
 */
export function bucketStartOf(dayStart: number, bucketIndex: number): number {
  const date = new Date(dayStart);
  date.setHours(Math.floor(bucketIndex / 6), (bucketIndex % 6) * CROSS_TIMELINE_BUCKET_MINUTES, 0, 0);
  return date.getTime();
}

/** 一条记录的本地 10 分钟桶序号 0..143。 */
function bucketIndexOf(timestamp: number): number {
  const date = new Date(timestamp);
  const minutes = date.getHours() * 60 + date.getMinutes();
  return Math.min(
    CROSS_TIMELINE_BUCKET_COUNT - 1,
    Math.max(0, Math.floor(minutes / CROSS_TIMELINE_BUCKET_MINUTES))
  );
}

/**
 * 构建时间轴。
 *
 * `selectedDayStart` 是页面传进来的选中日；不传或不在窗口内时回退到
 * **窗口里最近一个有 token 的日子**（都没有则退到最近有记录的日子，再没有就
 * 是今天）。这样首次打开不会停在一个空白日上。
 */
export function buildCrossTimeline(
  inputs: readonly UsageSessionInput[],
  days: number,
  now: number,
  selectedDayStart?: number
): CrossTimeline {
  const windowDays = Math.max(1, Math.floor(days));
  const todayStart = dayStartOf(now);
  const startTs = addLocalDays(todayStart, -(windowDays - 1));

  const dayStarts: number[] = [];
  for (let day = startTs; day <= todayStart; day = addLocalDays(day, 1)) {
    dayStarts.push(day);
  }
  const dayIndex = new Map<number, number>();
  dayStarts.forEach((day, index) => dayIndex.set(day, index));

  // ── 第一趟：日带 + 整个窗口的来源有无 / 会话集合 ──────────────────────
  const claudeTokens = new Array<number>(dayStarts.length).fill(0);
  const codexTokens = new Array<number>(dayStarts.length).fill(0);
  const claudeSessions = dayStarts.map(() => new Set<number>());
  const codexSessions = dayStarts.map(() => new Set<number>());
  let hasAnyRecords = false;

  for (let inputIndex = 0; inputIndex < inputs.length; inputIndex += 1) {
    const input = inputs[inputIndex];
    const source = sourceOf(input);
    for (const record of input.records) {
      if (record.timestamp < startTs) continue;
      const day = dayStartOf(record.timestamp);
      const index = dayIndex.get(day);
      // 今天之后没有格子：未来时间戳（时钟偏差 / 手造数据）不进任何一天。
      if (index === undefined) continue;
      hasAnyRecords = true;
      if (source === "codex") {
        codexSessions[index].add(inputIndex);
        if (record.usage) codexTokens[index] += usageTokens(record.usage);
      } else {
        claudeSessions[index].add(inputIndex);
        if (record.usage) claudeTokens[index] += usageTokens(record.usage);
      }
    }
  }

  const cells: CrossTimelineDay[] = dayStarts.map((day, index) => {
    const claude: CrossTimelineSourceStats = {
      tokens: claudeTokens[index],
      sessions: claudeSessions[index].size
    };
    const codex: CrossTimelineSourceStats = {
      tokens: codexTokens[index],
      sessions: codexSessions[index].size
    };
    return {
      dayStart: day,
      claude,
      codex,
      tokens: claude.tokens + codex.tokens,
      sessions: claude.sessions + codex.sessions
    };
  });

  const hasClaude = cells.some((cell) => cell.claude.tokens > 0);
  const hasCodex = cells.some((cell) => cell.codex.tokens > 0);

  // ── 选中日：显式传入且仍在窗口内 → 用它；否则回退到最近有读数的一天 ──
  const requested =
    typeof selectedDayStart === "number" && Number.isFinite(selectedDayStart)
      ? dayStartOf(selectedDayStart)
      : null;
  let selectedIndex = requested === null ? -1 : dayIndex.get(requested) ?? -1;
  if (selectedIndex === -1) {
    for (let index = cells.length - 1; index >= 0; index -= 1) {
      if (cells[index].tokens > 0) {
        selectedIndex = index;
        break;
      }
    }
    if (selectedIndex === -1) {
      for (let index = cells.length - 1; index >= 0; index -= 1) {
        if (cells[index].sessions > 0) {
          selectedIndex = index;
          break;
        }
      }
    }
    if (selectedIndex === -1) selectedIndex = cells.length - 1;
  }
  const selected = cells[selectedIndex];

  // ── 第二趟：只给选中日建 144 个桶 × 2 来源 ────────────────────────────
  const emptyBuckets = (): CrossTimelineBucket[] =>
    Array.from({ length: CROSS_TIMELINE_BUCKET_COUNT }, (_, index) => ({
      start: bucketStartOf(selected.dayStart, index),
      tokens: 0,
      sessions: 0
    }));
  const claudeBuckets = emptyBuckets();
  const codexBuckets = emptyBuckets();
  const claudeBucketSessions = Array.from(
    { length: CROSS_TIMELINE_BUCKET_COUNT },
    () => new Set<number>()
  );
  const codexBucketSessions = Array.from(
    { length: CROSS_TIMELINE_BUCKET_COUNT },
    () => new Set<number>()
  );

  for (let inputIndex = 0; inputIndex < inputs.length; inputIndex += 1) {
    const input = inputs[inputIndex];
    const source = sourceOf(input);
    for (const record of input.records) {
      if (dayStartOf(record.timestamp) !== selected.dayStart) continue;
      const bucketIndex = bucketIndexOf(record.timestamp);
      if (source === "codex") {
        codexBucketSessions[bucketIndex].add(inputIndex);
        if (record.usage) codexBuckets[bucketIndex].tokens += usageTokens(record.usage);
      } else {
        claudeBucketSessions[bucketIndex].add(inputIndex);
        if (record.usage) claudeBuckets[bucketIndex].tokens += usageTokens(record.usage);
      }
    }
  }

  for (let index = 0; index < CROSS_TIMELINE_BUCKET_COUNT; index += 1) {
    claudeBuckets[index].sessions = claudeBucketSessions[index].size;
    codexBuckets[index].sessions = codexBucketSessions[index].size;
  }

  let maxTokens = 0;
  for (let index = 0; index < CROSS_TIMELINE_BUCKET_COUNT; index += 1) {
    maxTokens = Math.max(
      maxTokens,
      claudeBuckets[index].tokens,
      codexBuckets[index].tokens
    );
  }

  let peakBucketIndex: number | null = null;
  let peakTokens = 0;
  for (let index = 0; index < CROSS_TIMELINE_BUCKET_COUNT; index += 1) {
    const combined = claudeBuckets[index].tokens + codexBuckets[index].tokens;
    if (combined > peakTokens) {
      peakTokens = combined;
      peakBucketIndex = index;
    }
  }

  return {
    days: windowDays,
    dayStarts,
    cells,
    selectedDayStart: selected.dayStart,
    selected,
    claude: {
      source: "claude",
      label: SOURCE_LABELS.claude,
      buckets: claudeBuckets,
      tokens: selected.claude.tokens,
      sessions: selected.claude.sessions
    },
    codex: {
      source: "codex",
      label: SOURCE_LABELS.codex,
      buckets: codexBuckets,
      tokens: selected.codex.tokens,
      sessions: selected.codex.sessions
    },
    maxTokens,
    peakBucketIndex,
    peakTokens,
    hasClaude,
    hasCodex,
    hasAnyRecords
  };
}

/** 把 0..143 的桶序号写成 `HH:mm–HH:mm`；末桶的结束是 24:00。 */
export function bucketRangeLabel(index: number): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const clamped = Math.min(CROSS_TIMELINE_BUCKET_COUNT - 1, Math.max(0, Math.floor(index)));
  const startMinutes = clamped * CROSS_TIMELINE_BUCKET_MINUTES;
  const endMinutes = startMinutes + CROSS_TIMELINE_BUCKET_MINUTES;
  const clock = (minutes: number) =>
    `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  return `${clock(startMinutes)}–${endMinutes === 24 * 60 ? "24:00" : clock(endMinutes)}`;
}
