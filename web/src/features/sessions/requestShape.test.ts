import { describe, expect, it } from "vitest";
import {
  CHARS_ASCII_HIGH,
  CHARS_ASCII_LOW,
  CHARS_NON_ASCII_HIGH,
  CHARS_NON_ASCII_LOW,
  classifySystemBlock,
  countCodePoints,
  estimateTokens,
  measureRequestShape
} from "./requestShape";

/** 任何「原文不得留存」类断言共用的哨兵。 */
const SENTINEL = "__SENTINEL_DO_NOT_KEEP__";

function shapeRecord(system: unknown[], tools: unknown[], hash = "hash-a") {
  return { type: "api-request-shape", shapeHash: hash, shape: { system, tools } };
}

describe("countCodePoints", () => {
  it("纯 ASCII 全部计入 ascii", () => {
    expect(countCodePoints("Hello, world!")).toEqual({ ascii: 13, nonAscii: 0 });
  });

  it("CJK 按码位计入 nonAscii", () => {
    expect(countCodePoints("你好世界")).toEqual({ ascii: 0, nonAscii: 4 });
  });

  it("emoji（代理对）算一个码位，不是两个 UTF-16 单元", () => {
    expect(countCodePoints("🙂")).toEqual({ ascii: 0, nonAscii: 1 });
    expect(countCodePoints("🙂🙂")).toEqual({ ascii: 0, nonAscii: 2 });
  });

  it("组合字符按各自码位计数", () => {
    // e + combining acute = 2 个码位。
    expect(countCodePoints("e\u0301")).toEqual({ ascii: 1, nonAscii: 1 });
  });

  it("空串与超长文本都不 throw", () => {
    expect(countCodePoints("")).toEqual({ ascii: 0, nonAscii: 0 });
    const long = "a".repeat(100_000);
    expect(countCodePoints(long)).toEqual({ ascii: 100_000, nonAscii: 0 });
  });
});

describe("estimateTokens", () => {
  it("字符 → token 的比例区间钉在常量上", () => {
    expect(CHARS_ASCII_LOW).toBe(4.5);
    expect(CHARS_ASCII_HIGH).toBe(3.5);
    expect(CHARS_NON_ASCII_LOW).toBe(2);
    expect(CHARS_NON_ASCII_HIGH).toBe(1);
  });

  it("纯 ASCII：9 字符 → low 2 / high 3", () => {
    expect(estimateTokens({ ascii: 9, nonAscii: 0 })).toEqual({
      low: Math.round(9 / 4.5),
      mid: Math.round((9 / 4.5 + 9 / 3.5) / 2),
      high: Math.round(9 / 3.5)
    });
  });

  it("非 ASCII 用 2–1 字符/token 的更宽区间", () => {
    expect(estimateTokens({ ascii: 0, nonAscii: 2 })).toEqual({ low: 1, mid: 2, high: 2 });
  });

  it("恒满足 low <= mid <= high，且 0 字符给 0", () => {
    expect(estimateTokens({ ascii: 0, nonAscii: 0 })).toEqual({ low: 0, mid: 0, high: 0 });
    for (const chars of [
      { ascii: 1, nonAscii: 0 },
      { ascii: 3, nonAscii: 5 },
      { ascii: 1000, nonAscii: 999 },
      { ascii: 1_000_000, nonAscii: 500_000 }
    ]) {
      const tokens = estimateTokens(chars);
      expect(tokens.low).toBeLessThanOrEqual(tokens.mid);
      expect(tokens.mid).toBeLessThanOrEqual(tokens.high);
      expect(Number.isFinite(tokens.low + tokens.mid + tokens.high)).toBe(true);
    }
  });
});

describe("classifySystemBlock", () => {
  it("短、无标题、无注入标记 → base", () => {
    expect(classifySystemBlock("You are a helpful assistant.")).toBe("base");
  });

  it("有标题且出现指令特征词 → instructions", () => {
    expect(classifySystemBlock("# Guidelines\nFollow CLAUDE.md.")).toBe("instructions");
  });

  it("只有 <system-reminder> → injected", () => {
    expect(classifySystemBlock("hello\n<system-reminder>be careful</system-reminder>")).toBe(
      "injected"
    );
  });

  it("同时有标题与注入标记 → mixed（不硬拆）", () => {
    expect(
      classifySystemBlock("# Rules\n<system-reminder>be careful</system-reminder>")
    ).toBe("mixed");
  });

  it("长、无标题、无标记 → unknown", () => {
    expect(classifySystemBlock("x".repeat(201))).toBe("unknown");
  });
});

describe("measureRequestShape", () => {
  it("system 与 tools 只量字符，不保留原文", () => {
    const measure = measureRequestShape(
      shapeRecord(
        [{ type: "text", text: `${SENTINEL} system` }],
        [
          {
            name: "Bash",
            description: `${SENTINEL} description`,
            input_schema: { type: "object", properties: { command: { const: SENTINEL } } }
          }
        ]
      ),
      123
    );

    expect(measure).not.toBeNull();
    expect(measure?.system).toHaveLength(1);
    expect(measure?.system[0]).toMatchObject({ index: 1, kind: "base" });
    expect(measure?.tools).toHaveLength(1);
    expect(measure?.tools[0].name).toBe("Bash");
    // 字符数为正，且整个测量结果的 JSON 里没有哨兵。
    expect(measure?.tools[0].chars.ascii).toBeGreaterThan(0);
    expect(JSON.stringify(measure)).not.toContain(SENTINEL);
  });

  it("工具体量 = name + description + safeStringify(input_schema)", () => {
    const measure = measureRequestShape(
      shapeRecord(
        [],
        [{ name: "Read", description: "read a file", input_schema: { type: "object" } }]
      )
    );
    const tool = measure?.tools[0];
    const expected = countCodePoints('Read\nread a file\n{"type":"object"}');
    expect(tool?.chars).toEqual(expected);
    expect(tool?.tokens).toEqual(estimateTokens(expected));
  });

  it("缺失字段按空计；input_schema 为循环引用也不 throw", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const measure = measureRequestShape(
      shapeRecord([], [{ name: "Bash", input_schema: circular }, { name: "Read" }])
    );
    expect(measure?.tools.map((tool) => tool.name)).toEqual(["Bash", "Read"]);
    expect(measure?.tools[0].chars.ascii).toBeGreaterThan(0);
  });

  it("非 text / text 缺失的 system 块按空文本计，分类 unknown", () => {
    const measure = measureRequestShape(
      shapeRecord([{ type: "image", source: "..." }, { type: "text" }], [])
    );
    expect(measure?.system).toEqual([
      { index: 1, kind: "unknown", chars: { ascii: 0, nonAscii: 0 }, tokens: { low: 0, mid: 0, high: 0 } },
      { index: 2, kind: "unknown", chars: { ascii: 0, nonAscii: 0 }, tokens: { low: 0, mid: 0, high: 0 } }
    ]);
  });

  it("重名工具取第一条并计入 conflicts", () => {
    const measure = measureRequestShape(
      shapeRecord(
        [],
        [
          { name: "Bash", description: "first" },
          { name: "Bash", description: "second and longer" }
        ]
      )
    );
    expect(measure?.tools).toHaveLength(1);
    expect(measure?.conflicts).toBe(1);
  });

  it("畸形记录返回 null，不 throw", () => {
    expect(measureRequestShape(null)).toBeNull();
    expect(measureRequestShape("nope")).toBeNull();
    expect(measureRequestShape({ shapeHash: "h" })).toBeNull();
    expect(measureRequestShape({ shape: { system: [], tools: [] } })).toBeNull();
  });

  it("system / tools 不是数组时按空处理，单个畸形工具项跳过", () => {
    const measure = measureRequestShape({
      shapeHash: "h",
      shape: { system: "not-an-array", tools: [42, {}, { name: "Bash" }] }
    });
    expect(measure?.system).toEqual([]);
    expect(measure?.tools.map((tool) => tool.name)).toEqual(["Bash"]);
  });

  it("同一输入重复测量结果逐字相同（确定性）", () => {
    const record = shapeRecord(
      [{ type: "text", text: "You are Claude." }],
      [{ name: "Bash", description: "run", input_schema: { type: "object" } }]
    );
    expect(measureRequestShape(record, 1)).toEqual(measureRequestShape(record, 1));
  });
});
