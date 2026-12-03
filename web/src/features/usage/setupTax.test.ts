import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../sessions/types";
import {
  measureRequestShape,
  type ShapeMeasure
} from "../sessions/requestShape";
import type { UsageSessionInput } from "./usageAggregations";
import type { CensusBucket, ToolCensus } from "./toolCensus";
import {
  buildSetupTax,
  MAX_SYSTEM_BLOCKS,
  MIN_MEASURED_SESSIONS,
  MIN_TOOL_CALLS_FOR_UNUSED,
  TOP_TOOLS,
  TOP_UNUSED
} from "./setupTax";

const SENTINEL = "__SENTINEL_DO_NOT_KEEP__";

/** 本地 2026-12-02 12:00；7 天窗口 = 11/26 00:00 起（只筛左界）。 */
const NOW = new Date(2026, 11, 2, 12, 0, 0).getTime();
const IN_WINDOW = new Date(2026, 10, 30, 10, 0, 0).getTime();
const BEFORE_WINDOW = new Date(2026, 10, 25, 23, 59, 0).getTime();
const SHAPE_TIMESTAMP = new Date(2020, 0, 1).getTime();

type ToolSpec = { name: string; description?: string; schema?: unknown };

function shape(hash: string, systemTexts: string[], tools: ToolSpec[]): ShapeMeasure {
  const measure = measureRequestShape(
    {
      shapeHash: hash,
      shape: {
        system: systemTexts.map((text) => ({ type: "text", text })),
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.schema ?? { type: "object" }
        }))
      }
    },
    SHAPE_TIMESTAMP
  );
  if (!measure) throw new Error("fixture shape is unreadable");
  return measure;
}

function record(timestamp: number): SessionRecord {
  return {
    id: `r-${timestamp}`,
    fullId: `r-${timestamp}`,
    kind: "user",
    timestamp,
    durationMs: 0,
    text: "hello",
    isError: false,
    raw: {}
  };
}

function facts(patch: Partial<NonNullable<UsageSessionInput["setupTax"]>> = {}) {
  return {
    shapes: [],
    requests: [],
    firstResponse: null,
    isSubagent: false,
    unreadableShapes: 0,
    unusableRequests: 0,
    shapeConflicts: 0,
    ...patch
  };
}

function input(
  setupTax: NonNullable<UsageSessionInput["setupTax"]>,
  records: SessionRecord[] = []
): UsageSessionInput {
  return { records, projectLabel: "p", setupTax };
}

function builtinBucket(name: string, calls: number): CensusBucket {
  return {
    key: { kind: "builtin", toolName: name },
    label: name,
    callsMain: calls,
    callsWithSidechain: calls,
    sessions: 1,
    topSessions: [],
    tools: []
  };
}

function mcpBucket(server: string, tools: { toolName: string; calls: number }[]): CensusBucket {
  return {
    key: { kind: "mcp", server, toolName: "" },
    label: server,
    callsMain: tools.reduce((sum, tool) => sum + tool.calls, 0),
    callsWithSidechain: tools.reduce((sum, tool) => sum + tool.calls, 0),
    sessions: 1,
    topSessions: [],
    tools
  };
}

function censusOf(buckets: CensusBucket[], totalWithSidechain?: number): ToolCensus {
  const total = buckets.reduce((sum, bucket) => sum + bucket.callsWithSidechain, 0);
  return {
    buckets,
    totalCalls: { main: total, withSidechain: totalWithSidechain ?? total },
    agentReportedTotal: 0
  };
}

const BASH: ToolSpec = { name: "Bash", description: "run shell commands" };
const PENCIL_1: ToolSpec = {
  name: "mcp__pencil__get_editor_state",
  description: "read the editor state"
};
const PENCIL_2: ToolSpec = {
  name: "mcp__pencil__get_screenshot",
  description: "take a screenshot"
};
const CONTEXT_1: ToolSpec = {
  name: "mcp__context7__resolve-library-id",
  description: "resolve a library"
};
const CONTEXT_2: ToolSpec = {
  name: "mcp__context7__query-docs",
  description: "query docs"
};

const SHAPE_A = shape(
  "hash-a",
  ["You are a Claude agent."],
  [BASH, { name: "Monitor" }, PENCIL_1, PENCIL_2, CONTEXT_1, CONTEXT_2, { name: "Agent", description: "delegate" }]
);
const SHAPE_B = shape("hash-b", [], [BASH]);

function requestsFor(hash: string, count: number) {
  return Array.from({ length: count }, () => ({ timestamp: IN_WINDOW, shapeHash: hash }));
}

function defaultCensus(totalWithSidechain?: number) {
  return censusOf(
    [
      builtinBucket("Bash", 5),
      mcpBucket("pencil", [
        { toolName: "get_editor_state", calls: 0 },
        { toolName: "get_screenshot", calls: 0 }
      ]),
      mcpBucket("context7", [
        { toolName: "resolve-library-id", calls: 2 },
        { toolName: "query-docs", calls: 0 }
      ]),
      {
        key: { kind: "subagent", subagentType: "trellis" },
        label: "trellis",
        callsMain: 3,
        callsWithSidechain: 3,
        sessions: 1,
        topSessions: [],
        tools: []
      },
      {
        key: { kind: "skill", skillName: "commit" },
        label: "commit",
        callsMain: 1,
        callsWithSidechain: 1,
        sessions: 1,
        topSessions: [],
        tools: []
      }
    ],
    totalWithSidechain
  );
}

function baseInputs(): UsageSessionInput[] {
  return [
    input(
      facts({
        shapes: [SHAPE_A, SHAPE_B],
        requests: [
          ...requestsFor("hash-a", 8),
          ...requestsFor("hash-b", 2),
          { timestamp: IN_WINDOW, shapeHash: "hash-missing" },
          { timestamp: IN_WINDOW, shapeHash: null },
          { timestamp: BEFORE_WINDOW, shapeHash: "hash-a" }
        ]
      })
    )
  ];
}

describe("常量", () => {
  it("阈值与 design §0.6 一致", () => {
    expect(MIN_MEASURED_SESSIONS).toBe(5);
    expect(MIN_TOOL_CALLS_FOR_UNUSED).toBe(100);
    expect(TOP_UNUSED).toBe(5);
    expect(TOP_TOOLS).toBe(15);
    expect(MAX_SYSTEM_BLOCKS).toBe(4);
  });
});

describe("请求覆盖率", () => {
  it("matched / total 的口径：未匹配与无 hash 都进 total，但不进估算分母", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());

    expect(tax.requests).toEqual({
      total: 12,
      matched: 10,
      unmatched: 1,
      noHash: 1,
      coverage: 10 / 12,
      distinctShapes: 2,
      allDistinctShapes: 2,
      shapeRecords: 2
    });
  });

  it("形状记录在窗口外、请求在窗口内 → 仍按 shapeHash 命中", () => {
    // SHAPE_TIMESTAMP 是 2020 年；形状记录的时间不参与窗口。
    expect(SHAPE_A.timestamp).toBe(SHAPE_TIMESTAMP);
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    expect(tax.requests.matched).toBe(10);
  });

  it("窗口只筛左界：晚于 now 的请求仍计入（与 aggregateRange 同款）", () => {
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [SHAPE_A],
            requests: [{ timestamp: NOW + 86_400_000, shapeHash: "hash-a" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.requests.total).toBe(1);
    expect(tax.requests.matched).toBe(1);
  });

  it("时间戳无效的请求不计入 total，计入 unusableRequests", () => {
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [SHAPE_A],
            requests: [
              { timestamp: Number.NaN, shapeHash: "hash-a" },
              { timestamp: IN_WINDOW, shapeHash: "hash-a" }
            ],
            unusableRequests: 2
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.requests.total).toBe(1);
    expect(tax.notes.unusableRequests).toBe(3);
  });
});

describe("状态", () => {
  it("没有形状记录 → no-shape", () => {
    const tax = buildSetupTax([input(facts({ requests: requestsFor("hash-a", 1) }))], 7, NOW, defaultCensus());
    expect(tax.status).toBe("no-shape");
  });

  it("窗口内没有请求 → no-request", () => {
    const tax = buildSetupTax([input(facts({ shapes: [SHAPE_A] }))], 7, NOW, defaultCensus());
    expect(tax.status).toBe("no-request");
  });

  it("请求都不匹配 → no-match，dominant 为 null", () => {
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [SHAPE_A],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-missing" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.status).toBe("no-match");
    expect(tax.dominant).toBeNull();
  });

  it("所有命中形状都为空 → empty-shape", () => {
    const empty = shape("hash-empty", [], []);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [empty],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-empty" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.status).toBe("empty-shape");
    expect(tax.dominant?.chars).toEqual({ ascii: 0, nonAscii: 0 });
  });
});


describe("dominant", () => {
  it("按 matched 请求数取最多；share 分母是 matched", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    expect(tax.dominant?.hash).toBe("hash-a");
    expect(tax.dominant?.requests).toBe(8);
    expect(tax.dominant?.share).toBe(8 / 10);
  });

  it("并列时取 hash 码位序最小的一种", () => {
    const a = shape("hash-a", ["A"], []);
    const b = shape("hash-b", ["B"], []);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [b, a],
            requests: [
              { timestamp: IN_WINDOW, shapeHash: "hash-b" },
              { timestamp: IN_WINDOW, shapeHash: "hash-a" }
            ]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.dominant?.hash).toBe("hash-a");
    expect(tax.dominant?.share).toBe(0.5);
  });

  it("来源分组的 low/high 之和 = dominant 的 low/high", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    const groups = tax.dominant!.groups;
    const low = groups.reduce((sum, group) => sum + group.tokens.low, 0);
    const high = groups.reduce((sum, group) => sum + group.tokens.high, 0);
    const chars = groups.reduce((sum, group) => sum + group.chars.ascii + group.chars.nonAscii, 0);
    expect(low).toBe(tax.dominant!.tokens.low);
    expect(high).toBe(tax.dominant!.tokens.high);
    expect(chars).toBe(
      tax.dominant!.chars.ascii + tax.dominant!.chars.nonAscii
    );
  });

  it("分组顺序：system → 内置工具 → MCP（按 mid 降序）", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    const ids = tax.dominant!.groups.map((group) => group.id);
    expect(ids[0]).toBe("system");
    expect(ids[1]).toBe("builtin");
    const mcp = tax.dominant!.groups.filter((group) => group.kind === "mcp");
    expect(mcp.map((group) => group.server)).toEqual(
      [...mcp].sort((x, y) => y.tokens.mid - x.tokens.mid || (x.server! < y.server! ? -1 : 1)).map((group) => group.server)
    );
  });

  it("工具并集：MCP 短名、Agent 与 Task 合并成一行且调用只算一次", () => {
    const both = shape("hash-c", ["C"], [{ name: "Agent" }, { name: "Task" }]);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [both],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-c" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus(100)
    );
    const agentRows = tax.dominant!.tools.filter(
      (tool) => tool.shortName === "Agent / Task"
    );
    expect(agentRows).toHaveLength(1);
    expect(agentRows[0].calls).toBe(3);
    expect(tax.dominant!.groups.find((group) => group.kind === "builtin")?.toolCount).toBe(1);
  });

  it("工具体量取「包含它、请求数最多的形状」", () => {
    const long = shape("hash-long", [], [
      { name: "Bash", description: "a much longer definition than the other shape" }
    ]);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [SHAPE_A, long],
            requests: [
              ...requestsFor("hash-a", 3),
              { timestamp: IN_WINDOW, shapeHash: "hash-long" }
            ]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    const bashRow = tax.dominant!.tools.find((tool) => tool.name === "Bash");
    const expected = SHAPE_A.tools.find((tool) => tool.name === "Bash");
    expect(bashRow?.chars).toEqual(expected?.chars);
  });
});

describe("调用次数映射", () => {
  it("Bash 走 builtin 桶；sidechain 口径直接取 callsWithSidechain", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    expect(tax.dominant!.tools.find((tool) => tool.name === "Bash")?.calls).toBe(5);
  });

  it("MCP 工具按 server + 工具名取桶内 calls", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    expect(
      tax.dominant!.tools.find((tool) => tool.name === "mcp__context7__resolve-library-id")?.calls
    ).toBe(2);
    expect(
      tax.dominant!.tools.find((tool) => tool.name === "mcp__context7__query-docs")?.calls
    ).toBe(0);
  });

  it("Agent / Task 汇总全部 subagent 桶", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    expect(tax.dominant!.tools.find((tool) => tool.name === "Agent")?.calls).toBe(3);
  });
});

describe("装了但没用上", () => {
  it("整台 MCP server 全零合并成一条；部分在用时只列零调用的单个工具", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus(100));
    const kinds = tax.unused.items.map((item) => `${item.kind}:${item.label}`);
    expect(kinds).toContain("mcp-server:pencil（MCP）");
    expect(kinds).toContain("mcp-tool:query-docs");
    expect(kinds).not.toContain("mcp-server:context7（MCP）");
    expect(kinds).toContain("builtin:Monitor");
    expect(kinds).not.toContain("builtin:Bash");
  });

  it("server 组体量取包含它的代表性形状里的 server 总大小", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus(100));
    const item = tax.unused.items.find((entry) => entry.kind === "mcp-server");
    const expected = [PENCIL_1, PENCIL_2]
      .map((spec) => SHAPE_A.tools.find((tool) => tool.name === spec.name)!)
      .reduce(
        (acc, tool) => ({
          low: acc.low + tool.tokens.low,
          mid: acc.mid + tool.tokens.mid,
          high: acc.high + tool.tokens.high
        }),
        { low: 0, mid: 0, high: 0 }
      );
    expect(item?.toolCount).toBe(2);
    expect(item?.tokens).toEqual(expected);
    expect(item?.calls).toBe(0);
  });

  it("排序按 mid 降序，items 全给、hidden 只记前 5 之外", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus(100));
    const mids = tax.unused.items.map((item) => item.tokens.mid);
    expect([...mids].sort((a, b) => b - a)).toEqual(mids);
    expect(tax.unused.hidden).toBe(Math.max(0, tax.unused.items.length - TOP_UNUSED));
  });

  it("护栏：99 次工具调用不合格，100 次合格", () => {
    const inputs = [
      input(
        facts({
          shapes: [SHAPE_A],
          requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-a" }]
        })
      )
    ];
    expect(buildSetupTax(inputs, 7, NOW, defaultCensus(99)).unused.eligible).toBe(false);
    expect(buildSetupTax(inputs, 7, NOW, defaultCensus(100)).unused.eligible).toBe(true);
  });

  it("只有形状记录、没有请求引用的形状不参与零调用清单", () => {
    const unusedShape = shape("hash-unused", [], [{ name: "NeverUsed" }]);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [SHAPE_A, unusedShape],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-a" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus(100)
    );
    expect(tax.unused.items.some((item) => item.label === "NeverUsed")).toBe(false);
  });
});

describe("实测（首个响应输入）", () => {
  function sessionInput(startTs: number, inputTokens: number, patch = {}) {
    return input(
      facts({
        firstResponse: { timestamp: NOW - 1000, inputTokens },
        ...patch
      }),
      [record(startTs)]
    );
  }

  it("只取非 subagent、窗口内开始、首个响应 <= now、输入 > 0 的会话；取中位", () => {
    const inputs = [
      input(facts({ shapes: [SHAPE_A], requests: requestsFor("hash-a", 1) })),
      sessionInput(IN_WINDOW, 100),
      sessionInput(IN_WINDOW, 200),
      sessionInput(IN_WINDOW, 300),
      sessionInput(IN_WINDOW, 400, { isSubagent: true }),
      sessionInput(BEFORE_WINDOW, 500),
      sessionInput(IN_WINDOW, 600, { firstResponse: { timestamp: NOW + 1, inputTokens: 600 } }),
      sessionInput(IN_WINDOW, 0, { firstResponse: { timestamp: NOW - 1, inputTokens: 0 } })
    ];
    const tax = buildSetupTax(inputs, 7, NOW, defaultCensus());
    expect(tax.measured).toEqual({
      sessions: 3,
      medianInput: 200,
      minInput: 100,
      maxInput: 300
    });
  });

  it("偶数个会话取中间两数的平均", () => {
    const tax = buildSetupTax(
      [
        input(facts({ shapes: [SHAPE_A], requests: requestsFor("hash-a", 1) })),
        sessionInput(IN_WINDOW, 100),
        sessionInput(IN_WINDOW, 200),
        sessionInput(IN_WINDOW, 300),
        sessionInput(IN_WINDOW, 400)
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.measured.sessions).toBe(4);
    expect(tax.measured.medianInput).toBe(250);
  });

  it("没有可用会话时 medianInput 为 null，不写 0", () => {
    const tax = buildSetupTax(
      [input(facts({ shapes: [SHAPE_A], requests: requestsFor("hash-a", 1) }))],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.measured).toEqual({
      sessions: 0,
      medianInput: null,
      minInput: null,
      maxInput: null
    });
  });
});

describe("spread 与去重计数", () => {
  it("只有一种形状时 spread 为 null；多种时取各形状 mid 的最小/最大", () => {
    const single = buildSetupTax(
      [
        input(
          facts({
            shapes: [SHAPE_A],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-a" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(single.spread).toBeNull();

    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    expect(tax.spread?.count).toBe(2);
    expect(tax.spread?.min).toBeLessThanOrEqual(tax.spread?.max ?? 0);
  });

  it("同 hash 的多条记录只保留第一条；shapeRecords 是去重前条数", () => {
    const duplicate = shape("hash-a", ["You are a Claude agent."], SHAPE_A.tools.map((tool) => ({ name: tool.name })));
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [SHAPE_A, duplicate],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-a" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.requests.shapeRecords).toBe(2);
    expect(tax.requests.allDistinctShapes).toBe(1);
    expect(tax.requests.distinctShapes).toBe(1);
  });
});

describe("文本安全与确定性", () => {
  it("聚合结果的 JSON 里没有 system 原文、工具 description、schema 值", () => {
    const secretShape = shape(
      "hash-secret",
      [`${SENTINEL} system text`],
      [
        {
          name: "Bash",
          description: `${SENTINEL} tool description`,
          schema: { type: "object", properties: { command: { const: `${SENTINEL} schema` } } }
        }
      ]
    );
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [secretShape],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-secret" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    const serialized = JSON.stringify(tax);
    expect(serialized).not.toContain(SENTINEL);
    expect(serialized).not.toContain("system text");
    expect(serialized).not.toContain("tool description");
  });

  it("同一输入两次聚合逐字相同，且不含 NaN / Infinity", () => {
    const first = JSON.stringify(buildSetupTax(baseInputs(), 7, NOW, defaultCensus()));
    const second = JSON.stringify(buildSetupTax(baseInputs(), 7, NOW, defaultCensus()));
    expect(first).toBe(second);
    expect(first).not.toContain("null,\"mid\":null");
    expect(first).not.toContain("NaN");
    expect(first).not.toContain("Infinity");
  });

  it("window 记录本地日窗口起点", () => {
    const tax = buildSetupTax(baseInputs(), 7, NOW, defaultCensus());
    expect(tax.window.startTs).toBe(new Date(2026, 10, 26).getTime());
    expect(tax.window.days).toBe(7);
  });
});

describe("退化形状", () => {
  it("只有 system、没有工具：来源只有 system 组，工具并集为空", () => {
    const systemOnly = shape("hash-sys", ["You are a Claude agent."], []);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [systemOnly],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-sys" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus(100)
    );
    expect(tax.status).toBe("ok");
    expect(tax.dominant?.groups.map((group) => group.id)).toEqual(["system"]);
    expect(tax.dominant?.tools).toEqual([]);
    expect(tax.unused.items).toEqual([]);
  });

  it("只有工具、没有 system：不渲染空的 system 组", () => {
    const toolsOnly = shape("hash-tool", [], [{ name: "Monitor" }]);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [toolsOnly],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-tool" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus(100)
    );
    expect(tax.status).toBe("ok");
    expect(tax.dominant?.groups.map((group) => group.id)).toEqual(["builtin"]);
  });

  it("工具并集跨全部有请求的形状，不只是 dominant", () => {
    const first = shape("hash-1", ["A"], [{ name: "Read" }]);
    const second = shape("hash-2", ["B"], [{ name: "Write" }]);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [first, second],
            requests: [
              { timestamp: IN_WINDOW, shapeHash: "hash-1" },
              { timestamp: IN_WINDOW, shapeHash: "hash-1" },
              { timestamp: IN_WINDOW, shapeHash: "hash-2" }
            ]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.dominant?.hash).toBe("hash-1");
    expect(tax.dominant?.tools.map((tool) => tool.name).sort()).toEqual(["Read", "Write"]);
  });

  it("只有一种形状的 system-only 输入不会出现 NaN 或负值", () => {
    const systemOnly = shape("hash-sys", ["短提示"], []);
    const tax = buildSetupTax(
      [
        input(
          facts({
            shapes: [systemOnly],
            requests: [{ timestamp: IN_WINDOW, shapeHash: "hash-sys" }]
          })
        )
      ],
      7,
      NOW,
      defaultCensus()
    );
    expect(tax.dominant?.tokens.low).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(tax.dominant?.tokens.mid)).toBe(false);
    expect(tax.requests.coverage).toBe(1);
  });
});
