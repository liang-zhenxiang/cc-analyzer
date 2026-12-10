import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { SessionMeta } from "../sessions/metadataCache";
import type { UsageSessionInput } from "./usageAggregations";
import {
  DEFAULT_TOP_PROJECTS,
  OTHER_PROJECTS_KEY,
  buildCostHeatmap,
  costHeatmapCellSessionsOf
} from "./costHeatmap";

/** 本地 2026-12-09 中午：7 天窗口 = 12/03 00:00 → 12/09 24:00。 */
const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();

function at(dayOffset: number, hour = 10, minute = 0): number {
  return new Date(2026, 11, 9 + dayOffset, hour, minute, 0).getTime();
}

function record(partial: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "r",
    fullId: "r",
    kind: "assistant",
    timestamp: NOW,
    durationMs: 0,
    text: "",
    isError: false,
    raw: null,
    ...partial
  };
}

const SONNET = "claude-sonnet-4-5-20250929";
const HAIKU = "claude-haiku-4-5-20251001";
const OPUS = "claude-opus-4-1-20250805";
const UNPRICED = "gpt-5";

function usage(inputTokens: number): SessionUsage {
  return { inputTokens };
}

function meta(path: string, projectLabel: string, title: string): SessionMeta {
  return {
    path,
    mtimeMs: NOW,
    sizeBytes: 1,
    projectLabel,
    hasRecords: true,
    userPrompt: title
  };
}

function input(
  projectLabel: string,
  records: SessionRecord[],
  options: { path?: string; title?: string; projectPath?: string } = {}
): UsageSessionInput {
  return {
    projectLabel,
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    records,
    ...(options.path
      ? { session: meta(options.path, projectLabel, options.title ?? options.path) }
      : {})
  };
}

describe("buildCostHeatmap", () => {
  it("按 (day, project, model) 逐模型折算成本，不用均价", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-a", [
          // Opus 1M input = $15；Haiku 2M input = $2。简单均价会算出 $24。
          record({ id: "opus", timestamp: at(0), model: OPUS, usage: usage(1_000_000) }),
          record({ id: "haiku", timestamp: at(0), model: HAIKU, usage: usage(2_000_000) })
        ])
      ],
      7,
      NOW
    );

    expect(heatmap.rows).toHaveLength(1);
    const cell = heatmap.rows[0]!.cells[6]!;
    expect(cell.costUsd).toBeCloseTo(17, 8);
    expect(cell.tokens).toBe(3_000_000);
    expect(cell.hasUnknownCost).toBe(false);
    expect(heatmap.totals.costUsd).toBeCloseTo(17, 8);
  });

  it("未收录定价的模型：token 照报、成本不计入、格子显式标记", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-a", [
          record({ id: "known", timestamp: at(0), model: SONNET, usage: usage(1_000_000) }),
          record({ id: "unknown", timestamp: at(0), model: UNPRICED, usage: usage(1_000_000) })
        ])
      ],
      7,
      NOW
    );

    const cell = heatmap.rows[0]!.cells[6]!;
    expect(cell.costUsd).toBeCloseTo(3, 8);
    expect(cell.tokens).toBe(2_000_000);
    expect(cell.unpricedTokens).toBe(1_000_000);
    expect(cell.hasUnknownCost).toBe(true);
    expect(cell.unpriced).toBe(true);
    // 未定价格不进四分位分布：只有一个非零成本格，三档都等于它。
    expect(heatmap.quartiles?.q1).toBeCloseTo(3, 8);
    expect(heatmap.quartiles?.q2).toBeCloseTo(3, 8);
    expect(heatmap.quartiles?.q3).toBeCloseTo(3, 8);
    expect(cell.level).toBe(1);
    expect(heatmap.hasAnyCost).toBe(true);
    expect(heatmap.totals.unpricedTokens).toBe(1_000_000);
  });

  it("窗口边界：只收本地日窗口内的记录，未来与窗口外都不进；压缩摘要不计", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-a", [
          // 12/02 在 7 天窗口外（窗口从 12/03 开始）。
          record({ id: "before", timestamp: at(-7), model: SONNET, usage: usage(900_000) }),
          // 12/03 是窗口首日。
          record({ id: "first", timestamp: at(-6, 0, 1), model: SONNET, usage: usage(100_000) }),
          // 用户消息：计入会话 / 消息，不产 token。
          record({ id: "user", kind: "user", timestamp: at(0, 9), text: "继续" }),
          // 今天：token 200K。
          record({ id: "last", timestamp: at(0), model: SONNET, usage: usage(200_000) }),
          // 压缩摘要即使带 usage 也不计。
          record({
            id: "compact",
            timestamp: at(0),
            model: SONNET,
            usage: usage(5_000_000),
            compactSummary: true
          }),
          // 未来（12/10）不该有列。
          record({ id: "future", timestamp: at(1), model: SONNET, usage: usage(400_000) })
        ])
      ],
      7,
      NOW
    );

    expect(heatmap.dayStarts).toHaveLength(7);
    expect(heatmap.dayStarts[0]).toBe(at(-6, 0, 0));
    expect(heatmap.dayStarts[6]).toBe(at(0, 0, 0));
    expect(heatmap.dayStarts.every((day) => day <= at(0, 0, 0))).toBe(true);

    const firstCell = heatmap.rows[0]!.cells[0]!;
    const lastCell = heatmap.rows[0]!.cells[6]!;
    expect(firstCell.tokens).toBe(100_000);
    expect(lastCell.tokens).toBe(200_000);
    expect(lastCell.sessions).toBe(1);
    expect(lastCell.messages).toBe(2);
    expect(heatmap.totals.tokens).toBe(300_000);
    expect(heatmap.totals.messages).toBe(3);
  });

  it("前 N 个项目 + 「其他」折尾行：构成具名、成本汇总、行序按成本降序", () => {
    const sessions: UsageSessionInput[] = [];
    for (let index = 1; index <= 10; index += 1) {
      sessions.push(
        input(`-repo-p${index}`, [
          record({
            id: `p${index}`,
            timestamp: at(0),
            model: SONNET,
            usage: usage(index * 1_000_000)
          })
        ])
      );
    }

    const heatmap = buildCostHeatmap(sessions, 7, NOW);
    expect(heatmap.rows).toHaveLength(DEFAULT_TOP_PROJECTS + 1);
    expect(heatmap.rows.slice(0, 8).map((row) => row.label)).toEqual([
      "-repo-p10",
      "-repo-p9",
      "-repo-p8",
      "-repo-p7",
      "-repo-p6",
      "-repo-p5",
      "-repo-p4",
      "-repo-p3"
    ]);

    const other = heatmap.rows[8]!;
    expect(other.key).toBe(OTHER_PROJECTS_KEY);
    expect(other.isOther).toBe(true);
    expect(other.label).toBe("其他 2 个项目");
    expect(other.projectLabels).toEqual(["-repo-p2", "-repo-p1"]);
    expect(other.foldedProjects.map((project) => project.label)).toEqual([
      "-repo-p2",
      "-repo-p1"
    ]);
    expect(other.costUsd).toBeCloseTo(9, 8);
    expect(other.cells[6]!.costUsd).toBeCloseTo(9, 8);
    expect(heatmap.totals.projects).toBe(10);
  });

  it("并列成本按项目标签稳定排序", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-b", [
          record({ id: "b", timestamp: at(0), model: SONNET, usage: usage(1_000_000) })
        ]),
        input("-repo-c", [
          record({ id: "c", timestamp: at(0), model: SONNET, usage: usage(2_000_000) })
        ]),
        input("-repo-a", [
          record({ id: "a", timestamp: at(0), model: SONNET, usage: usage(1_000_000) })
        ])
      ],
      7,
      NOW
    );

    expect(heatmap.rows.map((row) => row.label)).toEqual(["-repo-c", "-repo-a", "-repo-b"]);
  });

  it("四分位档位（Type 7）：四个非零格映射到 1..4 档，0 成本格保持 0", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-a", [
          record({ id: "d1", timestamp: at(-3), model: SONNET, usage: usage(1_000_000) }),
          record({ id: "d2", timestamp: at(-2), model: SONNET, usage: usage(2_000_000) }),
          record({ id: "d3", timestamp: at(-1), model: SONNET, usage: usage(3_000_000) }),
          record({ id: "d4", timestamp: at(0), model: SONNET, usage: usage(4_000_000) })
        ])
      ],
      7,
      NOW
    );

    expect(heatmap.rows[0]!.cells.map((cell) => cell.level)).toEqual([0, 0, 0, 1, 2, 3, 4]);
    expect(heatmap.quartiles?.q1).toBeCloseTo(5.25, 8);
    expect(heatmap.quartiles?.q2).toBeCloseTo(7.5, 8);
    expect(heatmap.quartiles?.q3).toBeCloseTo(9.75, 8);
  });

  it("单天窗口只有今天一列；昨天与明天都不在窗口里", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-a", [
          record({ id: "yesterday", timestamp: at(-1), model: SONNET, usage: usage(1_000_000) }),
          record({ id: "today", timestamp: at(0), model: SONNET, usage: usage(2_000_000) }),
          record({ id: "tomorrow", timestamp: at(1), model: SONNET, usage: usage(4_000_000) })
        ])
      ],
      1,
      NOW
    );

    expect(heatmap.dayStarts).toEqual([at(0, 0, 0)]);
    expect(heatmap.rows[0]!.cells).toHaveLength(1);
    expect(heatmap.rows[0]!.cells[0]!.tokens).toBe(2_000_000);
    expect(heatmap.rows[0]!.cells[0]!.costUsd).toBeCloseTo(6, 8);
  });

  it("同一会话同一天的多条记录只算一个会话", () => {
    const heatmap = buildCostHeatmap(
      [
        input(
          "-repo-a",
          [
            record({ id: "r1", timestamp: at(0, 9), model: SONNET, usage: usage(1_000_000) }),
            record({ id: "r2", timestamp: at(0, 10), model: SONNET, usage: usage(1_000_000) })
          ],
          { path: "/repo/a/session.jsonl", title: "同一会话" }
        )
      ],
      7,
      NOW
    );

    const cell = heatmap.rows[0]!.cells[6]!;
    expect(cell.sessions).toBe(1);
    expect(cell.messages).toBe(2);
    expect(cell.tokens).toBe(2_000_000);
    expect(cell.costUsd).toBeCloseTo(6, 8);
  });

  it("全窗未定价：网格仍在（token 真实），成本不可得而不是 0", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-a", [
          record({ id: "u1", timestamp: at(-1), model: UNPRICED, usage: usage(500_000) }),
          record({ id: "u2", timestamp: at(0), model: UNPRICED, usage: usage(1_500_000) })
        ])
      ],
      7,
      NOW
    );

    expect(heatmap.hasAnySessions).toBe(true);
    expect(heatmap.hasAnyTokens).toBe(true);
    expect(heatmap.hasAnyCost).toBe(false);
    expect(heatmap.totals.costUsd).toBe(0);
    expect(heatmap.totals.unpricedTokens).toBe(2_000_000);
    expect(heatmap.rows[0]!.costUsd).toBe(0);
    expect(heatmap.rows[0]!.cells.every((cell) => cell.level === 0)).toBe(true);
    expect(heatmap.rows[0]!.cells[5]!.unpriced).toBe(true);
    expect(heatmap.rows[0]!.cells[6]!.unpriced).toBe(true);
  });

  it("只有对话、没有 usage：有会话但没有 token 读数，不编 0 token", () => {
    const heatmap = buildCostHeatmap(
      [
        input("-repo-a", [
          { ...record({ id: "u", kind: "user", timestamp: at(0) }), text: "只看一眼" }
        ])
      ],
      7,
      NOW
    );

    expect(heatmap.hasAnySessions).toBe(true);
    expect(heatmap.hasAnyTokens).toBe(false);
    expect(heatmap.hasAnyCost).toBe(false);
    expect(heatmap.rows[0]!.cells[6]!.tokens).toBe(0);
    expect(heatmap.rows[0]!.cells[6]!.messages).toBe(1);
    expect(heatmap.rows[0]!.cells[6]!.sessions).toBe(1);
  });

  it("空输入：没有行、没有分位，列仍按窗口长度给出", () => {
    const heatmap = buildCostHeatmap([], 30, NOW);
    expect(heatmap.rows).toHaveLength(0);
    expect(heatmap.dayStarts).toHaveLength(30);
    expect(heatmap.quartiles).toBeNull();
    expect(heatmap.hasAnySessions).toBe(false);
    expect(heatmap.hasAnyTokens).toBe(false);
    expect(heatmap.hasAnyCost).toBe(false);
  });

  it("没有项目标签的记录落在「未知项目」行，不丢弃", () => {
    const heatmap = buildCostHeatmap(
      [
        {
          projectLabel: "",
          records: [
            record({ id: "r", timestamp: at(0), model: SONNET, usage: usage(1_000_000) })
          ]
        }
      ],
      7,
      NOW
    );

    expect(heatmap.rows).toHaveLength(1);
    expect(heatmap.rows[0]!.label).toBe("未知项目");
    expect(heatmap.rows[0]!.cells[6]!.costUsd).toBeCloseTo(3, 8);
  });
});

describe("costHeatmapCellSessionsOf", () => {
  it("按 token 降序给出当天会话，share 分母是该格 token 总量", () => {
    const inputs = [
      input(
        "-repo-a",
        [
          record({ id: "a", timestamp: at(0, 9), model: SONNET, usage: usage(1_000_000) }),
          record({ id: "b", timestamp: at(0, 10), model: HAIKU, usage: usage(500_000) })
        ],
        { path: "/repo/a/a.jsonl", title: "会话 A", projectPath: "/repo/a" }
      ),
      input(
        "-repo-a",
        [record({ id: "c", timestamp: at(0, 11), model: SONNET, usage: usage(500_000) })],
        { path: "/repo/a/b.jsonl", title: "会话 B", projectPath: "/repo/a" }
      ),
      // 另一个项目、同一天：不该出现在 -repo-a 的清单里。
      input(
        "-repo-b",
        [record({ id: "d", timestamp: at(0, 12), model: SONNET, usage: usage(2_000_000) })],
        { path: "/repo/b/c.jsonl", title: "会话 C" }
      )
    ];

    const cell = costHeatmapCellSessionsOf(inputs, at(0, 0, 0), ["-repo-a"]);
    expect(cell.sessions).toBe(2);
    expect(cell.tokens).toBe(2_000_000);
    expect(cell.costUsd).toBeCloseTo(5, 8);
    expect(cell.rows.map((row) => row.title)).toEqual(["会话 A", "会话 B"]);
    expect(cell.rows[0]!.tokens).toBe(1_500_000);
    expect(cell.rows[0]!.share).toBeCloseTo(0.75, 8);
    expect(cell.rows[0]!.costUsd).toBeCloseTo(3.5, 8);
    expect(cell.rows[1]!.share).toBeCloseTo(0.25, 8);
    expect(cell.rows[1]!.costUsd).toBeCloseTo(1.5, 8);

    // 折尾行传入多个项目标签：跨项目清单，两个项目都收。
    const other = costHeatmapCellSessionsOf(inputs, at(0, 0, 0), ["-repo-a", "-repo-b"]);
    expect(other.sessions).toBe(3);
    expect(other.rows.map((row) => row.title)).toEqual(["会话 C", "会话 A", "会话 B"]);
    expect(other.tokens).toBe(4_000_000);
  });

  it("未定价会话：成本 0 但 token 与「部分未定价」标记都在", () => {
    const inputs = [
      input(
        "-repo-a",
        [
          record({ id: "known", timestamp: at(0), model: SONNET, usage: usage(1_000_000) }),
          record({ id: "unknown", timestamp: at(0), model: UNPRICED, usage: usage(1_000_000) })
        ],
        { path: "/repo/a/mixed.jsonl", title: "混合会话" }
      )
    ];

    const cell = costHeatmapCellSessionsOf(inputs, at(0, 0, 0), ["-repo-a"]);
    expect(cell.rows).toHaveLength(1);
    const row = cell.rows[0]!;
    expect(row.costUsd).toBeCloseTo(3, 8);
    expect(row.unpricedTokens).toBe(1_000_000);
    expect(row.hasUnknownCost).toBe(true);
    expect(row.tokens).toBe(2_000_000);
    expect(row.share).toBeCloseTo(1, 8);
  });

  it("当天没有该项目的记录：空清单，token 与成本都是 0", () => {
    const cell = costHeatmapCellSessionsOf(
      [input("-repo-a", [record({ id: "r", timestamp: at(-20), model: SONNET, usage: usage(1) })])],
      at(0, 0, 0),
      ["-repo-a"]
    );
    expect(cell.rows).toEqual([]);
    expect(cell.tokens).toBe(0);
    expect(cell.costUsd).toBe(0);
    expect(cell.sessions).toBe(0);
  });
});
