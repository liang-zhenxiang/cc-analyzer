import { formatProjectPath } from "../../lib/format";
import { tokenTotalsOf } from "../sessions/tokenTotals";
import type { SessionRecord } from "../sessions/types";
import type { SessionNote, SessionNotesState } from "../sessions/sessionNotes";
import {
  UNKNOWN_MODEL_LABEL,
  addLocalDays,
  dayStartOf,
  type UsageSessionInput,
  type UsageSource
} from "./usageAggregations";
import { PRICING_AS_OF, estimateCost } from "./pricingSnapshot";
import { isCustomPriced } from "./customPricing";
import { CSV_BOM, toCsv } from "./csvExport";

/**
 * 会话级 JSON / NDJSON / CSV 导出（Issue #425、#451）——给脚本的**稳定契约**。
 *
 * 与另外三种出口的分工：
 *   - 会话报告（HTML）给人看，排版会变；
 *   - 记录 CSV 是记录级明细，字段随记录类型变化；
 *   - 区间快照（JSON）是六个总量，粒度太粗。
 * 这里导出的是「区间内每个会话一行」：字段固定、有 `schema` + `version`、
 * 有兼容承诺（见 `docs/SESSION_EXPORT.md`）。
 *
 * ## 隐私红线
 *
 * 导出物只含白名单里的聚合字段：**没有**消息原文、工具输入输出、日志路径、
 * 文件绝对路径。项目只写目录名（`formatProjectPath` 的 basename）。Issue #514
 * 起，会话对象末尾追加本机备注与标签文本（`note` / `tags`）——只导出用户写下的
 * 文本，同样不导出会话正文；备注状态由调用方作为参数传入，本模块依然不读存储、
 * 不读文件、不读时钟（`now` 由调用方传入），所以同一个输入必然产出逐字节相同
 * 的结构——测试才能把它当契约钉住。
 *
 * ## 兼容承诺
 *
 * - `version` 只增不减；**新增字段不升版本**（读方应忽略未知字段），
 *   删除字段或改变字段语义才升版本。
 * - 已发布的字段名不再改。
 * - `costUsd: null`（无法定价）与 `costUsd: 0`（真的零成本）是两件事，
 *   永远不把前者写成 0。
 *
 * `SESSION_EXPORT_FIELDS_V1` 是会话对象的字段顺序白名单：写入按它插入，
 * 测试按它逐键比对。加字段必须显式改这张表，`sessionExport.test.ts` 与文档
 * 守卫会一起变红，改动不可能「悄悄」混过去。
 */

export const SESSION_EXPORT_SCHEMA = "cc-analyzer.sessions";
export const SESSION_EXPORT_VERSION = 1;

/** v1 会话对象的字段顺序（= 实际写入顺序）。发布后只允许在尾部追加。 */
export const SESSION_EXPORT_FIELDS_V1 = [
  "sessionId",
  "project",
  "startedAt",
  "endedAt",
  "durationMs",
  "models",
  "tokens",
  "costUsd",
  "pricingAsOf",
  "messages",
  "toolCalls",
  "source",
  "note",
  "tags"
] as const;

export type SessionExportField = (typeof SESSION_EXPORT_FIELDS_V1)[number];

/**
 * CSV 的扁平列（Issue #451、#514）。与 `SESSION_EXPORT_FIELDS_V1` 一一对应，只把两个
 * 嵌套字段拆开：`tokens` 拆成四列，`models` 用 `;` 连接成一行，`tags` 同样用
 * `;` 连接。`note` / `tags` 是末尾两列（Issue #514 追加）；`source` 的位置不挪动。
 *
 * 列序就是文件里的列序：脚本按下标取列，因此它和 JSON 字段表一样是契约，
 * 发布后只允许在尾部追加。`sessionExport.test.ts` 与 `docs/SESSION_EXPORT.md`
 * 一起守住它。
 */
export const SESSION_EXPORT_CSV_COLUMNS = [
  "sessionId",
  "project",
  "startedAt",
  "endedAt",
  "durationMs",
  "models",
  "tokens.input",
  "tokens.output",
  "tokens.cacheCreation",
  "tokens.cacheRead",
  "costUsd",
  "pricingAsOf",
  "messages",
  "toolCalls",
  "source",
  "note",
  "tags"
] as const;

/** 四类 token 计数，与 `UsageTotals` 同口径，但只出这四个字段。 */
export type SessionExportTokens = {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
};

export type SessionExportSession = {
  sessionId: string;
  /** 项目目录名（basename），**不是**绝对路径。 */
  project: string;
  /** 窗口内首条记录的 ISO 时刻。 */
  startedAt: string;
  /** 窗口内末条记录的 ISO 时刻。 */
  endedAt: string;
  /** 首末间隔；单记录会话（量不出跨度）为 `null`。 */
  durationMs: number | null;
  /** 窗口内出现过的模型（去重、按首次出现顺序）。 */
  models: string[];
  tokens: SessionExportTokens;
  /** 定价快照估算；`null` = 有模型无法定价，**不是** 0。 */
  costUsd: number | null;
  /** 估算所用的定价快照日期。 */
  pricingAsOf: string;
  /** 用户 + 助手消息数（不含 compact summary）。 */
  messages: number;
  /** 工具调用总数（含内联 sidechain；没有事实时退回主链记录计数）。 */
  toolCalls: number;
  /**
   * 数据来源（Issue #447）。缺省按 `"claude"` 写出——旧输入与手造夹具
   * 不需要改，读方永远能拿到一个明确值。
   */
  source: UsageSource;
  /**
   * 本机会话备注文本（Issue #514）；没有备注时是空字符串。只含用户写的文本，
   * 不含会话正文。
   */
  note: string;
  /** 本机会话标签（Issue #514）；没有标签时是空数组。 */
  tags: string[];
};

/**
 * 备注来源：`SessionNotesState`（`{ notes }`）、裸的 `Record<path, SessionNote>`
 * 或 `Map` 都接受。导出只按 `input.session.path` 查文本，绝不会把路径写出去。
 */
export type SessionExportNotes =
  | SessionNotesState
  | Readonly<Record<string, SessionNote>>
  | ReadonlyMap<string, SessionNote>;

export type SessionExportRange = {
  /** 窗口长度（自然日）。 */
  days: number;
  /** 窗口首日（本地日历日，`YYYY-MM-DD`，含）。 */
  start: string;
  /** 窗口末日（本地日历日，`YYYY-MM-DD`，含）。 */
  end: string;
};

export type SessionExport = {
  schema: string;
  version: number;
  /** 导出时刻（ISO）。 */
  generatedAt: string;
  range: SessionExportRange;
  /**
   * 本次导出里**实际出现**、且命中本机自定义价的模型 id（去重、排序稳定）。
   * Issue #487：自定义价只存本机，导出只带模型 id，不带任何单价。
   */
  customPricingModels: string[];
  sessions: SessionExportSession[];
};

/** 导出格式：一次性 JSON 文档、一行一个会话的 NDJSON，或扁平表 CSV。 */
export type SessionExportFormat = "json" | "ndjson" | "csv";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 本地日历日 `YYYY-MM-DD`（与页面时间窗的本地日口径一致）。 */
function localDayString(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function emptyTokens(): SessionExportTokens {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

/**
 * 会话 id：优先用扫描元数据里的 `sessionId`；缺省时退回日志文件名
 * （去掉 `.jsonl`，仍只是 basename，不是路径）。
 */
function sessionIdOf(input: UsageSessionInput): string {
  const fromMeta = input.session?.sessionId;
  if (typeof fromMeta === "string" && fromMeta.length > 0) return fromMeta;
  const path = input.session?.path;
  if (typeof path !== "string" || path.length === 0) return "";
  const base = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  return base.replace(/\.jsonl$/iu, "");
}

/**
 * 窗口内的成本：逐模型按自己的族价折算。
 *
 * 任一模型不在定价表里 → 整会话 `null`。部分定价的会话如果只加已知部分，
 * 读方会把「少算了一截」当成「这个会话很便宜」——这正是 Issue #425 要
 * 避免的。没有任何 usage 记录时返回 0：那是真的没花钱，不是不知道。
 */
function costOf(records: readonly SessionRecord[]): number | null {
  const byModel = new Map<string, SessionExportTokens>();
  let sawUsage = false;

  for (const record of records) {
    const usage = record.usage;
    if (!usage) continue;
    sawUsage = true;
    const model =
      typeof record.model === "string" && record.model.length > 0
        ? record.model
        : UNKNOWN_MODEL_LABEL;
    let totals = byModel.get(model);
    if (!totals) {
      totals = emptyTokens();
      byModel.set(model, totals);
    }
    totals.input += usage.inputTokens ?? 0;
    totals.output += usage.outputTokens ?? 0;
    totals.cacheCreation += usage.cacheCreationTokens ?? 0;
    totals.cacheRead += usage.cacheReadTokens ?? 0;
  }

  if (!sawUsage) return 0;

  let usd = 0;
  for (const [model, totals] of byModel) {
    const estimate = estimateCost(totals, model);
    // 未知价的模型不按 0 计入：整会话成本「无法定价」。
    if ("unknownModel" in estimate) return null;
    usd += estimate.usd;
  }
  return usd;
}

/** 出现过的模型去重（保持首次出现顺序）。 */
function modelsOf(records: readonly SessionRecord[]): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const record of records) {
    const model = record.model;
    if (typeof model !== "string" || model.length === 0) continue;
    if (seen.has(model)) continue;
    seen.add(model);
    models.push(model);
  }
  return models;
}

function messagesOf(records: readonly SessionRecord[]): number {
  let messages = 0;
  for (const record of records) {
    if (record.kind !== "user" && record.kind !== "assistant") continue;
    // compact summary 是续写产物，不是用户发言；与用量页 KPI 同口径。
    if (record.compactSummary === true) continue;
    messages += 1;
  }
  return messages;
}

/**
 * 工具调用总数。扫描输入带了 `toolCalls` 事实时用事实（含内联 sidechain，
 * 与工具普查同口径）；手造输入没有事实时退回主链 `kind === "tool"` 计数。
 */
function toolCallsOf(
  input: UsageSessionInput,
  records: readonly SessionRecord[],
  startTs: number
): number {
  if (input.toolCalls !== undefined) {
    return input.toolCalls.filter((fact) => fact.timestamp >= startTs).length;
  }
  let tools = 0;
  for (const record of records) {
    if (record.kind === "tool") tools += 1;
  }
  return tools;
}

/**
 * 按会话路径取本机备注与标签。输入可能是 `{ notes }` 状态、裸映射或 `Map`；
 * 缺省一律返回空值。返回的 `tags` 是新数组，调用方不会共享存储里的引用。
 */
function exportNoteOf(
  notes: SessionExportNotes | null | undefined,
  path: string | undefined
): { note: string; tags: string[] } {
  if (!notes || typeof path !== "string" || path === "") return { note: "", tags: [] };
  let entry: SessionNote | undefined;
  if (notes instanceof Map) {
    entry = (notes as ReadonlyMap<string, SessionNote>).get(path);
  } else if (
    typeof notes === "object" &&
    Object.prototype.hasOwnProperty.call(notes, "notes")
  ) {
    const map = (notes as SessionNotesState).notes;
    if (map && typeof map === "object" && Object.prototype.hasOwnProperty.call(map, path)) {
      entry = map[path];
    }
  } else if (Object.prototype.hasOwnProperty.call(notes, path)) {
    entry = (notes as Readonly<Record<string, SessionNote>>)[path];
  }
  if (!entry) return { note: "", tags: [] };
  return {
    note: typeof entry.note === "string" ? entry.note : "",
    tags: Array.isArray(entry.tags)
      ? entry.tags.filter((tag): tag is string => typeof tag === "string")
      : []
  };
}

function sessionOf(
  input: UsageSessionInput,
  records: readonly SessionRecord[],
  startTs: number,
  notes: SessionExportNotes | null | undefined
): SessionExportSession {
  let startedAt = Number.POSITIVE_INFINITY;
  let endedAt = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    if (record.timestamp < startedAt) startedAt = record.timestamp;
    if (record.timestamp > endedAt) endedAt = record.timestamp;
  }

  const totals = tokenTotalsOf(records);
  const noteInfo = exportNoteOf(notes, input.session?.path);

  return {
    sessionId: sessionIdOf(input),
    // 只出目录名：cwd 的 basename；没有 cwd 时退回归一后的 projectLabel。
    project: formatProjectPath(input.projectLabel, input.projectPath ?? input.session?.cwd),
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    // 单记录会话量不出跨度：null（不是 0）。与 `sessionDurations` 同一条判断。
    durationMs: records.length >= 2 ? endedAt - startedAt : null,
    models: modelsOf(records),
    tokens: {
      input: totals.input,
      output: totals.output,
      cacheCreation: totals.cacheCreation,
      cacheRead: totals.cacheRead
    },
    costUsd: costOf(records),
    pricingAsOf: PRICING_AS_OF,
    messages: messagesOf(records),
    toolCalls: toolCallsOf(input, records, startTs),
    source: input.source ?? "claude",
    note: noteInfo.note,
    tags: noteInfo.tags
  };
}

/**
 * 构建区间导出。窗口与页面「近 N 天」控件同口径：本地自然日，含今天；
 * 会话只有在窗口内至少有一条记录时才出现，其统计也只计窗口内的记录。
 */
export function buildSessionExport(
  inputs: readonly UsageSessionInput[],
  days: number,
  now: number,
  notes?: SessionExportNotes | null
): SessionExport {
  const windowDays = Math.max(1, Math.floor(days));
  const todayStart = dayStartOf(now);
  const startTs = addLocalDays(todayStart, -(windowDays - 1));

  const sessions: SessionExportSession[] = [];
  for (const input of inputs) {
    const records = input.records.filter((record) => record.timestamp >= startTs);
    if (records.length === 0) continue;
    sessions.push(sessionOf(input, records, startTs, notes));
  }

  // 只列本次导出里真的出现过的模型；模型 id 的排序用代码单元序，跨机器、
  // 跨平台都稳定（不依赖运行环境的区域设置）。
  const customPricingModels = new Set<string>();
  for (const session of sessions) {
    for (const model of session.models) {
      if (isCustomPriced(model)) customPricingModels.add(model);
    }
  }

  return {
    schema: SESSION_EXPORT_SCHEMA,
    version: SESSION_EXPORT_VERSION,
    generatedAt: new Date(now).toISOString(),
    range: {
      days: windowDays,
      start: localDayString(startTs),
      end: localDayString(now)
    },
    customPricingModels: [...customPricingModels].sort(),
    sessions
  };
}

/** 两空格缩进 + 末尾换行：与 `usageSnapshotJson.ts` 同一种文件形状。 */
export function sessionExportJsonText(data: SessionExport): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

/**
 * 一行一个会话。**不含**顶层 `schema` / `version` / `range` 元数据——行数
 * 必须等于会话数（Issue #425 的验收），元数据只出现在 JSON 形式里。
 * 空窗口返回空字符串（合法 NDJSON：零行）。
 */
export function toNdjson(data: SessionExport): string {
  if (data.sessions.length === 0) return "";
  return `${data.sessions.map((session) => JSON.stringify(session)).join("\n")}\n`;
}

/**
 * CSV 形状（Issue #451）：BOM + 一行表头 + 一行一个会话。
 *
 * 四条口径：
 * ① 与 NDJSON 一样**不含** `schema` / `version` / `range` 元数据行——脚本读了
 *    第一行就当数据会错位，元数据只属于 JSON 形式；
 * ② `durationMs` / `costUsd` 的 `null` 写成**空单元格**（不是 0，也不是字面量
 *    `"null"`）：CSV 没有 null 类型，空是唯一不撒谎的写法；
 * ③ `models` 用 `;` 连接——模型 id 不含分号，逗号留给字段分隔；`tags` 同样用
 *    `;` 连接（Issue #514），无标签时是空单元格；
 * ④ 所有字段都过 `toCsv` 的 RFC 4180 转义（含中文与换行的字段会被引号包住）。
 *    `note` / `tags` 也走同一条 `guardFormula` 公式注入防护。
 *
 * BOM 只在文件里，调用方若把内容放进剪贴板应自行去掉（与记录 CSV 同一约定）。
 */
export function sessionExportCsvText(data: SessionExport): string {
  const rows = data.sessions.map((session) => [
    session.sessionId,
    session.project,
    session.startedAt,
    session.endedAt,
    session.durationMs,
    session.models.join(";"),
    session.tokens.input,
    session.tokens.output,
    session.tokens.cacheCreation,
    session.tokens.cacheRead,
    session.costUsd,
    session.pricingAsOf,
    session.messages,
    session.toolCalls,
    session.source,
    session.note,
    session.tags.join(";")
  ]);
  return CSV_BOM + toCsv(SESSION_EXPORT_CSV_COLUMNS, rows);
}

/** 文件名：`cc-analyzer-sessions-YYYY-MM-DD.<json|ndjson|csv>`（本地日历日）。 */
export function sessionExportFileName(format: SessionExportFormat, now: number): string {
  return `cc-analyzer-sessions-${localDayString(now)}.${format}`;
}
