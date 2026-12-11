import type { SetupTaxSessionFacts } from "./requestShape";
import type { CostStateRecord } from "./costState";

/**
 * `"system"` never comes out of the parser: system lines are consumed into
 * `compactEvents` / `systemTurnDurations` at parse time. The kind exists for
 * the **synthesized** compact-boundary record the log table's band row hands
 * to the detail panel (J3) — the boundary is a system record in the log, and
 * the panel should say so instead of impersonating a message kind.
 */
export type RecordKind = "user" | "assistant" | "tool" | "wait" | "system";
export type ToolCategory = "direct" | "delegated" | "workflow" | "wait";

/**
 * `message.usage` as it appears in the transcript. The four counters are kept
 * apart on purpose — `input + cacheCreation + cacheRead` is the whole prompt,
 * but it is not `input_tokens`, and the two must not be shown under one label.
 *
 * A missing counter is a zero, not an unknown: Claude Code omits
 * `cache_creation_input_tokens` (and the whole `cache_creation` sub-object)
 * when the call wrote no cache at all.
 */
export type SessionUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  /** `cache_creation.ephemeral_5m_input_tokens` — the 5-minute cache tier. */
  cacheCreationFiveMinuteTokens?: number;
  /** `cache_creation.ephemeral_1h_input_tokens` — the 1-hour cache tier. */
  cacheCreationOneHourTokens?: number;
};

export type SystemTurnDuration = {
  timestamp: number;
  durationMs: number;
};

/**
 * One `type: "system", subtype: "compact_boundary"` record: the moment Claude
 * Code compacted the conversation. Numbers stay `null` when the log predates
 * `compactMetadata` — a zero would impersonate a measured value.
 */
export type CompactEvent = {
  /** The boundary record's own uuid. */
  id: string;
  /** The boundary record's timestamp (ms). */
  timestamp: number;
  /** `compactMetadata.trigger` verbatim ("manual" | "auto" observed so far). */
  trigger: string | null;
  /** Context size right before compaction. */
  preTokens: number | null;
  /** Context size right after compaction. */
  postTokens: number | null;
  /**
   * `compactMetadata.cumulativeDroppedTokens` as recorded — already cumulative
   * across the session, never re-summed here.
   */
  droppedTokens: number | null;
  durationMs: number | null;
  /** `preservedMessages.uuids` (falls back to `allUuids`); empty when neither exists. */
  survivedUuids: string[];
  /**
   * The `isCompactSummary` user message that follows the boundary, truncated
   * to `COMPACT_SUMMARY_TEXT_LIMIT`. Null when the log has no such message.
   */
  summaryText: string | null;
  summaryUuid: string | null;
  /**
   * The boundary's `logicalParentUuid` — the last message before compaction.
   * The boundary's own `parentUuid` is null in every observed log, so this is
   * the only usable attachment point onto the message chain.
   */
  logicalParentUuid: string | null;
  /**
   * The boundary record as parsed. Optional for backward compatibility with
   * event literals in tests; the parser always sets it.
   */
  raw?: unknown;
};

/**
 * Line-level view of what the parser saw versus what it understood. Types the
 * parser neither handles nor explicitly skips land in `unknownTypeCounts`; a
 * line without a `type` field is keyed `"(missing)"`.
 */
export type ParseCoverage = {
  /** Non-blank lines seen. */
  totalLines: number;
  /** Lines whose JSON could not be parsed into an object. */
  unparsableLines: number;
  unknownTypeCounts: Record<string, number>;
};

/**
 * One point on the per-call context-size curve. `contextTokens` is the whole
 * prompt that call fed the model: input + cache creation + cache read (missing
 * counters are zeros per `SessionUsage`, not unknowns).
 */
export type ContextSample = {
  uuid: string;
  timestamp: number;
  contextTokens: number;
  outputTokens: number;
  model: string | null;
};

export type AssistantContentBlock = {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
};

export type StructuredToolResult =
  | {
      toolName: "Bash";
      stdout: string;
      stderr: string;
      interrupted: boolean;
      timedOutAfterMs: number | null;
    }
  | {
      toolName: "Edit";
      filePath: string;
      oldString: string;
      newString: string;
      replaceAll: boolean;
      structuredPatch: unknown;
    }
  | { toolName: "Write"; filePath: string; created: boolean }
  | { toolName: "Read"; filePath: string }
  | {
      toolName: "Grep";
      mode: string;
      numFiles: number;
      numLines: number | null;
      totalLines: number | null;
    }
  | {
      toolName: "Glob";
      numFiles: number;
      totalMatches: number | null;
      durationMs: number | null;
    }
  | {
      toolName: "Agent";
      agentId: string;
      agentType: string;
      totalDurationMs: number | null;
      totalTokens: number | null;
      totalToolUseCount: number | null;
      isAsync: boolean;
      description: string;
      resolvedModel: string;
    }
  | {
      toolName: "Workflow";
      runId: string;
      taskId: string;
      workflowName: string;
      scriptPath: string;
      status: string;
    };

export type ParseJsonlOptions = {
  isSubagent?: boolean;
};

/**
 * One `pr-link` event from a session log. Only the fields attribution needs
 * are kept: the URL is deliberately **dropped at parse time** — it never
 * reaches any UI model, export or DOM, so there is no leak path to close.
 *
 * `repository` exists only as part of the dedupe identity (two repositories
 * can both have PR #397); `timestamp` is used for dedupe/sorting only, never
 * for attribution — the session that owns the file is the attributed session.
 */
export type PrLink = {
  /** Finite positive integer (`prNumber`); invalid links are not collected. */
  number: number;
  repository: string | null;
  timestamp: number | null;
};

export type SessionRecord = {
  id: string;
  fullId: string;
  kind: RecordKind;
  timestamp: number;
  durationMs: number;
  model?: string;
  text: string;
  isError: boolean;
  toolName?: string;
  toolCategory?: ToolCategory;
  toolInput?: unknown;
  toolResult?: string;
  childSessionId?: string;
  childSessionPath?: string;
  usage?: SessionUsage;
  unmatched?: boolean;
  lineNumber?: number;
  sourceLineNumbers?: number[];
  assistantMessageId?: string;
  contentBlocks?: AssistantContentBlock[];
  structuredResult?: StructuredToolResult;
  resultTruncated?: boolean;
  commandName?: string | null;
  isInterrupt?: boolean;
  isSidechain?: boolean;
  isSynthetic?: boolean;
  /**
   * True for the `isCompactSummary` user message that follows a compact
   * boundary — a continuation artifact the model wrote, not user speech.
   * Derived statistics must exclude it from user-message counts.
   */
  compactSummary?: boolean;
  /**
   * Present only on the **synthesized** boundary record the log table's
   * compact band row selects (J3) — the parser never sets it. Carries the
   * preserved boundary metadata so RecordDetailPanel can state the numbers
   * in the forensic card's vocabulary.
   */
  compactEvent?: CompactEvent;
  apiError?: { kind: string | null; status: number | null };
  missingTimestamp?: boolean;
  stopReason?: string;
  /**
   * `gitBranch` carried by the event this record came from. Missing means
   * missing — it is **not** backfilled from `ParsedSession.gitBranch` (the
   * session's first branch) or from neighbouring records, because a session
   * can switch branches and the old records must keep their own branch.
   */
  gitBranch?: string;
  childSession?: ParsedSession;
  childSessions?: ParsedSession[];
  workflowRun?: WorkflowRun;
  /**
   * 以下是**投影派生字段**（Issue #455）：只有磁盘投影记录会设置，完整解析
   * 的记录永远不设置。用途是让工具普查在「不落 `toolInput` 原文」的前提下
   * 仍能逐位复现分类；取值由 `sessions/toolClassification.ts` 同一份规则算出。
   */
  skillName?: string;
  subagentType?: string;
  mcpServer?: string;
  mcpTool?: string;
  /** Agent/Task 结构化回报的 `totalToolUseCount`（工具普查对账用）。 */
  agentToolUseCount?: number;
  /** 「等用户输入」的拒绝已在投影时判定（见 `sessions/toolRejection.ts`）。 */
  waitRejection?: boolean;
  raw: unknown;
};

export type Turn = {
  index: number;
  startedAt: number;
  endedAt: number;
  records: SessionRecord[];
};

export type ParsedSession = {
  sessionId: string;
  path: string;
  isSubagent?: boolean;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  startedAt: number;
  endedAt: number;
  records: SessionRecord[];
  turns: Turn[];
  unmatchedToolUses: SessionRecord[];
  warnings: string[];
  systemTurnDurations: SystemTurnDuration[];
  skippedCounts: Record<string, number>;
  /** Compact boundaries in file order (which is chronological for JSONL). */
  compactEvents?: CompactEvent[];
  /** Line-level parse coverage; always present in parser output. */
  parseCoverage?: ParseCoverage;
  /**
   * `pr-link` events found in this file, deduped by `(repository, number)` and
   * sorted by timestamp ascending (unknown timestamps last). Optional for
   * backward compatibility with hand-built session literals in tests; the
   * parser always sets it.
   */
  prLinks?: PrLink[];
  /**
   * `api-request` / `api-request-shape` 的测量结果（Issue #420）。形状原文
   * 在解析层量完即丢，这里只有计数、分类、工具名与 hash。可选是为了兼容
   * 测试里手造的会话字面量；解析器总是设置它。
   */
  setupTax?: SetupTaxSessionFacts;
  /**
   * 文件顺序里**最后一条有效**的 `cost-state` 快照（Issue #422）。多条记录
   * 是累计快照、不是增量——解析层只覆盖不求和；没有有效快照时为 undefined
   * （不是 0）。可选是为了兼容测试里手造的会话字面量。
   */
  costState?: CostStateRecord;
  /**
   * 读到但不可用的 `cost-state` 条数（缺总额 / 非有限 / 负数）。即使一条
   * 有效快照都没有也保留这个证据；汇总级 caveat 读它。
   */
  costStateUnreadable?: number;
  sidechainMessages: SessionRecord[];
};

export type WorkflowRun = {
  runId: string;
  workflowName: string;
  summary: string;
  status: string;
  startTs: number | null;
  durationMs: number;
  agentCount: number;
  totalTokens: number | null;
  totalToolCalls: number | null;
  phases: string[];
  resultText: string;
  resultTruncated: boolean;
  logs: string[];
};

export type ParsedSessionGraph = {
  root: ParsedSession;
  sessions: ParsedSession[];
  agentPaths: Record<string, string>;
  agentSessions: Record<string, ParsedSession>;
  workflowRuns: Record<string, WorkflowRun>;
  unresolvedAgentToolIds: string[];
  unresolvedWorkflowToolIds: string[];
  depthTruncatedPaths: string[];
  cyclePaths: string[];
  warnings: string[];
};
