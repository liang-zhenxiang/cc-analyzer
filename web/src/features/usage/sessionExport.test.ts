import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { ToolCallFact } from "./toolCensus";
import type { UsageSessionInput } from "./usageAggregations";
import {
  SESSION_EXPORT_FIELDS_V1,
  SESSION_EXPORT_SCHEMA,
  SESSION_EXPORT_VERSION,
  buildSessionExport,
  sessionExportFileName,
  sessionExportJsonText,
  toNdjson
} from "./sessionExport";

/**
 * 契约测试：这里钉的是 Issue #425 的**字段表本身**。
 *
 * 任何一行失败都意味着「导出物的形状变了」——要么改回，要么按兼容承诺
 * 升 `version` 并同步改 `docs/SESSION_EXPORT.md`。不允许让它悄悄漂移。
 */

const NOW = new Date(2026, 11, 4, 9, 0, 0).getTime(); // 本地 2026-12-04 09:00
const DAY = 86_400_000;
const SENTINEL = "__SENTINEL_DO_NOT_EXPORT__";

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

test("顶层结构：schema、version、generatedAt、range 与会话数组", () => {
  const data = buildSessionExport([input()], 30, NOW);

  expect(Object.keys(data)).toEqual(["schema", "version", "generatedAt", "range", "sessions"]);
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
  // 新字段仍在白名单尾部；只增不减，version 不变。
  expect(SESSION_EXPORT_FIELDS_V1[SESSION_EXPORT_FIELDS_V1.length - 1]).toBe("source");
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
});

test("兼容承诺落在文档里：schema、字段表与 null 语义都写了", () => {
  const doc = readFileSync(resolve(process.cwd(), "../docs/SESSION_EXPORT.md"), "utf8");

  expect(doc).toContain(SESSION_EXPORT_SCHEMA);
  expect(doc).toContain(`version`);
  expect(doc).toContain("只增不减");
  expect(doc).toContain("新增字段不升版本");
  // 字段表必须逐字覆盖 v1 白名单，删文档或删字段都会红。
  for (const field of SESSION_EXPORT_FIELDS_V1) {
    expect(doc).toContain(`\`${field}\``);
  }
  expect(doc).toContain("null");
  expect(doc).toContain("不是 0");
});
