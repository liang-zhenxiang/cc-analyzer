import { useSyncExternalStore } from "react";
import type { FsBridge } from "../../api/types";
import { joinPath } from "../../lib/path";
import { buildChronicle } from "./chronicle";
import type { UsageSessionInput } from "./usageAggregations";

/**
 * 月度报告自动归档（Issue #512）。
 *
 * 为**上一个本地自然月**生成一份本机 Markdown 报告，写到
 * `<appDataDir>/reports/monthly/YYYY-MM.md`。内容复用 Chronicle 的脱敏字段
 * （章节、摘要、读数），**不含消息正文、工具输出与绝对路径**；页脚明确
 * 写明「由 CC Analyzer 在本机生成 · 数据不离开本机」。
 *
 * 时间窗的关键：Chronicle 的 `collectWindow` 只按 `record.timestamp >= startTs`
 * 过滤下界，窗口上界隐含为 `now` 所在日。月度报告若直接把 `[monthStart, …]`
 * 之后的记录交给它，本月（以及更晚）的记录会混进上月报告。这里先把 inputs
 * 的 `records` / `toolCalls` / `compactEvents` / `errorExtract` 全部裁到
 * `[monthStart, monthEnd)`，再以 `daysInMonth` + `monthEnd - 1` 调用
 * `buildChronicle` —— 上下界因此都对得上，且不复用第二套统计口径。
 *
 * 存储与失败语义：
 * - 自动触发的开关只认明确的 `"false"` / `"0"` 为关闭（缺省开，与托盘开关同款）；
 * - 写盘优先 `writeTextAtomic`，桥接没有它时回退 `writeText`；
 * - 所有失败都降级为返回值 / 静默，不向页面抛异常、不弹通知。
 */

export type MonthlyMonthInfo = {
  year: number;
  /** 1–12。 */
  month: number;
  /** 该月 1 日本地 00:00 的毫秒时间戳（含）。 */
  monthStart: number;
  /** 下月 1 日本地 00:00 的毫秒时间戳（不含）。 */
  monthEnd: number;
  daysInMonth: number;
  /** `YYYY-MM`，也是归档文件名。 */
  key: string;
};

export type MonthlyReportStatus = {
  key: string;
  fileName: string;
  exists: boolean;
  /** 文件字节数；不存在或 stat 未给出合法数字时为 null。 */
  size: number | null;
  /** 文件修改时间；不存在或 stat 未给出合法数字时为 null。 */
  mtimeMs: number | null;
};

export type WriteMonthlyReportResult =
  | { ok: true; key: string }
  | { ok: false; error: string };

export type ReadMonthlyReportResult =
  | { ok: true; markdown: string }
  | { ok: false; error: string };

export type MonthlyReportAutoOutcome =
  | "disabled"
  | "empty"
  | "exists"
  | "written"
  | "failed";

/** 设置开关的持久化键；缺省开（只有明确的 `"false"` / `"0"` 才关）。 */
export const MONTHLY_REPORT_AUTO_KEY = "cca-monthly-report-auto";

/** 写盘失败时给界面看的可读提示：不带任何绝对路径。 */
export const MONTHLY_REPORT_WRITE_ERROR =
  "写入月度报告失败：请检查应用数据目录的读写权限。";

const MONTHLY_REPORT_TITLE_FOOTER =
  "由 CC Analyzer 在本机生成 · 数据不离开本机";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function keyOf(year: number, month: number): string {
  return `${year}-${pad2(month)}`;
}

function fileNameOf(key: string): string {
  return `${key}.md`;
}

/**
 * 由年月构造本地自然月信息（`month` 为 1–12）。`daysInMonth` 取日历分量，
 * 闰年 2 月等边界不用手写规则。
 */
export function monthInfoOf(year: number, month: number): MonthlyMonthInfo {
  const monthStart = new Date(year, month - 1, 1).getTime();
  const monthEnd = new Date(year, month, 1).getTime();
  const daysInMonth = new Date(year, month, 0).getDate();
  return { year, month, monthStart, monthEnd, daysInMonth, key: keyOf(year, month) };
}

/**
 * `now` 所在的**上一个本地自然月**。区间左闭右开；1 月回退到上一年 12 月。
 * 一律用本地日历分量构造，不经过 UTC，跨时区与 DST 下边界仍然成立。
 */
export function previousMonthOf(now: number = Date.now()): MonthlyMonthInfo {
  const current = new Date(now);
  const currentYear = current.getFullYear();
  const currentMonth = current.getMonth() + 1;
  const year = currentMonth === 1 ? currentYear - 1 : currentYear;
  const month = currentMonth === 1 ? 12 : currentMonth - 1;
  return monthInfoOf(year, month);
}

/**
 * 最近 `count` 个**已完成**的本地自然月（Issue #535），从 `previousMonthOf(now)`
 * 起往前倒序返回（最近月份在前）。跨年由日历分量逐月回退，1 月回退到上一年 12 月。
 */
export function recentMonthlyMonths(
  now: number = Date.now(),
  count: number = 12
): MonthlyMonthInfo[] {
  if (count <= 0) return [];
  const first = previousMonthOf(now);
  const months: MonthlyMonthInfo[] = [];
  let year = first.year;
  let month = first.month;
  for (let index = 0; index < count; index += 1) {
    months.push(monthInfoOf(year, month));
    month -= 1;
    if (month === 0) {
      month = 12;
      year -= 1;
    }
  }
  return months;
}

/** `<appDataDir>/reports/monthly/YYYY-MM.md`。 */
export function monthlyReportPath(appDataDir: string, key: string): string {
  return joinPath(appDataDir, "reports", "monthly", `${key}.md`);
}

/** 开关读取：缺省开；存储不可用或值损坏都退回默认开。 */
export function readMonthlyReportAuto(): boolean {
  try {
    const raw = localStorage.getItem(MONTHLY_REPORT_AUTO_KEY);
    return raw !== "false" && raw !== "0";
  } catch {
    return true;
  }
}

// 模块级订阅表：设置面板与用量页 hook 在两个组件里，靠它同步开关状态。
const monthlyReportAutoListeners = new Set<() => void>();

export function subscribeMonthlyReportAuto(listener: () => void): () => void {
  monthlyReportAutoListeners.add(listener);
  return () => {
    monthlyReportAutoListeners.delete(listener);
  };
}

/** 写入开关并向订阅者广播；持久化失败不影响本次会话内的切换。 */
export function setMonthlyReportAuto(enabled: boolean): void {
  try {
    localStorage.setItem(MONTHLY_REPORT_AUTO_KEY, enabled ? "true" : "false");
  } catch {
    // 持久化可选：本次会话内的开关仍然生效。
  }
  for (const listener of monthlyReportAutoListeners) listener();
}

export function useMonthlyReportAuto(): boolean {
  return useSyncExternalStore(
    subscribeMonthlyReportAuto,
    readMonthlyReportAuto,
    readMonthlyReportAuto
  );
}

function inMonth(timestamp: number, month: MonthlyMonthInfo): boolean {
  return timestamp >= month.monthStart && timestamp < month.monthEnd;
}

/**
 * 把一个会话裁到自然月内。
 *
 * 不只裁 `records`：`toolCalls` / `compactEvents` / `errorExtract` 是扫描趟
 * 顺带提取的平行事实，Chronicle 会让 `toolCensus` / `compactionStats` /
 * `collectErrors` 按自己的下界读取它们——不裁的话，本月（或更晚）的事实会
 * 混进上月章节。`input.session` 只保留给展示元数据；Chronicle 不读它的
 * `startedAt` / 时间字段（已核对 `collectWindow`、`toolCensus`、
 * `compactionStats`、`contextQuantiles`）。
 */
function filterInputToMonth(
  input: UsageSessionInput,
  month: MonthlyMonthInfo
): UsageSessionInput | null {
  const records = input.records.filter((record) => inMonth(record.timestamp, month));
  if (records.length === 0) return null;

  const filtered: UsageSessionInput = { ...input, records };
  if (input.toolCalls) {
    filtered.toolCalls = input.toolCalls.filter((fact) => inMonth(fact.timestamp, month));
  }
  if (input.compactEvents) {
    filtered.compactEvents = input.compactEvents.filter((event) =>
      inMonth(event.timestamp, month)
    );
  }
  if (input.errorExtract) {
    filtered.errorExtract = {
      events: input.errorExtract.events.filter((event) =>
        inMonth(event.timestamp, month)
      ),
      days: new Map(
        [...input.errorExtract.days].filter(([dayStart]) => inMonth(dayStart, month))
      )
    };
  }
  return filtered;
}

function filterInputsToMonth(
  inputs: readonly UsageSessionInput[],
  month: MonthlyMonthInfo
): UsageSessionInput[] {
  const filtered: UsageSessionInput[] = [];
  for (const input of inputs) {
    const next = filterInputToMonth(input, month);
    if (next) filtered.push(next);
  }
  return filtered;
}

function rangeLine(month: MonthlyMonthInfo): string {
  const start = `${month.key}-01`;
  const end = `${month.year}-${pad2(month.month)}-${pad2(month.daysInMonth)}`;
  return `统计区间：${start} 至 ${end}（本地自然月，共 ${month.daysInMonth} 天）`;
}

/**
 * 生成月度 Markdown。
 *
 * 只拼 `buildChronicle` 已算好的字段（项目名是 basename、错误签名归一等），
 * 不再读 records 原文，因此消息正文、工具输出与绝对路径没有入口。
 * 空月份也输出一份如实说明空月的文档，不编造章节或读数。
 */
export function buildMonthlyReportMarkdown(
  inputs: readonly UsageSessionInput[],
  month: MonthlyMonthInfo
): string {
  const filtered = filterInputsToMonth(inputs, month);
  const lines: string[] = [
    `# ${month.year} 年 ${month.month} 月月度报告`,
    "",
    rangeLine(month),
    ""
  ];

  if (filtered.length === 0) {
    lines.push("这个自然月没有已扫描的记录，因此没有章节与读数。");
    lines.push("", "---", "", MONTHLY_REPORT_TITLE_FOOTER, "");
    return lines.join("\n");
  }

  const chronicle = buildChronicle(
    filtered,
    month.daysInMonth,
    month.monthEnd - 1
  );

  if (chronicle.empty || chronicle.chapters.length === 0) {
    lines.push("这个自然月的已扫描记录不足以形成章节，因此没有生成章节与汇总数字。");
    lines.push("", "---", "", MONTHLY_REPORT_TITLE_FOOTER, "");
    return lines.join("\n");
  }

  if (chronicle.summary.trim()) {
    lines.push(chronicle.summary.trim(), "");
  }

  for (const chapter of [...chronicle.chapters].sort((a, b) => a.index - b.index)) {
    lines.push(`## ${chapter.kicker}`, "", `### ${chapter.title}`, "");
    lines.push(`**${chapter.stat} ${chapter.statUnit}**`, "");
    lines.push(chapter.body, "");
    if (chapter.footnote) lines.push(`> ${chapter.footnote}`, "");
  }

  lines.push("---", "", MONTHLY_REPORT_TITLE_FOOTER, "");
  return lines.join("\n");
}

/**
 * 读取上月报告状态。`stat` 失败 / 文件不存在 / 桥接异常都返回 `exists: false`，
 * 永不 reject——界面据此显示「尚未生成」，自动逻辑据此决定是否写一次。
 */
export async function readMonthlyReportStatus(
  fs: Pick<FsBridge, "appDataDir" | "stat">,
  month: MonthlyMonthInfo
): Promise<MonthlyReportStatus> {
  const fileName = fileNameOf(month.key);
  try {
    const appDataDir = await fs.appDataDir();
    if (!appDataDir) {
      return { key: month.key, fileName, exists: false, size: null, mtimeMs: null };
    }
    const info = await fs.stat(monthlyReportPath(appDataDir, month.key));
    if (!info || info.is_file === false) {
      return { key: month.key, fileName, exists: false, size: null, mtimeMs: null };
    }
    const size =
      typeof info.size === "number" && Number.isFinite(info.size) && info.size >= 0
        ? info.size
        : null;
    const mtimeMs =
      typeof info.mtime_ms === "number" && Number.isFinite(info.mtime_ms)
        ? info.mtime_ms
        : null;
    return { key: month.key, fileName, exists: true, size, mtimeMs };
  } catch {
    return { key: month.key, fileName, exists: false, size: null, mtimeMs: null };
  }
}

/**
 * 读取某月已归档的 Markdown 报告（Issue #535）。文件不存在 / 读取失败 /
 * 应用数据目录不可用都返回 `{ ok: false, error }`，不抛异常；错误文案只带
 * 文件名与可读原因，绝不带本机绝对路径。
 */
export async function readMonthlyReportMarkdown(
  fs: Pick<FsBridge, "appDataDir" | "readText">,
  month: MonthlyMonthInfo
): Promise<ReadMonthlyReportResult> {
  const fileName = fileNameOf(month.key);
  try {
    const appDataDir = await fs.appDataDir();
    if (!appDataDir) {
      return { ok: false, error: `读取 ${fileName} 失败：应用数据目录不可用。` };
    }
    const markdown = await fs.readText(monthlyReportPath(appDataDir, month.key));
    if (typeof markdown !== "string") {
      return { ok: false, error: `读取 ${fileName} 失败：文件内容不可读。` };
    }
    return { ok: true, markdown };
  } catch {
    return {
      ok: false,
      error: `读取 ${fileName} 失败：请检查文件是否存在或读取权限。`
    };
  }
}

/**
 * 写入某月的 Markdown 报告。原子写优先、桥接没有该能力时回退普通写；
 * 任何失败都返回 `{ ok: false, error }`，不抛异常、不把宿主路径带进错误文案。
 */
export async function writeMonthlyReport(
  fs: Pick<FsBridge, "appDataDir" | "writeText" | "writeTextAtomic">,
  inputs: readonly UsageSessionInput[],
  month: MonthlyMonthInfo
): Promise<WriteMonthlyReportResult> {
  try {
    const appDataDir = await fs.appDataDir();
    if (!appDataDir) {
      return { ok: false, error: MONTHLY_REPORT_WRITE_ERROR };
    }
    const markdown = buildMonthlyReportMarkdown(inputs, month);
    const path = monthlyReportPath(appDataDir, month.key);
    if (fs.writeTextAtomic) {
      await fs.writeTextAtomic(path, markdown);
    } else {
      await fs.writeText(path, markdown);
    }
    return { ok: true, key: month.key };
  } catch {
    return { ok: false, error: MONTHLY_REPORT_WRITE_ERROR };
  }
}

/**
 * 自动归档判定与写入：开关关 / 无 inputs / 文件已存在 → 不写；否则写一次。
 * `now` 显式传入，便于测试固定自然月边界。
 *
 * 「无 inputs」指本次扫描一条会话都没有；有会话但上月无记录时照常写一份
 * 如实说明空月的 Markdown（文件已存在则跳过，不覆盖用户已有的报告）。
 */
export async function ensureMonthlyReportAuto(
  fs: Pick<FsBridge, "appDataDir" | "stat" | "writeText" | "writeTextAtomic">,
  inputs: readonly UsageSessionInput[],
  now: number = Date.now()
): Promise<MonthlyReportAutoOutcome> {
  if (!readMonthlyReportAuto()) return "disabled";
  if (inputs.length === 0) return "empty";

  const month = previousMonthOf(now);
  const status = await readMonthlyReportStatus(fs, month);
  if (status.exists) return "exists";

  const result = await writeMonthlyReport(fs, inputs, month);
  return result.ok ? "written" : "failed";
}
