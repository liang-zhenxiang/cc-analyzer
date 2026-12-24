import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompactEvent, SessionRecord, SessionUsage } from "../sessions/types";
import type { ErrorSessionFacts } from "./errorStats";
import type { ToolCallFact } from "./toolCensus";
import type { UsageSessionInput } from "./usageAggregations";
import {
  MONTHLY_REPORT_AUTO_KEY,
  MONTHLY_REPORT_WRITE_ERROR,
  buildMonthlyReportMarkdown,
  ensureMonthlyReportAuto,
  monthInfoOf,
  previousMonthOf,
  readMonthlyReportAuto,
  readMonthlyReportMarkdown,
  readMonthlyReportStatus,
  recentMonthlyMonths,
  setMonthlyReportAuto,
  subscribeMonthlyReportAuto,
  writeMonthlyReport,
  type MonthlyMonthInfo
} from "./monthlyReportArchive";

/**
 * 月度报告（Issue #512）的纯逻辑 / 存储用例。
 * 时间一律用 `new Date(年, 月-1, 日, 时, 分)` 构造本地时间，断言按本地自然月口径。
 */

let seq = 0;
function record(timestamp: number, patch: Partial<SessionRecord> = {}): SessionRecord {
  seq += 1;
  return {
    id: `r${seq}`,
    fullId: `r${seq}`,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    ...patch
  };
}

function usage(input: number, output = 0): SessionUsage {
  return { inputTokens: input, outputTokens: output };
}

/** 2026 年本地时间。 */
function at(year: number, month: number, day: number, hour = 10, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute).getTime();
}

function compactEvent(
  atMs: number,
  preTokens: number,
  postTokens: number
): CompactEvent {
  seq += 1;
  return {
    id: `c${seq}`,
    timestamp: atMs,
    trigger: "auto",
    preTokens,
    postTokens,
    droppedTokens: preTokens - postTokens,
    durationMs: null,
    survivedUuids: [],
    summaryText: null,
    summaryUuid: null,
    logicalParentUuid: null
  };
}

const OCT: MonthlyMonthInfo = previousMonthOf(at(2026, 11, 15, 12));

/** 十月主夹具：含月初 / 月末边界、本月与上月记录、以及平行事实的窗口外泄漏。 */
function octoberFixture(): UsageSessionInput[] {
  const octInput: UsageSessionInput = {
    projectLabel: "-Users-secret-private-oct-repo",
    projectPath: "/Users/secret-private/oct-repo",
    toolCalls: [
      { key: { kind: "builtin", toolName: "Bash" }, timestamp: at(2026, 10, 10, 10, 5), sidechain: false },
      // 以下三条在十一月：若 toolCalls 不裁窗口，Bash 会掉到第 2 名、占比变 25%。
      { key: { kind: "builtin", toolName: "Read" }, timestamp: at(2026, 11, 2, 10), sidechain: false },
      { key: { kind: "builtin", toolName: "Read" }, timestamp: at(2026, 11, 2, 10, 1), sidechain: false },
      { key: { kind: "builtin", toolName: "Read" }, timestamp: at(2026, 11, 2, 10, 2), sidechain: false }
    ] satisfies ToolCallFact[],
    compactEvents: [
      compactEvent(at(2026, 10, 10, 12), 100, 40),
      compactEvent(at(2026, 11, 2, 12), 9_000_000, 1)
    ],
    errorExtract: {
      events: [
        {
          kind: "tool",
          timestamp: at(2026, 10, 10, 10, 5),
          toolName: "Bash",
          recordId: "r1",
          path: "/Users/secret-private/oct-repo/a.jsonl",
          projectLabel: "-Users-secret-private-oct-repo",
          preview: "Error: ENOENT: /Users/secret-private/oct-repo/a.ts not found"
        },
        {
          kind: "tool",
          timestamp: at(2026, 11, 2, 10),
          toolName: "Read",
          recordId: null,
          path: "/Users/secret-private/oct-repo/a.jsonl",
          projectLabel: "-Users-secret-private-oct-repo",
          preview: "SECRET_NOV_ERROR"
        }
      ],
      days: new Map([
        [at(2026, 10, 10, 0), { assistantMessages: 1, records: 2, toolCalls: new Map() }],
        [at(2026, 11, 2, 0), { assistantMessages: 1, records: 1, toolCalls: new Map() }]
      ])
    } satisfies ErrorSessionFacts,
    records: [
      // 月初 00:00:00.000 恰好落在左闭区间内。
      record(at(2026, 10, 1, 0, 0), { usage: usage(77), model: "claude-sonnet-4-5-20250929" }),
      record(at(2026, 10, 10, 10, 0), {
        usage: usage(1000),
        model: "claude-sonnet-4-5-20250929",
        text: "SECRET_BODY_123"
      }),
      record(at(2026, 10, 10, 10, 5), {
        kind: "tool",
        toolName: "Bash",
        isError: true,
        toolInput: { command: "SECRET_CMD" },
        toolResult: "SECRET_TOOL_OUTPUT_456"
      }),
      record(at(2026, 10, 12, 9, 0), {
        usage: usage(500),
        model: "claude-sonnet-4-5-20250929"
      }),
      // 次月 1 日 00:00 恰好落在右开区间外。
      record(at(2026, 11, 1, 0, 0), {
        usage: usage(7_777_777),
        model: "claude-opus-4-5-20251101"
      }),
      record(at(2026, 11, 2, 10, 0), {
        usage: usage(9_000_000),
        model: "claude-opus-4-5-20251101",
        text: "SECRET_NOV_BODY"
      }),
      record(at(2026, 9, 30, 23, 59), {
        usage: usage(8_888_888),
        model: "claude-haiku-4-5-20251001"
      })
    ]
  };

  const novOnly: UsageSessionInput = {
    projectLabel: "-Users-secret-private-nov-only-repo",
    projectPath: "/Users/secret-private/nov-only-repo",
    records: [
      record(at(2026, 11, 5, 10), { usage: usage(6_666_666), model: "claude-opus-4-5-20251101" })
    ]
  };

  const sepOnly: UsageSessionInput = {
    projectLabel: "-Users-secret-private-sep-only-repo",
    projectPath: "/Users/secret-private/sep-only-repo",
    records: [
      record(at(2026, 9, 5, 10), { usage: usage(5_555_555), model: "claude-opus-4-5-20251101" })
    ]
  };

  return [octInput, novOnly, sepOnly];
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("previousMonthOf", () => {
  it("返回上一个本地自然月（左闭右开、天数与 YYYY-MM）", () => {
    expect(previousMonthOf(at(2026, 11, 15, 12))).toEqual({
      year: 2026,
      month: 10,
      monthStart: new Date(2026, 9, 1).getTime(),
      monthEnd: new Date(2026, 10, 1).getTime(),
      daysInMonth: 31,
      key: "2026-10"
    });
  });

  it("1 月回首年 12 月", () => {
    const info = previousMonthOf(new Date(2026, 0, 1, 0, 0, 0).getTime());
    expect(info.year).toBe(2025);
    expect(info.month).toBe(12);
    expect(info.daysInMonth).toBe(31);
    expect(info.key).toBe("2025-12");
    expect(info.monthStart).toBe(new Date(2025, 11, 1).getTime());
    expect(info.monthEnd).toBe(new Date(2026, 0, 1).getTime());
  });

  it("闰年 2 月的天数正确，月末最后一毫秒仍归当月", () => {
    const info = previousMonthOf(new Date(2028, 2, 1, 0, 0, 0).getTime());
    expect(info.key).toBe("2028-02");
    expect(info.daysInMonth).toBe(29);

    const lastMoment = previousMonthOf(new Date(2026, 10, 30, 23, 59, 59, 999).getTime());
    expect(lastMoment.key).toBe("2026-10");
  });
});

describe("monthInfoOf", () => {
  it("由年月构造本地自然月信息，key 补零、区间左闭右开", () => {
    expect(monthInfoOf(2026, 10)).toEqual({
      year: 2026,
      month: 10,
      monthStart: new Date(2026, 9, 1).getTime(),
      monthEnd: new Date(2026, 10, 1).getTime(),
      daysInMonth: 31,
      key: "2026-10"
    });
    expect(monthInfoOf(2026, 1).key).toBe("2026-01");
    expect(monthInfoOf(2026, 1).monthStart).toBe(new Date(2026, 0, 1).getTime());
    expect(monthInfoOf(2026, 1).monthEnd).toBe(new Date(2026, 1, 1).getTime());
  });

  it("闰年 2 月按日历分量给出 29 天，平年 28 天", () => {
    expect(monthInfoOf(2028, 2).daysInMonth).toBe(29);
    expect(monthInfoOf(2026, 2).daysInMonth).toBe(28);
  });
});

describe("recentMonthlyMonths", () => {
  it("默认返回最近 12 个已完成自然月，最近月份在前", () => {
    const months = recentMonthlyMonths(at(2026, 11, 15, 12));
    expect(months).toHaveLength(12);
    expect(months.map((month) => month.key)).toEqual([
      "2026-10",
      "2026-09",
      "2026-08",
      "2026-07",
      "2026-06",
      "2026-05",
      "2026-04",
      "2026-03",
      "2026-02",
      "2026-01",
      "2025-12",
      "2025-11"
    ]);
    expect(months[0]).toEqual(previousMonthOf(at(2026, 11, 15, 12)));
    // 倒序：每个月的起点都早于前一个。
    for (let index = 1; index < months.length; index += 1) {
      expect(months[index]!.monthStart).toBeLessThan(months[index - 1]!.monthStart);
      expect(months[index]!.monthEnd).toBe(months[index - 1]!.monthStart);
    }
  });

  it("1 月正确跨年回退到上一年 12 月，再往前 12 个月", () => {
    const months = recentMonthlyMonths(new Date(2026, 0, 1, 0, 0, 0).getTime());
    expect(months).toHaveLength(12);
    expect(months[0]!.key).toBe("2025-12");
    expect(months[1]!.key).toBe("2025-11");
    expect(months[11]!.key).toBe("2025-01");
  });

  it("尊重 count 参数，count <= 0 返回空数组", () => {
    expect(recentMonthlyMonths(at(2026, 11, 15, 12), 3).map((month) => month.key)).toEqual([
      "2026-10",
      "2026-09",
      "2026-08"
    ]);
    expect(recentMonthlyMonths(at(2026, 11, 15, 12), 0)).toEqual([]);
    expect(recentMonthlyMonths(at(2026, 11, 15, 12), -2)).toEqual([]);
  });
});

describe("readMonthlyReportMarkdown", () => {
  const APP_DATA = "/Users/tester/secret-app-data";
  const OCTOBER_PATH = `${APP_DATA}/reports/monthly/2026-10.md`;

  function fsWith(options: {
    files?: Record<string, string>;
    appDataDir?: () => Promise<string>;
    readFails?: Error;
  }) {
    const files = options.files ?? {};
    return {
      appDataDir: vi.fn(options.appDataDir ?? (async () => APP_DATA)),
      readText: vi.fn(async (path: string) => {
        if (options.readFails) throw options.readFails;
        const content = files[path];
        if (content === undefined) throw new Error(`ENOENT: ${path}`);
        return content;
      })
    };
  }

  it("成功读回该月 Markdown，路径为 reports/monthly/YYYY-MM.md", async () => {
    const fs = fsWith({ files: { [OCTOBER_PATH]: "# 2026 年 10 月月度报告\n" } });
    await expect(readMonthlyReportMarkdown(fs, OCT)).resolves.toEqual({
      ok: true,
      markdown: "# 2026 年 10 月月度报告\n"
    });
    expect(fs.readText).toHaveBeenCalledWith(OCTOBER_PATH);
  });

  it("文件缺失 / 读取失败时返回可读错误，不带绝对路径也不抛异常", async () => {
    const missing = fsWith({ files: {} });
    const missingResult = await readMonthlyReportMarkdown(missing, OCT);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.error).toContain("2026-10.md");
      expect(missingResult.error).not.toContain(APP_DATA);
      expect(missingResult.error).not.toContain("/Users/");
    }

    const failing = fsWith({ readFails: new Error(`EACCES ${OCTOBER_PATH}`) });
    const failingResult = await readMonthlyReportMarkdown(failing, OCT);
    expect(failingResult.ok).toBe(false);
    if (!failingResult.ok) {
      expect(failingResult.error).toContain("2026-10.md");
      expect(failingResult.error).not.toContain(APP_DATA);
      expect(failingResult.error).not.toContain("/Users/");
    }
  });

  it("appDataDir 缺失或失败时返回错误，不带路径", async () => {
    const emptyDir = fsWith({ appDataDir: async () => "" });
    const emptyResult = await readMonthlyReportMarkdown(emptyDir, OCT);
    expect(emptyResult.ok).toBe(false);
    if (!emptyResult.ok) {
      expect(emptyResult.error).toContain("2026-10.md");
      expect(emptyResult.error).not.toContain(APP_DATA);
    }
    expect(emptyDir.readText).not.toHaveBeenCalled();

    const brokenDir = fsWith({
      appDataDir: async () => {
        throw new Error(`EACCES ${APP_DATA}`);
      }
    });
    const brokenResult = await readMonthlyReportMarkdown(brokenDir, OCT);
    expect(brokenResult.ok).toBe(false);
    if (!brokenResult.ok) {
      expect(brokenResult.error).toContain("2026-10.md");
      expect(brokenResult.error).not.toContain(APP_DATA);
    }
  });
});

describe("buildMonthlyReportMarkdown", () => {
  it("标题、区间、摘要、章节与页脚齐全，且只统计该自然月", () => {
    const markdown = buildMonthlyReportMarkdown(octoberFixture(), OCT);

    expect(markdown.startsWith("# 2026 年 10 月月度报告\n")).toBe(true);
    expect(markdown).toContain("统计区间：2026-10-01 至 2026-10-31（本地自然月，共 31 天）");
    expect(markdown).toContain("## 第 1 章 · 起笔");
    expect(markdown).toContain("### 31 天里的 3 个活跃日");
    // 77 + 1000 + 500 = 1577；边界外与其它月份都不该进来。
    expect(markdown).toContain("**1,577 token**");
    expect(markdown).toContain("这 31 天，你在 1 个项目里留下了 1 个会话；最重的一天是 10-10。");
    expect(markdown).toContain("由 CC Analyzer 在本机生成 · 数据不离开本机");

    // 本月 / 上月 / 次月记录全部不混入（大数字与独占项目都不出现）。
    expect(markdown).not.toContain("9.0M");
    expect(markdown).not.toContain("7.8M");
    expect(markdown).not.toContain("6.7M");
    expect(markdown).not.toContain("5.6M");
    expect(markdown).not.toContain("nov-only-repo");
    expect(markdown).not.toContain("sep-only-repo");
  });

  it("平行事实（工具 / 压缩 / 错误）也按自然月裁剪，不被本月数据污染", () => {
    const markdown = buildMonthlyReportMarkdown(octoberFixture(), OCT);

    // 十月只有 1 次 Bash；十一月 3 次 Read 若泄漏会变成 4 次总计。
    expect(markdown).toContain("Bash 被调用了 1 次，占全部调用的 100%，跨 1 个会话。");
    expect(markdown).not.toContain("Read");
    // 压缩只算十月那一次，腾出 60 token；十一月的 900 万那次不算。
    expect(markdown).toContain("窗口里压缩了 1 次，最近一次在 10-10，前后腾出了 60 token。");
    // 错误只算十月那一 1 条（十一月那条 SIGNATURE 不被计数）。
    expect(markdown).toContain("窗口里留下了 1 条失败，其中 1 条是同一个签名。");
    expect(markdown).toContain("Error: ENOENT: <path> not found");
  });

  it("隐私边界：不含消息正文、工具输出、绝对路径或命令行哨兵", () => {
    const markdown = buildMonthlyReportMarkdown(octoberFixture(), OCT);

    expect(markdown).not.toContain("/Users/");
    expect(markdown).not.toContain("secret-private");
    expect(markdown).not.toContain("SECRET_BODY_123");
    expect(markdown).not.toContain("SECRET_NOV_BODY");
    expect(markdown).not.toContain("SECRET_TOOL_OUTPUT_456");
    expect(markdown).not.toContain("SECRET_CMD");
    expect(markdown).not.toContain("SECRET_NOV_ERROR");
    expect(markdown).not.toContain(".jsonl");
  });

  it("空月份生成如实说明空月的 Markdown，不编造章节或数字", () => {
    const novOnly: UsageSessionInput = {
      projectLabel: "november-only",
      projectPath: "/Users/secret-private/november-only",
      records: [record(at(2026, 11, 5, 10), { usage: usage(5000), model: "claude-sonnet-4-5-20250929" })]
    };
    const markdown = buildMonthlyReportMarkdown([novOnly], OCT);

    expect(markdown).toContain("# 2026 年 10 月月度报告");
    expect(markdown).toContain(
      "统计区间：2026-10-01 至 2026-10-31（本地自然月，共 31 天）"
    );
    expect(markdown).toContain("这个自然月没有已扫描的记录，因此没有章节与读数。");
    expect(markdown).toContain("由 CC Analyzer 在本机生成 · 数据不离开本机");
    expect(markdown).not.toContain("token");
    expect(markdown).not.toContain("## ");
    expect(markdown).not.toContain("november-only");

    expect(buildMonthlyReportMarkdown([], OCT)).toBe(markdown);
  });

  it("没有十月记录但因输入全空也输出同样的空月文档", () => {
    const markdown = buildMonthlyReportMarkdown([], OCT);
    expect(markdown).toContain("这个自然月没有已扫描的记录");
    expect(markdown.startsWith("# 2026 年 10 月月度报告")).toBe(true);
  });
});

describe("月度报告开关", () => {
  it("默认开；只有明确的 false / 0 才关闭", () => {
    expect(readMonthlyReportAuto()).toBe(true);
    for (const value of ["true", "1", "", "garbage", "FALSE"]) {
      localStorage.setItem(MONTHLY_REPORT_AUTO_KEY, value);
      expect(readMonthlyReportAuto()).toBe(true);
    }
    for (const value of ["false", "0"]) {
      localStorage.setItem(MONTHLY_REPORT_AUTO_KEY, value);
      expect(readMonthlyReportAuto()).toBe(false);
    }
  });

  it("setMonthlyReportAuto 持久化并通知订阅者", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMonthlyReportAuto(listener);
    setMonthlyReportAuto(false);
    expect(localStorage.getItem(MONTHLY_REPORT_AUTO_KEY)).toBe("false");
    expect(readMonthlyReportAuto()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    setMonthlyReportAuto(true);
    expect(localStorage.getItem(MONTHLY_REPORT_AUTO_KEY)).toBe("true");
    expect(readMonthlyReportAuto()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

type FakeFsOptions = {
  appDataDir?: () => Promise<string>;
  files?: Record<string, string>;
  noAtomic?: boolean;
  writeFails?: Error;
};

function createFakeFs(options: FakeFsOptions = {}) {
  const files: Record<string, string> = { ...(options.files ?? {}) };
  const writes: Array<{ path: string; contents: string; atomic: boolean }> = [];
  const write = (atomic: boolean) =>
    vi.fn(async (path: string, contents: string) => {
      if (options.writeFails) throw options.writeFails;
      files[path] = contents;
      writes.push({ path, contents, atomic });
    });
  const writeText = write(false);
  const writeTextAtomic = write(true);
  const stat = vi.fn(async (path: string) => {
    const content = files[path];
    if (content === undefined) throw new Error(`ENOENT: no such file: ${path}`);
    return { is_file: true, size: content.length, mtime_ms: 1_700_000_000_000 };
  });
  const appDataDir = options.appDataDir ?? vi.fn(async () => "/app-data");
  const readText = vi.fn(async (path: string) => {
    const content = files[path];
    if (content === undefined) throw new Error(`ENOENT: no such file: ${path}`);
    return content;
  });
  const fs = {
    appDataDir,
    stat,
    readText,
    writeText,
    ...(options.noAtomic ? {} : { writeTextAtomic })
  };
  return { fs, files, writes, stat, readText, writeText, writeTextAtomic, appDataDir };
}

const REPORT_PATH = "/app-data/reports/monthly/2026-10.md";

describe("readMonthlyReportStatus", () => {
  it("文件不存在 / stat 失败时返回尚未生成，不抛异常", async () => {
    const { fs } = createFakeFs();
    const status = await readMonthlyReportStatus(fs, OCT);
    expect(status).toEqual({
      key: "2026-10",
      fileName: "2026-10.md",
      exists: false,
      size: null,
      mtimeMs: null
    });
  });

  it("文件存在时返回大小与 mtime", async () => {
    const { fs } = createFakeFs({ files: { [REPORT_PATH]: "# 报告\n" } });
    const status = await readMonthlyReportStatus(fs, OCT);
    expect(status.exists).toBe(true);
    expect(status.key).toBe("2026-10");
    expect(status.fileName).toBe("2026-10.md");
    expect(status.size).toBe("# 报告\n".length);
    expect(status.mtimeMs).toBe(1_700_000_000_000);
  });

  it("appDataDir 失败时降级为尚未生成", async () => {
    const { fs } = createFakeFs({
      appDataDir: async () => {
        throw new Error("permission denied");
      }
    });
    const status = await readMonthlyReportStatus(fs, OCT);
    expect(status.exists).toBe(false);
  });
});

describe("writeMonthlyReport", () => {
  it("写到 reports/monthly/YYYY-MM.md，优先原子写，内容可被 stat 读到", async () => {
    const { fs, files, writeTextAtomic, writeText } = createFakeFs();
    const inputs = octoberFixture();

    const result = await writeMonthlyReport(fs, inputs, OCT);
    expect(result).toEqual({ ok: true, key: "2026-10" });
    expect(writeTextAtomic).toHaveBeenCalledWith(
      REPORT_PATH,
      buildMonthlyReportMarkdown(inputs, OCT)
    );
    expect(writeText).not.toHaveBeenCalled();
    expect(files[REPORT_PATH]).toBe(buildMonthlyReportMarkdown(inputs, OCT));

    const status = await readMonthlyReportStatus(fs, OCT);
    expect(status.exists).toBe(true);
    expect(status.size).toBe(files[REPORT_PATH]!.length);
  });

  it("桥接没有 writeTextAtomic 时回退 writeText", async () => {
    const { fs, writeTextAtomic, writeText } = createFakeFs({ noAtomic: true });
    const result = await writeMonthlyReport(fs, octoberFixture(), OCT);
    expect(result).toEqual({ ok: true, key: "2026-10" });
    expect(writeTextAtomic).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledWith(REPORT_PATH, expect.any(String));
  });

  it("写失败 / 取应用目录失败都返回 { ok: false }，不抛异常也不带绝对路径", async () => {
    const failing = createFakeFs({ writeFails: new Error("EACCES /app-data/x") });
    const result = await writeMonthlyReport(failing.fs, octoberFixture(), OCT);
    expect(result).toEqual({ ok: false, error: MONTHLY_REPORT_WRITE_ERROR });
    expect((result as { error: string }).error).not.toContain("/app-data");

    const noAppData = createFakeFs({
      appDataDir: async () => {
        throw new Error("no app data");
      }
    });
    expect(await writeMonthlyReport(noAppData.fs, octoberFixture(), OCT)).toEqual({
      ok: false,
      error: MONTHLY_REPORT_WRITE_ERROR
    });
  });
});

describe("ensureMonthlyReportAuto", () => {
  const NOW = at(2026, 11, 15, 12);
  const inputs = octoberFixture();

  it("开关关闭时不读不写，返回 disabled", async () => {
    setMonthlyReportAuto(false);
    const { fs, stat, writes } = createFakeFs();
    expect(await ensureMonthlyReportAuto(fs, inputs, NOW)).toBe("disabled");
    expect(stat).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it("没有 inputs 时不写，返回 empty", async () => {
    const { fs, stat, writes } = createFakeFs();
    expect(await ensureMonthlyReportAuto(fs, [], NOW)).toBe("empty");
    expect(stat).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it("文件已存在时不覆盖，返回 exists", async () => {
    const { fs, writes, writeTextAtomic } = createFakeFs({
      files: { [REPORT_PATH]: "已有报告" }
    });
    expect(await ensureMonthlyReportAuto(fs, inputs, NOW)).toBe("exists");
    expect(writeTextAtomic).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it("文件不存在时写一次；再次调用看到文件已存在不再写", async () => {
    const { fs, files, writes } = createFakeFs();
    expect(await ensureMonthlyReportAuto(fs, inputs, NOW)).toBe("written");
    expect(writes).toHaveLength(1);
    expect(writes[0]!.path).toBe(REPORT_PATH);
    expect(files[REPORT_PATH]).toContain("# 2026 年 10 月月度报告");

    expect(await ensureMonthlyReportAuto(fs, inputs, NOW)).toBe("exists");
    expect(writes).toHaveLength(1);
  });

  it("写失败返回 failed，不抛异常", async () => {
    const { fs } = createFakeFs({ writeFails: new Error("disk full") });
    await expect(ensureMonthlyReportAuto(fs, inputs, NOW)).resolves.toBe("failed");
  });

  it("默认开关为开：没有设置 localStorage 时也会写", async () => {
    const { fs, writes } = createFakeFs();
    expect(await ensureMonthlyReportAuto(fs, inputs, NOW)).toBe("written");
    expect(writes).toHaveLength(1);
  });
});
