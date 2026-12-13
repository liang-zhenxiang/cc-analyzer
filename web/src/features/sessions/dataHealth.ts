/**
 * 数据体检（H9，Round HH）：把「这批日志读得干不干净」折成一张体检单。
 *
 * 口径立场：本模块**只做口径与评级，不做任何扫描或解析**——五个数字
 * （会话数、记录数、未配对数、截断行、解析警告、缺 usage 记录）全部由
 * 调用方从扫描与解析层拿来。这里回答的唯一问题是：这些数字合在一起，
 * 应该给用户亮绿灯（优）、黄灯（良）还是红灯（关注）。
 *
 * Claude 检查项（五项，各占 20 分）：
 * ① 截断行 = 0 —— 文件被外接截断（进程被杀、磁盘满）会丢尾部记录，
 *    数量非零时后面的比率都建立在残缺数据上，所以它是硬门槛。
 * ② 未配对 tool_result 占比 < 1% —— 少量未配对是正常磨损（会话续写、
 *    工具结果跨文件），占比高说明解析层漏了大块配对。
 * ③ 解析警告 = 0 —— parseJsonlText 的 warnings 数组长度（非对象事件、
 *    缺时间戳等）。警告意味着有行读不进来，属于数据缺口。
 * ④ 缺 usage 的 assistant 记录占比 < 5% —— 与 replayModel 的
 *    eventsWithoutUsage 同口径思想：没有 usage 读数的事件不折成零，
 *    而是被数出来单独示警。
 * ⑤ 会话数 > 0 —— 空数据不是「健康」，是无从谈起；体检单要明说。
 *
 * 比率裁决：题目写「占比 < 1% / < 5%」，边界值（正好 1%、正好 5%）
 * **判挂**——检查的名字是「低于阈值」，贴着上限过关等于把噪声当正常；
 * 判挂的口径与 advice 文案都按「≥ 阈值即挂」写死，测试钉同一条。
 *
 * 分母护栏：totalRecords = 0 时占比一律按 0 处理（0/0 不是 1，是「没有
 * 数据可算」），此时 ②④ 只能跟着 ⑤（会话数）一起给出结论。
 *
 * 评分与评级：score = 通过项 / 5 × 100，去尾到整十（Math.floor(x/10)*10，
 * 79 分不算 80——「差一分就优」不构成放宽的理由）；grade：≥80 优、
 * ≥60 良、否则关注。
 *
 * advice 只给未通过项，中文一句话、不带命令行——用户是 GUI 使用者，
 * 让他「去终端跑 xxx」等于没说。
 *
 * 来源分区（Issue #457）：本模块同时给出两套**互不混算**的口径——
 * `dataHealthReport` 判 Claude 日志（六项，分母是记录数），
 * `codexHealthReport` 判 Codex rollout（三项，分母是 token 事件数）。
 * Codex 的模型清单是信息项，不参与评分。两区各自给结论，绝不合并成
 * 一个比率或一个总分。
 */

import type { CodexRollout } from "./parseCodexRollout";
import { priceForModel } from "../usage/pricingSnapshot";

export type HealthInput = {
  /** 扫描到的会话数（>0 才有「体检」可言）。 */
  sessions: number;
  /** 全部会话的记录总数（比率的分母）。 */
  totalRecords: number;
  /** 未配对的 tool_result 记录数（解析层配对失败的残渣）。 */
  unmatchedRecords: number;
  /** 文件尾部截断的行数（进程被杀 / 磁盘满留下的残行）。 */
  truncatedLines: number;
  /** parseJsonlText 收集的解析警告条数。 */
  parseWarnings: number;
  /** 没有 usage 读数的 assistant 记录数（eventsWithoutUsage 同思想）。 */
  missingUsage: number;
};

export type HealthCheck = {
  /** 稳定 id，界面层用它做 key / probe，不参与文案。 */
  id: string;
  /** 检查项中文名（界面直接展示）。 */
  label: string;
  /** 是否通过。 */
  pass: boolean;
  /** 实际读数的中文一句话（如「3 条 · 占 1.2%」），通过的项也是它。 */
  actual: string;
  /** 未通过时的建议（中文一句话，不带命令行）。 */
  advice?: string;
  /**
   * 信息项：只展示、不参与评分，也不因读数非零判挂。
   * Codex 的「未收录定价模型」就是这一类——第三方模型本来未必在定价表里，
   * 把它算成失败会让体检单对正常用法报警。
   */
  info?: boolean;
};

export type HealthReport = {
  /** 三档评级。 */
  grade: "优" | "良" | "关注";
  /** 0–100 整十分数。 */
  score: number;
  /** 该来源的检查项（Claude 五项判定；Codex 三项判定 + 一项信息）。 */
  checks: HealthCheck[];
};

/**
 * Codex rollout 的体检输入（Issue #457）。口径与 Claude 的六项**不可互换**：
 * 这里的分母是 token 事件数，不是会话记录数；文件可读性与坏行也各有含义。
 *
 * 数据来源是扫描趟（或体检浮层打开时从解析缓存现算）；缓存未命中的
 * 文件会补读一次 token 记录行，但体检单描述的仍是「这次实际读到的东西」。
 */
export type CodexHealthInput = {
  /** 列到的 Codex rollout 文件数（`~/.codex/sessions` 下的 `.jsonl`）。 */
  files: number;
  /** 本次有解析读数的文件数（缓存命中 + 本次解析）。 */
  inspectedFiles: number;
  /** 本次扫描命中解析缓存的文件数。 */
  cacheHits: number;
  /** 解析出的 token 事件数（Codex 区比率的唯一分母）。 */
  tokenEvents: number;
  /** JSON 解析失败 / 不是对象的事件行数。 */
  invalidLines: number;
  /** 因缺 usage 字段或时间戳不可用被丢弃的用量记录数。 */
  skippedUsageRecords: number;
  /** 读不动的文件数（权限、文件被占用等）。 */
  unreadableFiles: number;
  /** 出现过的模型名，去重保序。 */
  models: string[];
};

/** 两区体检输入的完整快照；两区各自判定，不合并。 */
export type HealthSnapshot = {
  claude: HealthInput;
  codex: CodexHealthInput;
};

export function emptyCodexHealthInput(): CodexHealthInput {
  return {
    files: 0,
    inspectedFiles: 0,
    cacheHits: 0,
    tokenEvents: 0,
    invalidLines: 0,
    skippedUsageRecords: 0,
    unreadableFiles: 0,
    models: []
  };
}

export function emptyHealthSnapshot(): HealthSnapshot {
  return {
    claude: {
      sessions: 0,
      totalRecords: 0,
      unmatchedRecords: 0,
      truncatedLines: 0,
      parseWarnings: 0,
      missingUsage: 0
    },
    codex: emptyCodexHealthInput()
  };
}

/**
 * 把一份已解析的 rollout 计入 Codex 体检累计器。
 *
 * 扫描与「打开体检浮层时从缓存现算」共用这一处，避免两条路径对
 * invalidLines / skippedUsageRecords 的口径漂移。
 */
export function addCodexRolloutToHealth(
  input: CodexHealthInput,
  rollout: CodexRollout
): void {
  input.tokenEvents += rollout.events.length;
  input.invalidLines += rollout.invalidLines;
  input.skippedUsageRecords += rollout.skippedUsageRecords;
  for (const model of rollout.models) {
    if (!input.models.includes(model)) input.models.push(model);
  }
}

/** 占比阈值（判挂口径：**≥ 阈值即挂**，见文件头说明）。 */
const UNMATCHED_LIMIT = 0.01;
const MISSING_USAGE_LIMIT = 0.05;

/** 占比百分数文本：一位小数去尾（1.25% 写 1.2%，0 显示 0%）。 */
function pctText(ratio: number): string {
  return `${(Math.floor(ratio * 1000) / 10).toString()}%`;
}

export function dataHealthReport(input: HealthInput): HealthReport {
  // 分母护栏：没有记录时占比按 0 算（0/0 不是 1），结论交给「会话数」项。
  const denominator = input.totalRecords > 0 ? input.totalRecords : 0;
  const unmatchedRatio = denominator > 0 ? input.unmatchedRecords / denominator : 0;
  const missingUsageRatio = denominator > 0 ? input.missingUsage / denominator : 0;

  const checks: HealthCheck[] = [
    {
      id: "truncated-lines",
      label: "无截断行",
      pass: input.truncatedLines === 0,
      actual:
        input.truncatedLines === 0
          ? "无截断行"
          : `${input.truncatedLines} 行 · 文件尾部可能缺记录`,
      advice:
        input.truncatedLines === 0
          ? undefined
          : "有会话文件在写入中途被截断，尾部记录已丢失；这类数据只能不完整地读，重要结论别只依赖这一窗。"
    },
    {
      id: "unmatched-ratio",
      label: "未配对工具结果占比低于 1%",
      pass: unmatchedRatio < UNMATCHED_LIMIT,
      actual:
        input.unmatchedRecords === 0
          ? "无未配对记录"
          : `${input.unmatchedRecords} 条 · 占 ${pctText(unmatchedRatio)}`,
      advice:
        unmatchedRatio < UNMATCHED_LIMIT
          ? undefined
          : "未配对的工具结果偏多，多发生在会话被续写或拆分成多个文件时；若数字持续增长，可检查日志目录是否漏扫了上游文件。"
    },
    {
      id: "parse-warnings",
      label: "无解析警告",
      pass: input.parseWarnings === 0,
      actual:
        input.parseWarnings === 0
          ? "无解析警告"
          : `${input.parseWarnings} 条警告`,
      advice:
        input.parseWarnings === 0
          ? undefined
          : "有日志行解析失败（非对象事件、缺时间戳等）；少量警告可忽略，大量出现说明日志格式与解析器预期不符。"
    },
    {
      id: "missing-usage",
      label: "缺 usage 的助手消息占比低于 5%",
      pass: missingUsageRatio < MISSING_USAGE_LIMIT,
      actual:
        input.missingUsage === 0
          ? "无缺 usage 记录"
          : `${input.missingUsage} 条 · 占 ${pctText(missingUsageRatio)}`,
      advice:
        missingUsageRatio < MISSING_USAGE_LIMIT
          ? undefined
          : "不少助手消息没有 token 读数（多见于旧版本日志或中转服务）；这些记录不折算成零，成本与用量图会标注「部分未知」。"
    },
    {
      id: "has-sessions",
      label: "至少有一个会话",
      pass: input.sessions > 0,
      actual: input.sessions > 0 ? `${input.sessions} 个会话` : "没有会话",
      advice:
        input.sessions > 0
          ? undefined
          : "还没有读到任何会话；先选择 Claude 的日志目录并完成一次扫描，体检单才有对象。"
    }
  ];

  return reportOf(checks);
}

/**
 * 从检查项算出评级。信息项（`info`）不参与分母——否则「未收录定价的模型」
 * 会把一个正常用法的 Codex 区拖成「关注」。
 */
function reportOf(checks: HealthCheck[]): HealthReport {
  const scored = checks.filter((check) => !check.info);
  const passed = scored.filter((check) => check.pass).length;
  // 去尾到整十：79 分不进位到 80——「差一分就优」不构成放宽理由。
  const score = Math.floor((passed / scored.length) * 100 / 10) * 10;
  const grade: HealthReport["grade"] = score >= 80 ? "优" : score >= 60 ? "良" : "关注";

  return { grade, score, checks };
}

/**
 * Codex 区体检（Issue #457）：三项判定 + 一项信息。
 *
 * 判定口径（全部零容忍，与 Claude 的截断行 / 解析警告同一条立场：
 * 坏数据不该因为「占比小」就当作正常）：
 * ① 文件全部可读 —— 读不动的文件其内容不会进入任何结论；
 * ② 无无效行 —— JSON 解析失败的行等于数据缺口；
 * ③ 无跳过的用量记录 —— 缺字段 / 时间戳的用量读数被丢弃，成本会偏小。
 *
 * 信息项：模型定价覆盖。Codex 的第三方模型本来未必在定价表里，所以只
 * 展示「哪些模型没有价格」，不判挂、不算分。
 *
 * 分母各自独立：Codex 区的跳过率分母是「token 事件 + 跳过记录」，
 * 与 Claude 区的记录数没有任何关系；本函数也不产出跨来源的合并比率。
 */
export function codexHealthReport(input: CodexHealthInput): HealthReport {
  const attemptedUsageRecords = input.tokenEvents + input.skippedUsageRecords;
  // 自定义价（Issue #487）也算「有价格」：只列两者都没有的模型。
  const unpriced = input.models.filter((model) => priceForModel(model) === null);

  const checks: HealthCheck[] = [
    {
      id: "codex-readable-files",
      label: "Codex 文件全部可读",
      pass: input.unreadableFiles === 0,
      actual:
        input.unreadableFiles === 0
          ? `${input.files} 个文件全部可读`
          : `${input.unreadableFiles} / ${input.files} 个文件不可读`,
      advice:
        input.unreadableFiles === 0
          ? undefined
          : "有 Codex 会话文件读取失败（权限不足或文件被占用）；这些文件的内容没有计入体检，用量读数也可能偏小。"
    },
    {
      id: "codex-invalid-lines",
      label: "无无效行",
      pass: input.invalidLines === 0,
      actual:
        input.invalidLines === 0
          ? "无无效行"
          : `${input.invalidLines} 行无法解析`,
      advice:
        input.invalidLines === 0
          ? undefined
          : "有 Codex 日志行不是合法 JSON（多见于写入中途被截断）；坏行已跳过，对应时间段的用量不会进入统计。"
    },
    {
      id: "codex-skipped-usage",
      label: "用量记录没有被跳过",
      pass: input.skippedUsageRecords === 0,
      actual:
        input.skippedUsageRecords === 0
          ? `${input.tokenEvents} 条用量记录全部可用`
          : `${input.skippedUsageRecords} 条被跳过 · 占 ${
              attemptedUsageRecords > 0
                ? pctText(input.skippedUsageRecords / attemptedUsageRecords)
                : "0%"
            }（分母 ${attemptedUsageRecords} 条）`,
      advice:
        input.skippedUsageRecords === 0
          ? undefined
          : "有 Codex 用量记录缺少 usage 字段或可用时间戳而被丢弃；少量可忽略，持续出现说明日志格式与解析器预期不符。"
    },
    {
      id: "codex-model-pricing",
      label: "模型定价覆盖",
      pass: true,
      info: true,
      actual:
        input.models.length === 0
          ? "未读到模型名"
          : `${input.models.length} 个模型 · ${unpriced.length} 个未收录定价${
              unpriced.length > 0 ? `（${unpriced.join("、")}）` : ""
            }`
    }
  ];

  return reportOf(checks);
}
