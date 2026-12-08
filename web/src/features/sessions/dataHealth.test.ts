import { describe, expect, it } from "vitest";
import {
  addCodexRolloutToHealth,
  codexHealthReport,
  dataHealthReport,
  emptyCodexHealthInput,
  type CodexHealthInput
} from "./dataHealth";
import type { CodexRollout } from "./parseCodexRollout";

/** 全绿的基准输入：五项全过、score 100、grade 优。 */
const HEALTHY = {
  sessions: 3,
  totalRecords: 1000,
  unmatchedRecords: 0,
  truncatedLines: 0,
  parseWarnings: 0,
  missingUsage: 0
};

/** Codex 区全绿的基准：一个可读文件、两条 token 事件、模型名未收录定价。 */
const CODEX_HEALTHY: CodexHealthInput = {
  files: 1,
  inspectedFiles: 1,
  cacheHits: 0,
  tokenEvents: 2,
  invalidLines: 0,
  skippedUsageRecords: 0,
  unreadableFiles: 0,
  models: ["gpt-5-codex"]
};

describe("dataHealth", () => {
  it("满分输入 → 五项全过、score 100、grade 优", () => {
    const report = dataHealthReport(HEALTHY);
    expect(report.checks).toHaveLength(5);
    expect(report.checks.every((check) => check.pass)).toBe(true);
    // 通过项不出 advice：没病不开药方。
    expect(report.checks.every((check) => check.advice === undefined)).toBe(true);
    expect(report.score).toBe(100);
    expect(report.grade).toBe("优");
  });

  it("截断行非零 → 单项挂 + advice 在场", () => {
    const report = dataHealthReport({ ...HEALTHY, truncatedLines: 2 });
    const check = report.checks.find((c) => c.id === "truncated-lines");
    expect(check?.pass).toBe(false);
    expect(check?.advice).toBeTruthy();
    // 4/5 过 → 80 分整十，仍是优（80 是优的下界）。
    expect(report.score).toBe(80);
    expect(report.grade).toBe("优");
  });

  it("未配对占比边界：正好 1% 判挂（≥ 阈值即挂），0.99% 过", () => {
    // 10/1000 = 1.00% → 挂。
    const atLimit = dataHealthReport({ ...HEALTHY, totalRecords: 1000, unmatchedRecords: 10 });
    expect(atLimit.checks.find((c) => c.id === "unmatched-ratio")?.pass).toBe(false);
    // 9/1000 = 0.9% → 过。
    const underLimit = dataHealthReport({ ...HEALTHY, totalRecords: 1000, unmatchedRecords: 9 });
    expect(underLimit.checks.find((c) => c.id === "unmatched-ratio")?.pass).toBe(true);
    expect(underLimit.score).toBe(100);
  });

  it("缺 usage 占比边界：正好 5% 判挂，4.9% 过", () => {
    // 50/1000 = 5% → 挂。
    const atLimit = dataHealthReport({ ...HEALTHY, totalRecords: 1000, missingUsage: 50 });
    expect(atLimit.checks.find((c) => c.id === "missing-usage")?.pass).toBe(false);
    // 49/1000 = 4.9% → 过。
    const underLimit = dataHealthReport({ ...HEALTHY, totalRecords: 1000, missingUsage: 49 });
    expect(underLimit.checks.find((c) => c.id === "missing-usage")?.pass).toBe(true);
  });

  it("解析警告非零 → 单项挂；三成通过项时 score 去尾到整十", () => {
    const report = dataHealthReport({
      ...HEALTHY,
      parseWarnings: 7,
      truncatedLines: 1,
      missingUsage: 100 // 10% ≥ 5% 挂
    });
    // 2/5 过 = 40 分。
    expect(report.score).toBe(40);
    expect(report.grade).toBe("关注");
    expect(report.checks.find((c) => c.id === "parse-warnings")?.pass).toBe(false);
  });

  it("score 去尾：99 分场景不存在，但 60/80 边界直接落档", () => {
    // 3/5 过 = 60 → 良（60 是良的下界）。
    const three = dataHealthReport({ ...HEALTHY, truncatedLines: 1, parseWarnings: 1 });
    expect(three.score).toBe(60);
    expect(three.grade).toBe("良");
  });

  it("零会话：会话数项挂、其余比率按 0 分母算不误伤", () => {
    const report = dataHealthReport({
      sessions: 0,
      totalRecords: 0,
      unmatchedRecords: 0,
      truncatedLines: 0,
      parseWarnings: 0,
      missingUsage: 0
    });
    const sessionCheck = report.checks.find((c) => c.id === "has-sessions");
    expect(sessionCheck?.pass).toBe(false);
    expect(sessionCheck?.advice).toContain("扫描");
    // 0/0 不当 1 算：比率项在空数据下全过，不给「占 NaN%」这种话。
    expect(report.checks.find((c) => c.id === "unmatched-ratio")?.pass).toBe(true);
    expect(report.score).toBe(80);
  });

  it("totalRecords 为零但会话非零：比率仍按 0 处理（没有分母就没有占比）", () => {
    const report = dataHealthReport({
      sessions: 2,
      totalRecords: 0,
      unmatchedRecords: 5,
      truncatedLines: 0,
      parseWarnings: 0,
      missingUsage: 3
    });
    // 分母护栏：5 条未配对没有总数可除，占比按 0（不挂），实际读数仍如实展示条数。
    expect(report.checks.find((c) => c.id === "unmatched-ratio")?.pass).toBe(true);
    expect(report.checks.find((c) => c.id === "missing-usage")?.pass).toBe(true);
  });

  it("actual 文案：非零计数给「条数 · 占比」，零计数给「无」", () => {
    const report = dataHealthReport({
      ...HEALTHY,
      totalRecords: 1000,
      unmatchedRecords: 25,
      missingUsage: 125
    });
    expect(report.checks.find((c) => c.id === "unmatched-ratio")?.actual).toBe("25 条 · 占 2.5%");
    expect(report.checks.find((c) => c.id === "missing-usage")?.actual).toBe("125 条 · 占 12.5%");
    expect(report.checks.find((c) => c.id === "truncated-lines")?.actual).toBe("无截断行");
  });
});

describe("codexHealthReport（Issue #457 来源分区）", () => {
  it("三项全过 → 100 分、优；未收录定价的模型只是信息项，不拖分", () => {
    const report = codexHealthReport(CODEX_HEALTHY);
    const scored = report.checks.filter((check) => !check.info);
    expect(scored).toHaveLength(3);
    expect(scored.every((check) => check.pass)).toBe(true);
    expect(report.score).toBe(100);
    expect(report.grade).toBe("优");

    const pricing = report.checks.find((check) => check.id === "codex-model-pricing");
    expect(pricing?.info).toBe(true);
    expect(pricing?.pass).toBe(true);
    // gpt-5-codex 不在 Claude 定价表里：如实列出，但绝不算失败。
    expect(pricing?.actual).toContain("gpt-5-codex");
    expect(pricing?.actual).toContain("1 个未收录定价");
    expect(pricing?.advice).toBeUndefined();
  });

  it("坏行非零 → 该项挂、advice 在场；2/3 过 → 60 分良", () => {
    const report = codexHealthReport({ ...CODEX_HEALTHY, invalidLines: 2 });
    const invalid = report.checks.find((check) => check.id === "codex-invalid-lines");
    expect(invalid?.pass).toBe(false);
    expect(invalid?.advice).toBeTruthy();
    expect(invalid?.actual).toBe("2 行无法解析");
    expect(report.score).toBe(60);
    expect(report.grade).toBe("良");
  });

  it("跳过用量记录非零 → 挂，占比用「事件 + 跳过」作分母（与 Claude 记录数无关）", () => {
    const report = codexHealthReport({
      ...CODEX_HEALTHY,
      tokenEvents: 18,
      skippedUsageRecords: 2
    });
    const skipped = report.checks.find((check) => check.id === "codex-skipped-usage");
    expect(skipped?.pass).toBe(false);
    // 2 / (18 + 2) = 10%。
    expect(skipped?.actual).toBe("2 条被跳过 · 占 10%（分母 20 条）");
    expect(skipped?.advice).toBeTruthy();
  });

  it("不可读文件 → 挂；0 个不可读时通过", () => {
    const failed = codexHealthReport({ ...CODEX_HEALTHY, files: 3, unreadableFiles: 1 });
    const check = failed.checks.find((c) => c.id === "codex-readable-files");
    expect(check?.pass).toBe(false);
    expect(check?.actual).toBe("1 / 3 个文件不可读");
    expect(check?.advice).toBeTruthy();
    expect(failed.score).toBe(60);

    const ok = codexHealthReport({ ...CODEX_HEALTHY, files: 3 });
    expect(ok.checks.find((c) => c.id === "codex-readable-files")?.actual).toBe(
      "3 个文件全部可读"
    );
  });

  it("没有模型名 → 信息项照常展示，不误报定价缺失", () => {
    const report = codexHealthReport({ ...CODEX_HEALTHY, models: [] });
    const pricing = report.checks.find((check) => check.id === "codex-model-pricing");
    expect(pricing?.actual).toBe("未读到模型名");
    expect(pricing?.pass).toBe(true);
    expect(report.score).toBe(100);
  });

  it("累计器：token 事件、坏行、跳过记录与模型去重都来自 rollout", () => {
    const input = emptyCodexHealthInput();
    const rollout = (overrides: Partial<CodexRollout>): CodexRollout => ({
      sessionId: null,
      cwd: null,
      gitBranch: null,
      models: [],
      startedAt: null,
      endedAt: null,
      events: [],
      invalidLines: 0,
      skippedUsageRecords: 0,
      ...overrides
    });
    const event = {
      timestamp: 1,
      model: "gpt-5-codex",
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 }
    };
    addCodexRolloutToHealth(
      input,
      rollout({
        events: [event, event],
        invalidLines: 1,
        skippedUsageRecords: 2,
        models: ["gpt-5-codex", "gpt-5"]
      })
    );
    addCodexRolloutToHealth(
      input,
      rollout({ events: [event], models: ["gpt-5-codex", "o4-mini"] })
    );

    expect(input.tokenEvents).toBe(3);
    expect(input.invalidLines).toBe(1);
    expect(input.skippedUsageRecords).toBe(2);
    // 去重保序：同一模型不因出现在多个文件里而重复。
    expect(input.models).toEqual(["gpt-5-codex", "gpt-5", "o4-mini"]);
  });
});
