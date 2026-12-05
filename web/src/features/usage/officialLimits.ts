import { joinPath } from "../../lib/path";

/**
 * 官方限额读数的纯函数层（Issue #432 第二步）。
 *
 * 第一步的 `cc-analyzer statusline` 会把 Claude Code 写进 stdin 的
 * `rate_limits` 整块透传进 app data 目录的 `rate-limits.json`；本模块只负责
 * **读懂并判断新鲜度**，不做任何 I/O。文件 I/O 在 `useOfficialLimits.ts`，
 * 展示在计费卡与设置面板。
 *
 * 纪律：
 * - `rate_limits` 原样保留，**不裁剪**超过 100 的 `used_percentage`——上游异常
 *   或跨窗口累计时，把 108% 改成 100% 会让读数看起来正常而实际已经失真；
 * - 任何字段坏掉只丢该字段（例如 `resets_at` 缺失仍保留 `used_percentage`），
 *   不因为一个字段就否定整份快照；
 * - 顶层 `captured_at` 是**毫秒**，窗口的 `resets_at` 是**秒**——上游就是这么
 *   约定，换算只在这里做一次。
 */

export const OFFICIAL_LIMITS_FILE_NAME = "rate-limits.json";

/** 捕获时间超过 5 小时就不能再当作当前读数：5 小时窗口本身已经翻过一轮。 */
export const OFFICIAL_STALE_AFTER_MS = 5 * 60 * 60 * 1000;

export type OfficialWindow = {
  /** 官方读数百分比；可能超过 100，按原值保留。 */
  usedPercentage: number | null;
  /** 窗口重置时刻，Unix epoch **秒**。 */
  resetsAt: number | null;
  /** `usedPercentage > 100` 的显式标记，UI 用它说明「这不是我们裁出来的 100」。 */
  overLimit: boolean;
};

export type OfficialRateLimits = {
  fiveHour: OfficialWindow | null;
  sevenDay: OfficialWindow | null;
};

export type OfficialSnapshot = {
  /** 本机捕获时间，Unix epoch **毫秒**。 */
  capturedAt: number;
  ccVersion: string | null;
  sessionId: string | null;
  /** CLI 在非订阅 / 窗口全过期时也会写快照，此时这里是 `null`。 */
  rateLimits: OfficialRateLimits | null;
};

export type OfficialFreshness = {
  status: "fresh" | "stale" | "expired";
  /** `now - capturedAt`；时钟偏差导致未来时间时为负，不在这里夹到 0。 */
  ageMs: number;
};

export type OfficialWindowStatus = "active" | "expired" | "unknown";

export type OfficialWindowReading = {
  key: "five_hour" | "seven_day";
  label: string;
  window: OfficialWindow;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * 单个窗口的宽容解析：两个字段各自独立，坏一个只丢一个；两个都不可用才把
 * 整个窗口判为 `null`（没有可展示的事实，保留一个空壳只会让下游多一种判断）。
 */
function parseWindow(raw: unknown): OfficialWindow | null {
  if (!isRecord(raw)) return null;
  const usedPercentage = finiteNumber(raw.used_percentage);
  const resetsAt = finiteNumber(raw.resets_at);
  if (usedPercentage === null && resetsAt === null) return null;
  return {
    usedPercentage,
    resetsAt,
    overLimit: usedPercentage !== null && usedPercentage > 100
  };
}

/**
 * 宽容解析快照。顶层必须是对象且 `captured_at` 是有限数字；`rate_limits`
 * 不是对象（含 `null`）时按「本次没有限额」处理，但快照本身仍然有效——
 * CLI 在非订阅账户上正是这么写的。
 */
export function parseOfficialSnapshot(raw: unknown): OfficialSnapshot | null {
  if (!isRecord(raw)) return null;
  const capturedAt = finiteNumber(raw.captured_at);
  if (capturedAt === null) return null;

  const limitsRaw = raw.rate_limits;
  const rateLimits = isRecord(limitsRaw)
    ? {
        fiveHour: parseWindow(limitsRaw.five_hour),
        sevenDay: parseWindow(limitsRaw.seven_day)
      }
    : null;

  return {
    capturedAt,
    ccVersion: stringOrNull(raw.cc_version),
    sessionId: stringOrNull(raw.session_id),
    rateLimits
  };
}

/**
 * 单个窗口是否已经重置。`resets_at` 缺失时返回 `unknown`——不能因为「不知道
 * 什么时候重置」就当作已过期而藏掉一个仍然有效的读数。
 */
export function windowStatus(
  window: OfficialWindow | null,
  now: number
): OfficialWindowStatus {
  if (window === null || window.resetsAt === null) return "unknown";
  return window.resetsAt * 1000 <= now ? "expired" : "active";
}

/**
 * 快照新鲜度。
 *
 * 顺序是「两个窗口都重置」优先于「超过 5 小时」：前者是更强的结论——数字已经
 * 明确失去意义，而「太久没捕获」只说明可能旧了。两者同时成立时（例如 8 天前
 * 的捕获）说「窗口已重置」比说「已过期」更准确。
 *
 * 边界取 `>=`：恰好 5 小时即 stale。单窗口过期不把整份快照判死——那是
 * `windowStatus` 的职责，UI 只藏掉那一个窗口。
 */
export function freshnessOf(snapshot: OfficialSnapshot, now: number): OfficialFreshness {
  const ageMs = now - snapshot.capturedAt;
  const limits = snapshot.rateLimits;
  if (
    limits !== null &&
    windowStatus(limits.fiveHour, now) === "expired" &&
    windowStatus(limits.sevenDay, now) === "expired"
  ) {
    return { status: "expired", ageMs };
  }
  if (ageMs >= OFFICIAL_STALE_AFTER_MS) return { status: "stale", ageMs };
  return { status: "fresh", ageMs };
}

/** 快照里实际存在且可展示的窗口，按「5 小时 → 周」的固定顺序。 */
export function officialWindowReadings(
  snapshot: OfficialSnapshot
): OfficialWindowReading[] {
  const limits = snapshot.rateLimits;
  if (limits === null) return [];
  const readings: OfficialWindowReading[] = [];
  if (limits.fiveHour !== null) {
    readings.push({ key: "five_hour", label: "5h", window: limits.fiveHour });
  }
  if (limits.sevenDay !== null) {
    readings.push({ key: "seven_day", label: "周", window: limits.sevenDay });
  }
  return readings;
}

/**
 * 官方百分比的唯一显示口径：整数不补 `.0`，小数保留一位（`31.5%`），
 * 超过 100 时**原样印出并明说**——上游异常或跨窗口累计的读数不能被悄悄
 * 裁成 100%，那会让「看起来正常」覆盖「实际超出」。
 */
export function formatOfficialPercentage(window: OfficialWindow): string {
  const value = window.usedPercentage;
  if (value === null) return "";
  const text = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(1)));
  return window.overLimit ? `${text}%（超过 100%）` : `${text}%`;
}

/**
 * `<app data>/rate-limits.json`。分隔符跟随基路径（Windows 是 `\`），与
 * `archiveIndexPathOf` 走同一个 `joinPath`——不另写一套路径拼接。
 */
export function officialLimitsPath(appDataDir: string): string {
  return joinPath(appDataDir, OFFICIAL_LIMITS_FILE_NAME);
}
