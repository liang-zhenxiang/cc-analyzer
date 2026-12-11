import type { SessionRecord } from "./types";

/**
 * 「等用户输入」不算失败（Issue #146 口径）。排除是白名单文本规则，仅此一条：
 * AskUserQuestion 的拒绝文案是平台固定文案，可靠；其他工具的语义拒绝（若出现）
 * v1 不猜。
 *
 * 投影（Issue #455）不落 `toolResult` 正文，因此在投影时把这条判定折成一个
 * 布尔字段 `waitRejection`；两条路径共用本函数，错误聚合与项目记忆不会
 * 因为「正文在不在」而数出不同的失败数。
 */

export const WAIT_TOOL_NAME = "AskUserQuestion";
export const WAIT_REJECTION_TEXT = "user doesn't want to proceed";

export function isWaitRejectionRecord(
  record: Pick<SessionRecord, "toolName" | "toolResult" | "waitRejection">
): boolean {
  if (record.waitRejection === true) return true;
  return (
    record.toolName === WAIT_TOOL_NAME &&
    (record.toolResult ?? "").includes(WAIT_REJECTION_TEXT)
  );
}
