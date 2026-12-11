import type {
  CompactEvent,
  ParsedSession,
  PrLink,
  SessionRecord,
  SessionUsage,
  ToolCategory
} from "./types";
import type { SetupTaxSessionFacts } from "./requestShape";
import type { CostStateRecord } from "./costState";
import { deriveToolFields } from "./toolClassification";
import { isWaitRejectionRecord } from "./toolRejection";

/**
 * Claude 会话的**纯数字投影**（Issue #455 第一段）。
 *
 * 为什么需要它：`ParsedSession` 含消息正文、工具输入输出与压缩摘要文本，
 * 整份落盘等于在应用数据目录里再复制一份对话内容。投影只保留数值与分类，
 * 让磁盘缓存能安全地回答「KPI / 趋势 / 项目分布 / 工具普查 / 错误计数 /
 * 压缩统计 / 日历」这些纯数字问题；正文仍只在内存里存在，第二段后台
 * 回填时再读原文。
 *
 * 隐私边界（**新增字段前先读这一段**）：
 * - 记录只保留 `id/fullId/kind/timestamp/durationMs/model/usage/isError/...`
 *   这类数值与分类字段，`text` 恒为空串，`raw` 恒为 `null`；
 * - `toolInput` / `toolResult` / `structuredResult` / `contentBlocks` /
 *   `childSessionPath` 一律不落盘；工具普查需要的分类折成 `skillName` /
 *   `subagentType` / `mcpServer` / `mcpTool` / `agentToolUseCount` 派生字段；
 * - 压缩事件只保留边界数字，`summaryText` 与 `raw` 丢弃；
 * - 归一化函数只从磁盘读取允许的字段，**从不把未知字段透传进返回值**——
 *   即使缓存文件被手工塞进正文，也不可能借投影回到界面。
 */

/** 一个会话在投影里保留的体检数字（H9 的六项分母）。 */
export type ProjectionHealth = {
  records: number;
  unmatchedToolUses: number;
  warnings: number;
  unparsableLines: number;
  missingUsage: number;
};

export type ClaudeProjection = {
  sessionId: string;
  path: string;
  /**
   * 项目标签（编码目录名）。扫描元数据里也有同一个值；投影带上它是为了
   * 缓存条目自洽——读缓存时不必再依赖当次元数据扫描的字段顺序。
   */
  projectLabel?: string;
  cwd?: string;
  gitBranch?: string;
  startedAt: number;
  endedAt: number;
  records: SessionRecord[];
  sidechainMessages: SessionRecord[];
  compactEvents: CompactEvent[];
  prLinks: PrLink[];
  setupTax?: SetupTaxSessionFacts;
  costState?: CostStateRecord;
  costStateUnreadable?: number;
  health: ProjectionHealth;
};

const RECORD_KINDS = new Set<SessionRecord["kind"]>(["user", "assistant", "tool", "wait", "system"]);
const TOOL_CATEGORIES = new Set<ToolCategory>(["direct", "delegated", "workflow", "wait"]);
const SYSTEM_BLOCK_KINDS = new Set([
  "base",
  "instructions",
  "injected",
  "mixed",
  "unknown"
] as const);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 投影层复制 usage：只保留四个计数器与 5m/1h 拆分，缺省键不补 0。 */
function projectUsage(usage: SessionUsage | undefined): SessionUsage | undefined {
  if (!usage) return undefined;
  const next: SessionUsage = {};
  if (usage.inputTokens !== undefined) next.inputTokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) next.outputTokens = usage.outputTokens;
  if (usage.cacheCreationTokens !== undefined) {
    next.cacheCreationTokens = usage.cacheCreationTokens;
  }
  if (usage.cacheReadTokens !== undefined) next.cacheReadTokens = usage.cacheReadTokens;
  if (usage.cacheCreationFiveMinuteTokens !== undefined) {
    next.cacheCreationFiveMinuteTokens = usage.cacheCreationFiveMinuteTokens;
  }
  if (usage.cacheCreationOneHourTokens !== undefined) {
    next.cacheCreationOneHourTokens = usage.cacheCreationOneHourTokens;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * 把一条完整记录折成投影记录。`text` 恒为空串、`raw` 恒为 null；工具分类
 * 在这里一次算好，聚合层不再需要 `toolInput`。
 */
export function projectRecord(record: SessionRecord): SessionRecord {
  const projected: SessionRecord = {
    id: record.id,
    fullId: record.fullId,
    kind: record.kind,
    timestamp: record.timestamp,
    durationMs: record.durationMs,
    text: "",
    isError: record.isError,
    raw: null
  };

  if (record.model !== undefined) projected.model = record.model;
  if (record.toolName !== undefined) projected.toolName = record.toolName;
  if (record.toolCategory !== undefined) projected.toolCategory = record.toolCategory;
  if (record.childSessionId !== undefined) projected.childSessionId = record.childSessionId;
  const usage = projectUsage(record.usage);
  if (usage) projected.usage = usage;
  if (record.unmatched === true) projected.unmatched = true;
  if (record.lineNumber !== undefined) projected.lineNumber = record.lineNumber;
  if (record.commandName !== undefined) projected.commandName = record.commandName;
  if (record.isInterrupt === true) projected.isInterrupt = true;
  if (record.isSidechain === true) projected.isSidechain = true;
  if (record.isSynthetic === true) projected.isSynthetic = true;
  if (record.compactSummary === true) projected.compactSummary = true;
  if (record.apiError) {
    projected.apiError = {
      kind: record.apiError.kind ?? null,
      status: record.apiError.status ?? null
    };
  }
  if (record.missingTimestamp === true) projected.missingTimestamp = true;
  if (record.gitBranch !== undefined) projected.gitBranch = record.gitBranch;

  if (record.kind === "tool" && record.toolName) {
    const derived = deriveToolFields(record.toolName, record.toolInput);
    if (derived.skillName !== undefined) projected.skillName = derived.skillName;
    if (derived.subagentType !== undefined) projected.subagentType = derived.subagentType;
    if (derived.mcpServer !== undefined) projected.mcpServer = derived.mcpServer;
    if (derived.mcpTool !== undefined) projected.mcpTool = derived.mcpTool;
    if (
      record.structuredResult &&
      record.structuredResult.toolName === "Agent" &&
      record.structuredResult.totalToolUseCount != null
    ) {
      projected.agentToolUseCount = record.structuredResult.totalToolUseCount;
    }
    if (record.isError && isWaitRejectionRecord(record)) projected.waitRejection = true;
  }

  return projected;
}

function projectCompactEvent(event: CompactEvent): CompactEvent {
  return {
    id: event.id,
    timestamp: event.timestamp,
    trigger: event.trigger,
    preTokens: event.preTokens,
    postTokens: event.postTokens,
    droppedTokens: event.droppedTokens,
    durationMs: event.durationMs,
    survivedUuids: [...event.survivedUuids],
    // 摘要正文不落盘；第二段回填后由完整解析重新给出。
    summaryText: null,
    summaryUuid: event.summaryUuid,
    logicalParentUuid: event.logicalParentUuid
  };
}

function projectPrLink(link: PrLink): PrLink {
  return { number: link.number, repository: link.repository, timestamp: link.timestamp };
}

function projectCostState(value: CostStateRecord): CostStateRecord {
  return {
    totalCostUSD: value.totalCostUSD,
    timestamp: value.timestamp,
    startTime: value.startTime,
    hasUnknownModelCost: value.hasUnknownModelCost,
    snapshots: value.snapshots,
    unreadable: value.unreadable
  };
}

function projectSetupTax(facts: SetupTaxSessionFacts): SetupTaxSessionFacts {
  return {
    shapes: facts.shapes.map((shape) => ({
      hash: shape.hash,
      system: shape.system.map((block) => ({
        index: block.index,
        kind: block.kind,
        chars: { ...block.chars },
        tokens: { ...block.tokens }
      })),
      tools: shape.tools.map((tool) => ({
        name: tool.name,
        chars: { ...tool.chars },
        tokens: { ...tool.tokens }
      })),
      timestamp: shape.timestamp,
      conflicts: shape.conflicts
    })),
    requests: facts.requests.map((request) => ({
      timestamp: request.timestamp,
      shapeHash: request.shapeHash
    })),
    firstResponse: facts.firstResponse ? { ...facts.firstResponse } : null,
    isSubagent: facts.isSubagent,
    unreadableShapes: facts.unreadableShapes,
    unusableRequests: facts.unusableRequests,
    shapeConflicts: facts.shapeConflicts
  };
}

/** 从完整解析结果产出投影。数值口径与完整解析逐位一致（同一批测试锁住）。 */
export function projectParsedSession(parsed: ParsedSession): ClaudeProjection {
  const records = parsed.records.map(projectRecord);
  const sidechainMessages = parsed.sidechainMessages.map(projectRecord);
  return {
    sessionId: parsed.sessionId,
    path: parsed.path,
    ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
    ...(parsed.gitBranch !== undefined ? { gitBranch: parsed.gitBranch } : {}),
    startedAt: parsed.startedAt,
    endedAt: parsed.endedAt,
    records,
    sidechainMessages,
    compactEvents: (parsed.compactEvents ?? []).map(projectCompactEvent),
    prLinks: (parsed.prLinks ?? []).map(projectPrLink),
    ...(parsed.setupTax ? { setupTax: projectSetupTax(parsed.setupTax) } : {}),
    ...(parsed.costState ? { costState: projectCostState(parsed.costState) } : {}),
    ...(parsed.costStateUnreadable !== undefined
      ? { costStateUnreadable: parsed.costStateUnreadable }
      : {}),
    health: {
      records: parsed.records.length,
      unmatchedToolUses: parsed.unmatchedToolUses.length,
      warnings: parsed.warnings.length,
      unparsableLines: parsed.parseCoverage?.unparsableLines ?? 0,
      missingUsage: parsed.records.filter(
        (record) => record.kind === "assistant" && record.usage === undefined
      ).length
    }
  };
}

// ---------------------------------------------------------------------------
// 磁盘归一化：只读取允许的字段，未知字段绝不透传。
// ---------------------------------------------------------------------------

function normalizeUsage(value: unknown): SessionUsage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: SessionUsage = {};
  const inputTokens = finiteNumber(value.inputTokens);
  const outputTokens = finiteNumber(value.outputTokens);
  const cacheCreationTokens = finiteNumber(value.cacheCreationTokens);
  const cacheReadTokens = finiteNumber(value.cacheReadTokens);
  const fiveMinute = finiteNumber(value.cacheCreationFiveMinuteTokens);
  const oneHour = finiteNumber(value.cacheCreationOneHourTokens);
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (cacheCreationTokens !== undefined) usage.cacheCreationTokens = cacheCreationTokens;
  if (cacheReadTokens !== undefined) usage.cacheReadTokens = cacheReadTokens;
  if (fiveMinute !== undefined) usage.cacheCreationFiveMinuteTokens = fiveMinute;
  if (oneHour !== undefined) usage.cacheCreationOneHourTokens = oneHour;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function normalizeRecord(value: unknown): SessionRecord | null {
  if (!isRecord(value)) return null;
  const id = optionalString(value.id);
  const fullId = optionalString(value.fullId);
  const kind = value.kind;
  const timestamp = finiteNumber(value.timestamp);
  const durationMs = finiteNumber(value.durationMs);
  if (
    id === undefined ||
    fullId === undefined ||
    typeof kind !== "string" ||
    !RECORD_KINDS.has(kind as SessionRecord["kind"]) ||
    timestamp === undefined ||
    durationMs === undefined ||
    typeof value.isError !== "boolean"
  ) {
    return null;
  }

  const record: SessionRecord = {
    id,
    fullId,
    kind: kind as SessionRecord["kind"],
    timestamp,
    durationMs,
    // 正文永不从缓存恢复：即使磁盘里写了，也按空串处理。
    text: "",
    isError: value.isError,
    raw: null
  };
  const model = optionalString(value.model);
  if (model !== undefined) record.model = model;
  const toolName = optionalString(value.toolName);
  if (toolName !== undefined) record.toolName = toolName;
  const toolCategory = optionalString(value.toolCategory);
  if (toolCategory !== undefined && TOOL_CATEGORIES.has(toolCategory as ToolCategory)) {
    record.toolCategory = toolCategory as ToolCategory;
  }
  const childSessionId = optionalString(value.childSessionId);
  if (childSessionId !== undefined) record.childSessionId = childSessionId;
  const usage = normalizeUsage(value.usage);
  if (usage) record.usage = usage;
  if (value.unmatched === true) record.unmatched = true;
  const lineNumber = finiteNumber(value.lineNumber);
  if (lineNumber !== undefined) record.lineNumber = lineNumber;
  if (value.commandName === null) record.commandName = null;
  else {
    const commandName = optionalString(value.commandName);
    if (commandName !== undefined) record.commandName = commandName;
  }
  if (value.isInterrupt === true) record.isInterrupt = true;
  if (value.isSidechain === true) record.isSidechain = true;
  if (value.isSynthetic === true) record.isSynthetic = true;
  if (value.compactSummary === true) record.compactSummary = true;
  if (isRecord(value.apiError)) {
    record.apiError = {
      kind: value.apiError.kind === null ? null : optionalString(value.apiError.kind) ?? null,
      status: value.apiError.status === null ? null : finiteNumber(value.apiError.status) ?? null
    };
  }
  if (value.missingTimestamp === true) record.missingTimestamp = true;
  const gitBranch = optionalString(value.gitBranch);
  if (gitBranch !== undefined) record.gitBranch = gitBranch;

  const skillName = optionalString(value.skillName);
  if (skillName !== undefined) record.skillName = skillName;
  const subagentType = optionalString(value.subagentType);
  if (subagentType !== undefined) record.subagentType = subagentType;
  const mcpServer = optionalString(value.mcpServer);
  if (mcpServer !== undefined) record.mcpServer = mcpServer;
  const mcpTool = optionalString(value.mcpTool);
  if (mcpTool !== undefined) record.mcpTool = mcpTool;
  const agentToolUseCount = finiteNumber(value.agentToolUseCount);
  if (agentToolUseCount !== undefined) record.agentToolUseCount = agentToolUseCount;
  if (value.waitRejection === true) record.waitRejection = true;

  return record;
}

function normalizeRecordList(value: unknown): SessionRecord[] | null {
  if (!Array.isArray(value)) return null;
  const records: SessionRecord[] = [];
  for (const raw of value) {
    const record = normalizeRecord(raw);
    if (!record) return null;
    records.push(record);
  }
  return records;
}

function normalizeCompactEvent(value: unknown): CompactEvent | null {
  if (!isRecord(value)) return null;
  const id = optionalString(value.id);
  const timestamp = finiteNumber(value.timestamp);
  if (id === undefined || timestamp === undefined) return null;
  const survived = Array.isArray(value.survivedUuids)
    ? value.survivedUuids.filter((item): item is string => typeof item === "string")
    : [];
  return {
    id,
    timestamp,
    trigger: value.trigger === null ? null : optionalString(value.trigger) ?? null,
    preTokens: value.preTokens === null ? null : finiteNumber(value.preTokens) ?? null,
    postTokens: value.postTokens === null ? null : finiteNumber(value.postTokens) ?? null,
    droppedTokens:
      value.droppedTokens === null ? null : finiteNumber(value.droppedTokens) ?? null,
    durationMs: value.durationMs === null ? null : finiteNumber(value.durationMs) ?? null,
    survivedUuids: survived,
    summaryText: null,
    summaryUuid: value.summaryUuid === null ? null : optionalString(value.summaryUuid) ?? null,
    logicalParentUuid:
      value.logicalParentUuid === null ? null : optionalString(value.logicalParentUuid) ?? null
  };
}

function normalizePrLink(value: unknown): PrLink | null {
  if (!isRecord(value)) return null;
  const number = finiteNumber(value.number);
  if (number === undefined || !Number.isInteger(number) || number <= 0) return null;
  return {
    number,
    repository: value.repository === null ? null : optionalString(value.repository) ?? null,
    timestamp: value.timestamp === null ? null : finiteNumber(value.timestamp) ?? null
  };
}

function normalizeCostState(value: unknown): CostStateRecord | null {
  if (!isRecord(value)) return null;
  const totalCostUSD = finiteNumber(value.totalCostUSD);
  const snapshots = finiteNumber(value.snapshots);
  const unreadable = finiteNumber(value.unreadable);
  if (totalCostUSD === undefined || snapshots === undefined || unreadable === undefined) {
    return null;
  }
  return {
    totalCostUSD,
    timestamp: value.timestamp === null ? null : finiteNumber(value.timestamp) ?? null,
    startTime: value.startTime === null ? null : finiteNumber(value.startTime) ?? null,
    hasUnknownModelCost: value.hasUnknownModelCost === true,
    snapshots,
    unreadable
  };
}

function normalizeSetupTax(value: unknown): SetupTaxSessionFacts | null {
  if (!isRecord(value)) return null;
  if (!Array.isArray(value.shapes) || !Array.isArray(value.requests)) return null;
  const shapes: SetupTaxSessionFacts["shapes"] = [];
  for (const raw of value.shapes) {
    if (!isRecord(raw) || typeof raw.hash !== "string") return null;
    const timestamp = raw.timestamp === null ? null : finiteNumber(raw.timestamp);
    if (timestamp === undefined) return null;
    if (!Array.isArray(raw.system) || !Array.isArray(raw.tools)) return null;
    const system: SetupTaxSessionFacts["shapes"][number]["system"] = [];
    for (const rawBlock of raw.system) {
      if (!isRecord(rawBlock) || !isRecord(rawBlock.chars) || !isRecord(rawBlock.tokens)) {
        return null;
      }
      const index = finiteNumber(rawBlock.index);
      const ascii = finiteNumber(rawBlock.chars.ascii);
      const nonAscii = finiteNumber(rawBlock.chars.nonAscii);
      const low = finiteNumber(rawBlock.tokens.low);
      const mid = finiteNumber(rawBlock.tokens.mid);
      const high = finiteNumber(rawBlock.tokens.high);
      if (
        index === undefined ||
        ascii === undefined ||
        nonAscii === undefined ||
        low === undefined ||
        mid === undefined ||
        high === undefined ||
        typeof rawBlock.kind !== "string" ||
        !SYSTEM_BLOCK_KINDS.has(
          rawBlock.kind as SetupTaxSessionFacts["shapes"][number]["system"][number]["kind"]
        )
      ) {
        return null;
      }
      system.push({
        index,
        kind: rawBlock.kind as SetupTaxSessionFacts["shapes"][number]["system"][number]["kind"],
        chars: { ascii, nonAscii },
        tokens: { low, mid, high }
      });
    }
    const tools: SetupTaxSessionFacts["shapes"][number]["tools"] = [];
    for (const rawTool of raw.tools) {
      if (!isRecord(rawTool) || !isRecord(rawTool.chars) || !isRecord(rawTool.tokens)) {
        return null;
      }
      const name = optionalString(rawTool.name);
      const ascii = finiteNumber(rawTool.chars.ascii);
      const nonAscii = finiteNumber(rawTool.chars.nonAscii);
      const low = finiteNumber(rawTool.tokens.low);
      const mid = finiteNumber(rawTool.tokens.mid);
      const high = finiteNumber(rawTool.tokens.high);
      if (
        name === undefined ||
        ascii === undefined ||
        nonAscii === undefined ||
        low === undefined ||
        mid === undefined ||
        high === undefined
      ) {
        return null;
      }
      tools.push({ name, chars: { ascii, nonAscii }, tokens: { low, mid, high } });
    }
    const conflicts = finiteNumber(raw.conflicts);
    if (conflicts === undefined) return null;
    shapes.push({ hash: raw.hash, system, tools, timestamp, conflicts });
  }

  const requests: SetupTaxSessionFacts["requests"] = [];
  for (const raw of value.requests) {
    if (!isRecord(raw)) return null;
    const timestamp = finiteNumber(raw.timestamp);
    if (timestamp === undefined) return null;
    if (raw.shapeHash !== null && typeof raw.shapeHash !== "string") return null;
    requests.push({
      timestamp,
      shapeHash: raw.shapeHash === null ? null : (raw.shapeHash as string)
    });
  }

  let firstResponse: SetupTaxSessionFacts["firstResponse"] = null;
  if (value.firstResponse !== null) {
    if (!isRecord(value.firstResponse)) return null;
    const timestamp = finiteNumber(value.firstResponse.timestamp);
    const inputTokens = finiteNumber(value.firstResponse.inputTokens);
    if (timestamp === undefined || inputTokens === undefined) return null;
    firstResponse = { timestamp, inputTokens };
  }

  const unreadableShapes = finiteNumber(value.unreadableShapes);
  const unusableRequests = finiteNumber(value.unusableRequests);
  const shapeConflicts = finiteNumber(value.shapeConflicts);
  if (
    typeof value.isSubagent !== "boolean" ||
    unreadableShapes === undefined ||
    unusableRequests === undefined ||
    shapeConflicts === undefined
  ) {
    return null;
  }

  return {
    shapes,
    requests,
    firstResponse,
    isSubagent: value.isSubagent,
    unreadableShapes,
    unusableRequests,
    shapeConflicts
  };
}

function normalizeHealth(value: unknown): ProjectionHealth | null {
  if (!isRecord(value)) return null;
  const records = finiteNumber(value.records);
  const unmatchedToolUses = finiteNumber(value.unmatchedToolUses);
  const warnings = finiteNumber(value.warnings);
  const unparsableLines = finiteNumber(value.unparsableLines);
  const missingUsage = finiteNumber(value.missingUsage);
  if (
    records === undefined ||
    unmatchedToolUses === undefined ||
    warnings === undefined ||
    unparsableLines === undefined ||
    missingUsage === undefined
  ) {
    return null;
  }
  return { records, unmatchedToolUses, warnings, unparsableLines, missingUsage };
}

/**
 * 把磁盘上的 `unknown` 收窄成 `ClaudeProjection`。任何一段不合法都返回
 * `null`——半份投影会让读数偏小，而重扫一次永远是对的。
 */
export function normalizeClaudeProjection(value: unknown): ClaudeProjection | null {
  if (!isRecord(value)) return null;
  const sessionId = optionalString(value.sessionId);
  const path = optionalString(value.path);
  const startedAt = finiteNumber(value.startedAt);
  const endedAt = finiteNumber(value.endedAt);
  const records = normalizeRecordList(value.records);
  const sidechainMessages = normalizeRecordList(value.sidechainMessages);
  const health = normalizeHealth(value.health);
  if (
    sessionId === undefined ||
    path === undefined ||
    startedAt === undefined ||
    endedAt === undefined ||
    records === null ||
    sidechainMessages === null ||
    health === null ||
    // 体检里的记录数必须与记录数组同长：一条不符就是半份缓存，宁可重扫。
    health.records !== records.length ||
    !Array.isArray(value.compactEvents) ||
    !Array.isArray(value.prLinks)
  ) {
    return null;
  }

  const compactEvents: CompactEvent[] = [];
  for (const raw of value.compactEvents) {
    const event = normalizeCompactEvent(raw);
    if (!event) return null;
    compactEvents.push(event);
  }

  const prLinks: PrLink[] = [];
  for (const raw of value.prLinks) {
    const link = normalizePrLink(raw);
    if (!link) return null;
    prLinks.push(link);
  }

  let setupTax: SetupTaxSessionFacts | undefined;
  if (value.setupTax !== undefined) {
    const normalized = normalizeSetupTax(value.setupTax);
    if (!normalized) return null;
    setupTax = normalized;
  }

  let costState: CostStateRecord | undefined;
  if (value.costState !== undefined) {
    const normalized = normalizeCostState(value.costState);
    if (!normalized) return null;
    costState = normalized;
  }

  let costStateUnreadable: number | undefined;
  if (value.costStateUnreadable !== undefined) {
    const normalized = finiteNumber(value.costStateUnreadable);
    if (normalized === undefined) return null;
    costStateUnreadable = normalized;
  }

  return {
    sessionId,
    path,
    ...(optionalString(value.projectLabel) !== undefined
      ? { projectLabel: optionalString(value.projectLabel) }
      : {}),
    ...(optionalString(value.cwd) !== undefined ? { cwd: optionalString(value.cwd) } : {}),
    ...(optionalString(value.gitBranch) !== undefined
      ? { gitBranch: optionalString(value.gitBranch) }
      : {}),
    startedAt,
    endedAt,
    records,
    sidechainMessages,
    compactEvents,
    prLinks,
    ...(setupTax ? { setupTax } : {}),
    ...(costState ? { costState } : {}),
    ...(costStateUnreadable !== undefined ? { costStateUnreadable } : {}),
    health
  };
}
