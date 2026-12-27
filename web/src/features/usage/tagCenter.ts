import { formatProjectPath } from "../../lib/format";
import { sessionTitle } from "../sessions/metadataCache";
import type { SessionNote, SessionNotesState } from "../sessions/sessionNotes";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import {
  UNKNOWN_MODEL_LABEL,
  totalsSum,
  type UsageSessionInput,
  type UsageSource,
  type UsageTotals
} from "./usageAggregations";
import { countsAsMessage } from "./usageCalendar";
import { estimateCost } from "./pricingSnapshot";

/**
 * 标签中心（Issue #551）的纯聚合层：把本机备注标签（Claude + Codex 共用
 * `cca-session-notes-v1`）与用量扫描输入按**会话文件路径**关联起来。
 *
 * 口径与边界：
 * - 不读时钟、不碰存储、不联网；所有 `now` / 备注状态由调用方传入；
 * - token 与成本只来自能匹配到扫描输入的会话，且与用量页同一口径：
 *   只数 `countsAsMessage` 的记录（user / assistant，非 compact summary），
 *   按 `model` 分桶后逐模型 `estimateCost`（自定义价优先）；
 * - 未定价模型不按 0 计：已定价部分照常相加，未定价 token 单独记入
 *   `hasUnknownCost` / `unknownTokens`；
 * - `sessionCount` 始终按备注里带该标签的会话条目数（不因扫描没匹配到而变少）；
 *   匹配不到输入时 token / 成本为 0，`lastActiveAt` 回退到备注的 `updatedAt`；
 * - 行数据里的 `path` 只用于本机打开会话的回调，绝不渲染进 DOM。
 */

export type TagSummary = {
  tag: string;
  /** 备注里带该标签的会话条目数（含未匹配到扫描输入的条目）。 */
  sessionCount: number;
  /** 匹配到的扫描输入的 token 合计（四类计数器之和）。 */
  tokens: number;
  /** 已定价部分的估算成本（USD）；全部未定价时为 0，由 `hasUnknownCost` 标明。 */
  costUsd: number;
  hasUnknownCost: boolean;
  /** 未定价模型的 token 数（不计入 `costUsd`）。 */
  unknownTokens: number;
  /** 匹配输入 records 的最大 timestamp；无匹配时回退备注的 updatedAt；都没有为 null。 */
  lastActiveAt: number | null;
};

export type TagSortMode = "sessions" | "cost";

export type TagSessionSource = UsageSource | "unknown";

export type TagSessionRow = {
  /** 本机会话文件路径：只作打开会话的回调参数，不渲染。 */
  path: string;
  source: TagSessionSource;
  /** 可读标题（Claude 会话标题 / 回退短标识 / 「Codex 会话」）；未匹配输入时缺省。 */
  title?: string;
  /** 项目显示名（目录 basename / 归一化标签），不是编码目录名或绝对路径。 */
  projectLabel: string;
  tokens: number;
  costUsd: number;
  hasUnknownCost: boolean;
  lastActiveAt: number | null;
};

/** 备注状态或裸映射都接受（与 `allSessionTags` 同款宽容度）。 */
export type TagCenterNotes =
  | SessionNotesState
  | Readonly<Record<string, SessionNote>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function notesMapOf(notes: TagCenterNotes): Readonly<Record<string, SessionNote>> {
  if (!isRecord(notes)) return {};
  if (Object.prototype.hasOwnProperty.call(notes, "notes")) {
    const inner = (notes as SessionNotesState).notes;
    return isRecord(inner) ? (inner as Readonly<Record<string, SessionNote>>) : {};
  }
  return notes as Readonly<Record<string, SessionNote>>;
}

/** 一条备注条目的合法标签（去空、去重；坏条目一律忽略）。 */
function tagsOfEntry(entry: unknown): string[] {
  if (!isRecord(entry) || !Array.isArray(entry.tags)) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of entry.tags) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim();
    if (tag === "" || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

function updatedAtOfEntry(entry: unknown): number | null {
  if (!isRecord(entry)) return null;
  const value = entry.updatedAt;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 会话在备注存储里的键（Issue #551）：Claude 输入带 `session.path`，
 * Codex 输入由扫描器写入 `sessionPath`。两者统一从这里取。
 */
export function sessionPathOf(input: UsageSessionInput): string | undefined {
  const path = input.session?.path ?? input.sessionPath;
  return typeof path === "string" && path.trim() !== "" ? path : undefined;
}

function inputsByPathOf(
  inputs: readonly UsageSessionInput[]
): Map<string, UsageSessionInput> {
  const map = new Map<string, UsageSessionInput>();
  for (const input of inputs) {
    const path = sessionPathOf(input);
    if (!path || map.has(path)) continue;
    map.set(path, input);
  }
  return map;
}

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function addUsage(target: UsageTotals, usage: SessionUsage): void {
  target.input += usage.inputTokens ?? 0;
  target.output += usage.outputTokens ?? 0;
  target.cacheCreation += usage.cacheCreationTokens ?? 0;
  target.cacheRead += usage.cacheReadTokens ?? 0;
}

function addRecordToModels(
  models: Map<string, UsageTotals>,
  record: SessionRecord
): void {
  if (!countsAsMessage(record)) return;
  const usage = record.usage;
  if (!usage) return;
  const model = record.model ?? UNKNOWN_MODEL_LABEL;
  let totals = models.get(model);
  if (!totals) {
    totals = emptyTotals();
    models.set(model, totals);
  }
  addUsage(totals, usage);
}

function maxTimestampOf(records: readonly SessionRecord[]): number | null {
  let latest: number | null = null;
  for (const record of records) {
    if (typeof record.timestamp !== "number" || !Number.isFinite(record.timestamp)) continue;
    latest = latest === null ? record.timestamp : Math.max(latest, record.timestamp);
  }
  return latest;
}

/** 逐模型 `estimateCost` 求和；未定价模型单列，绝不按 0 计入 `costUsd`。 */
function summarizeModels(models: ReadonlyMap<string, UsageTotals>): {
  tokens: number;
  costUsd: number;
  hasUnknownCost: boolean;
  unknownTokens: number;
} {
  let tokens = 0;
  let costUsd = 0;
  let hasUnknownCost = false;
  let unknownTokens = 0;
  for (const [model, totals] of models) {
    const modelTokens = totalsSum(totals);
    tokens += modelTokens;
    const estimate = estimateCost(totals, model);
    if ("unknownModel" in estimate) {
      hasUnknownCost = true;
      unknownTokens += modelTokens;
    } else {
      costUsd += estimate.usd;
    }
  }
  return { tokens, costUsd, hasUnknownCost, unknownTokens };
}

function summarizeRecords(records: readonly SessionRecord[]): {
  tokens: number;
  costUsd: number;
  hasUnknownCost: boolean;
  lastActiveAt: number | null;
} {
  const models = new Map<string, UsageTotals>();
  for (const record of records) addRecordToModels(models, record);
  const { tokens, costUsd, hasUnknownCost } = summarizeModels(models);
  return { tokens, costUsd, hasUnknownCost, lastActiveAt: maxTimestampOf(records) };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTagSummaries(a: TagSummary, b: TagSummary, sortBy: TagSortMode): number {
  if (sortBy === "cost") {
    // 成本排序：有已定价金额的在前（按金额降序）；全部未定价的次之；没有
    // 任何用量读数（无匹配输入 / 未定价且无 token）的排最后。同档按会话数
    // 降序、标签代码单元序，跨机器稳定。
    const groupOf = (summary: TagSummary): number => {
      if (summary.costUsd > 0) return 0;
      if (summary.hasUnknownCost) return 1;
      return 2;
    };
    const groupDiff = groupOf(a) - groupOf(b);
    if (groupDiff !== 0) return groupDiff;
    if (a.costUsd !== b.costUsd) return b.costUsd - a.costUsd;
    if (a.sessionCount !== b.sessionCount) return b.sessionCount - a.sessionCount;
    return compareText(a.tag, b.tag);
  }
  // 默认：会话数降序，同值按标签代码单元序（稳定、可复现）。
  if (a.sessionCount !== b.sessionCount) return b.sessionCount - a.sessionCount;
  return compareText(a.tag, b.tag);
}

/**
 * 汇总所有标签的会话数、token、成本与最近活跃（Issue #551）。
 *
 * 返回按「会话数降序、同值标签字典序」排好序的数组；UI 可用
 * `sortTagSummaries` 在「按成本」与「按会话数」之间切换。
 */
export function buildTagSummaries(
  inputs: readonly UsageSessionInput[],
  notes: TagCenterNotes
): TagSummary[] {
  const byPath = inputsByPathOf(inputs);
  type Tally = {
    tag: string;
    sessionCount: number;
    models: Map<string, UsageTotals>;
    lastRecordAt: number | null;
    lastNoteAt: number | null;
  };
  const tallies = new Map<string, Tally>();

  for (const [path, entry] of Object.entries(notesMapOf(notes))) {
    const tags = tagsOfEntry(entry);
    if (tags.length === 0) continue;
    const noteUpdatedAt = updatedAtOfEntry(entry);
    const input = byPath.get(path);
    for (const tag of tags) {
      let tally = tallies.get(tag);
      if (!tally) {
        tally = {
          tag,
          sessionCount: 0,
          models: new Map(),
          lastRecordAt: null,
          lastNoteAt: null
        };
        tallies.set(tag, tally);
      }
      tally.sessionCount += 1;
      if (noteUpdatedAt !== null) {
        tally.lastNoteAt =
          tally.lastNoteAt === null ? noteUpdatedAt : Math.max(tally.lastNoteAt, noteUpdatedAt);
      }
      if (!input) continue;
      const recordAt = maxTimestampOf(input.records);
      if (recordAt !== null) {
        tally.lastRecordAt =
          tally.lastRecordAt === null ? recordAt : Math.max(tally.lastRecordAt, recordAt);
      }
      for (const record of input.records) addRecordToModels(tally.models, record);
    }
  }

  const summaries: TagSummary[] = [];
  for (const tally of tallies.values()) {
    const { tokens, costUsd, hasUnknownCost, unknownTokens } = summarizeModels(tally.models);
    summaries.push({
      tag: tally.tag,
      sessionCount: tally.sessionCount,
      tokens,
      costUsd,
      hasUnknownCost,
      unknownTokens,
      lastActiveAt: tally.lastRecordAt ?? tally.lastNoteAt
    });
  }
  return sortTagSummaries(summaries, "sessions");
}

/** 按指定口径排序（返回新数组，不修改入参）。 */
export function sortTagSummaries(
  summaries: readonly TagSummary[],
  sortBy: TagSortMode = "sessions"
): TagSummary[] {
  return [...summaries].sort((a, b) => compareTagSummaries(a, b, sortBy));
}

function projectDisplayNameOf(input: UsageSessionInput): string {
  const label = formatProjectPath(
    input.projectLabel,
    input.projectPath ?? input.session?.cwd
  ).trim();
  return label || "未知项目";
}

function titleOfRow(
  input: UsageSessionInput | undefined,
  source: TagSessionSource,
  projectLabel: string
): string | undefined {
  if (!input) return undefined;
  if (source === "codex") return "Codex 会话";
  if (source === "claude") {
    const meta = input.session;
    if (meta) {
      const title = sessionTitle(meta).trim();
      if (title !== "" && title !== meta.projectLabel && title !== projectLabel) {
        return title;
      }
      const sessionId = typeof meta.sessionId === "string" ? meta.sessionId.trim() : "";
      const shortId = sessionId.slice(0, 8);
      return shortId ? `Claude 会话 ${shortId}` : "Claude 会话";
    }
    return "Claude 会话";
  }
  return undefined;
}

/**
 * 某个标签下的会话行（Issue #551）。
 *
 * 每行含来源、显示名、token、成本与最近活跃；`path` 只给打开会话的回调，
 * 行里的 `title` / `projectLabel` 绝不包含绝对路径或编码目录名。
 * 排序：最近活跃倒序（无时间在最后），再按项目显示名、标题、路径的代码单元序。
 */
export function buildTagSessions(
  inputs: readonly UsageSessionInput[],
  notes: TagCenterNotes,
  tag: string
): TagSessionRow[] {
  const target = typeof tag === "string" ? tag.trim() : "";
  if (target === "") return [];
  const byPath = inputsByPathOf(inputs);
  const rows: TagSessionRow[] = [];

  for (const [path, entry] of Object.entries(notesMapOf(notes))) {
    if (!tagsOfEntry(entry).includes(target)) continue;
    const input = byPath.get(path);
    const source: TagSessionSource = input ? input.source ?? "claude" : "unknown";
    const projectLabel = input ? projectDisplayNameOf(input) : "未扫描到的会话";
    const title = titleOfRow(input, source, projectLabel);
    const summary = summarizeRecords(input?.records ?? []);
    const noteUpdatedAt = updatedAtOfEntry(entry);
    rows.push({
      path,
      source,
      ...(title !== undefined ? { title } : {}),
      projectLabel,
      tokens: summary.tokens,
      costUsd: summary.costUsd,
      hasUnknownCost: summary.hasUnknownCost,
      lastActiveAt: summary.lastActiveAt ?? noteUpdatedAt
    });
  }

  rows.sort((a, b) => {
    const aTime = a.lastActiveAt ?? Number.NEGATIVE_INFINITY;
    const bTime = b.lastActiveAt ?? Number.NEGATIVE_INFINITY;
    if (aTime !== bTime) return bTime - aTime;
    return (
      compareText(a.projectLabel, b.projectLabel) ||
      compareText(a.title ?? "", b.title ?? "") ||
      compareText(a.path, b.path)
    );
  });
  return rows;
}

/** 带某标签的会话条目数（合并 / 删除确认里的影响数）。 */
export function countSessionsWithTag(notes: TagCenterNotes, tag: string): number {
  const target = typeof tag === "string" ? tag.trim() : "";
  if (target === "") return 0;
  let count = 0;
  for (const entry of Object.values(notesMapOf(notes))) {
    if (tagsOfEntry(entry).includes(target)) count += 1;
  }
  return count;
}
