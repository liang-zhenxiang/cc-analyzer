import { safeStringify } from "../../lib/json";

/**
 * 请求形状（`api-request-shape`）的**测量层**。
 *
 * 这里只把一份 `shape` 量成计数：system 块的字符数 / token 估算区间 / 保守
 * 分类，以及每个工具定义（name + description + input_schema）的体量。
 *
 * **原文在此丢弃**：`system[].text`、`tools[].description` 与 `input_schema`
 * 可能含用户的 CLAUDE.md、项目路径与客户信息。本模块的返回值里没有任何
 * 原始字符串（工具名除外——它是调用统计的 join key，不是内容），下游模型、
 * DOM、导出物都不需要也不允许持有原文。
 */

/** 按码位计的字符量：ASCII（U+0000–U+007F）与非 ASCII 分开。 */
export type CharCount = { ascii: number; nonAscii: number };

/** token 估算区间；`mid` 只用于条形归一与跨度，UI 不打印。 */
export type TokenRange = { low: number; mid: number; high: number };

/**
 * system 块的保守分类。日志里所有块的 `type` 都是 `text`，块内没有作者
 * 边界，所以混合内容**不硬拆**——把 `mixed` 拆成「Claude Code 自带 /
 * 指令文件」是伪造来源。
 */
export type SystemBlockKind = "base" | "instructions" | "injected" | "mixed" | "unknown";

export type SystemBlockMeasure = {
  /** 1 起，文件顺序。 */
  index: number;
  kind: SystemBlockKind;
  chars: CharCount;
  tokens: TokenRange;
};

export type ToolMeasure = {
  /** 原始工具名；MCP 的 `mcp__server__tool` 原样保留。 */
  name: string;
  chars: CharCount;
  tokens: TokenRange;
};

export type ShapeMeasure = {
  /** 仅内存 join key；不进 DOM、不进导出。 */
  hash: string;
  system: SystemBlockMeasure[];
  tools: ToolMeasure[];
  /** 该形状记录出现的时间；不参与窗口，仅用于诊断/测试。 */
  timestamp: number | null;
  /**
   * 同一形状里重名工具被去重的次数（取第一条，其余丢弃）。诊断用，
   * 不渲染、不进 DOM。
   */
  conflicts: number;
};

/**
 * 字符 → token 的经验比例。**刻意宽**：CJK 与代码混排时，任何「精确」
 * 比例都会说谎。这些不是 tokenizer 测量结果。
 */
export const CHARS_ASCII_LOW = 4.5;
export const CHARS_ASCII_HIGH = 3.5;
export const CHARS_NON_ASCII_LOW = 2;
export const CHARS_NON_ASCII_HIGH = 1;

/** 短块的字符上限：不超过它且无标题、无注入标记的块按 `base` 认。 */
const BASE_BLOCK_MAX_CHARS = 200;
/** 指令特征词只在前 2000 字符里找（CLAUDE.md 通常出现在块首）。 */
const INSTRUCTION_HEAD_CHARS = 2000;

const HEADING_LINE = /^#{1,6}\s/;
const INSTRUCTION_HINTS = /CLAUDE\.md|instructions|guidelines/i;
const SYSTEM_REMINDER = "<system-reminder>";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 按**码位**计数，而不是 UTF-16 code unit：emoji（代理对）算一个非 ASCII
 * 字符，组合字符按各自的码位计。任何形态都不 throw。
 */
export function countCodePoints(text: string): CharCount {
  let ascii = 0;
  let nonAscii = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return { ascii, nonAscii };
}

/**
 * 字符量 → token 估算区间。取整后仍满足 `low <= mid <= high`（Math.round
 * 单调，区间的端点顺序不会被取整破坏）。
 */
export function estimateTokens(chars: CharCount): TokenRange {
  const low = chars.ascii / CHARS_ASCII_LOW + chars.nonAscii / CHARS_NON_ASCII_LOW;
  const high = chars.ascii / CHARS_ASCII_HIGH + chars.nonAscii / CHARS_NON_ASCII_HIGH;
  const mid = (low + high) / 2;
  return { low: Math.round(low), mid: Math.round(mid), high: Math.round(high) };
}

export function addCharCount(a: CharCount, b: CharCount): CharCount {
  return { ascii: a.ascii + b.ascii, nonAscii: a.nonAscii + b.nonAscii };
}

export function addTokenRange(a: TokenRange, b: TokenRange): TokenRange {
  return { low: a.low + b.low, mid: a.mid + b.mid, high: a.high + b.high };
}

export const ZERO_CHARS: CharCount = { ascii: 0, nonAscii: 0 };
export const ZERO_TOKENS: TokenRange = { low: 0, mid: 0, high: 0 };

function countText(text: string): { chars: CharCount; tokens: TokenRange } {
  const chars = countCodePoints(text);
  return { chars, tokens: estimateTokens(chars) };
}

/**
 * 保守分类，只到块级：
 * - 同时含 `<system-reminder>` 与 Markdown 标题 → `mixed`（不硬拆）；
 * - 只含注入标记 → `injected`；
 * - 有标题且前 2000 字符出现指令特征词 → `instructions`（推断）；
 * - 短且两者皆无 → `base`；
 * - 其余 → `unknown`。
 */
export function classifySystemBlock(text: string): SystemBlockKind {
  const hasReminder = text.includes(SYSTEM_REMINDER);
  let headingLines = 0;
  for (const line of text.split("\n")) {
    if (HEADING_LINE.test(line)) headingLines += 1;
  }
  if (hasReminder && headingLines > 0) return "mixed";
  if (hasReminder) return "injected";
  if (headingLines >= 1 && INSTRUCTION_HINTS.test(text.slice(0, INSTRUCTION_HEAD_CHARS))) {
    return "instructions";
  }
  if (text.length <= BASE_BLOCK_MAX_CHARS) return "base";
  return "unknown";
}

function measureSystemBlock(value: unknown, index: number): SystemBlockMeasure {
  const text = isRecord(value) && typeof value.text === "string" ? value.text : null;
  if (text === null) {
    // 非 text 块或 text 缺失：按空文本计，分类 unknown，绝不 throw。
    return { index, kind: "unknown", chars: { ...ZERO_CHARS }, tokens: { ...ZERO_TOKENS } };
  }
  const { chars, tokens } = countText(text);
  return { index, kind: classifySystemBlock(text), chars, tokens };
}

function measureTool(value: unknown): ToolMeasure | null {
  if (!isRecord(value)) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  const description = typeof value.description === "string" ? value.description : "";
  const schema = value.input_schema === undefined ? "" : safeStringify(value.input_schema);
  return { name: value.name, ...countText(`${value.name}\n${description}\n${schema}`) };
}

/**
 * 量一份 `api-request-shape` 记录。返回 null 表示记录不可读（不是对象、
 * 缺 `shapeHash`、缺 `shape`），调用方计入 `unreadableShapes`。
 *
 * `system` / `tools` 不是数组时按空数组处理（旧日志/畸形记录不让整张卡
 * 消失）；单个工具项不是对象或缺 `name` 时跳过。
 */
export function measureRequestShape(
  record: unknown,
  timestamp: number | null = null
): ShapeMeasure | null {
  if (!isRecord(record)) return null;
  const hash = typeof record.shapeHash === "string" && record.shapeHash.length > 0
    ? record.shapeHash
    : null;
  if (hash === null) return null;
  if (!isRecord(record.shape)) return null;

  const rawSystem = Array.isArray(record.shape.system) ? record.shape.system : [];
  const rawTools = Array.isArray(record.shape.tools) ? record.shape.tools : [];

  const system = rawSystem.map((block, index) => measureSystemBlock(block, index + 1));

  const tools: ToolMeasure[] = [];
  const seen = new Set<string>();
  let conflicts = 0;
  for (const raw of rawTools) {
    const tool = measureTool(raw);
    if (!tool) continue;
    if (seen.has(tool.name)) {
      conflicts += 1;
      continue;
    }
    seen.add(tool.name);
    tools.push(tool);
  }

  return { hash, system, tools, timestamp, conflicts };
}

/** 一条 `api-request` 的关联事实：只有时间与 hash，`params` 原文不保留。 */
export type RequestFact = {
  timestamp: number;
  /** 缺失就是缺失，不按相邻请求补。 */
  shapeHash: string | null;
};

/**
 * 一个会话文件里与固定开销有关的全部事实。
 *
 * `shapes` 是**按内容去重的快照**（同一形状被多条请求复用），不是采样率；
 * 聚合层拿 `requests` 的 `shapeHash` 做全量关联，报 `matched / total`。
 */
export type SetupTaxSessionFacts = {
  shapes: ShapeMeasure[];
  requests: RequestFact[];
  /**
   * 主链第一条带 usage 的 assistant 响应；输入侧 = input + cacheCreation +
   * cacheRead（缺省按 0）。subagent 会话为 null。
   */
  firstResponse: { timestamp: number; inputTokens: number } | null;
  isSubagent: boolean;
  /** 解析时跳过的畸形 shape / request 数（不带原文）。 */
  unreadableShapes: number;
  unusableRequests: number;
  /** 同一形状里重名工具 / 同 hash 不同测量结果的次数（测试用，不渲染）。 */
  shapeConflicts: number;
};

/** 只用于去重比较：同 hash 的两条记录在测量结果上是否一致（诊断口径）。 */
export function shapeMeasureSignature(measure: ShapeMeasure): string {
  return JSON.stringify({
    system: measure.system.map((block) => [block.kind, block.chars, block.tokens]),
    tools: measure.tools.map((tool) => [tool.name, tool.chars, tool.tokens])
  });
}
