import type { FsBridge } from "../../api/types";
import type { CodexRollout, CodexTokenEvent } from "../sessions/parseCodexRollout";
import { PersistedParseCache } from "../sessions/persistedParseCache";

/**
 * Codex rollout 解析结果的磁盘缓存（Issue #454 第一步）。
 *
 * 与 Claude 不同，`CodexRollout` 里**没有消息正文**：解析层只保留
 * `session_meta` / `turn_context` / `token_usage_record` 三类记录的数字、
 * 模型名与路径。因此它可以整份落盘，不需要再做一次投影。
 *
 * 条目按文件 `mtime + size` 校验；版本不符整体丢弃；坏 JSON 当空缓存。
 *
 * **版本号跟着解析口径走**：`parseCodexRollout` / `codexRolloutToUsageInput`
 * 的语义一旦变化（字段解释、扣减规则、模型归属），必须同时把
 * `CODEX_PARSE_CACHE_VERSION` 进位——否则旧缓存会以「新代码 + 旧口径」
 * 的方式静默沿用。
 */
export const CODEX_PARSE_CACHE_FILE = "codex-parse-cache-v1.json";
export const CODEX_PARSE_CACHE_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item): item is string => typeof item === "string") ? [...value] : undefined;
}

function normalizeEvent(value: unknown): CodexTokenEvent | null {
  if (!isRecord(value) || !isRecord(value.usage)) return null;
  const timestamp = finiteNumber(value.timestamp);
  const model = nullableString(value.model);
  const inputTokens = nonNegativeNumber(value.usage.inputTokens);
  const outputTokens = nonNegativeNumber(value.usage.outputTokens);
  const cacheCreationTokens = nonNegativeNumber(value.usage.cacheCreationTokens);
  const cacheReadTokens = nonNegativeNumber(value.usage.cacheReadTokens);
  if (
    timestamp === undefined ||
    model === undefined ||
    inputTokens === undefined ||
    outputTokens === undefined ||
    cacheCreationTokens === undefined ||
    cacheReadTokens === undefined
  ) {
    return null;
  }
  return {
    timestamp,
    model,
    usage: { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens }
  };
}

/**
 * 把磁盘上的 `unknown` 收窄成 `CodexRollout`。任何一条事件不合法就丢弃
 * 整条缓存——半份 rollout 会让用量读数偏小，而重扫一次永远是对的。
 */
export function normalizeCodexRollout(value: unknown): CodexRollout | null {
  if (!isRecord(value)) return null;

  const sessionId = nullableString(value.sessionId);
  const cwd = nullableString(value.cwd);
  const gitBranch = nullableString(value.gitBranch);
  const models = stringList(value.models);
  const startedAt = value.startedAt === null ? null : finiteNumber(value.startedAt);
  const endedAt = value.endedAt === null ? null : finiteNumber(value.endedAt);
  const invalidLines = nonNegativeNumber(value.invalidLines);
  const skippedUsageRecords = nonNegativeNumber(value.skippedUsageRecords);
  if (
    sessionId === undefined ||
    cwd === undefined ||
    gitBranch === undefined ||
    models === undefined ||
    startedAt === undefined ||
    endedAt === undefined ||
    invalidLines === undefined ||
    skippedUsageRecords === undefined ||
    !Array.isArray(value.events)
  ) {
    return null;
  }

  const events: CodexTokenEvent[] = [];
  for (const rawEvent of value.events) {
    const event = normalizeEvent(rawEvent);
    if (!event) return null;
    events.push(event);
  }

  return {
    sessionId,
    cwd,
    gitBranch,
    models,
    startedAt,
    endedAt,
    events,
    invalidLines,
    skippedUsageRecords
  };
}

export function createCodexParseCache(fs: FsBridge): PersistedParseCache<CodexRollout> {
  return new PersistedParseCache(fs, {
    fileName: CODEX_PARSE_CACHE_FILE,
    version: CODEX_PARSE_CACHE_VERSION,
    normalizeValue: normalizeCodexRollout
  });
}

/**
 * 按 `bridges.fs` 的实例身份复用同一个缓存：生产里只有一个桥，测试里每个
 * 用例构造自己的假桥——后者不会看到前者的条目。同一宿主上的多次挂载共享
 * 内存条目，不必每次重新读磁盘。
 */
const registry = new WeakMap<FsBridge, PersistedParseCache<CodexRollout>>();

export function codexParseCacheFor(fs: FsBridge): PersistedParseCache<CodexRollout> {
  const existing = registry.get(fs);
  if (existing) return existing;
  const created = createCodexParseCache(fs);
  registry.set(fs, created);
  return created;
}

/**
 * 清空 Codex 解析缓存（Issue #510）：内存与磁盘一起清。
 *
 * 与 Claude 投影缓存同一约定：未加载过的实例也要把磁盘写回合法空结构，
 * 返回值表示磁盘是否真的写成功。
 */
export async function clearCodexParseCache(fs: FsBridge): Promise<boolean> {
  return codexParseCacheFor(fs).clear();
}
