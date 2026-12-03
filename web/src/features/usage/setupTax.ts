import {
  addCharCount,
  addTokenRange,
  shapeMeasureSignature,
  ZERO_CHARS,
  ZERO_TOKENS,
  type CharCount,
  type ShapeMeasure,
  type SystemBlockKind,
  type SystemBlockMeasure,
  type TokenRange,
  type ToolMeasure
} from "../sessions/requestShape";
import { classifyToolUse, type ToolCensus } from "./toolCensus";
import { addLocalDays, dayStartOf, type UsageSessionInput } from "./usageAggregations";

/**
 * 请求固定开销审计（Issue #420）的**窗口聚合层**。
 *
 * 口径要点（design §0.5，逐条实现）：
 * - 形状表从**全部** inputs 构建，形状记录的时间不参与窗口；请求只筛左界
 *   `timestamp >= startTs`，与 `aggregateRange` 同款。
 * - `api-request` 带 `shapeHash`，形状记录是按内容去重的快照。报的是
 *   **请求覆盖率** `matched / total`，不是「记录数 ÷ 请求数」；未匹配的
 *   请求不进分母、不外推。
 * - 估算与实测是**两件事**：左项是 dominant 形状的字符换算区间，右项是
 *   窗口内开始的会话首个响应输入的中位。这里只把两者并列，不做减法、
 *   不做占比、不给「停用某工具能省 X%」。
 */

export type { CharCount, TokenRange, SystemBlockKind, SystemBlockMeasure, ToolMeasure };

/** 少于 5 个会话的中位不稳，UI 不并排实测值。 */
export const MIN_MEASURED_SESSIONS = 5;
/** 少于 100 次工具调用时，「本窗口没用过」更可能是窗口太短。 */
export const MIN_TOOL_CALLS_FOR_UNUSED = 100;
/** 零调用清单的可执行上限（UI 只列前 5）。 */
export const TOP_UNUSED = 5;
/** 「全部工具」表默认上限。 */
export const TOP_TOOLS = 15;
/** system 子行上限（超出只列组行并注明）。 */
export const MAX_SYSTEM_BLOCKS = 4;

const AGENT_TASK_KEY = "agent-task";

export type SourceGroup = {
  id: "system" | "builtin" | `mcp:${string}`;
  label: string;
  kind: "system" | "builtin" | "mcp";
  server: string | null;
  /** system 为块数，其余为工具数。 */
  toolCount: number;
  chars: CharCount;
  tokens: TokenRange;
};

export type ToolUsageRow = {
  /** 原始工具名（MCP 为 mcp__server__tool）。Agent/Task 合并行保留先出现的那个名字。 */
  name: string;
  groupId: SourceGroup["id"];
  /** 展示用短名：MCP 去掉前缀；Agent/Task 合并为「Agent / Task」；其余原样。 */
  shortName: string;
  chars: CharCount;
  tokens: TokenRange;
  calls: number;
};

export type UnusedItem = {
  id: string;
  kind: "mcp-server" | "mcp-tool" | "builtin";
  label: string;
  server: string | null;
  toolCount: number;
  chars: CharCount;
  tokens: TokenRange;
  calls: 0;
  /** 该工具（或 server）出现在几种有请求的形状里。 */
  shapes: number;
};

export type SetupTax = {
  status: "ok" | "no-shape" | "no-request" | "no-match" | "empty-shape";
  window: { startTs: number; days: number };
  requests: {
    total: number;
    matched: number;
    unmatched: number;
    noHash: number;
    coverage: number;
    distinctShapes: number;
    allDistinctShapes: number;
    shapeRecords: number;
  };
  dominant: {
    /** 仅内存；不渲染。 */
    hash: string;
    requests: number;
    share: number;
    chars: CharCount;
    tokens: TokenRange;
    system: SystemBlockMeasure[];
    groups: SourceGroup[];
    /** 窗口内出现过的全部工具（并集）。 */
    tools: ToolUsageRow[];
  } | null;
  spread: { count: number; min: number; max: number } | null;
  measured: {
    sessions: number;
    medianInput: number | null;
    minInput: number | null;
    maxInput: number | null;
  };
  unused: {
    eligible: boolean;
    toolCalls: number;
    items: UnusedItem[];
    hidden: number;
  };
  notes: { unreadableShapes: number; unusableRequests: number; shapeConflicts: number };
};

/** Deterministic code-unit ordering (no locale-dependent collation). */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sumChars(items: readonly { chars: CharCount }[]): CharCount {
  return items.reduce<CharCount>((acc, item) => addCharCount(acc, item.chars), { ...ZERO_CHARS });
}

function sumTokens(items: readonly { tokens: TokenRange }[]): TokenRange {
  return items.reduce<TokenRange>((acc, item) => addTokenRange(acc, item.tokens), { ...ZERO_TOKENS });
}

/** `mcp__server__tool` → server/短名；畸形名整名兜底，绝不 throw。 */
function splitMcp(name: string): { server: string; toolName: string; shortName: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const key = classifyToolUse(name, undefined);
  if (key.kind !== "mcp") return null;
  return { server: key.server, toolName: key.toolName, shortName: key.toolName };
}

function isAgentOrTask(name: string): boolean {
  return name === "Agent" || name === "Task";
}

/** 工具在形状里的展示键：Agent/Task 合并成一行，其余用原名。 */
function displayKey(name: string): string {
  return isAgentOrTask(name) ? AGENT_TASK_KEY : name;
}

type CallMaps = {
  builtin: Map<string, number>;
  mcp: Map<string, number>;
  subagent: number;
  skill: number;
};

function collectCalls(census: ToolCensus): CallMaps {
  const builtin = new Map<string, number>();
  const mcp = new Map<string, number>();
  let subagent = 0;
  let skill = 0;
  for (const bucket of census.buckets) {
    const key = bucket.key;
    if (key.kind === "builtin") {
      builtin.set(key.toolName, bucket.callsWithSidechain);
    } else if (key.kind === "subagent") {
      subagent += bucket.callsWithSidechain;
    } else if (key.kind === "skill") {
      skill += bucket.callsWithSidechain;
    } else {
      for (const tool of bucket.tools) {
        mcp.set(`${key.server}\u0000${tool.toolName}`, tool.calls);
      }
    }
  }
  return { builtin, mcp, subagent, skill };
}

function callsOf(name: string, calls: CallMaps): number {
  if (isAgentOrTask(name)) return calls.subagent;
  if (name === "Skill") return calls.skill;
  const mcp = splitMcp(name);
  if (mcp) return calls.mcp.get(`${mcp.server}\u0000${mcp.toolName}`) ?? 0;
  return calls.builtin.get(name) ?? 0;
}

/** A tool's carried size comes from the most-requested shape that includes it. */
type ToolRepresentative = {
  name: string;
  measure: ToolMeasure;
  requests: number;
  hash: string;
  server: string | null;
};

function buildRepresentatives(
  matched: ReadonlyArray<{ hash: string; requests: number; shape: ShapeMeasure }>
): Map<string, ToolRepresentative> {
  const reps = new Map<string, ToolRepresentative>();
  // 请求数降序 → hash 码位序，第一条命中的即「包含该工具、请求最多的形状」。
  const ordered = [...matched].sort(
    (a, b) => b.requests - a.requests || compareCodeUnits(a.hash, b.hash)
  );
  for (const { hash, requests, shape } of ordered) {
    for (const tool of shape.tools) {
      const existing = reps.get(tool.name);
      if (existing && existing.requests >= requests) continue;
      reps.set(tool.name, {
        name: tool.name,
        measure: tool,
        requests,
        hash,
        server: splitMcp(tool.name)?.server ?? null
      });
    }
  }
  return reps;
}

function buildGroups(shape: ShapeMeasure): SourceGroup[] {
  const groups: SourceGroup[] = [];

  if (shape.system.length > 0) {
    groups.push({
      id: "system",
      label: "system",
      kind: "system",
      server: null,
      toolCount: shape.system.length,
      chars: sumChars(shape.system),
      tokens: sumTokens(shape.system)
    });
  }

  const builtinTools = shape.tools.filter((tool) => !tool.name.startsWith("mcp__"));
  if (builtinTools.length > 0) {
    // Agent 与 Task 是同一件事的两个名字：组里的「N 个」只算一次。
    const distinct = new Set(builtinTools.map((tool) => displayKey(tool.name)));
    groups.push({
      id: "builtin",
      label: "内置工具",
      kind: "builtin",
      server: null,
      toolCount: distinct.size,
      chars: sumChars(builtinTools),
      tokens: sumTokens(builtinTools)
    });
  }

  const servers = new Map<string, ToolMeasure[]>();
  for (const tool of shape.tools) {
    const mcp = splitMcp(tool.name);
    if (!mcp) continue;
    const list = servers.get(mcp.server) ?? [];
    list.push(tool);
    servers.set(mcp.server, list);
  }
  const serverGroups = [...servers.entries()].map(([server, tools]) => ({
    id: `mcp:${server}` as const,
    label: `MCP · ${server}`,
    kind: "mcp" as const,
    server,
    toolCount: tools.length,
    chars: sumChars(tools),
    tokens: sumTokens(tools)
  }));
  serverGroups.sort(
    (a, b) => b.tokens.mid - a.tokens.mid || compareCodeUnits(a.server, b.server)
  );
  groups.push(...serverGroups);

  return groups;
}

function buildToolRows(
  reps: ReadonlyMap<string, ToolRepresentative>,
  calls: CallMaps
): ToolUsageRow[] {
  const rows: ToolUsageRow[] = [];
  const names = [...reps.keys()].sort(compareCodeUnits);
  for (const name of names) {
    const rep = reps.get(name);
    if (!rep) continue;
    if (isAgentOrTask(name)) {
      // Agent 与 Task 同时出现时只出一行，调用数只算一次；Agent 先于 Task。
      if (rows.some((row) => isAgentOrTask(row.name))) continue;
      rows.push({
        name,
        groupId: "builtin",
        shortName: "Agent / Task",
        chars: rep.measure.chars,
        tokens: rep.measure.tokens,
        calls: calls.subagent
      });
      continue;
    }
    const mcp = splitMcp(name);
    rows.push({
      name,
      groupId: mcp ? `mcp:${mcp.server}` : "builtin",
      shortName: mcp ? mcp.shortName : name,
      chars: rep.measure.chars,
      tokens: rep.measure.tokens,
      calls: callsOf(name, calls)
    });
  }
  rows.sort((a, b) => b.tokens.mid - a.tokens.mid || compareCodeUnits(a.name, b.name));
  return rows;
}

function buildUnusedItems(
  reps: ReadonlyMap<string, ToolRepresentative>,
  matched: ReadonlyArray<{ hash: string; requests: number; shape: ShapeMeasure }>,
  calls: CallMaps
): UnusedItem[] {
  const items: UnusedItem[] = [];

  // Server → 该 server 的代表性工具（union）。
  const serverTools = new Map<string, ToolRepresentative[]>();
  for (const rep of reps.values()) {
    if (rep.server === null) continue;
    const list = serverTools.get(rep.server) ?? [];
    list.push(rep);
    serverTools.set(rep.server, list);
  }

  for (const [server, tools] of serverTools) {
    const allZero = tools.every((rep) => callsOf(rep.name, calls) === 0);
    // 代表性形状（包含该 server、请求数最多）里的 server 总大小。
    const carrier = matched.find(({ shape }) =>
      shape.tools.some((tool) => splitMcp(tool.name)?.server === server)
    );
    const carrierTools = carrier
      ? carrier.shape.tools.filter((tool) => splitMcp(tool.name)?.server === server)
      : [];
    const shapes = matched.filter(({ shape }) =>
      shape.tools.some((tool) => splitMcp(tool.name)?.server === server)
    ).length;

    if (allZero) {
      items.push({
        id: `server:${server}`,
        kind: "mcp-server",
        label: `${server}（MCP）`,
        server,
        toolCount: carrierTools.length || tools.length,
        chars: carrierTools.length > 0 ? sumChars(carrierTools) : sumChars(tools.map((rep) => rep.measure)),
        tokens: carrierTools.length > 0 ? sumTokens(carrierTools) : sumTokens(tools.map((rep) => rep.measure)),
        calls: 0,
        shapes
      });
      continue;
    }

    for (const rep of tools) {
      if (callsOf(rep.name, calls) !== 0) continue;
      items.push({
        id: `tool:${rep.name}`,
        kind: "mcp-tool",
        label: splitMcp(rep.name)?.shortName ?? rep.name,
        server,
        toolCount: 1,
        chars: rep.measure.chars,
        tokens: rep.measure.tokens,
        calls: 0,
        shapes: matched.filter(({ shape }) =>
          shape.tools.some((tool) => tool.name === rep.name)
        ).length
      });
    }
  }

  const seenBuiltin = new Set<string>();
  for (const rep of reps.values()) {
    if (rep.server !== null) continue;
    if (callsOf(rep.name, calls) !== 0) continue;
    const key = displayKey(rep.name);
    if (seenBuiltin.has(key)) continue;
    seenBuiltin.add(key);
    const shapes = matched.filter(({ shape }) =>
      shape.tools.some((tool) => tool.name === rep.name)
    ).length;
    items.push({
      id: `tool:${rep.name}`,
      kind: "builtin",
      label: isAgentOrTask(rep.name) ? "Agent / Task" : rep.name,
      server: null,
      toolCount: 1,
      chars: rep.measure.chars,
      tokens: rep.measure.tokens,
      calls: 0,
      shapes
    });
  }

  const kindRank: Record<UnusedItem["kind"], number> = {
    "mcp-server": 0,
    "mcp-tool": 1,
    builtin: 2
  };
  items.sort(
    (a, b) =>
      b.tokens.mid - a.tokens.mid ||
      kindRank[a.kind] - kindRank[b.kind] ||
      compareCodeUnits(a.label, b.label)
  );
  return items;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * 会话「何时开始」：主链最早一条记录的时间戳；没有记录时退回最早的请求。
 * 形状记录的时间不参与（形状是内容，不是事件）。
 */
function sessionStart(timestamps: readonly number[]): number | null {
  let earliest: number | null = null;
  for (const ts of timestamps) {
    if (!Number.isFinite(ts)) continue;
    if (earliest === null || ts < earliest) earliest = ts;
  }
  return earliest;
}

export function buildSetupTax(
  inputs: readonly UsageSessionInput[],
  days: number,
  now: number,
  census: ToolCensus
): SetupTax {
  const windowDays = Math.max(1, Math.floor(days));
  const startTs = addLocalDays(dayStartOf(now), -(windowDays - 1));
  const calls = collectCalls(census);

  // ---- 形状表：全部 inputs，窗口外也算（形状记录的时间不参与窗口）----
  const shapeTable = new Map<string, ShapeMeasure>();
  let shapeRecords = 0;
  let unreadableShapes = 0;
  let unusableRequests = 0;
  let shapeConflicts = 0;
  for (const input of inputs) {
    const facts = input.setupTax;
    if (!facts) continue;
    unreadableShapes += facts.unreadableShapes;
    unusableRequests += facts.unusableRequests;
    shapeConflicts += facts.shapeConflicts;
    for (const shape of facts.shapes) {
      shapeRecords += 1;
      const existing = shapeTable.get(shape.hash);
      if (!existing) {
        shapeTable.set(shape.hash, shape);
      } else if (shapeMeasureSignature(existing) !== shapeMeasureSignature(shape)) {
        // 同 hash 不同测量结果：保留第一条，只计数（测试用，不污染结果）。
        shapeConflicts += 1;
      }
    }
  }

  // ---- 请求：只筛左界，不设右界 ----
  let total = 0;
  let matched = 0;
  let unmatched = 0;
  let noHash = 0;
  const matchedCounts = new Map<string, number>();
  for (const input of inputs) {
    const facts = input.setupTax;
    if (!facts) continue;
    for (const request of facts.requests) {
      if (!Number.isFinite(request.timestamp)) {
        unusableRequests += 1;
        continue;
      }
      if (request.timestamp < startTs) continue;
      total += 1;
      if (!request.shapeHash) {
        noHash += 1;
        continue;
      }
      if (!shapeTable.has(request.shapeHash)) {
        unmatched += 1;
        continue;
      }
      matched += 1;
      matchedCounts.set(request.shapeHash, (matchedCounts.get(request.shapeHash) ?? 0) + 1);
    }
  }

  const matchedShapes = [...matchedCounts.entries()]
    .map(([hash, requests]) => ({ hash, requests, shape: shapeTable.get(hash) as ShapeMeasure }))
    .sort((a, b) => b.requests - a.requests || compareCodeUnits(a.hash, b.hash));

  const emptyShape =
    matched > 0 &&
    matchedShapes.every(
      ({ shape }) => shape.system.length === 0 && shape.tools.length === 0
    );

  let status: SetupTax["status"] = "ok";
  if (shapeRecords === 0) status = "no-shape";
  else if (total === 0) status = "no-request";
  else if (matched === 0) status = "no-match";
  else if (emptyShape) status = "empty-shape";

  // ---- dominant ----
  let dominant: SetupTax["dominant"] = null;
  let spread: SetupTax["spread"] = null;
  if (matchedShapes.length > 0) {
    const top = matchedShapes[0];
    const reps = buildRepresentatives(matchedShapes);
    const chars = [...top.shape.system, ...top.shape.tools].reduce<CharCount>(
      (acc, item) => addCharCount(acc, item.chars),
      { ...ZERO_CHARS }
    );
    const tokens = [...top.shape.system, ...top.shape.tools].reduce<TokenRange>(
      (acc, item) => addTokenRange(acc, item.tokens),
      { ...ZERO_TOKENS }
    );
    dominant = {
      hash: top.hash,
      requests: top.requests,
      share: top.requests / matched,
      chars,
      tokens,
      system: top.shape.system,
      groups: buildGroups(top.shape),
      tools: buildToolRows(reps, calls)
    };

    if (matchedShapes.length > 1) {
      const mids = matchedShapes.map(({ shape }) =>
        [...shape.system, ...shape.tools].reduce(
          (acc, item) => acc + item.tokens.mid,
          0
        )
      );
      spread = {
        count: matchedShapes.length,
        min: Math.min(...mids),
        max: Math.max(...mids)
      };
    }
  }

  // ---- 实测：窗口内开始、非 subagent、首个响应 usage <= now、输入 > 0 ----
  const measuredValues: number[] = [];
  for (const input of inputs) {
    const facts = input.setupTax;
    if (!facts || facts.isSubagent) continue;
    const recordTs = input.records.map((record) => record.timestamp);
    const requestTs = facts.requests.map((request) => request.timestamp);
    const start = sessionStart([...recordTs, ...requestTs]);
    if (start === null || start < startTs) continue;
    const first = facts.firstResponse;
    if (!first || first.timestamp > now || first.inputTokens <= 0) continue;
    measuredValues.push(first.inputTokens);
  }
  const measuredSorted = [...measuredValues].sort((a, b) => a - b);

  const reps = dominant ? buildRepresentatives(matchedShapes) : new Map<string, ToolRepresentative>();
  const unusedItems = dominant ? buildUnusedItems(reps, matchedShapes, calls) : [];
  const toolCalls = census.totalCalls.withSidechain;

  return {
    status,
    window: { startTs, days: windowDays },
    requests: {
      total,
      matched,
      unmatched,
      noHash,
      coverage: total === 0 ? 0 : matched / total,
      distinctShapes: matchedCounts.size,
      allDistinctShapes: shapeTable.size,
      shapeRecords
    },
    dominant,
    spread,
    measured: {
      sessions: measuredSorted.length,
      medianInput: median(measuredSorted),
      minInput: measuredSorted.length > 0 ? measuredSorted[0] : null,
      maxInput: measuredSorted.length > 0 ? measuredSorted[measuredSorted.length - 1] : null
    },
    unused: {
      eligible: toolCalls >= MIN_TOOL_CALLS_FOR_UNUSED,
      toolCalls,
      items: unusedItems,
      hidden: Math.max(0, unusedItems.length - TOP_UNUSED)
    },
    notes: { unreadableShapes, unusableRequests, shapeConflicts }
  };
}
