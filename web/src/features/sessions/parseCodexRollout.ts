import { YieldBudget, yieldToMain } from "../../lib/yieldToMain";
import type { SessionUsage } from "./types";

/**
 * Codex CLI 的 rollout 日志解析（Issue #445 第一步）。
 *
 * 目录布局：`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`。每行一个
 * JSON 对象，顶层是 `{ type, timestamp, payload }`；与用量有关的只有
 * `session_meta` / `turn_context` / `token_usage_record` 三类。
 *
 * **隐私红线：只解析用量与元数据。** `event_msg` / `response_item` 里是消息、
 * reasoning 与工具输出原文，本模块**不读取、不保留**它们的任何字段——未知
 * 类型一律跳过。输出对象中只有数字、模型名与路径（cwd / branch），没有任何
 * 对话内容。
 *
 * 宽容策略：坏行跳过、未知类型忽略、单条用量缺字段只丢该条；没有
 * `session_meta` 时仍解析用量（元数据留空）。
 */

export type CodexTokenEvent = {
  /** 该次调用的本地可解析时刻（ms）。 */
  timestamp: number;
  /** 最近一条 `turn_context.model`；日志早于 turn_context 时为 null。 */
  model: string | null;
  /**
   * 四类计数器，语义与 `SessionUsage` 对齐：`inputTokens` **不含**缓存读取
   * （见下方 `usageOf` 的换算说明），四者之和等于一次调用的输入侧 + 输出侧。
   */
  usage: Required<
    Pick<
      SessionUsage,
      "inputTokens" | "outputTokens" | "cacheCreationTokens" | "cacheReadTokens"
    >
  >;
};

export type CodexRollout = {
  /** `session_meta.payload.session_id`（缺省退回 `payload.id`）。 */
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  /** 文件顺序里出现过的模型，去重保序。 */
  models: string[];
  /** 首末用量事件时刻；没有用量事件时退回 `session_meta.timestamp`。 */
  startedAt: number | null;
  endedAt: number | null;
  events: CodexTokenEvent[];
  /** 非空、且看起来是我们关心的记录、但 JSON 解析失败的行数。 */
  invalidLines: number;
  /** 用量记录因缺字段 / 时间戳不可用被丢弃的条数。 */
  skippedUsageRecords: number;
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 有限非负数；缺失、NaN、Infinity、负数都返回 null。 */
function countOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function timestampOf(value: unknown): number | null {
  const text = stringOf(value);
  if (!text) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 一次调用的 usage → 四类计数器。
 *
 * 两处口径必须按 Codex 的真实字段解释，否则会重复计数：
 *
 * 1. **`input_tokens` 含缓存读取**。推导证据：本机 30,278 条记录实测
 *    `total_tokens === input_tokens + output_tokens` 恒成立，且
 *    `cached_input_tokens <= input_tokens`——`total` 里没有为缓存单列一项，
 *    所以缓存只是 `input_tokens` 的子集，不是并列项。Claude 的 `SessionUsage`
 *    契约是 `input` **不含** cache，因此这里做减法：
 *
 *        input = input_tokens - cached_input_tokens
 *        cacheRead = cached_input_tokens
 *
 *    否则 `input + cacheRead` 会把同一批 token 加两遍，进而按 input 价重复
 *    计费，上下文水位也会虚高。
 *
 * 2. **`reasoning_output_tokens` 含在 `output_tokens` 里**（OpenAI o 系列
 *    的字段形状：reasoning 是 completion 的拆分）。本机实测
 *    `reasoning_output_tokens <= output_tokens` 恒成立；再单独加一次会让
 *    output 翻倍。这里只取 `output_tokens` 原值，从不读 reasoning。
 *
 * `cache_write_input_tokens` 按 Codex 的字段原样单列为 cacheCreation（本机
 * 始终为 0，未见与 input 的包含关系证据，不做扣减）。**这是一个假设**：未来
 * 若实测到它确实包含在 `input_tokens` 内，需要重新定案并补减法；在拿到证据
 * 之前，不扣减最多让 cacheCreation 单独计一次，扣了却会让 input 无条件偏小。
 *
 * 异常数据（`cached_input_tokens > input_tokens`）下把非缓存输入夹到 0：
 * 负数会污染合计、成本与上下文读数。缺失计数器按 0（与 `SessionUsage` 的
 * 「缺省即零」一致）；四个都缺失时返回 null，由调用方丢弃该条。
 */
function usageOf(raw: JsonRecord): CodexTokenEvent["usage"] | null {
  const inputRaw = countOf(raw.input_tokens);
  const cached = countOf(raw.cached_input_tokens);
  const cacheWrite = countOf(raw.cache_write_input_tokens);
  const output = countOf(raw.output_tokens);
  if (inputRaw === null && cached === null && cacheWrite === null && output === null) {
    return null;
  }

  const inputIncludingCache = inputRaw ?? 0;
  const cacheRead = cached ?? 0;

  return {
    // clamp 而不是直接相减：字段坏掉时宁可把非缓存输入报 0，也不出负数。
    inputTokens: Math.max(0, inputIncludingCache - cacheRead),
    outputTokens: output ?? 0,
    cacheCreationTokens: cacheWrite ?? 0,
    cacheReadTokens: cacheRead
  };
}

type ParseState = {
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  sessionMetaTimestamp: number | null;
  currentModel: string | null;
  models: string[];
  events: CodexTokenEvent[];
  invalidLines: number;
  skippedUsageRecords: number;
};

function createState(): ParseState {
  return {
    sessionId: null,
    cwd: null,
    gitBranch: null,
    sessionMetaTimestamp: null,
    currentModel: null,
    models: [],
    events: [],
    invalidLines: 0,
    skippedUsageRecords: 0
  };
}

/**
 * 快速预筛。真实日志里约 88% 的行是消息 / reasoning / 工具输出，单行可达
 * 数十 KB；我们只关心三类记录，而它们的 `type` 值在 JSON 文本里一定以
 * `"<type>"` 字面量出现。不含这三个标记的行直接跳过——连 JSON.parse 都不做，
 * 消息对象不会被分配，隐私面也因此更小。正文里恰好出现同名字符串只会造成
 * 一次多余的解析，不会被漏读。
 */
const RELEVANT_TYPE_MARKERS = [
  '"session_meta"',
  '"turn_context"',
  '"token_usage_record"'
] as const;

function mayBeRelevant(line: string): boolean {
  return RELEVANT_TYPE_MARKERS.some((marker) => line.includes(marker));
}

/**
 * 消费一行。同步 / 异步两个入口共用这一份逻辑——口径只有一处，不会因为
 * 「大文件走异步版」而漂移。
 */
function consumeLine(state: ParseState, rawLine: string): void {
  const line = rawLine.trim();
  if (!line || !mayBeRelevant(line)) return;

  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    state.invalidLines += 1;
    return;
  }
  if (!isRecord(event)) {
    state.invalidLines += 1;
    return;
  }

  const type = typeof event.type === "string" ? event.type : "";
  // 真实日志把业务字段放在 payload 下；为兼容早期/别处样本，缺失时退回顶层。
  const payload = isRecord(event.payload) ? event.payload : event;

  if (type === "session_meta") {
    state.sessionMetaTimestamp ??=
      timestampOf(event.timestamp) ?? timestampOf(payload.timestamp);
    state.sessionId ??=
      stringOf(payload.session_id) ?? stringOf(payload.id) ?? stringOf(payload.sessionId);
    state.cwd ??= stringOf(payload.cwd);
    const git = isRecord(payload.git) ? payload.git : isRecord(event.git) ? event.git : {};
    state.gitBranch ??= stringOf(git.branch) ?? stringOf(payload.gitBranch);
    return;
  }

  if (type === "turn_context") {
    const model = stringOf(payload.model) ?? stringOf(event.model);
    if (model) {
      state.currentModel = model;
      if (!state.models.includes(model)) state.models.push(model);
    }
    // session_meta 缺失时，turn_context.cwd 仍是可用的工作目录。
    state.cwd ??= stringOf(payload.cwd);
    return;
  }

  if (type !== "token_usage_record") return;

  const usagePayload = isRecord(payload.usage) ? payload.usage : null;
  if (!usagePayload) {
    state.skippedUsageRecords += 1;
    return;
  }
  const timestamp = timestampOf(event.timestamp) ?? timestampOf(payload.timestamp);
  if (timestamp === null) {
    state.skippedUsageRecords += 1;
    return;
  }
  const usage = usageOf(usagePayload);
  if (!usage) {
    state.skippedUsageRecords += 1;
    return;
  }

  state.events.push({ timestamp, model: state.currentModel, usage });
}

function finish(state: ParseState): CodexRollout {
  let startedAt = state.sessionMetaTimestamp;
  let endedAt = state.sessionMetaTimestamp;
  if (state.events.length > 0) {
    startedAt = state.events.reduce(
      (min, event) => Math.min(min, event.timestamp),
      state.events[0]!.timestamp
    );
    endedAt = state.events.reduce(
      (max, event) => Math.max(max, event.timestamp),
      state.events[0]!.timestamp
    );
  }

  return {
    sessionId: state.sessionId,
    cwd: state.cwd,
    gitBranch: state.gitBranch,
    models: state.models,
    startedAt,
    endedAt,
    events: state.events,
    invalidLines: state.invalidLines,
    skippedUsageRecords: state.skippedUsageRecords
  };
}

/**
 * 解析一份 Codex rollout 文本。纯函数，不碰文件系统、不联网。
 *
 * 只消费 `session_meta` / `turn_context` / `token_usage_record`；其余类型
 * （含 `event_msg`、`response_item`、`world_state`、`compacted`…）直接忽略。
 */
export function parseCodexRollout(text: string): CodexRollout {
  const state = createState();
  for (const rawLine of text.split(/\r?\n/)) consumeLine(state, rawLine);
  return finish(state);
}

/**
 * 异步版本：本机真实日志最大单文件超过 100 MB，同步解析会把主线程按住
 * 数秒。按 `YieldBudget`（8ms）让出，逻辑与同步版共享 `consumeLine`。
 */
export async function parseCodexRolloutAsync(text: string): Promise<CodexRollout> {
  const state = createState();
  const budget = new YieldBudget();
  for (const rawLine of text.split(/\r?\n/)) {
    consumeLine(state, rawLine);
    if (budget.expired()) {
      await yieldToMain();
      budget.reset();
    }
  }
  return finish(state);
}
