import type { Bridges } from "../../api/types";
import type { SessionMeta } from "../sessions/metadataCache";
import { archiveFootprint } from "./archiveIndex";
import { readArchiveIndex } from "./archiveStore";
import { getArchiveTask, runNow } from "./archiveTask";

/**
 * 「定时自动归档」的判定与启动时机（Issue #427）。
 *
 * 应用不是常驻进程，后台定时器既不可靠也耗电，所以这里**不装定时器**：
 * 只在应用启动后检查一次「距上次归档是否已经超过设定的间隔」，是就顺手跑一轮。
 * 判定本身是纯函数（`isArchiveDue`），启动时机由 `App.tsx` 的延迟触发负责。
 *
 * 间隔用毫秒差判定，不是本地日历日。用户选「每天」时想要的是「隔了 24 小时」，
 * 而不是「过了日历上的零点」——用 `dayStartOf` 会把早上 9 点归档、晚上 1 点
 * 启动也算成「新的一天」，既不直观也会让一天跑两轮。
 */

export type ArchiveInterval = "off" | "daily" | "weekly";

export const ARCHIVE_INTERVAL_STORAGE_KEY = "cca-archive-interval";

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;

export const ARCHIVE_INTERVALS: readonly ArchiveInterval[] = ["off", "daily", "weekly"];

export const ARCHIVE_INTERVAL_LABELS: Record<ArchiveInterval, string> = {
  off: "关闭",
  daily: "每天",
  weekly: "每周"
};

/**
 * 持久化值不可信：只认白名单，其余（含空串、大小写不符、被手改过的值）
 * 一律回落「关闭」。归档会写磁盘，默认必须是关闭。
 */
export function parseArchiveInterval(raw: unknown): ArchiveInterval {
  return raw === "daily" || raw === "weekly" ? raw : "off";
}

/** 间隔对应的毫秒数；「关闭」没有间隔（`null`），调用方据此短路。 */
export function intervalDurationMs(interval: ArchiveInterval): number | null {
  if (interval === "daily") return DAY_MS;
  if (interval === "weekly") return WEEK_MS;
  return null;
}

export function loadArchiveInterval(
  storage: Pick<Storage, "getItem"> = localStorage
): ArchiveInterval {
  try {
    return parseArchiveInterval(storage.getItem(ARCHIVE_INTERVAL_STORAGE_KEY));
  } catch {
    // 存储不可用（隐私模式 / 被禁用）时停在关闭档：与 loadArchiveEnabled 同一姿态。
    return "off";
  }
}

export function storeArchiveInterval(interval: ArchiveInterval): void {
  try {
    localStorage.setItem(ARCHIVE_INTERVAL_STORAGE_KEY, interval);
  } catch {
    // 持久化是可选的；本次会话里的选择仍然生效。
  }
}

/**
 * 距上次归档是否已经达到间隔。
 *
 * - 「关闭」永不自动跑。
 * - 从未归档（`lastArchivedAt === null`）且间隔非关闭 → 该跑。
 * - 恰好等于间隔 → 该跑（边界取 `>=`，与「到了就算」的直觉一致）。
 * - 时钟回拨导致 `now < lastArchivedAt` 时差值小于间隔 → 不跑，不会因为
 *   系统时间被改早而重复归档。
 *
 * 注意 `archivedAt` 允许是 0（纪元毫秒），所以判空必须用 `=== null` 而不是
 * 真假值——否则索引里一条 `archivedAt: 0` 的记录会被误当成「从未归档」。
 */
export function isArchiveDue(
  interval: ArchiveInterval,
  lastArchivedAt: number | null,
  now: number
): boolean {
  const span = intervalDurationMs(interval);
  if (span === null) return false;
  if (lastArchivedAt === null) return true;
  return now - lastArchivedAt >= span;
}

/**
 * 「本次启动已经检查过」标记。
 *
 * React StrictMode 会把 effect 执行两遍，而自动归档会写盘——重复执行不能真的
 * 复制两次。标记在第一次调用时同步置位，第二个调用直接返回，不依赖 effect 的
 * 挂载次数。
 */
let checkedThisLaunch = false;

/** 测试 / 热重载用的复位：只清启动检查的闩，不碰归档状态。 */
export function resetAutoArchiveCheckForTest(): void {
  checkedThisLaunch = false;
}

/**
 * 启动后检查一次，必要时自动跑一轮归档。
 *
 * 返回值表示「这次调用是否派发了一轮归档」，测试用来区分「没到期」与「跑过了」。
 * 任何一步失败都返回 `false`、不抛异常：调用方是 `void checkAutoArchive(...)`，
 * 后台维护的失败不该变成未处理的 Promise rejection。
 * 跑完的 `lastRun` / `footprint` 由 `runNow` 自己写进 archiveTask 的 store，
 * 设置面板打开时本来就会 `refreshStatus`，所以这里不需要额外的通知。
 *
 * `options.now` / `options.sessions` 只为测试而存在：生产路径不传，时间取
 * `Date.now()`，会话由 `runNow` 自己扫描。
 */
export async function checkAutoArchive(
  bridges: Bridges,
  options: { now?: number; sessions?: readonly SessionMeta[] } = {}
): Promise<boolean> {
  if (checkedThisLaunch) return false;
  checkedThisLaunch = true;

  try {
    // 总开关关闭时，间隔设置即使还停在「每天」也不该自动写盘。
    if (!getArchiveTask().enabled) return false;

    const interval = loadArchiveInterval();
    if (interval === "off") return false;

    // 只读索引拿「上次归档时间」：未到期时一次复制都不做，也不启动扫描。
    const { index } = await readArchiveIndex(bridges);
    const lastArchivedAt = archiveFootprint(index).lastArchivedAt;
    if (!isArchiveDue(interval, lastArchivedAt, options.now ?? Date.now())) return false;

    await runNow(bridges, options.sessions);
    return true;
  } catch {
    // 自动归档是后台维护：桥接失败（例如 appDataDir reject）不能变成未处理
    // 的 Promise rejection 扔进控制台。静默落空即可——设置面板下次打开时会
    // refreshStatus，把索引损坏 / 桥接失败如实报出来。
    return false;
  }
}
