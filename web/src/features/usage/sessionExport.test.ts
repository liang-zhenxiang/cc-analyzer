import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { ToolCallFact } from "./toolCensus";
import type { UsageSessionInput } from "./usageAggregations";
import {
  SESSION_EXPORT_CSV_COLUMNS,
  SESSION_EXPORT_FIELDS_V1,
  SESSION_EXPORT_SCHEMA,
  SESSION_EXPORT_VERSION,
  buildSessionExport,
  sessionExportCsvText,
  sessionExportFileName,
  sessionExportJsonText,
  toNdjson
} from "./sessionExport";
import { CSV_BOM, CSV_EOL } from "./csvExport";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import type { SessionNotesState } from "../sessions/sessionNotes";

/**
 * 契约测试：这里钉的是 Issue #425 的**字段表本身**。
 *
 * 任何一行失败都意味着「导出物的形状变了」——要么改回，要么按兼容承诺
 * 升 `version` 并同步改 `docs/SESSION_EXPORT.md`。不允许让它悄悄漂移。
 */

const NOW = new Date(2026, 11, 4, 9, 0, 0).getTime(); // 本地 2026-12-04 09:00
const DAY = 86_400_000;
const SENTINEL = "__SENTINEL_DO_NOT_EXPORT__";

afterEach(() => {
  resetCustomPricingForTest();
});

function record(
  overrides: Partial<SessionRecord> & Pick<SessionRecord, "timestamp" | "kind">
): SessionRecord {
  return {
    id: `id-${overrides.timestamp}-${overrides.kind}`,
    fullId: `full-${overrides.timestamp}-${overrides.kind}`,
    durationMs: 0,
    text: SENTINEL,
    isError: false,
    raw: { secret: SENTINEL },
    ...overrides
  };
}

function usage(input: number, output: number, cacheCreation = 0, cacheRead = 0): SessionUsage {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheCreationTokens: cacheCreation,
    cacheReadTokens: cacheRead
  };
}

function input(overrides: Partial<UsageSessionInput> = {}): UsageSessionInput {
  return {
    projectLabel: "-Users-tester-secret-project",
    projectPath: "/Users/tester/secret/project",
    session: {
      sessionId: "session-1",
      path: "/Users/tester/.claude/projects/-Users-tester-secret-project/session-1.jsonl",
      projectLabel: "-Users-tester-secret-project",
      cwd: "/Users/tester/secret/project",
      hasRecords: true,
      mtimeMs: NOW,
      sizeBytes: 1
    },
    records: [
      record({
        kind: "user",
        timestamp: NOW - 3_600_000,
        text: SENTINEL
      }),
      record({
        kind: "assistant",
        timestamp: NOW - 3_000_000,
        model: "claude-sonnet-4-5-20250929",
        usage: usage(1_000, 200, 300, 4_000)
      })
    ],
    ...overrides
  };
}

/** 最小 RFC 4180 读取器：证明引号里的逗号不会被当成列分隔。 */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else {
      field += char;
    }
  }
  return rows;
}

/** 去掉文件头的 BOM 后按行切开（最后一个 CRLF 之后没有空行）。 */
function csvRows(text: string): string[][] {
  expect(text.startsWith(CSV_BOM)).toBe(true);
  return parseCsvRows(text.slice(CSV_BOM.length));
}

test("CSV：表头即列白名单，source 之后是 note/tags，文件带 BOM 与 CRLF", () => {
  const data = buildSessionExport([input()], 30, NOW);
  const csv = sessionExportCsvText(data);

  expect(csv.startsWith(CSV_BOM)).toBe(true);
  // 与 JSON 的字段表一样，没有 schema/version 这样的元数据行。
  const [header, first] = csvRows(csv);
  expect(header).toEqual([...SESSION_EXPORT_CSV_COLUMNS]);
  expect(header!.at(-3)).toBe("source");
  expect(header!.at(-2)).toBe("note");
  expect(header!.at(-1)).toBe("tags");
  expect(first!.at(-3)).toBe("claude");
  // 没有备注与标签：末尾两列是空单元格。
  expect(first!.at(-2)).toBe("");
  expect(first!.at(-1)).toBe("");
  expect(first![0]).toBe("session-1");
  expect(first![1]).toBe("project");
  // 四类 token 拆开、顺序与 JSON 的 tokens 对象一致。
  expect(first!.slice(6, 10)).toEqual(["1000", "200", "300", "4000"]);
  // 行尾统一 CRLF，且最后一行也带。
  expect(csv.endsWith(CSV_EOL)).toBe(true);
  expect(csv.replaceAll(CSV_EOL, "")).not.toContain("\n");
});

test("CSV：Codex 行写出 codex，旧输入缺省 claude", () => {
  const data = buildSessionExport(
    [
      input(),
      input({
        projectLabel: "-repo-codex",
        projectPath: "/Users/tester/repo-codex",
        source: "codex"
      })
    ],
    30,
    NOW
  );

  const rows = csvRows(sessionExportCsvText(data));
  expect(rows).toHaveLength(3);
  expect(rows[1]!.at(-3)).toBe("claude");
  expect(rows[2]!.at(-3)).toBe("codex");
});

test("CSV：null 写成空单元格，models 用分号连接", () => {
  const data = buildSessionExport(
    [
      input({
        records: [
          record({ kind: "user", timestamp: NOW - 60_000 }),
          record({
            kind: "assistant",
            timestamp: NOW - 30_000,
            model: "model-a",
            usage: usage(1, 2)
          }),
          record({
            kind: "assistant",
            timestamp: NOW - 20_000,
            model: "model-b",
            usage: usage(3, 4)
          })
        ]
      })
    ],
    30,
    NOW
  );

  const [header, row] = csvRows(sessionExportCsvText(data));
  const at = (name: string) => row![header!.indexOf(name)];
  // 多模型按首次出现顺序，用分号连接。
  expect(at("models")).toBe("model-a;model-b");
  // 两个模型都不在定价快照里 → costUsd 的 null 必须是空单元格，不是 0 或 "null"。
  expect(at("costUsd")).toBe("");
});

test("CSV：含逗号与双引号的项目名按 RFC 4180 转义", () => {
  const data = buildSessionExport(
    [input({ projectLabel: "-tmp-x", projectPath: '/Users/tester/tmp/we,ird"proj' })],
    30,
    NOW
  );

  const csv = sessionExportCsvText(data);
  expect(csv).toContain('"we,ird""proj"');
  const [, row] = csvRows(csv);
  // 转义往返后仍是一个字段，列数不漂移。
  expect(row).toHaveLength(SESSION_EXPORT_CSV_COLUMNS.length);
  expect(row![1]).toBe('we,ird"proj');
});

test("CSV：以 - 开头的项目名不会被公式防护改写（CWE-1236 的例外）", () => {
  // Claude 的项目目录名编码后总是以 `-` 开头；如果照搬 /^[=+\-@\t\r]/，
  // 脚本读到的会是 `'-repo-demo`，这是数据损坏而不是安全。
  const data = buildSessionExport(
    [input({ projectLabel: "-repo-demo", projectPath: "/Users/tester/-repo-demo" })],
    30,
    NOW
  );

  const csv = sessionExportCsvText(data);
  const [header, row] = csvRows(csv);
  expect(row![header!.indexOf("project")]).toBe("-repo-demo");
  expect(csv).not.toContain("'-repo-demo");
});

test("CSV：空窗口只有表头（仍是合法 CSV）", () => {
  const data = buildSessionExport([], 30, NOW);
  const rows = csvRows(sessionExportCsvText(data));
  expect(rows).toEqual([[...SESSION_EXPORT_CSV_COLUMNS]]);
});

test("顶层结构：schema、version、generatedAt、range 与会话数组", () => {
  const data = buildSessionExport([input()], 30, NOW);

  expect(Object.keys(data)).toEqual([
    "schema",
    "version",
    "generatedAt",
    "range",
    "customPricingModels",
    "sessions"
  ]);
  expect(data.schema).toBe(SESSION_EXPORT_SCHEMA);
  expect(data.schema).toBe("cc-analyzer.sessions");
  expect(data.version).toBe(SESSION_EXPORT_VERSION);
  expect(data.version).toBe(1);
  expect(data.generatedAt).toBe(new Date(NOW).toISOString());
  expect(data.range).toEqual({ days: 30, start: "2026-11-05", end: "2026-12-04" });
});

test("会话对象字段完整、类型正确，且键序就是 v1 白名单", () => {
  const [session] = buildSessionExport([input()], 30, NOW).sessions;

  expect(Object.keys(session!)).toEqual([...SESSION_EXPORT_FIELDS_V1]);
  expect(session!.sessionId).toBe("session-1");
  // 项目只出 basename，绝不带绝对路径。
  expect(session!.project).toBe("project");
  expect(session!.startedAt).toBe(new Date(NOW - 3_600_000).toISOString());
  expect(session!.endedAt).toBe(new Date(NOW - 3_000_000).toISOString());
  expect(session!.durationMs).toBe(600_000);
  expect(session!.models).toEqual(["claude-sonnet-4-5-20250929"]);
  expect(session!.tokens).toEqual({
    input: 1_000,
    output: 200,
    cacheCreation: 300,
    cacheRead: 4_000
  });
  expect(typeof session!.costUsd).toBe("number");
  expect(session!.pricingAsOf).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
  expect(session!.messages).toBe(2);
  expect(session!.toolCalls).toBe(0);
  // Issue #514：无备注时仍输出默认值，读方不必处理缺省键。
  expect(session!.note).toBe("");
  expect(session!.tags).toEqual([]);
});

test("source 标记数据来源：Codex 原样写出，缺省按 claude（Issue #447）", () => {
  const [claude, codex] = buildSessionExport(
    [
      input(),
      input({
        projectLabel: "-repo-codex",
        projectPath: "/repo/codex",
        source: "codex",
        session: {
          sessionId: "codex-1",
          path: "/home/tester/.codex/sessions/rollout-codex-1.jsonl",
          projectLabel: "codex",
          cwd: "/repo/codex",
          hasRecords: true,
          mtimeMs: NOW,
          sizeBytes: 1
        }
      })
    ],
    30,
    NOW
  ).sessions;

  expect(claude!.source).toBe("claude");
  expect(codex!.source).toBe("codex");
  // 既有字段位置不挪动；Issue #514 的 note / tags 追加在白名单末尾，version 仍为 1。
  expect(SESSION_EXPORT_FIELDS_V1.indexOf("source")).toBe(11);
  expect(SESSION_EXPORT_FIELDS_V1.slice(-2)).toEqual(["note", "tags"]);
  expect(SESSION_EXPORT_VERSION).toBe(1);
  expect(Object.keys(codex!)).toEqual([...SESSION_EXPORT_FIELDS_V1]);
});

test("模型去重且按首次出现顺序", () => {  const [session] = buildSessionExport(
    [
      input({
        records: [
          record({ kind: "assistant", timestamp: NOW - 2_000, model: "claude-opus-4", usage: usage(1, 1) }),
          record({ kind: "assistant", timestamp: NOW - 1_000, model: "claude-haiku-4", usage: usage(1, 1) }),
          record({ kind: "assistant", timestamp: NOW, model: "claude-opus-4", usage: usage(1, 1) })
        ]
      })
    ],
    30,
    NOW
  ).sessions;

  expect(session!.models).toEqual(["claude-opus-4", "claude-haiku-4"]);
});

test("单记录会话的 durationMs 是 null（量不出跨度），不是 0", () => {
  const [session] = buildSessionExport(
    [input({ records: [record({ kind: "user", timestamp: NOW - 1_000 })] })],
    30,
    NOW
  ).sessions;

  expect(session!.startedAt).toBe(session!.endedAt);
  expect(session!.durationMs).toBeNull();
});

test("costUsd：无法定价是 null，真的零成本是 0——两者永不混用", () => {
  const unknowable = buildSessionExport(
    [
      input({
        records: [
          record({
            kind: "assistant",
            timestamp: NOW - 1_000,
            // 不在 Claude 定价表里的模型：整会话无法定价。
            model: "other-vendor-model",
            usage: usage(1_000, 200)
          })
        ]
      })
    ],
    30,
    NOW
  ).sessions[0]!;

  const zeroCost = buildSessionExport(
    [
      input({
        records: [
          record({
            kind: "assistant",
            timestamp: NOW - 1_000,
            model: "claude-sonnet-4-5-20250929",
            usage: usage(0, 0, 0, 0)
          })
        ]
      })
    ],
    30,
    NOW
  ).sessions[0]!;

  const noUsage = buildSessionExport(
    [input({ records: [record({ kind: "user", timestamp: NOW - 1_000 })] })],
    30,
    NOW
  ).sessions[0]!;

  expect(unknowable.costUsd).toBeNull();
  expect(zeroCost.costUsd).toBe(0);
  expect(noUsage.costUsd).toBe(0);
});

test("NDJSON 行数 = 会话数，每行可独立 JSON.parse，且与 JSON 形式内容一致", () => {
  const data = buildSessionExport(
    [
      input(),
      input({
        projectLabel: "-repo-other",
        projectPath: "/repo/other",
        session: {
          sessionId: "session-2",
          path: "/tmp/session-2.jsonl",
          projectLabel: "-repo-other",
          hasRecords: true,
          mtimeMs: NOW,
          sizeBytes: 1
        },
        records: [record({ kind: "user", timestamp: NOW - 5_000 })]
      })
    ],
    30,
    NOW
  );

  const text = toNdjson(data);
  const lines = text.split("\n").filter((line) => line.length > 0);

  expect(lines).toHaveLength(data.sessions.length);
  expect(data.sessions).toHaveLength(2);
  lines.forEach((line, index) => {
    expect(JSON.parse(line)).toEqual(data.sessions[index]);
  });
});

test("空窗口导出合法：JSON 是空数组，NDJSON 是零行", () => {
  const data = buildSessionExport([], 7, NOW);

  expect(data.sessions).toEqual([]);
  expect(() => JSON.parse(sessionExportJsonText(data))).not.toThrow();
  expect(toNdjson(data)).toBe("");
});

test("窗口外记录被排除；整会话都在窗口外的会话不出现", () => {
  const data = buildSessionExport(
    [
      input({
        records: [
          record({ kind: "user", timestamp: NOW - 40 * DAY }), // 窗外
          record({ kind: "user", timestamp: NOW - 1_000 }) // 窗内
        ]
      }),
      input({
        records: [record({ kind: "user", timestamp: NOW - 40 * DAY })] // 全部窗外
      })
    ],
    30,
    NOW
  );

  expect(data.sessions).toHaveLength(1);
  expect(data.sessions[0]!.messages).toBe(1);
  expect(data.sessions[0]!.startedAt).toBe(new Date(NOW - 1_000).toISOString());
});

test("toolCalls 用扫描事实时含内联 sidechain，并按窗口过滤", () => {
  const facts: ToolCallFact[] = [
    { key: { kind: "builtin", toolName: "Bash" }, timestamp: NOW - 2_000, sidechain: false },
    { key: { kind: "builtin", toolName: "Read" }, timestamp: NOW - 1_000, sidechain: true },
    { key: { kind: "builtin", toolName: "Read" }, timestamp: NOW - 40 * DAY, sidechain: false }
  ];
  const [session] = buildSessionExport([input({ toolCalls: facts })], 30, NOW).sessions;

  expect(session!.toolCalls).toBe(2);
});

test("没有 toolCalls 事实时退回主链工具记录计数", () => {
  const [session] = buildSessionExport(
    [
      input({
        toolCalls: undefined,
        records: [
          record({ kind: "tool", timestamp: NOW - 2_000, toolName: "Bash" }),
          record({ kind: "tool", timestamp: NOW - 1_000, toolName: "Read" })
        ]
      })
    ],
    30,
    NOW
  ).sessions;

  expect(session!.toolCalls).toBe(2);
});

test("导出物不含消息原文、工具输入输出与绝对路径（sentinel 断言）", () => {
  const data = buildSessionExport(
    [
      input({
        records: [
          record({
            kind: "user",
            timestamp: NOW - 3_000,
            text: SENTINEL
          }),
          record({
            kind: "assistant",
            timestamp: NOW - 2_000,
            model: "claude-sonnet-4-5-20250929",
            text: SENTINEL,
            toolInput: { command: SENTINEL },
            toolResult: SENTINEL,
            usage: usage(10, 10)
          })
        ]
      })
    ],
    30,
    NOW
  );

  const json = sessionExportJsonText(data);
  const ndjson = toNdjson(data);

  for (const text of [json, ndjson]) {
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain(".claude/projects");
    expect(text).not.toContain(".jsonl");
    expect(text).not.toContain("toolInput");
    expect(text).not.toContain("toolResult");
  }
});

test("文件名按导出当天，扩展名跟随格式，不含空格", () => {
  const at = new Date(2026, 0, 2, 3, 4, 5).getTime();
  expect(sessionExportFileName("json", at)).toBe("cc-analyzer-sessions-2026-01-02.json");
  expect(sessionExportFileName("ndjson", at)).toBe("cc-analyzer-sessions-2026-01-02.ndjson");
  expect(sessionExportFileName("csv", at)).toBe("cc-analyzer-sessions-2026-01-02.csv");
});

test("兼容承诺落在文档里：schema、字段表与 null 语义都写了", () => {
  const doc = readFileSync(resolve(process.cwd(), "../docs/SESSION_EXPORT.md"), "utf8");

  expect(doc).toContain(SESSION_EXPORT_SCHEMA);
  expect(doc).toContain(`version`);
  expect(doc).toContain("只增不减");
  expect(doc).toContain("新增字段不升版本");
  // 顶层新增字段也要写进文档（Issue #487）。
  expect(doc).toContain("customPricingModels");
  // 字段表必须逐字覆盖 v1 白名单，删文档或删字段都会红。
  for (const field of SESSION_EXPORT_FIELDS_V1) {
    expect(doc).toContain(`\`${field}\``);
  }
  // CSV 的列名同样写进文档（含拆开后的四个 token 列）。
  for (const column of SESSION_EXPORT_CSV_COLUMNS) {
    expect(doc).toContain(column);
  }
  expect(doc).toContain("空单元格");
  expect(doc).toContain("null");
  expect(doc).toContain("不是 0");
});

test("自定义价模型清单：只列本次出现的模型 id、排序稳定、不含单价（Issue #487）", () => {
  setCustomPrice("glm-4", {
    input: 3,
    output: 3,
    cacheCreation: 3,
    cacheRead: 3
  });
  setCustomPrice("deepseek-chat", {
    input: 1,
    output: 2,
    cacheCreation: 3,
    cacheRead: 0.5
  });
  // 已填价但本次导出里没有出现的模型不该进清单。
  setCustomPrice("not-in-export", {
    input: 9,
    output: 9,
    cacheCreation: 9,
    cacheRead: 9
  });

  const data = buildSessionExport(
    [
      input({
        records: [
          record({
            kind: "assistant",
            timestamp: NOW - 2_000,
            model: "glm-4",
            usage: usage(1_000_000, 0)
          }),
          record({
            kind: "assistant",
            timestamp: NOW - 1_000,
            model: "deepseek-chat",
            usage: usage(1_000_000, 0)
          })
        ]
      })
    ],
    30,
    NOW
  );

  expect(data.customPricingModels).toEqual(["deepseek-chat", "glm-4"]);
  // 金额按自定义价算：1M input × $1 + 1M input × $3 = $4。
  expect(data.sessions[0]!.costUsd).toBeCloseTo(4, 12);
  // 顶层新增字段不升版本；会话对象字段表一个都没动。
  expect(data.version).toBe(1);
  expect(Object.keys(data.sessions[0]!)).toEqual([...SESSION_EXPORT_FIELDS_V1]);

  resetCustomPricingForTest();
});

/* ---------- Issue #514：会话备注与标签 ---------- */

const NOTE_PATH = "/Users/tester/.claude/projects/-Users-tester-secret-project/session-1.jsonl";

function notesState(overrides: Partial<SessionNotesState["notes"]> = {}): SessionNotesState {
  return {
    notes: {
      [NOTE_PATH]: {
        note: "排查导出字段",
        tags: ["回归", "重要"],
        updatedAt: NOW
      },
      ...overrides
    }
  };
}

test("备注与标签：JSON / NDJSON 会话对象末尾追加 note 与 tags，按 path 取文本", () => {
  const notes = notesState();
  const data = buildSessionExport([input()], 30, NOW, notes);
  const [session] = data.sessions;

  expect(Object.keys(session!)).toEqual([...SESSION_EXPORT_FIELDS_V1]);
  expect(session!.note).toBe("排查导出字段");
  expect(session!.tags).toEqual(["回归", "重要"]);
  // 兼容承诺：新增字段不升版本。
  expect(data.version).toBe(1);

  const json = sessionExportJsonText(data);
  const ndjson = toNdjson(data);
  for (const text of [json, ndjson]) {
    expect(text).toContain("排查导出字段");
    expect(text).toContain("回归");
    // 备注只按 path 本地索引；导出物里绝不出现本机路径或日志文件名。
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain("/.claude/");
    expect(text).not.toContain(".jsonl");
  }
  expect(JSON.parse(ndjson.trim())).toEqual(session);
});

test("备注与标签：没有备注 / path 不匹配时输出默认值 \"\" 与 []", () => {
  const [plain] = buildSessionExport([input()], 30, NOW).sessions;
  expect(plain!.note).toBe("");
  expect(plain!.tags).toEqual([]);

  const otherPath: SessionNotesState = {
    notes: {
      "/Users/tester/other-session.jsonl": {
        note: "不该串到别的会话",
        tags: ["x"],
        updatedAt: NOW
      }
    }
  };
  const [unmatched] = buildSessionExport([input()], 30, NOW, otherPath).sessions;
  expect(unmatched!.note).toBe("");
  expect(unmatched!.tags).toEqual([]);
});

test("备注来源接受裸映射与 Map；tags 返回独立数组不共享引用", () => {
  const entry = { note: "裸映射", tags: ["a"], updatedAt: NOW };
  const [fromRecord] = buildSessionExport([input()], 30, NOW, { [NOTE_PATH]: entry }).sessions;
  expect(fromRecord!.note).toBe("裸映射");
  expect(fromRecord!.tags).toEqual(["a"]);
  expect(fromRecord!.tags).not.toBe(entry.tags);

  const map = new Map([[NOTE_PATH, { note: "Map 来源", tags: ["b", "c"], updatedAt: NOW }]]);
  const [fromMap] = buildSessionExport([input()], 30, NOW, map).sessions;
  expect(fromMap!.note).toBe("Map 来源");
  expect(fromMap!.tags).toEqual(["b", "c"]);
});

test("备注与标签：只导出文本，不把会话正文带进导出物", () => {
  const data = buildSessionExport(
    [
      input({
        records: [
          record({ kind: "user", timestamp: NOW - 3_000, text: SENTINEL }),
          record({
            kind: "assistant",
            timestamp: NOW - 2_000,
            model: "claude-sonnet-4-5-20250929",
            text: SENTINEL,
            toolInput: { command: SENTINEL },
            toolResult: SENTINEL,
            usage: usage(10, 10)
          })
        ]
      })
    ],
    30,
    NOW,
    notesState()
  );

  for (const text of [sessionExportJsonText(data), toNdjson(data)]) {
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain("排查导出字段");
    expect(text).toContain("回归");
  }
});

test("CSV：note、tags 追加在末尾，tags 分号连接，空值为空单元格", () => {
  const data = buildSessionExport(
    [
      input(),
      input({
        projectLabel: "-repo-two",
        projectPath: "/repo/two",
        session: {
          sessionId: "session-2",
          path: "/Users/tester/.claude/projects/-repo-two/session-2.jsonl",
          projectLabel: "-repo-two",
          cwd: "/repo/two",
          hasRecords: true,
          mtimeMs: NOW,
          sizeBytes: 1
        }
      })
    ],
    30,
    NOW,
    notesState()
  );
  const rows = csvRows(sessionExportCsvText(data));
  const [header] = rows;

  expect(header).toEqual([...SESSION_EXPORT_CSV_COLUMNS]);
  expect(header!.slice(-2)).toEqual(["note", "tags"]);
  expect(rows[1]).toHaveLength(SESSION_EXPORT_CSV_COLUMNS.length);
  expect(rows[1]!.at(-3)).toBe("claude");
  expect(rows[1]!.at(-2)).toBe("排查导出字段");
  expect(rows[1]!.at(-1)).toBe("回归;重要");
  // 第二条没有备注：末尾两列是空单元格（不是 "null" 或 "[]"）。
  expect(rows[2]!.at(-2)).toBe("");
  expect(rows[2]!.at(-1)).toBe("");
});

test("CSV：备注含逗号 / 引号 / 换行按 RFC 4180 转义，往返后文本不变", () => {
  const note = '含逗号, 引号"与\n换行';
  const data = buildSessionExport([input()], 30, NOW, {
    notes: { [NOTE_PATH]: { note, tags: ["x"], updatedAt: NOW } }
  });
  const csv = sessionExportCsvText(data);
  const rows = csvRows(csv);

  expect(csv).toContain('"含逗号, 引号""与\n换行"');
  expect(rows[1]).toHaveLength(SESSION_EXPORT_CSV_COLUMNS.length);
  expect(rows[1]!.at(-2)).toBe(note);
});

test("CSV：note / tags 同样经过公式注入防护（CWE-1236）", () => {
  const data = buildSessionExport([input()], 30, NOW, {
    notes: {
      [NOTE_PATH]: {
        note: "=SUM(A1)+cmd()",
        tags: ["=cmd", "+x"],
        updatedAt: NOW
      }
    }
  });
  const csv = sessionExportCsvText(data);
  const [, row] = csvRows(csv);

  expect(row!.at(-2)).toBe("'=SUM(A1)+cmd()");
  // 拼接后的 tags 单元格以 = 开头：整格前置单引号，所有标签仍按 ; 分隔。
  expect(row!.at(-1)).toBe("'=cmd;+x");
  expect(csv).not.toMatch(/,=SUM/);
});

test("CTX：没有备注来源时导出仍与旧版逐字段一致（除末尾默认值）", () => {
  const before = buildSessionExport([input()], 30, NOW, null).sessions[0]!;
  const after = buildSessionExport([input()], 30, NOW, notesState()).sessions[0]!;
  const { note: _n1, tags: _t1, ...restBefore } = before;
  const { note: _n2, tags: _t2, ...restAfter } = after;
  expect(restAfter).toEqual(restBefore);
});
