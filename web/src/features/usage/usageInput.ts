import type { SessionMeta } from "../sessions/metadataCache";
import type { ParsedSession } from "../sessions/types";
import type { ClaudeProjection } from "../sessions/parseJsonlProjection";
import type { UsageSessionInput } from "./usageAggregations";
import { extractErrorEvents } from "./errorStats";
import { extractToolCalls } from "./toolCensus";
import { extractFileFacts } from "./projectFootprint";

/**
 * 一个 Claude 会话在用量扫描里贡献的逐会话体检数字（H9）。
 *
 * 与 `UsageSessionInput` 分开：体检统计的是**读到了什么**（含空会话的
 * 截断/警告），而 `inputs` 只收有记录的会话。`sessions` 由扫描累计器自己
 * 加，不在这里重复。两者必须在同一趟解析里产出，否则体检单会描述另一份数据。
 */
export type SessionUsageHealth = {
  records: number;
  unmatchedToolUses: number;
  warnings: number;
  unparsableLines: number;
  missingUsage: number;
};

export function sessionUsageHealthOf(parsed: ParsedSession): SessionUsageHealth {
  return {
    records: parsed.records.length,
    unmatchedToolUses: parsed.unmatchedToolUses.length,
    warnings: parsed.warnings.length,
    // 截断行的既有口径：parseCoverage.unparsableLines（读不进来的行 =
    // 文件被外接截断 / 写坏的那部分）。coverage 缺省（旧缓存）时按 0。
    unparsableLines: parsed.parseCoverage?.unparsableLines ?? 0,
    missingUsage: parsed.records.filter(
      (record) => record.kind === "assistant" && record.usage === undefined
    ).length
  };
}

/**
 * 把一份完整解析结果折成用量页真正消费的输入。
 *
 * 抽成纯函数而不是散在扫描循环里：字段清单只有一处，后续任何缓存/投影
 * 方案都必须与它对齐，否则两条路径迟早会漂移出两种口径。
 */
export function usageInputFromParsed(
  parsed: ParsedSession,
  session: SessionMeta
): UsageSessionInput {
  return {
    records: parsed.records,
    projectLabel: session.projectLabel,
    projectPath: session.cwd,
    // 标签中心按同一路径关联本机备注（Issue #551）；既有聚合不读它。
    sessionPath: session.path,
    // 压缩面板（J3）逐会话读事件；SessionMeta 让 top3 行能重开会话。
    compactEvents: parsed.compactEvents ?? [],
    // 错误聚合（N1）同趟提取：事件 + 逐日分母，纯函数无 IO；
    // 在这里产出（而不是解析层），缓存命中的会话同样携带。
    errorExtract: extractErrorEvents(parsed, session),
    // 工具普查（N3）同趟提取（含 sidechain 行），同上不进解析缓存。
    toolCalls: extractToolCalls(parsed),
    // 文件足迹（F7）复用「改动文件」的提取口径，同样在扫描里做，
    // 缓存命中的会话也照样携带。
    fileFacts: extractFileFacts(parsed),
    // 分支与 PR 成本归因（Issue #415）：pr-link 在解析层消费，
    // 这里只把结果带进扫描输入；既有聚合不读它。
    prLinks: parsed.prLinks ?? [],
    // 请求固定开销（Issue #420）：解析层已把形状原文量完丢弃，
    // 这里只带走计数、分类、工具名与 hash。
    setupTax: parsed.setupTax,
    // 成本口径分层（Issue #422）：解析层取文件顺序里最后一条有效
    // 快照，既有聚合不读它；窗口级聚合单独消费。
    costState: parsed.costState,
    costStateUnreadable: parsed.costStateUnreadable,
    session
  };
}

/**
 * 投影的体检数字。投影里的 `health` 是解析时同一趟数出来的六项，缓存命中
 * 也不会变成另一套口径。
 */
export function sessionUsageHealthOfProjection(
  projection: ClaudeProjection
): SessionUsageHealth {
  return { ...projection.health };
}

/**
 * 把一份**纯数字投影**折成用量页输入（Issue #455 第一段）。
 *
 * 与 `usageInputFromParsed` 的唯一差别是 `fileFacts`：文件足迹需要
 * `toolInput` / `structuredResult` 里的路径，而投影不落路径，所以第一段
 * 不提供它——实验室里的文件足迹面板在第二段回填前保持等待态，而不是把
 * 「没有路径」显示成「没有文件活动」。
 *
 * 其余派生（错误事件、工具调用、压缩事件、PR 链接、固定开销、成本快照）
 * 全部与完整解析同源：它们只吃数值与分类，投影已经把需要的字段带齐。
 */
export function usageInputFromProjection(
  projection: ClaudeProjection,
  session: SessionMeta
): UsageSessionInput {
  return {
    records: projection.records,
    projectLabel: projection.projectLabel ?? session.projectLabel,
    // 与 `usageInputFromParsed` 同一来源：项目的展示路径取扫描元数据，
    // 而不是记录里的 cwd——两条路径的 `projectPath` 必须逐位相同。
    projectPath: session.cwd,
    // 与完整解析路径同源：两条路径的会话路径必须逐位相同（Issue #551）。
    sessionPath: session.path,
    compactEvents: projection.compactEvents,
    errorExtract: extractErrorEvents(projection, session),
    toolCalls: extractToolCalls(projection),
    // fileFacts 刻意缺席：路径不落盘（见上方注释）。
    prLinks: projection.prLinks,
    setupTax: projection.setupTax,
    costState: projection.costState,
    costStateUnreadable: projection.costStateUnreadable,
    session
  };
}
