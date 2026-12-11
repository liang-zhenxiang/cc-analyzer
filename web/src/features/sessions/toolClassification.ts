import type { SessionRecord } from "./types";

/**
 * 工具调用的分桶判定（原住 `usage/toolCensus.ts`，Issue #455 上移到会话层）。
 *
 * 上移的原因只有一个：投影缓存要在**不保留 `toolInput` 原文**的前提下，
 * 仍然让窗口级工具普查逐位一致。派生字段（Skill 名 / subagent 类型 /
 * MCP server 与工具名）由投影层写入记录，聚合层通过 `classifyRecordTool`
 * 读取；完整解析的记录没有派生字段，照旧从 `toolInput` 现场判定。两条
 * 路径共用这一份判定，口径不可能漂移。
 */

/** 分桶标识：先命中先归（研究报告 §2 的可编码规则，逐字实现）。 */
export type ToolBucketKey =
  | { kind: "builtin"; toolName: string }
  | { kind: "skill"; skillName: string }
  | { kind: "mcp"; server: string; toolName: string }
  | { kind: "subagent"; subagentType: string };

/** 字段缺省时的兜底名（与 subagentType 的 "(unknown)" 同一约定）。 */
export const UNKNOWN_TOOL_LABEL = "(unknown)";

function stringField(input: unknown, key: string): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * 一次 tool_use 的分桶判定。判定顺序**先命中先归**（与研究报告 §2 逐字一致）：
 * mcp__ 前缀 → Agent/Task → Skill → 内置。`input` 是 `unknown`（磁盘边界），
 * 安全取值：对象且字段为 string 才认，任何形态都不 throw。
 */
export function classifyToolUse(name: string, input: unknown): ToolBucketKey {
  // 实测 mcp__<server>__<tool> 的 split("__") 恒 3 段（server 可含单下划线）；
  // 段数 <3 的畸形名整个名字当工具名，server 后仅有的一段（缺则兜底）。
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    const server = parts[1] && parts[1].length > 0 ? parts[1] : UNKNOWN_TOOL_LABEL;
    const toolName = parts.length >= 3 ? parts.slice(2).join("__") : name;
    return { kind: "mcp", server, toolName };
  }
  // Task 是旧名/别名（本机 0 次）；parseJsonl 的 toolCategory 同款两认。
  if (name === "Agent" || name === "Task") {
    return { kind: "subagent", subagentType: stringField(input, "subagent_type") ?? UNKNOWN_TOOL_LABEL };
  }
  if (name === "Skill") {
    return { kind: "skill", skillName: stringField(input, "skill") ?? UNKNOWN_TOOL_LABEL };
  }
  return { kind: "builtin", toolName: name };
}

/**
 * 投影层要落盘的派生分类。只保留分类本身（Skill 名 / subagent 类型 /
 * MCP server 与工具名），**不保留 `toolInput`** 的任何其他字段。
 */
export type ToolDerivatives = {
  skillName?: string;
  subagentType?: string;
  mcpServer?: string;
  mcpTool?: string;
};

export function deriveToolFields(toolName: string, input: unknown): ToolDerivatives {
  const key = classifyToolUse(toolName, input);
  switch (key.kind) {
    case "skill":
      return { skillName: key.skillName };
    case "subagent":
      return { subagentType: key.subagentType };
    case "mcp":
      return { mcpServer: key.server, mcpTool: key.toolName };
    case "builtin":
      return {};
  }
}

/**
 * 从一条记录判定工具桶。投影记录带派生字段时直接使用；完整解析的记录
 * 没有这些字段，回落到 `classifyToolUse`。两者逐位一致由同一批夹具锁住
 * （见 `parseJsonlProjection.test.ts`）。
 */
export function classifyRecordTool(record: SessionRecord): ToolBucketKey | null {
  if (record.mcpServer !== undefined) {
    return {
      kind: "mcp",
      server: record.mcpServer,
      toolName: record.mcpTool ?? UNKNOWN_TOOL_LABEL
    };
  }
  if (record.subagentType !== undefined) {
    return { kind: "subagent", subagentType: record.subagentType };
  }
  if (record.skillName !== undefined) {
    return { kind: "skill", skillName: record.skillName };
  }
  return record.toolName ? classifyToolUse(record.toolName, record.toolInput) : null;
}
