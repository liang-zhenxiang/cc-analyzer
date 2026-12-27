import { basename } from "../../lib/path";
import type { CodexRollout } from "../sessions/parseCodexRollout";
import type { SessionRecord } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";

/**
 * Codex rollout → 仪表盘输入（Issue #445）。
 *
 * 每条 `token_usage_record` 合成为一条 `kind: "assistant"` 的 `SessionRecord`：
 * 聚合层只认 `usage` / `timestamp` / `model`，因此既有的
 * `aggregateRange`、日历、成本与项目归因**无需第二套聚合**就能工作。
 *
 * 隐私：合成记录的 `text` 恒为空、`raw` 恒为 null——Codex 的消息、reasoning
 * 与工具输出在解析阶段就没被读进来，这里也没有任何原文可带。
 */

/** cwd 取不到时给一个显式名字，而不是空标签（空标签会从项目榜里消失）。 */
export const CODEX_UNKNOWN_PROJECT = "Codex";

/**
 * 项目标签与 Claude 侧 `formatProjectPath(label, cwd)` 的展示口径一致：
 * 取 cwd 的末段。Claude 的 `projectLabel` 是编码后的目录名，Codex 没有
 * 编码目录，直接用 basename 即可。
 */
export function codexProjectLabel(cwd: string | null): string {
  const name = cwd ? basename(cwd) : "";
  return name || CODEX_UNKNOWN_PROJECT;
}

/**
 * 把一份 rollout 适配成 `UsageSessionInput`。没有任何用量事件时返回 null
 * ——空白会话不该冒充一个「0 token 的项目」进入榜单。
 *
 * `sessionPath`（Issue #551）是可选的 rollout 文件路径：只用于把 Codex
 * 会话关联回按同一路径存的本机备注 / 标签，不参与任何聚合，也不进 DOM。
 */
export function codexRolloutToUsageInput(
  rollout: CodexRollout,
  sessionPath?: string
): UsageSessionInput | null {
  if (rollout.events.length === 0) return null;

  const sessionKey = rollout.sessionId ?? "codex";
  const records: SessionRecord[] = rollout.events.map((event, index) => {
    const id = `${sessionKey}:${index}`;
    return {
      id,
      fullId: id,
      kind: "assistant",
      timestamp: event.timestamp,
      // 单次调用的时长不是时间跨度：用 0 而不是猜测相邻事件差。
      durationMs: 0,
      ...(event.model ? { model: event.model } : {}),
      text: "",
      isError: false,
      usage: {
        inputTokens: event.usage.inputTokens,
        outputTokens: event.usage.outputTokens,
        cacheCreationTokens: event.usage.cacheCreationTokens,
        cacheReadTokens: event.usage.cacheReadTokens
      },
      raw: null
    };
  });

  return {
    records,
    projectLabel: codexProjectLabel(rollout.cwd),
    ...(rollout.cwd ? { projectPath: rollout.cwd } : {}),
    ...(sessionPath ? { sessionPath } : {}),
    source: "codex"
  };
}
