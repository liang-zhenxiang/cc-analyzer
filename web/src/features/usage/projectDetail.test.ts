import { afterEach, describe, expect, it } from "vitest";
import type { SessionMeta } from "../sessions/metadataCache";
import type { SessionNote } from "../sessions/sessionNotes";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import { buildProjectDetail } from "./projectDetail";
import type { UsageSessionInput } from "./usageAggregations";

const NOW = new Date(2026, 0, 15, 18, 0).getTime();
const ALPHA = "-work-alpha";
const MIXED = "-work-mixed";
const BETA = "-work-beta";
const GAMMA = "-work-gamma";

function at(dayOffset: number, hour = 10, minute = 0): number {
  return new Date(2026, 0, 15 + dayOffset, hour, minute).getTime();
}

function recordOf(
  id: string,
  timestamp: number,
  overrides: Partial<SessionRecord> = {}
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    ...overrides
  };
}

function usageOf(input: number, output = 0): SessionUsage {
  return { inputTokens: input, outputTokens: output };
}

function metaOf(
  path: string,
  overrides: Partial<SessionMeta> = {}
): SessionMeta {
  return {
    path,
    mtimeMs: NOW,
    sizeBytes: 100,
    projectLabel: ALPHA,
    hasRecords: true,
    ...overrides
  };
}

function inputOf(
  label: string,
  records: SessionRecord[],
  extra: Partial<UsageSessionInput> = {}
): UsageSessionInput {
  return { projectLabel: label, records, ...extra };
}

/**
 * ALPHA 的窗口内读数：
 * - s1（Claude，带元数据与真实标题）：day 0 的 user + assistant(1.1M sonnet) +
 *   tool + compact summary，day -1 的 assistant(0.5M sonnet)；另有 day -40 的
 *   旧记录（30 天窗口外）。
 * - s2（Claude，无元数据，只有 sessionPath）：day -2 的 user + assistant(1M haiku)。
 * - s3（Codex）：day 0 两条 gpt-5-codex 调用（15k，未定价）。
 */
function alphaInputs(): UsageSessionInput[] {
  return [
    inputOf(
      ALPHA,
      [
        recordOf("a1-user", at(0, 10, 0), { kind: "user" }),
        recordOf("a1-llm", at(0, 10, 1), {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000, 100_000)
        }),
        recordOf("a1-tool", at(0, 10, 2), { kind: "tool" }),
        recordOf("a1-compact", at(0, 10, 3), {
          kind: "user",
          compactSummary: true
        }),
        recordOf("a1-yesterday", at(-1, 11, 0), {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(500_000)
        })
      ],
      {
        projectPath: "/work/alpha",
        session: metaOf("/sessions/a1.jsonl", {
          sessionId: "a1",
          customTitle: "重构详情面板"
        })
      }
    ),
    inputOf(
      ALPHA,
      [
        recordOf("a2-user", at(-2, 9, 0), { kind: "user" }),
        recordOf("a2-llm", at(-2, 9, 1), {
          model: "claude-haiku-4-5-20251001",
          usage: usageOf(1_000_000)
        })
      ],
      { sessionPath: "/sessions/a2.jsonl" }
    ),
    inputOf(
      ALPHA,
      [
        recordOf("a3-llm-1", at(0, 12, 0), {
          model: "gpt-5-codex",
          usage: usageOf(10_000)
        }),
        recordOf("a3-llm-2", at(0, 12, 5), {
          model: "gpt-5-codex",
          usage: usageOf(5_000)
        })
      ],
      { source: "codex", sessionPath: "/codex/r1.jsonl" }
    ),
    inputOf(ALPHA, [
      recordOf("a4-old", at(-40, 10, 0), {
        model: "claude-sonnet-4-5-20250929",
        usage: usageOf(9_000_000)
      })
    ], { sessionPath: "/sessions/a4.jsonl" })
  ];
}

function notesFixture(): Record<string, SessionNote> {
  return {
    "/sessions/a1.jsonl": {
      note: "排查导出",
      tags: ["回归", "回归", "重要"],
      updatedAt: 1
    },
    "/sessions/a2.jsonl": { note: "只有备注", tags: [], updatedAt: 2 },
    "/codex/r1.jsonl": { note: "codex 备注", tags: ["回归"], updatedAt: 3 },
    "/other/project.jsonl": { note: "别处", tags: ["回归"], updatedAt: 4 }
  };
}

afterEach(() => {
  resetCustomPricingForTest();
});

describe("buildProjectDetail 基本读数", () => {
  it("30 天窗口的 KPI、显示名与内部路径", () => {
    const detail = buildProjectDetail(alphaInputs(), ALPHA, 30, NOW);
    expect(detail).not.toBeNull();
    expect(detail!.label).toBe(ALPHA);
    expect(detail!.displayName).toBe("alpha");
    expect(detail!.path).toBe("/work/alpha");

    // s1 / s2 / s3 在窗内；a4-old 在 40 天前，不进 30 天窗口。
    expect(detail!.kpi.sessions).toBe(3);
    // s1: user + 2 assistant（tool 与 compact summary 不算）；s2: user + assistant；
    // s3: 2 assistant → 7。
    expect(detail!.kpi.messages).toBe(7);
    expect(detail!.kpi.tokens).toBe(1_100_000 + 500_000 + 1_000_000 + 15_000);
    // 活跃日：day 0（s1 + s3）、day -1（s1）、day -2（s2）。
    expect(detail!.kpi.activeDays).toBe(3);
    expect(detail!.kpi.lastActive).toBe(at(0, 12, 5));
    expect(detail!.totalSessions).toBe(3);

    // gpt-5-codex 未定价：整体 usd 为 null，未定价模型如实列出。
    expect(detail!.kpi.usd).toBeNull();
    expect(detail!.kpi.hasUnknownCost).toBe(true);
    expect(detail!.kpi.unpricedModels).toEqual(["gpt-5-codex"]);
  });

  it("没有 projectPath 时显示名回退为去前导 - 的 label", () => {
    const detail = buildProjectDetail(
      [inputOf("-work-zeta", [recordOf("z", at(0), { usage: usageOf(1000) })])],
      "-work-zeta",
      30,
      NOW
    );
    expect(detail!.displayName).toBe("work-zeta");
    expect(detail!.path).toBeUndefined();
  });

  it("窗口过滤：7 天档排除 10 天前的会话；90 天档把 40 天前的旧会话算回来", () => {
    const inputs = [
      ...alphaInputs(),
      inputOf(
        GAMMA,
        [recordOf("g-llm", at(-10), { usage: usageOf(1000) })],
        { projectPath: "/work/gamma" }
      )
    ];
    expect(buildProjectDetail(inputs, GAMMA, 30, NOW)!.kpi.sessions).toBe(1);
    expect(buildProjectDetail(inputs, GAMMA, 7, NOW)).toBeNull();

    const ninety = buildProjectDetail(inputs, ALPHA, 90, NOW)!;
    expect(ninety.kpi.sessions).toBe(4);
    expect(ninety.kpi.tokens).toBe(
      1_100_000 + 500_000 + 1_000_000 + 15_000 + 9_000_000
    );
    expect(ninety.kpi.activeDays).toBe(4);
    expect(ninety.kpi.messages).toBe(8);
  });

  it("项目不存在 / 无记录 / 空 label 返回 null", () => {
    expect(buildProjectDetail(alphaInputs(), "-no-such", 30, NOW)).toBeNull();
    expect(buildProjectDetail(alphaInputs(), "", 30, NOW)).toBeNull();
    expect(buildProjectDetail([], ALPHA, 30, NOW)).toBeNull();
    const outside = [
      inputOf(ALPHA, [recordOf("old", at(-40), { usage: usageOf(1000) })])
    ];
    expect(buildProjectDetail(outside, ALPHA, 30, NOW)).toBeNull();
  });
});

describe("buildProjectDetail 成本与模型", () => {
  it("逐模型 estimateCost；未定价模型 usd 为 null，已定价模型照常给金额", () => {
    const detail = buildProjectDetail(alphaInputs(), ALPHA, 30, NOW)!;
    expect(detail.models.map((model) => model.id)).toEqual([
      "claude-sonnet-4-5-20250929",
      "claude-haiku-4-5-20251001",
      "gpt-5-codex"
    ]);
    const [sonnet, haiku, codex] = detail.models;
    expect(sonnet).toMatchObject({
      tokens: 1_600_000,
      priced: true
    });
    expect(sonnet.usd).toBeCloseTo(6, 6); // 1.6M input × $3 + 0.1M output × $15
    expect(haiku).toMatchObject({ tokens: 1_000_000, priced: true });
    expect(haiku.usd).toBeCloseTo(1, 6);
    expect(codex).toEqual({
      id: "gpt-5-codex",
      tokens: 15_000,
      usd: null,
      priced: false
    });
  });

  it("全部模型可定价时项目 usd 为金额；部分未定价时为 null 并列出未定价模型", () => {
    const beta = buildProjectDetail(
      [
        inputOf(
          BETA,
          [
            recordOf("b1", at(0), {
              model: "claude-sonnet-4-5-20250929",
              usage: usageOf(1_000_000)
            }),
            recordOf("b2", at(0, 11), {
              model: "claude-sonnet-4-5-20250929",
              usage: usageOf(500_000)
            })
          ],
          { projectPath: "/work/beta" }
        )
      ],
      BETA,
      30,
      NOW
    )!;
    expect(beta.kpi.usd).toBeCloseTo(4.5, 6);
    expect(beta.kpi.unpricedModels).toEqual([]);
    expect(beta.kpi.hasUnknownCost).toBe(false);

    const mixed = buildProjectDetail(
      [
        inputOf(
          MIXED,
          [
            recordOf("m1", at(0), {
              model: "claude-sonnet-4-5-20250929",
              usage: usageOf(1_000_000)
            }),
            recordOf("m2", at(0, 11), {
              model: "gpt-5",
              usage: usageOf(500_000)
            })
          ],
          { projectPath: "/work/mixed" }
        )
      ],
      MIXED,
      30,
      NOW
    )!;
    expect(mixed.kpi.usd).toBeNull();
    expect(mixed.kpi.hasUnknownCost).toBe(true);
    expect(mixed.kpi.unpricedModels).toEqual(["gpt-5"]);
    expect(mixed.models).toEqual([
      {
        id: "claude-sonnet-4-5-20250929",
        tokens: 1_000_000,
        usd: 3,
        priced: true
      },
      { id: "gpt-5", tokens: 500_000, usd: null, priced: false }
    ]);
  });

  it("自定义价优先：给未定价模型设自定义价后按自定义价计入", () => {
    const inputs = [
      inputOf(
        MIXED,
        [
          recordOf("m1", at(0), {
            model: "claude-sonnet-4-5-20250929",
            usage: usageOf(1_000_000)
          }),
          recordOf("m2", at(0, 11), {
            model: "gpt-5",
            usage: usageOf(500_000)
          })
        ],
        { projectPath: "/work/mixed" }
      )
    ];
    setCustomPrice("gpt-5", {
      input: 2,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    const detail = buildProjectDetail(inputs, MIXED, 30, NOW)!;
    expect(detail.kpi.usd).toBeCloseTo(3 + 1, 6);
    expect(detail.kpi.unpricedModels).toEqual([]);
    expect(detail.kpi.hasUnknownCost).toBe(false);
    expect(detail.models[1]).toMatchObject({ id: "gpt-5", priced: true });
    expect(detail.models[1].usd).toBeCloseTo(1, 6);
    // 每日趋势同样重算：当天成本 = $3 + $1。
    expect(detail.daily[detail.daily.length - 1]).toMatchObject({
      tokens: 1_500_000,
      hasUnknownCost: false
    });
    expect(detail.daily[detail.daily.length - 1]!.costUsd).toBeCloseTo(4, 6);
  });

  it("模型排序按 token 降序，并列按 id 字典序", () => {
    const detail = buildProjectDetail(
      [
        inputOf(BETA, [
          recordOf("x1", at(0), { model: "gpt-5", usage: usageOf(1000) }),
          recordOf("x2", at(0, 11), { model: "claude-haiku-4-5-20251001", usage: usageOf(1000) }),
          recordOf("x3", at(0, 12), { model: "claude-sonnet-4-5-20250929", usage: usageOf(2000) })
        ])
      ],
      BETA,
      30,
      NOW
    )!;
    expect(detail.models.map((model) => model.id)).toEqual([
      "claude-sonnet-4-5-20250929",
      "claude-haiku-4-5-20251001",
      "gpt-5"
    ]);
  });
});

describe("buildProjectDetail 每日趋势", () => {
  it("覆盖窗口每一天、连续补零；未定价日标 hasUnknownCost 且不计入成本", () => {
    const detail = buildProjectDetail(alphaInputs(), ALPHA, 30, NOW)!;
    expect(detail.daily).toHaveLength(30);
    expect(detail.daily[0]!.date).toBe("2025-12-17");
    expect(detail.daily[detail.daily.length - 1]!.date).toBe("2026-01-15");
    // 日期连续。
    for (let i = 1; i < detail.daily.length; i += 1) {
      const prev = new Date(`${detail.daily[i - 1]!.date}T00:00:00`);
      const next = new Date(`${detail.daily[i]!.date}T00:00:00`);
      expect(next.getTime() - prev.getTime()).toBe(86_400_000);
    }

    const byDate = new Map(detail.daily.map((day) => [day.date, day]));
    // day 0：sonnet 1.1M（$4.50）+ codex 15k（未定价）。
    expect(byDate.get("2026-01-15")).toEqual({
      date: "2026-01-15",
      tokens: 1_115_000,
      costUsd: 4.5,
      hasUnknownCost: true
    });
    // day -1：sonnet 0.5M（$1.50）。
    expect(byDate.get("2026-01-14")).toEqual({
      date: "2026-01-14",
      tokens: 500_000,
      costUsd: 1.5,
      hasUnknownCost: false
    });
    // day -2：haiku 1M（$1.00）。
    expect(byDate.get("2026-01-13")).toEqual({
      date: "2026-01-13",
      tokens: 1_000_000,
      costUsd: 1,
      hasUnknownCost: false
    });
    // 补零日：token / 成本都是 0，且没有未定价标记。
    expect(byDate.get("2026-01-12")).toEqual({
      date: "2026-01-12",
      tokens: 0,
      costUsd: 0,
      hasUnknownCost: false
    });
  });

  it("7 天窗口只有 7 个日点", () => {
    const detail = buildProjectDetail(alphaInputs(), ALPHA, 7, NOW)!;
    expect(detail.daily).toHaveLength(7);
    expect(detail.daily[0]!.date).toBe("2026-01-09");
    expect(detail.daily[6]!.date).toBe("2026-01-15");
  });
});

describe("buildProjectDetail 近期会话", () => {
  it("只含窗口内会话，按最近活跃倒序；标题、时间与逐会话成本口径正确", () => {
    const detail = buildProjectDetail(alphaInputs(), ALPHA, 30, NOW)!;
    expect(detail.sessions.map((session) => session.source)).toEqual([
      "codex",
      "claude",
      "claude"
    ]);

    const [codex, s1, s2] = detail.sessions;
    expect(codex).toMatchObject({
      source: "codex",
      title: "Codex 会话 · gpt-5-codex",
      startedAt: at(0, 12, 0),
      lastActiveAt: at(0, 12, 5),
      tokens: 15_000,
      usd: null,
      hasUnknownCost: true,
      path: "/codex/r1.jsonl"
    });
    expect(codex.session).toBeUndefined();

    // s1 的 startedAt 取窗口内最早记录（day -1 11:00），不是 day 0 的 user。
    expect(s1).toMatchObject({
      source: "claude",
      title: "重构详情面板",
      startedAt: at(-1, 11, 0),
      lastActiveAt: at(0, 10, 3),
      tokens: 1_600_000,
      hasUnknownCost: false,
      path: "/sessions/a1.jsonl"
    });
    expect(s1.usd).toBeCloseTo(6, 6);
    expect(s1.session?.path).toBe("/sessions/a1.jsonl");

    // s2 无 SessionMeta：标题回退「Claude 会话」，路径来自 sessionPath。
    expect(s2).toMatchObject({
      source: "claude",
      title: "Claude 会话",
      startedAt: at(-2, 9, 0),
      lastActiveAt: at(-2, 9, 1),
      tokens: 1_000_000,
      hasUnknownCost: false,
      path: "/sessions/a2.jsonl"
    });
    expect(s2.usd).toBeCloseTo(1, 6);
    expect(s2.session).toBeUndefined();
  });

  it("Claude 标题等于项目标签时回退短 id；有真实标题时保留标题", () => {
    const fallback = buildProjectDetail(
      [
        inputOf(
          ALPHA,
          [recordOf("f1", at(0), { usage: usageOf(1000) })],
          {
            session: metaOf("/sessions/fallback.jsonl", {
              sessionId: "abcdef1234567890"
            })
          }
        )
      ],
      ALPHA,
      30,
      NOW
    )!;
    expect(fallback.sessions[0]!.title).toBe("Claude 会话 abcdef12");

    const real = buildProjectDetail(
      [
        inputOf(
          ALPHA,
          [recordOf("r1", at(0), { usage: usageOf(1000) })],
          {
            session: metaOf("/sessions/real.jsonl", {
              sessionId: "real-session",
              aiTitle: "排查导出问题"
            })
          }
        )
      ],
      ALPHA,
      30,
      NOW
    )!;
    expect(real.sessions[0]!.title).toBe("排查导出问题");
  });

  it("会话内混合定价与未定价模型时 usd 为 null、hasUnknownCost 为 true", () => {
    const detail = buildProjectDetail(
      [
        inputOf(
          MIXED,
          [
            recordOf("s1", at(0), {
              model: "claude-sonnet-4-5-20250929",
              usage: usageOf(1_000_000)
            }),
            recordOf("s2", at(0, 11), { model: "gpt-5", usage: usageOf(10_000) })
          ]
        )
      ],
      MIXED,
      30,
      NOW
    )!;
    expect(detail.sessions[0]).toMatchObject({
      tokens: 1_010_000,
      usd: null,
      hasUnknownCost: true
    });
  });

  it("超过 10 个会话时只给前 10 条，并保留总数", () => {
    const records: UsageSessionInput[] = Array.from({ length: 12 }, (_, index) =>
      inputOf(
        ALPHA,
        [
          recordOf(`limit-${index}`, at(0, 0, index), {
            model: "claude-sonnet-4-5-20250929",
            usage: usageOf(1000)
          })
        ],
        {
          sessionPath: `/sessions/limit-${index}.jsonl`,
          session: metaOf(`/sessions/limit-${index}.jsonl`, {
            sessionId: `limit-${index}`,
            customTitle: `会话 ${index}`
          })
        }
      )
    );
    const detail = buildProjectDetail(records, ALPHA, 30, NOW)!;
    expect(detail.totalSessions).toBe(12);
    expect(detail.kpi.sessions).toBe(12);
    expect(detail.sessions).toHaveLength(10);
    // 最近活跃倒序：index 11 最晚，index 2 是第 10 条（index 0/1 被截掉）。
    expect(detail.sessions[0]!.title).toBe("会话 11");
    expect(detail.sessions[9]!.title).toBe("会话 2");
  });
});

describe("buildProjectDetail 标签概览", () => {
  it("按会话路径关联备注；标签按会话数降序、标签字典序；去重且不混入别项目", () => {
    const detail = buildProjectDetail(
      alphaInputs(),
      ALPHA,
      30,
      NOW,
      notesFixture()
    )!;
    // a1（session.path）、a2（sessionPath）、codex（sessionPath）都有备注条目。
    expect(detail.notedSessions).toBe(3);
    expect(detail.tags).toEqual([
      { tag: "回归", sessions: 2 },
      { tag: "重要", sessions: 1 }
    ]);
  });

  it("接受 SessionNotesState 形状；没有备注时标签与 notedSessions 为空", () => {
    const wrapped = buildProjectDetail(alphaInputs(), ALPHA, 30, NOW, {
      notes: notesFixture()
    })!;
    expect(wrapped.notedSessions).toBe(3);
    expect(wrapped.tags).toEqual([
      { tag: "回归", sessions: 2 },
      { tag: "重要", sessions: 1 }
    ]);

    const none = buildProjectDetail(alphaInputs(), ALPHA, 30, NOW, { notes: {} })!;
    expect(none.notedSessions).toBe(0);
    expect(none.tags).toEqual([]);
  });

  it("窗口外会话的备注不计入标签", () => {
    const inputs = alphaInputs();
    const detail = buildProjectDetail(inputs, ALPHA, 30, NOW, {
      "/sessions/a4.jsonl": { note: "旧会话", tags: ["历史"], updatedAt: 1 }
    })!;
    expect(detail.notedSessions).toBe(0);
    expect(detail.tags).toEqual([]);
  });

  it("标签并列时按字典序（代码单元序）稳定排序", () => {
    const detail = buildProjectDetail(
      [
        inputOf(
          ALPHA,
          [recordOf("t1", at(0), { usage: usageOf(1000) })],
          { sessionPath: "/sessions/t1.jsonl" }
        )
      ],
      ALPHA,
      30,
      NOW,
      {
        "/sessions/t1.jsonl": {
          note: "x",
          tags: ["乙", "甲", "a"],
          updatedAt: 1
        }
      }
    )!;
    expect(detail.tags.map((tag) => tag.tag)).toEqual(["a", "乙", "甲"]);
    expect(detail.tags.every((tag) => tag.sessions === 1)).toBe(true);
  });
});
