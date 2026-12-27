import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import { useUsageOverview } from "./useUsageOverview";
import { sharedSessionParseCache } from "../sessions/sessionParseCache";
import { CODEX_PARSE_CACHE_FILE } from "./codexParseCache";
import { CLAUDE_PROJECTION_CACHE_FILE } from "./claudeProjectionCache";

/**
 * The hook sits on top of the real `useSessions` flow, so the fakes here serve
 * a whole virtual `~/.claude/projects` tree: readDir one level deep, stat with
 * content-derived sizes, full text via readText (the parse path under test).
 */

const PROJECTS_ROOT = "/home/tester/.claude/projects";

function userLine(id: string, timestamp: string): string {
  return JSON.stringify({
    type: "user",
    timestamp,
    uuid: id,
    message: { role: "user", content: "hi" }
  });
}

function assistantLine(id: string, timestamp: string, model = "claude-sonnet-4-5-20250929"): string {
  return JSON.stringify({
    type: "assistant",
    timestamp,
    uuid: id,
    message: {
      id: `msg-${id}`,
      role: "assistant",
      model,
      content: [{ type: "text", text: "ok" }],
      usage: {
        input_tokens: 1000,
        output_tokens: 200,
        cache_creation_input_tokens: 3000,
        cache_read_input_tokens: 40000
      }
    }
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 一份最小 Codex rollout：session_meta + turn_context + 一条 token_usage_record。 */
function codexRollout(
  id: string,
  cwd: string,
  timestamp: string,
  usage: { input: number; output: number; cacheRead?: number; model?: string }
): string {
  return [
    JSON.stringify({
      type: "session_meta",
      timestamp,
      payload: { session_id: id, cwd }
    }),
    JSON.stringify({
      type: "turn_context",
      timestamp,
      payload: { model: usage.model ?? "gpt-5-codex", cwd }
    }),
    JSON.stringify({
      type: "token_usage_record",
      timestamp,
      payload: {
        usage: {
          input_tokens: usage.input,
          cached_input_tokens: usage.cacheRead ?? 0,
          cache_write_input_tokens: 0,
          output_tokens: usage.output,
          total_tokens: usage.input + usage.output
        }
      }
    })
  ].join("\n");
}

function createUsageBridges(
  files: Record<string, string>,
  opts: { failReads?: readonly string[]; mtimes?: Record<string, number> } = {}
): Bridges {
  const fail = new Set(opts.failReads ?? []);

  /**
   * 通用虚拟目录树：文件路径反推目录。未声明的目录按 ENOENT 抛错——这样
   * 「Codex 目录不存在」与「目录存在但为空」才是两条可区分的路径（真实文件
   * 系统也如此），而不是被假 bridge 一律伪装成空数组。
   */
  const norm = (path: string) => path.replace(/\/+$/, "") || "/";
  const parentOf = (path: string) => {
    const value = norm(path);
    const index = value.lastIndexOf("/");
    return index <= 0 ? "/" : value.slice(0, index);
  };
  const baseOf = (path: string) => norm(path).slice(norm(path).lastIndexOf("/") + 1);
  const dirs = new Set<string>();
  for (const path of Object.keys(files)) {
    let dir = parentOf(path);
    while (dir !== "/" && !dirs.has(dir)) {
      dirs.add(dir);
      dir = parentOf(dir);
    }
  }

  return {
    fs: {
      homeDir: vi.fn(async () => "/home/tester"),
      appDataDir: vi.fn(async () => "/app-data"),
      readDir: vi.fn(async (path: string) => {
        const dir = norm(path);
        if (!dirs.has(dir)) {
          const error = new Error(`ENOENT: no such directory, ${dir}`) as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        const children = new Map<string, boolean>();
        for (const directory of dirs) {
          if (parentOf(directory) === dir) children.set(baseOf(directory), true);
        }
        for (const file of Object.keys(files)) {
          if (parentOf(file) === dir) children.set(baseOf(file), false);
        }
        return [...children].map(([name, isDir]) => ({
          name,
          is_dir: isDir,
          is_file: !isDir
        }));
      }),
      readText: vi.fn(async (path: string) => {
        if (fail.has(path)) throw new Error(`读取失败 ${path}`);
        const content = files[path];
        if (content === undefined) throw new Error(`文件不存在 ${path}`);
        return content;
      }),
      readHead: vi.fn(async (path: string) => files[path] ?? ""),
      // Persisting keeps the metadata cache realistic across mounts; only the
      // .jsonl reads are counted in the cache test, so this stays invisible.
      writeText: vi.fn(async (path: string, contents: string) => {
        files[path] = contents;
      }),
      // 解析缓存走原子写（Issue #454）；假桥把它也落进同一份 files，
      // 「重启后命中磁盘缓存」才能用新 bridge 指向同一块盘来模拟。
      writeTextAtomic: vi.fn(async (path: string, contents: string) => {
        files[path] = contents;
      }),
      stat: vi.fn(async (path: string) => {
        const content = files[path];
        if (content === undefined) throw new Error(`文件不存在 ${path}`);
        return {
          is_file: true,
          size: content.length,
          mtime_ms: opts.mtimes?.[path] ?? 1_700_000_000_000
        };
      })
    },
    events: { onSessionImport: vi.fn(async () => () => undefined) }
  } as unknown as Bridges;
}

function renderUsageHook(bridges: Bridges) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <BridgesProvider bridges={bridges}>{children}</BridgesProvider>
  );
  return renderHook(() => useUsageOverview(), { wrapper });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useUsageOverview", () => {
  it("aggregates every session and finishes with done === total", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]:
        userLine("a1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("a2", "2026-05-01T10:00:05.000Z"),
      [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]:
        userLine("b1", "2026-05-02T10:00:00.000Z") + "\n" + assistantLine("b2", "2026-05-02T10:00:05.000Z")
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    expect(result.current.inputs).toHaveLength(2);
    expect(result.current.progress).toEqual({ done: 2, total: 2 });
    expect(result.current.skipped).toBe(0);
    expect(result.current.error).toBeNull();
    // Two sessions × one assistant record × (1000 + 200 + 3000 + 40000).
    expect(result.current.aggregate.totals).toEqual({
      input: 2000,
      output: 400,
      cacheCreation: 6000,
      cacheRead: 80000
    });
    expect(result.current.aggregate.sessionCount).toBe(2);
  });

  it("keeps each session's records for the page to re-crop by range", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-cache/ccc.jsonl`]:
        userLine("c1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("c2", "2026-05-01T10:00:05.000Z")
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    const [input] = result.current.inputs;
    expect(input.projectLabel).toBe("-repo-cache");
    expect(input.records.map((record) => record.kind)).toEqual(["user", "assistant"]);
  });

  it("skips unreadable sessions instead of blanking the dashboard", async () => {
    const bridges = createUsageBridges(
      {
        [`${PROJECTS_ROOT}/-repo-good/ddd.jsonl`]:
          userLine("d1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("d2", "2026-05-01T10:00:05.000Z"),
        [`${PROJECTS_ROOT}/-repo-bad/eee.jsonl`]:
          userLine("e1", "2026-05-01T11:00:00.000Z") + "\n" + assistantLine("e2", "2026-05-01T11:00:05.000Z")
      },
      { failReads: [`${PROJECTS_ROOT}/-repo-bad/eee.jsonl`] }
    );

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    expect(result.current.inputs).toHaveLength(1);
    expect(result.current.progress).toEqual({ done: 2, total: 2 });
    expect(result.current.skipped).toBe(1);
    expect(result.current.aggregate.totals.input).toBe(1000);
  });

  it("serves the second mount from the parse cache without re-reading sessions", async () => {
    // Unique paths: the parse cache is a module singleton shared across mounts
    // (and therefore across tests in this file) — reusing another test's paths
    // would make the "first" mount a cache hit too.
    const path = `${PROJECTS_ROOT}/-repo-cached/fff.jsonl`;
    const bridges = createUsageBridges({
      [path]: userLine("f1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("f2", "2026-05-01T10:00:05.000Z")
    });
    const sessionReads = () =>
      vi.mocked(bridges.fs.readText).mock.calls.filter(([read]) => read.endsWith(".jsonl")).length;

    const first = renderUsageHook(bridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    first.unmount();
    expect(sessionReads()).toBe(1);

    const second = renderUsageHook(bridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    expect(second.result.current.inputs).toHaveLength(1);
    expect(sessionReads()).toBe(1);
  });

  it("mounts errorExtract on every input, including cache-served mounts", async () => {
    // 错误聚合（N1）的提取挂在 readSession 产出上：缓存命中的会话不重读文件，
    // 但 errorExtract 必须照样携带——否则第二次挂载的错误面板静默变空。
    const path = `${PROJECTS_ROOT}/-repo-error-mount/iii.jsonl`;
    const apiErrorLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-05-01T10:00:10.000Z",
      uuid: "i3",
      isApiErrorMessage: true,
      apiErrorStatus: 402,
      error: "unknown",
      message: { id: "msg-i3", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: Payment required" }] }
    });
    const bridges = createUsageBridges({
      [path]: userLine("i1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("i2", "2026-05-01T10:00:05.000Z") + "\n" + apiErrorLine
    });

    const first = renderUsageHook(bridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    const extract = first.result.current.inputs[0]?.errorExtract;
    expect(extract).toBeDefined();
    expect(extract?.events).toHaveLength(1);
    expect(extract?.events[0]).toMatchObject({ kind: "api", apiStatus: 402 });
    first.unmount();

    const second = renderUsageHook(bridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    expect(second.result.current.inputs[0]?.errorExtract?.events).toHaveLength(1);
  });

  it("mounts toolCalls on every input, including cache-served mounts", async () => {
    // 工具普查（N3）同一条规则：提取在扫描循环里做（不进解析缓存），缓存命中
    // 的会话也必须携带 toolCalls——否则第二次挂载的工具面板静默变空。
    const path = `${PROJECTS_ROOT}/-repo-census-mount/jjj.jsonl`;
    const toolUseLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-05-01T10:00:10.000Z",
      uuid: "j3",
      message: {
        id: "msg-j3",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [{ type: "tool_use", id: "j-tool-1", name: "Skill", input: { skill: "git-commit" } }],
        usage: { input_tokens: 100, output_tokens: 10 }
      }
    });
    const bridges = createUsageBridges({
      [path]: userLine("j1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("j2", "2026-05-01T10:00:05.000Z") + "\n" + toolUseLine
    });

    const first = renderUsageHook(bridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    const toolCalls = first.result.current.inputs[0]?.toolCalls;
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls?.[0]?.key).toEqual({ kind: "skill", skillName: "git-commit" });
    expect(toolCalls?.[0]?.sidechain).toBe(false);
    first.unmount();

    const second = renderUsageHook(bridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    expect(second.result.current.inputs[0]?.toolCalls).toHaveLength(1);
  });

  it("mounts fileFacts on every input, including cache-served mounts", async () => {
    // 文件足迹（F7）同一条规则：提取在扫描循环里做（不进解析缓存），缓存命中
    // 的会话也必须携带 fileFacts——否则第二次挂载的足迹图静默变空。
    const path = `${PROJECTS_ROOT}/-repo-footprint-mount/kkk.jsonl`;
    const toolUseLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-05-01T10:00:10.000Z",
      uuid: "k3",
      message: {
        id: "msg-k3",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [
          {
            type: "tool_use",
            id: "k-tool-1",
            name: "Read",
            input: { file_path: "/home/tester/repo/src/a.ts" }
          }
        ],
        usage: { input_tokens: 100, output_tokens: 10 }
      }
    });
    const bridges = createUsageBridges({
      [path]:
        userLine("k1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("k2", "2026-05-01T10:00:05.000Z") + "\n" + toolUseLine
    });

    const first = renderUsageHook(bridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    // 文件足迹要等第二段回填：第一段的纯数字投影不落工具路径。
    await waitFor(() => expect(first.result.current.hydrating).toBeNull());
    const facts = first.result.current.inputs[0]?.fileFacts;
    expect(facts).toHaveLength(1);
    expect(facts?.[0]?.path).toBe("/home/tester/repo/src/a.ts");
    expect(facts?.[0]?.touchTimestamps).toHaveLength(1);
    first.unmount();

    const second = renderUsageHook(bridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    await waitFor(() => expect(second.result.current.hydrating).toBeNull());
    expect(second.result.current.inputs[0]?.fileFacts).toHaveLength(1);
  });

  it("skips Codex silently when ~/.codex/sessions does not exist", async () => {
    const bridges = createUsageBridges({
      [`${PROJECTS_ROOT}/-repo-only-claude/lll.jsonl`]:
        userLine("l1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("l2", "2026-05-01T10:00:05.000Z")
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.skipped).toBe(0);
    expect(result.current.inputs).toHaveLength(1);
    // 进度总数只含 Claude 会话：Codex 目录不存在时不产生任何分母。
    expect(result.current.progress).toEqual({ done: 1, total: 1 });
    expect(result.current.inputs[0]?.source).toBeUndefined();
    // 确实尝试过 Codex 根目录（而不是根本没去看）。
    expect(
      vi.mocked(bridges.fs.readDir).mock.calls.some(([path]) => path.includes("/.codex/"))
    ).toBe(true);
  });

  it("joins Codex rollouts into the same inputs and marks the source", async () => {
    const codexPath = "/home/tester/.codex/sessions/2026/11/03/rollout-0001.jsonl";
    const codex = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-11-03T01:30:47.332Z",
        payload: {
          session_id: "codex-session-0001",
          cwd: "/Users/tester/repo/demo",
          git: { branch: "main" }
        }
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: "2026-11-03T01:30:48.632Z",
        payload: { model: "gpt-5-codex", cwd: "/Users/tester/repo/demo" }
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-11-03T01:30:54.616Z",
        payload: {
          usage: {
            input_tokens: 14_176,
            cached_input_tokens: 2_048,
            cache_write_input_tokens: 0,
            output_tokens: 732,
            reasoning_output_tokens: 448,
            total_tokens: 14_908
          }
        }
      })
    ].join("\n");

    const bridges = createUsageBridges(
      {
        [`${PROJECTS_ROOT}/-repo-with-codex/mmm.jsonl`]:
          userLine("m1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("m2", "2026-05-01T10:00:05.000Z"),
        [codexPath]: codex
      },
      // 近期文件（Issue #539）：落在 90 天窗口内，第一段就发布。
      { mtimes: { [codexPath]: Date.now() } }
    );

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.skipped).toBe(0);
    expect(result.current.progress).toEqual({ done: 2, total: 2 });
    expect(result.current.inputs).toHaveLength(2);

    const codexInput = result.current.inputs.find((input) => input.source === "codex");
    expect(codexInput).toBeDefined();
    expect(codexInput?.projectLabel).toBe("demo");
    expect(codexInput?.projectPath).toBe("/Users/tester/repo/demo");
    // 标签中心按 rollout 路径关联本机备注（Issue #551）。
    expect(codexInput?.sessionPath).toBe(codexPath);
    expect(codexInput?.records).toHaveLength(1);
    expect(codexInput?.records[0]?.model).toBe("gpt-5-codex");
    // input 扣掉缓存：14,176 - 2,048；缓存读单列，reasoning 不另加。
    expect(codexInput?.records[0]?.usage).toEqual({
      inputTokens: 12_128,
      outputTokens: 732,
      cacheCreationTokens: 0,
      cacheReadTokens: 2_048
    });

    // Claude 侧的输入不受影响（source 缺省）。
    expect(result.current.inputs.find((input) => input.source === undefined)).toBeDefined();

    // 聚合层无需第二套求和：Claude（1000/200/3000/40000）+ Codex。
    expect(result.current.aggregate.totals).toEqual({
      input: 1_000 + 12_128,
      output: 200 + 732,
      cacheCreation: 3_000,
      cacheRead: 40_000 + 2_048
    });
    // Claude 的 user + assistant 两条，加上 Codex 的一条 assistant。
    expect(result.current.aggregate.messages).toBe(3);
    expect(result.current.aggregate.sessionCount).toBe(2);

    // 体检按来源分区（Issue #457）：Claude 六项只数 Claude 会话，
    // Codex 的坏行 / 跳过记录 / 模型另立一份，两边不互相掺分母。
    expect(result.current.healthStats.claude).toEqual({
      sessions: 1,
      totalRecords: 2,
      unmatchedRecords: 0,
      truncatedLines: 0,
      parseWarnings: 0,
      missingUsage: 0
    });
    expect(result.current.healthStats.codex).toEqual({
      files: 1,
      inspectedFiles: 1,
      cacheHits: 0,
      tokenEvents: 1,
      invalidLines: 0,
      skippedUsageRecords: 0,
      unreadableFiles: 0,
      models: ["gpt-5-codex"]
    });
  });

  it("scans Codex rollouts newest first (mtime desc) without dropping any file", async () => {
    // Issue #462：扫描顺序按 mtime 降序，最近的先解析；全历史仍全部扫描，
    // 不按时间裁剪（年报 / 里程碑需要）。
    const root = "/home/tester/.codex/sessions";
    const at = (day: string) => `2026-11-${day}T10:00:00.000Z`;
    const rollout = (id: string, cwd: string, timestamp: string) =>
      [
        JSON.stringify({
          type: "session_meta",
          timestamp,
          payload: { session_id: id, cwd }
        }),
        JSON.stringify({
          type: "token_usage_record",
          timestamp,
          payload: { usage: { input_tokens: 1_000, output_tokens: 10 } }
        })
      ].join("\n");

    const oldPath = `${root}/2026/11/01/rollout-old.jsonl`;
    const midPath = `${root}/2026/11/02/rollout-mid.jsonl`;
    const newPath = `${root}/2026/11/03/rollout-new.jsonl`;
    // 三个都放在 90 天窗口内（Issue #539），否则会被归入历史、留给后台补全。
    const now = Date.now();
    const bridges = createUsageBridges(
      {
        [`${PROJECTS_ROOT}/-repo-codex-order/ooo.jsonl`]:
          userLine("o1", "2026-05-01T10:00:00.000Z") +
          "\n" +
          assistantLine("o2", "2026-05-01T10:00:05.000Z"),
        [oldPath]: rollout("codex-order-old", "/repo/old", at("01")),
        [midPath]: rollout("codex-order-mid", "/repo/mid", at("02")),
        [newPath]: rollout("codex-order-new", "/repo/new", at("03"))
      },
      {
        mtimes: {
          [oldPath]: now - 3_000,
          [midPath]: now - 2_000,
          [newPath]: now - 1_000
        }
      }
    );

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    // 总数仍是全部文件（1 Claude + 3 Codex），排序不改变分母。
    expect(result.current.progress).toEqual({ done: 4, total: 4 });
    const codexLabels = result.current.inputs
      .filter((input) => input.source === "codex")
      .map((input) => input.projectLabel);
    // mtime 降序：最新（03）最先进入 collected / 发布批次。
    expect(codexLabels).toEqual(["new", "mid", "old"]);
  });

  it("publishes the newest Codex batch before the rest of the scan finishes", async () => {
    // Issue #462：Codex 段的第一批（前 8 个文件）先发布一次，排序又是 mtime
    // 降序，因此第一次 publish 只应包含最新的 8 个文件。第 9 个（最旧）文件的
    // 读取被闸住，让扫描停在第一次发布之后——这是「首屏先出近期数据」的
    // 可观测断言。
    const root = "/home/tester/.codex/sessions";
    const rollout = (id: string, cwd: string, day: string) =>
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: `2026-12-${day}T10:00:00.000Z`,
          payload: { session_id: id, cwd }
        }),
        JSON.stringify({
          type: "token_usage_record",
          timestamp: `2026-12-${day}T10:00:00.000Z`,
          payload: { usage: { input_tokens: 1_000, output_tokens: 10 } }
        })
      ].join("\n");

    const files: Record<string, string> = {};
    const mtimes: Record<string, number> = {};
    // 目录名与 mtime 同向递增，排序结果是 09 → 01；第一批是 09..02。
    // 全部落在 90 天窗口内（Issue #539），这样它们都属于第一段的近期文件。
    const base = Date.now() - 10_000;
    for (let day = 1; day <= 9; day += 1) {
      const dd = String(day).padStart(2, "0");
      const path = `${root}/2026/12/${dd}/rollout-${dd}.jsonl`;
      files[path] = rollout(`codex-batch-${dd}`, `/repo/codex-${dd}`, dd);
      mtimes[path] = base + day * 1_000;
    }
    const oldestPath = `${root}/2026/12/01/rollout-01.jsonl`;

    let releaseOldest!: () => void;
    const gated = new Promise<void>((resolve) => {
      releaseOldest = resolve;
    });
    const bridges = createUsageBridges(files, { mtimes });
    bridges.fs.readCodexTokenLines = vi.fn(async (path: string) => {
      if (path === oldestPath) await gated;
      return files[path];
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.inputs).toHaveLength(8));
    // 扫描还没结束：最旧的文件仍被闸着。
    expect(result.current.scanning).toBe(true);
    expect(result.current.inputs.map((input) => input.projectLabel)).toEqual(
      Array.from({ length: 8 }, (_, index) => `codex-${String(9 - index).padStart(2, "0")}`)
    );
    expect(result.current.inputs.some((input) => input.projectLabel === "codex-01")).toBe(false);

    await act(async () => {
      releaseOldest();
    });
    await waitFor(() => expect(result.current.scanning).toBe(false));
    // 闸放开后最旧的一份也被扫描：不裁剪，总数仍是全部文件。
    expect(result.current.progress).toEqual({ done: 9, total: 9 });
    expect(result.current.inputs).toHaveLength(9);
  });

  it("counts Codex bad lines, skipped records and unreadable files in the Codex bucket only", async () => {
    const codexPath = "/home/tester/.codex/sessions/2026/11/03/rollout-bad.jsonl";
    const unreadablePath = "/home/tester/.codex/sessions/2026/11/03/rollout-unreadable.jsonl";
    const codex = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-11-03T01:30:47.332Z",
        payload: { session_id: "codex-bad-1", cwd: "/Users/tester/repo/bad" }
      }),
      // 带关注类型的标记但不是合法 JSON：计入 invalidLines。
      '{"type":"token_usage_record", broken}',
      // 缺 usage 字段：计入 skippedUsageRecords。
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-11-03T01:30:55.000Z",
        payload: {}
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-11-03T01:30:56.000Z",
        payload: { usage: { input_tokens: 1_000, output_tokens: 10 } }
      })
    ].join("\n");

    const bridges = createUsageBridges(
      {
        [codexPath]: codex,
        [unreadablePath]: codex
      },
      { mtimes: { [codexPath]: Date.now(), [unreadablePath]: Date.now() } }
    );
    bridges.fs.readCodexTokenLines = vi.fn(async (path: string) => {
      if (path === unreadablePath) throw new Error("文件被占用");
      return codex;
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    // Claude 区没有任何会话：Codex 的坏行不会被算进 Claude 的错误项。
    expect(result.current.healthStats.claude.sessions).toBe(0);
    expect(result.current.healthStats.claude.parseWarnings).toBe(0);
    expect(result.current.healthStats.codex).toEqual({
      files: 2,
      inspectedFiles: 1,
      cacheHits: 0,
      tokenEvents: 1,
      invalidLines: 1,
      skippedUsageRecords: 1,
      unreadableFiles: 1,
      models: []
    });
    // 读不动的文件仍进既有的 skipped 计数（页脚用它提示扫描瑕疵）。
    expect(result.current.skipped).toBe(1);
  });

  it("prefers the Rust line prefilter and never reads the whole Codex file", async () => {
    const codexPath = "/home/tester/.codex/sessions/2026/11/03/rollout-prefilter.jsonl";
    const codex = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-11-03T01:30:47.332Z",
        payload: { session_id: "codex-prefilter-1", cwd: "/Users/tester/repo/prefilter" }
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: "2026-11-03T01:30:48.632Z",
        payload: { model: "gpt-5-codex" }
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-11-03T01:30:54.616Z",
        payload: {
          usage: {
            input_tokens: 1_000,
            cached_input_tokens: 200,
            output_tokens: 50,
            reasoning_output_tokens: 10,
            total_tokens: 1_050
          }
        }
      })
    ].join("\n");

    const bridges = createUsageBridges(
      {
        [`${PROJECTS_ROOT}/-repo-prefilter/nnn.jsonl`]:
          userLine("n1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("n2", "2026-05-01T10:00:05.000Z"),
        [codexPath]: codex
      },
      { mtimes: { [codexPath]: Date.now() } }
    );
    const readCodexTokenLines = vi.fn(async () => codex);
    bridges.fs.readCodexTokenLines = readCodexTokenLines;
    // 整文件读取若被调用就让它失败：证明 Codex 分支确实走了预筛命令。
    const failWholeRead = vi.fn(async () => {
      throw new Error("不应整文件读取 Codex");
    });
    const originalReadText = bridges.fs.readText;
    bridges.fs.readText = vi.fn(async (path: string) => {
      if (path === codexPath) return failWholeRead();
      return originalReadText(path);
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    expect(result.current.error).toBeNull();
    expect(readCodexTokenLines).toHaveBeenCalledWith(codexPath);
    expect(failWholeRead).not.toHaveBeenCalled();

    const codexInput = result.current.inputs.find((input) => input.source === "codex");
    expect(codexInput?.projectLabel).toBe("prefilter");
    expect(codexInput?.records[0]?.usage).toEqual({
      inputTokens: 800,
      outputTokens: 50,
      cacheCreationTokens: 0,
      cacheReadTokens: 200
    });
  });

  it("drops a superseded scan when the session list changes mid-flight", async () => {
    const goodPath = `${PROJECTS_ROOT}/-repo-race/ggg.jsonl`;
    const extraPath = `${PROJECTS_ROOT}/-repo-race/hhh.jsonl`;
    const files: Record<string, string> = {
      [goodPath]: userLine("g1", "2026-05-01T10:00:00.000Z") + "\n" + assistantLine("g2", "2026-05-01T10:00:05.000Z")
    };
    const bridges = createUsageBridges(files);

    // Gate only the first full read: scan #1 parks there while a newer scan
    // (started after an import event reshaped the list) runs to completion.
    let releaseFirst!: () => void;
    const gated = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstReadParked = false;
    const originalReadText = bridges.fs.readText;
    bridges.fs.readText = vi.fn(async (path: string) => {
      if (path === goodPath && !firstReadParked) {
        firstReadParked = true;
        await gated;
      }
      return originalReadText(path);
    });

    const { result } = renderUsageHook(bridges);
    await waitFor(() => expect(firstReadParked).toBe(true));

    files[extraPath] =
      userLine("h1", "2026-05-01T11:00:00.000Z") + "\n" + assistantLine("h2", "2026-05-01T11:00:05.000Z");
    const importHandler = vi.mocked(bridges.events.onSessionImport).mock.calls[0]?.[0];
    expect(importHandler).toBeTypeOf("function");
    await act(async () => {
      await importHandler?.(extraPath);
    });

    await waitFor(() => expect(result.current.scanning).toBe(false));
    // The fresh scan covered both sessions; the parked one must not land later.
    expect(result.current.progress).toEqual({ done: 2, total: 2 });
    expect(result.current.aggregate.messages).toBe(4);

    await act(async () => {
      releaseFirst();
    });
    expect(result.current.progress).toEqual({ done: 2, total: 2 });
    expect(result.current.aggregate.messages).toBe(4);
    expect(result.current.inputs).toHaveLength(2);
  });

  it("persists the Codex cache and serves a restart without re-reading rollouts", async () => {
    const SENTINEL = "CODEX-CACHE-PRIVACY-SENTINEL";
    const claudePath = `${PROJECTS_ROOT}/-repo-disk-cache/aaa.jsonl`;
    const codexPath = "/home/tester/.codex/sessions/2026/11/03/rollout-disk-cache.jsonl";
    const codex = [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-11-03T01:30:47.332Z",
        payload: { session_id: "codex-disk-cache", cwd: "/Users/tester/repo/disk" }
      }),
      // 消息正文：解析层在落缓存前就丢掉，缓存文件里不应出现它。
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-11-03T01:30:48.000Z",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: SENTINEL }] }
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: "2026-11-03T01:30:48.632Z",
        payload: { model: "gpt-5-codex" }
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-11-03T01:30:54.616Z",
        payload: {
          usage: {
            input_tokens: 1_000,
            cached_input_tokens: 200,
            output_tokens: 50,
            total_tokens: 1_050
          }
        }
      })
    ].join("\n");

    const files: Record<string, string> = {
      [claudePath]:
        userLine("d1", "2026-05-01T10:00:00.000Z") +
        "\n" +
        assistantLine("d2", "2026-05-01T10:00:05.000Z"),
      [codexPath]: codex
    };

    // 两次挂载共用同一个 mtime：磁盘缓存按 mtime + size 校验，跨挂载的毫秒差
    // 会让第二次变成未命中。
    const codexMtime = Date.now();
    const firstBridges = createUsageBridges(files, {
      mtimes: { [codexPath]: codexMtime }
    });
    const firstCodexReads = vi.fn(async (path: string) => files[path]);
    firstBridges.fs.readCodexTokenLines = firstCodexReads;
    const first = renderUsageHook(firstBridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    const firstTotals = first.result.current.aggregate.totals;
    const firstHealth = first.result.current.healthStats;

    const codexCachePath = `/app-data/${CODEX_PARSE_CACHE_FILE}`;
    await waitFor(() => expect(files[codexCachePath]).toBeDefined());
    expect(firstCodexReads).toHaveBeenCalledWith(codexPath);
    expect(JSON.parse(files[codexCachePath]!).entries[codexPath]).toBeDefined();
    expect(files[codexCachePath]).not.toContain(SENTINEL);
    expect(firstBridges.fs.writeTextAtomic).toHaveBeenCalledWith(
      codexCachePath,
      expect.any(String)
    );
    // Claude 侧落的是**纯数字投影**（Issue #455），不是解析结果：正文
    // 永远不会被复制到应用数据目录。
    const projectionCachePath = `/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`;
    await waitFor(() => expect(files[projectionCachePath]).toBeDefined());
    expect(files[projectionCachePath]).not.toContain(SENTINEL);
    expect(files[`/app-data/claude-usage-cache-v1.json`]).toBeUndefined();

    first.unmount();
    sharedSessionParseCache.clear();

    const secondBridges = createUsageBridges(files, {
      mtimes: { [codexPath]: codexMtime }
    });
    const secondCodexReads = vi.fn(async (path: string) => files[path]);
    secondBridges.fs.readCodexTokenLines = secondCodexReads;
    const second = renderUsageHook(secondBridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));

    // Codex 直接命中磁盘缓存；Claude 第一段命中投影缓存，第二段按原行为
    // 重新读文件完整解析（正文只在内存里回填）。
    expect(secondCodexReads).not.toHaveBeenCalled();
    await waitFor(() => expect(second.result.current.hydrating).toBeNull());
    expect(
      vi.mocked(secondBridges.fs.readText).mock.calls.filter(([path]) => path === claudePath)
    ).not.toHaveLength(0);
    expect(second.result.current.aggregate.totals).toEqual(firstTotals);
    // Claude 区与扫描缓存无关，两次读数必须一致；Codex 区的 cacheHits
    // 只描述「本次命中了几份缓存」，第二次因此是 1 而第一次是 0。
    expect(second.result.current.healthStats.claude).toEqual(firstHealth.claude);
    expect(second.result.current.healthStats.codex.files).toBe(1);
    expect(second.result.current.healthStats.codex.inspectedFiles).toBe(1);
    expect(second.result.current.healthStats.codex.cacheHits).toBe(1);
    expect(second.result.current.inputs).toHaveLength(2);
  });

  it("re-parses Codex when the cached rollout size no longer matches", async () => {
    const codexPath = "/home/tester/.codex/sessions/2026/11/03/rollout-stale.jsonl";
    const files: Record<string, string> = {
      [codexPath]: [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-11-03T01:30:47.332Z",
          payload: { session_id: "codex-stale", cwd: "/Users/tester/repo/stale" }
        }),
        JSON.stringify({
          type: "token_usage_record",
          timestamp: "2026-11-03T01:30:54.616Z",
          payload: { usage: { input_tokens: 1_000, cached_input_tokens: 0, output_tokens: 50 } }
        })
      ].join("\n")
    };

    const firstBridges = createUsageBridges(files, {
      mtimes: { [codexPath]: Date.now() }
    });
    firstBridges.fs.readCodexTokenLines = vi.fn(async (path: string) => files[path]);
    const first = renderUsageHook(firstBridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    const codexCachePath = `/app-data/${CODEX_PARSE_CACHE_FILE}`;
    await waitFor(() => expect(files[codexCachePath]).toBeDefined());
    first.unmount();

    // 文件变了（size 不同），缓存条目必须失效。
    files[codexPath] += "\n";

    const secondBridges = createUsageBridges(files, {
      mtimes: { [codexPath]: Date.now() }
    });
    const secondCodexReads = vi.fn(async (path: string) => files[path]);
    secondBridges.fs.readCodexTokenLines = secondCodexReads;
    const second = renderUsageHook(secondBridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));

    expect(secondCodexReads).toHaveBeenCalledWith(codexPath);
    expect(second.result.current.inputs).toHaveLength(1);
  });

  it("treats a corrupt Codex cache file as empty and still scans", async () => {
    const claudePath = `${PROJECTS_ROOT}/-repo-codex-corrupt/aaa.jsonl`;
    const codexPath = "/home/tester/.codex/sessions/2026/11/03/rollout-corrupt.jsonl";
    const files: Record<string, string> = {
      [`/app-data/${CODEX_PARSE_CACHE_FILE}`]: "{definitely not json",
      [claudePath]:
        userLine("c1", "2026-05-01T10:00:00.000Z") +
        "\n" +
        assistantLine("c2", "2026-05-01T10:00:05.000Z"),
      [codexPath]: [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-11-03T01:30:47.332Z",
          payload: { session_id: "codex-corrupt", cwd: "/Users/tester/repo/corrupt" }
        }),
        JSON.stringify({
          type: "token_usage_record",
          timestamp: "2026-11-03T01:30:54.616Z",
          payload: { usage: { input_tokens: 1_000, cached_input_tokens: 0, output_tokens: 50 } }
        })
      ].join("\n")
    };

    const bridges = createUsageBridges(files, {
      mtimes: { [codexPath]: Date.now() }
    });
    const codexReads = vi.fn(async (path: string) => files[path]);
    bridges.fs.readCodexTokenLines = codexReads;
    const { result } = renderUsageHook(bridges);
    await waitFor(() => expect(result.current.scanning).toBe(false));

    expect(result.current.error).toBeNull();
    expect(codexReads).toHaveBeenCalledWith(codexPath);
    expect(result.current.inputs).toHaveLength(2);
    expect(result.current.aggregate.totals.input).toBe(2_000);
  });

  it("publishes projection numbers first and restores body text in the background", async () => {
    // Issue #455：第一段先出数字，第二段回填正文；`scanning` 不被第二段重新
    // 置 true，回填前后数值读数完全不变。
    const path = `${PROJECTS_ROOT}/-repo-phase-order/ppp.jsonl`;
    const files: Record<string, string> = {
      [path]:
        userLine("p1", "2026-05-01T10:00:00.000Z") +
        "\n" +
        assistantLine("p2", "2026-05-01T10:00:05.000Z")
    };

    const firstBridges = createUsageBridges(files);
    const first = renderUsageHook(firstBridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    await waitFor(() => expect(first.result.current.hydrating).toBeNull());
    const firstTotals = first.result.current.aggregate.totals;
    const firstMessages = first.result.current.aggregate.messages;
    first.unmount();
    await waitFor(() =>
      expect(files[`/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`]).toBeDefined()
    );
    sharedSessionParseCache.clear();

    const secondBridges = createUsageBridges(files);
    let releaseRead!: () => void;
    const gated = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let parked = false;
    const originalReadText = secondBridges.fs.readText;
    secondBridges.fs.readText = vi.fn(async (readPath: string) => {
      if (readPath === path && !parked) {
        parked = true;
        await gated;
      }
      return originalReadText(readPath);
    });

    const second = renderUsageHook(secondBridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    // 第一段已经发布：投影里有记录、没有正文；第二段正被闸在文件读取上。
    await waitFor(() => expect(second.result.current.hydrating).not.toBeNull());
    expect(second.result.current.scanning).toBe(false);
    const projectedRecord = second.result.current.inputs[0]?.records[0];
    expect(projectedRecord?.kind).toBe("user");
    expect(projectedRecord?.text).toBe("");
    expect(second.result.current.aggregate.totals).toEqual(firstTotals);
    expect(second.result.current.aggregate.messages).toBe(firstMessages);

    await act(async () => {
      releaseRead();
    });
    await waitFor(() => expect(second.result.current.hydrating).toBeNull());
    // 回填后同一份 inputs 被替换：正文回来了，数字一个也没变。
    expect(second.result.current.inputs[0]?.records[0]?.text).toBe("hi");
    expect(second.result.current.aggregate.totals).toEqual(firstTotals);
    expect(second.result.current.aggregate.messages).toBe(firstMessages);
    expect(second.result.current.hydrationFailures).toBe(0);
  });

  it("keeps the published projection when a second-stage read fails", async () => {
    const path = `${PROJECTS_ROOT}/-repo-phase-failure/qqq.jsonl`;
    const files: Record<string, string> = {
      [path]:
        userLine("q1", "2026-05-01T10:00:00.000Z") +
        "\n" +
        assistantLine("q2", "2026-05-01T10:00:05.000Z")
    };

    const firstBridges = createUsageBridges(files);
    const first = renderUsageHook(firstBridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    await waitFor(() => expect(first.result.current.hydrating).toBeNull());
    const firstTotals = first.result.current.aggregate.totals;
    first.unmount();
    await waitFor(() =>
      expect(files[`/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`]).toBeDefined()
    );
    sharedSessionParseCache.clear();

    // 第一段命中投影缓存；第二段读文件失败。已发布的数字必须保持原样。
    const secondBridges = createUsageBridges(files);
    const originalSecondRead = secondBridges.fs.readText;
    secondBridges.fs.readText = vi.fn(async (readPath: string) => {
      if (readPath === path) throw new Error("第二段读取失败");
      return originalSecondRead(readPath);
    });
    const second = renderUsageHook(secondBridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    await waitFor(() => expect(second.result.current.hydrating).toBeNull());

    expect(second.result.current.hydrationFailures).toBe(1);
    expect(second.result.current.aggregate.totals).toEqual(firstTotals);
    expect(second.result.current.inputs).toHaveLength(1);
    expect(second.result.current.inputs[0]?.records[0]?.text).toBe("");
  });

  it("cancels an in-flight hydration when a new scan starts", async () => {
    const path = `${PROJECTS_ROOT}/-repo-phase-cancel/rrr.jsonl`;
    const extraPath = `${PROJECTS_ROOT}/-repo-phase-cancel/sss.jsonl`;
    const files: Record<string, string> = {
      [path]:
        userLine("r1", "2026-05-01T10:00:00.000Z") +
        "\n" +
        assistantLine("r2", "2026-05-01T10:00:05.000Z")
    };

    const firstBridges = createUsageBridges(files);
    const first = renderUsageHook(firstBridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    await waitFor(() => expect(first.result.current.hydrating).toBeNull());
    first.unmount();
    await waitFor(() =>
      expect(files[`/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`]).toBeDefined()
    );
    sharedSessionParseCache.clear();

    // 第二轮的第一段命中投影；第二段停在第一次完整读取上，等新扫描把它作废。
    let releaseFirst!: () => void;
    const gated = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstReadParked = false;
    const secondBridges = createUsageBridges(files);
    const originalReadText = secondBridges.fs.readText;
    secondBridges.fs.readText = vi.fn(async (readPath: string) => {
      if (readPath === path && !firstReadParked) {
        firstReadParked = true;
        await gated;
      }
      return originalReadText(readPath);
    });

    const second = renderUsageHook(secondBridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    await waitFor(() => expect(firstReadParked).toBe(true));

    files[extraPath] =
      userLine("s1", "2026-05-01T11:00:00.000Z") +
      "\n" +
      assistantLine("s2", "2026-05-01T11:00:05.000Z");
    const importHandler = vi.mocked(secondBridges.events.onSessionImport).mock.calls[0]?.[0];
    await act(async () => {
      await importHandler?.(extraPath);
    });

    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    await waitFor(() => expect(second.result.current.hydrating).toBeNull());
    expect(second.result.current.progress).toEqual({ done: 2, total: 2 });
    expect(second.result.current.inputs).toHaveLength(2);
    expect(second.result.current.aggregate.messages).toBe(4);

    // 作废的那一轮即使在闸放开后返回，也不得再改这一份 state。
    await act(async () => {
      releaseFirst();
    });
    expect(second.result.current.inputs).toHaveLength(2);
    expect(second.result.current.aggregate.messages).toBe(4);
  });

  it("prefetches reads with bounded overlap, keeps order, and skips cache hits", async () => {
    const files: Record<string, string> = {};
    const paths: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const path = `${PROJECTS_ROOT}/-repo-prefetch-window/pw-${index}.jsonl`;
      paths.push(path);
      files[path] =
        userLine(`pw${index}-u`, `2026-05-0${index + 1}T10:00:00.000Z`) +
        "\n" +
        assistantLine(`pw${index}-a`, `2026-05-0${index + 1}T10:00:05.000Z`);
    }
    const bridges = createUsageBridges(files);
    const originalReadText = bridges.fs.readText;
    const started: string[] = [];
    const pending = new Map<string, () => void>();
    let active = 0;
    let maxActive = 0;
    bridges.fs.readText = vi.fn((path: string) => {
      if (!path.endsWith(".jsonl")) return originalReadText(path);
      started.push(path);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<string>((resolve) => {
        pending.set(path, () => {
          if (!pending.has(path)) return;
          pending.delete(path);
          active -= 1;
          resolve(files[path] ?? "");
        });
      });
    });

    const first = renderUsageHook(bridges);
    await waitFor(() => expect(started).toHaveLength(2));
    expect(active).toBe(2);
    expect(maxActive).toBe(2);

    // 释放当前会话：它的解析与下一个文件的读取重叠，窗口仍然不超过 2。
    pending.get(started[0]!)!();
    await waitFor(() => expect(started).toHaveLength(3));
    expect(maxActive).toBe(2);
    expect(active).toBe(2);

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const next = started.find((path) => pending.has(path));
      if (next) pending.get(next)!();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
      if (started.length === 5 && pending.size === 0 && !first.result.current.scanning) break;
    }
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    await waitFor(() => expect(first.result.current.hydrating).toBeNull());

    expect(started).toHaveLength(5);
    expect(new Set(started).size).toBe(5);
    expect(maxActive).toBe(2);
    expect(first.result.current.inputs.map((input) => input.session?.path)).toEqual(started);
    expect(first.result.current.inputs).toHaveLength(5);
    expect(first.result.current.aggregate.sessionCount).toBe(5);
    expect(first.result.current.aggregate.totals.input).toBe(5_000);
    await waitFor(() =>
      expect(files[`/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`]).toBeDefined()
    );
    for (const path of paths) {
      expect(files[`/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`]).toContain(path);
    }
    first.unmount();

    // 第二次挂载命中进程内解析缓存：预取不得对任何会话再发 readText。
    const second = renderUsageHook(bridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    await waitFor(() => expect(second.result.current.hydrating).toBeNull());
    expect(started).toHaveLength(5);
    expect(second.result.current.inputs).toHaveLength(5);
    expect(second.result.current.aggregate.totals.input).toBe(5_000);
    second.unmount();
  });

  it("stops prefetching and writes no cache when unmounted mid-scan", async () => {
    const files: Record<string, string> = {};
    const paths: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const path = `${PROJECTS_ROOT}/-repo-prefetch-cancel/pc-${index}.jsonl`;
      paths.push(path);
      files[path] =
        userLine(`pc${index}-u`, `2026-05-0${index + 1}T10:00:00.000Z`) +
        "\n" +
        assistantLine(`pc${index}-a`, `2026-05-0${index + 1}T10:00:05.000Z`);
    }
    const bridges = createUsageBridges(files);
    const originalReadText = bridges.fs.readText;
    const started: string[] = [];
    const pending = new Map<string, () => void>();
    bridges.fs.readText = vi.fn((path: string) => {
      if (!path.endsWith(".jsonl")) return originalReadText(path);
      started.push(path);
      return new Promise<string>((resolve) => {
        pending.set(path, () => {
          if (!pending.has(path)) return;
          pending.delete(path);
          resolve(files[path] ?? "");
        });
      });
    });

    const { unmount } = renderUsageHook(bridges);
    await waitFor(() => expect(started).toHaveLength(2));

    unmount();
    for (const release of [...pending.values()]) release();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(started).toHaveLength(2);
    expect(files[`/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`]).toBeUndefined();
    for (const path of paths) {
      expect(sharedSessionParseCache.get(path)).toBeUndefined();
    }
  });

  it("cancels old prefetch reads when a new scan starts", async () => {
    const files: Record<string, string> = {};
    const paths: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const path = `${PROJECTS_ROOT}/-repo-prefetch-race/pr-${index}.jsonl`;
      paths.push(path);
      files[path] =
        userLine(`pr${index}-u`, `2026-05-0${index + 1}T10:00:00.000Z`) +
        "\n" +
        assistantLine(`pr${index}-a`, `2026-05-0${index + 1}T10:00:05.000Z`);
    }
    const bridges = createUsageBridges(files);
    const originalReadText = bridges.fs.readText;
    const started: string[] = [];
    const gated: Array<() => void> = [];
    bridges.fs.readText = vi.fn((path: string) => {
      if (!path.endsWith(".jsonl")) return originalReadText(path);
      started.push(path);
      // 只闸住旧扫描的预取窗口（前两次读）；重扫的读取立即完成。
      if (started.length <= 2) {
        return new Promise<string>((resolve) => {
          gated.push(() => resolve(files[path] ?? ""));
        });
      }
      return originalReadText(path);
    });

    const { result } = renderUsageHook(bridges);
    await waitFor(() => expect(started).toHaveLength(2));

    const extraPath = `${PROJECTS_ROOT}/-repo-prefetch-race/pr-3.jsonl`;
    files[extraPath] =
      userLine("pr3-u", "2026-05-04T10:00:00.000Z") +
      "\n" +
      assistantLine("pr3-a", "2026-05-04T10:00:05.000Z");
    const importHandler = vi.mocked(bridges.events.onSessionImport).mock.calls[0]?.[0];
    expect(importHandler).toBeTypeOf("function");
    await act(async () => {
      await importHandler?.(extraPath);
    });

    await waitFor(() => expect(result.current.scanning).toBe(false));
    await waitFor(() => expect(result.current.hydrating).toBeNull());
    expect(result.current.progress).toEqual({ done: 4, total: 4 });
    expect(result.current.inputs).toHaveLength(4);
    expect(result.current.aggregate.messages).toBe(8);
    expect(started).toHaveLength(6);

    // 旧扫描的在途预取返回后：不继续读、不重复累加。
    for (const release of gated) release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toHaveLength(6);
    expect(result.current.inputs).toHaveLength(4);
    expect(result.current.aggregate.messages).toBe(8);
  });

  it("publishes recent Codex files first and backfills >90-day history without double counting", async () => {
    const root = "/home/tester/.codex/sessions";
    const recentPath = `${root}/2026/12/20/rollout-recent.jsonl`;
    const historyPath = `${root}/2026/08/01/rollout-history.jsonl`;
    const now = Date.now();
    const files: Record<string, string> = {
      [recentPath]: codexRollout(
        "codex-recent",
        "/repo/recent",
        new Date(now - DAY_MS).toISOString(),
        { input: 1_000, output: 10 }
      ),
      [historyPath]: codexRollout(
        "codex-history",
        "/repo/history",
        new Date(now - 120 * DAY_MS).toISOString(),
        { input: 2_000, output: 20 }
      )
    };
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    let historyParked = false;
    const bridges = createUsageBridges(files, {
      mtimes: { [recentPath]: now - 1_000, [historyPath]: now - 91 * DAY_MS }
    });
    bridges.fs.readCodexTokenLines = vi.fn(async (path: string) => {
      if (path === historyPath && !historyParked) {
        historyParked = true;
        await historyGate;
      }
      return files[path]!;
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    // 历史读取被挂起：第一段已落定，近期数据已发布，补全提示在场。
    expect(result.current.scannedAt).not.toBeNull();
    expect(result.current.codexBackfill).toEqual({ done: 0, total: 1 });
    expect(result.current.progress).toEqual({ done: 1, total: 1 });
    expect(result.current.inputs).toHaveLength(1);
    expect(result.current.inputs[0]?.projectLabel).toBe("recent");
    expect(result.current.aggregate.totals).toEqual({
      input: 1_000,
      output: 10,
      cacheCreation: 0,
      cacheRead: 0
    });
    expect(result.current.aggregate.sessionCount).toBe(1);
    expect(result.current.healthStats.codex).toMatchObject({
      files: 2,
      inspectedFiles: 1,
      cacheHits: 0,
      unreadableFiles: 0
    });

    await act(async () => {
      releaseHistory();
    });
    await waitFor(() => expect(result.current.codexBackfill).toBeNull());
    expect(result.current.progress).toEqual({ done: 1, total: 1 });
    expect(result.current.inputs.map((input) => input.projectLabel)).toEqual([
      "recent",
      "history"
    ]);
    // 每批只并入一次：聚合是两段之和，不是重复计数。
    expect(result.current.aggregate.totals).toEqual({
      input: 3_000,
      output: 30,
      cacheCreation: 0,
      cacheRead: 0
    });
    expect(result.current.aggregate.sessionCount).toBe(2);
    expect(result.current.healthStats.codex).toMatchObject({
      files: 2,
      inspectedFiles: 2,
      cacheHits: 0,
      unreadableFiles: 0
    });
    expect(result.current.skipped).toBe(0);
  });

  it("counts unreadable history files without overturning published recent data", async () => {
    const root = "/home/tester/.codex/sessions";
    const recentPath = `${root}/2026/12/20/rollout-recent-fail.jsonl`;
    const historyPath = `${root}/2026/08/01/rollout-history-fail.jsonl`;
    const now = Date.now();
    const files: Record<string, string> = {
      [recentPath]: codexRollout(
        "codex-recent-fail",
        "/repo/recent-fail",
        new Date(now - DAY_MS).toISOString(),
        { input: 1_000, output: 10 }
      ),
      [historyPath]: codexRollout(
        "codex-history-fail",
        "/repo/history-fail",
        new Date(now - 120 * DAY_MS).toISOString(),
        { input: 2_000, output: 20 }
      )
    };
    const bridges = createUsageBridges(files, {
      mtimes: { [recentPath]: now - 1_000, [historyPath]: now - 91 * DAY_MS }
    });
    bridges.fs.readCodexTokenLines = vi.fn(async (path: string) => {
      if (path === historyPath) throw new Error("历史文件被占用");
      return files[path]!;
    });

    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    await waitFor(() => expect(result.current.skipped).toBe(1));
    await waitFor(() => expect(result.current.codexBackfill).toBeNull());
    // 已发布的近期数据保持原样；历史失败只记数。
    expect(result.current.inputs).toHaveLength(1);
    expect(result.current.inputs[0]?.projectLabel).toBe("recent-fail");
    expect(result.current.aggregate.totals.input).toBe(1_000);
    expect(result.current.aggregate.sessionCount).toBe(1);
    expect(result.current.healthStats.codex).toMatchObject({
      files: 2,
      inspectedFiles: 1,
      unreadableFiles: 1
    });
  });

  async function prepareHydrateAndHistoryGates() {
    const claudePath = `${PROJECTS_ROOT}/-repo-codex-hydrate/claude.jsonl`;
    const root = "/home/tester/.codex/sessions";
    const recentPath = `${root}/2026/12/20/rollout-recent-hydrate.jsonl`;
    const historyPath = `${root}/2026/08/01/rollout-history-hydrate.jsonl`;
    const now = Date.now();
    const files: Record<string, string> = {
      [claudePath]:
        userLine("h1", "2026-05-01T10:00:00.000Z") +
        "\n" +
        assistantLine("h2", "2026-05-01T10:00:05.000Z")
    };

    // 第一趟只暖 Claude 投影缓存；解析缓存随后清掉，让第二段的 hydrate 必须读盘。
    const warm = renderUsageHook(createUsageBridges(files));
    await waitFor(() => expect(warm.result.current.scanning).toBe(false));
    await waitFor(() => expect(warm.result.current.hydrating).toBeNull());
    warm.unmount();
    await waitFor(() =>
      expect(files[`/app-data/${CLAUDE_PROJECTION_CACHE_FILE}`]).toBeDefined()
    );
    sharedSessionParseCache.clear();

    files[recentPath] = codexRollout(
      "codex-recent-hydrate",
      "/repo/recent-hydrate",
      new Date(now - DAY_MS).toISOString(),
      { input: 1_000, output: 10 }
    );
    files[historyPath] = codexRollout(
      "codex-history-hydrate",
      "/repo/history-hydrate",
      new Date(now - 120 * DAY_MS).toISOString(),
      { input: 2_000, output: 20 }
    );

    const bridges = createUsageBridges(files, {
      mtimes: { [recentPath]: now - 1_000, [historyPath]: now - 91 * DAY_MS }
    });
    let releaseClaude!: () => void;
    const claudeGate = new Promise<void>((resolve) => {
      releaseClaude = resolve;
    });
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    let claudeParked = false;
    let historyParked = false;
    const originalReadText = bridges.fs.readText;
    bridges.fs.readText = vi.fn(async (path: string) => {
      if (path === claudePath && !claudeParked) {
        claudeParked = true;
        await claudeGate;
      }
      return originalReadText(path);
    });
    bridges.fs.readCodexTokenLines = vi.fn(async (path: string) => {
      if (path === historyPath && !historyParked) {
        historyParked = true;
        await historyGate;
      }
      return files[path]!;
    });

    return { bridges, releaseClaude, releaseHistory, claudePath };
  }

  it("keeps Codex items when hydrate replaces Claude inputs first", async () => {
    const { bridges, releaseClaude, releaseHistory, claudePath } =
      await prepareHydrateAndHistoryGates();
    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    await waitFor(() => expect(result.current.hydrating).not.toBeNull());
    await waitFor(() => expect(result.current.codexBackfill).not.toBeNull());
    const claudeInput = () =>
      result.current.inputs.find((input) => input.session?.path === claudePath);
    // 第一段：Claude 投影（正文为空）+ 近期 Codex。
    expect(result.current.inputs).toHaveLength(2);
    expect(claudeInput()?.records[0]?.text).toBe("");

    // Claude 先回填完成：替换按 path 进行，Codex 项必须留下。
    await act(async () => {
      releaseClaude();
    });
    await waitFor(() => expect(result.current.hydrating).toBeNull());
    expect(claudeInput()?.records[0]?.text).toBe("hi");
    expect(result.current.inputs.filter((input) => input.source === "codex")).toHaveLength(1);

    // 历史随后追加：Claude 的替换结果仍在，数字不重复。
    await act(async () => {
      releaseHistory();
    });
    await waitFor(() => expect(result.current.codexBackfill).toBeNull());
    expect(claudeInput()?.records[0]?.text).toBe("hi");
    expect(result.current.inputs).toHaveLength(3);
    expect(
      result.current.inputs
        .filter((input) => input.source === "codex")
        .map((input) => input.projectLabel)
    ).toEqual(["recent-hydrate", "history-hydrate"]);
    expect(result.current.aggregate.messages).toBe(4);
    expect(result.current.aggregate.sessionCount).toBe(3);
    expect(result.current.aggregate.totals).toEqual({
      input: 4_000,
      output: 230,
      cacheCreation: 3_000,
      cacheRead: 40_000
    });
  });

  it("keeps history Codex items when history finishes before hydrate", async () => {
    const { bridges, releaseClaude, releaseHistory, claudePath } =
      await prepareHydrateAndHistoryGates();
    const { result } = renderUsageHook(bridges);

    await waitFor(() => expect(result.current.scanning).toBe(false));
    await waitFor(() => expect(result.current.hydrating).not.toBeNull());
    await waitFor(() => expect(result.current.codexBackfill).not.toBeNull());
    const claudeInput = () =>
      result.current.inputs.find((input) => input.session?.path === claudePath);

    // 历史先追加：Claude 仍停在投影，历史 Codex 已经在 inputs 里。
    await act(async () => {
      releaseHistory();
    });
    await waitFor(() => expect(result.current.codexBackfill).toBeNull());
    expect(result.current.inputs).toHaveLength(3);
    expect(claudeInput()?.records[0]?.text).toBe("");
    expect(result.current.aggregate.messages).toBe(4);
    expect(result.current.aggregate.totals.input).toBe(4_000);

    // Claude 后回填完成：按 path 替换，不能丢掉先到的历史 Codex 项。
    await act(async () => {
      releaseClaude();
    });
    await waitFor(() => expect(result.current.hydrating).toBeNull());
    expect(claudeInput()?.records[0]?.text).toBe("hi");
    expect(result.current.inputs).toHaveLength(3);
    expect(result.current.inputs.filter((input) => input.source === "codex")).toHaveLength(2);
    expect(result.current.aggregate.messages).toBe(4);
    expect(result.current.aggregate.totals).toEqual({
      input: 4_000,
      output: 230,
      cacheCreation: 3_000,
      cacheRead: 40_000
    });
  });

  it("drops a superseded backfill when a new scan starts", async () => {
    const root = "/home/tester/.codex/sessions";
    const recentPath = `${root}/2026/12/20/rollout-recent-race.jsonl`;
    const historyPath = `${root}/2026/08/01/rollout-history-race.jsonl`;
    const extraPath = `${PROJECTS_ROOT}/-repo-backfill-race/extra.jsonl`;
    const now = Date.now();
    const files: Record<string, string> = {
      [recentPath]: codexRollout(
        "codex-recent-race",
        "/repo/recent-race",
        new Date(now - DAY_MS).toISOString(),
        { input: 1_000, output: 10 }
      ),
      [historyPath]: codexRollout(
        "codex-history-race",
        "/repo/history-race",
        new Date(now - 120 * DAY_MS).toISOString(),
        { input: 2_000, output: 20 }
      )
    };
    let releaseFirstHistory!: () => void;
    const firstHistoryGate = new Promise<void>((resolve) => {
      releaseFirstHistory = resolve;
    });
    let historyReads = 0;
    const bridges = createUsageBridges(files, {
      mtimes: { [recentPath]: now - 1_000, [historyPath]: now - 91 * DAY_MS }
    });
    bridges.fs.readCodexTokenLines = vi.fn(async (path: string) => {
      if (path === historyPath) {
        historyReads += 1;
        // 只挂住旧扫描的第一次历史读取；重扫的那次立即完成。
        if (historyReads === 1) await firstHistoryGate;
      }
      return files[path]!;
    });

    const { result } = renderUsageHook(bridges);
    await waitFor(() => expect(result.current.scanning).toBe(false));
    await waitFor(() => expect(result.current.codexBackfill).toEqual({ done: 0, total: 1 }));

    files[extraPath] =
      userLine("x1", "2026-05-01T11:00:00.000Z") +
      "\n" +
      assistantLine("x2", "2026-05-01T11:00:05.000Z");
    const importHandler = vi.mocked(bridges.events.onSessionImport).mock.calls[0]?.[0];
    expect(importHandler).toBeTypeOf("function");
    await act(async () => {
      await importHandler?.(extraPath);
    });

    await waitFor(() => expect(result.current.scanning).toBe(false));
    await waitFor(() => expect(result.current.inputs).toHaveLength(3));
    await waitFor(() => expect(result.current.codexBackfill).toBeNull());
    // 新扫描：Claude 1 + 近期 Codex 1；历史由新一轮补全。
    expect(result.current.progress).toEqual({ done: 2, total: 2 });
    expect(result.current.aggregate.totals.input).toBe(4_000);
    expect(result.current.aggregate.messages).toBe(4);
    expect(result.current.aggregate.sessionCount).toBe(3);

    // 旧扫描的在途历史读取放行后：不得再并入，也不重复计数。
    await act(async () => {
      releaseFirstHistory();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.inputs).toHaveLength(3);
    expect(result.current.aggregate.totals.input).toBe(4_000);
    expect(result.current.aggregate.messages).toBe(4);
    expect(result.current.codexBackfill).toBeNull();
    expect(result.current.skipped).toBe(0);
  });

  it("stops backfilling on unmount and does not persist partially parsed history", async () => {
    const root = "/home/tester/.codex/sessions";
    const recentPath = `${root}/2026/12/20/rollout-recent-unmount.jsonl`;
    const historyPath = `${root}/2026/08/01/rollout-history-unmount.jsonl`;
    const now = Date.now();
    const files: Record<string, string> = {
      [recentPath]: codexRollout(
        "codex-recent-unmount",
        "/repo/recent-unmount",
        new Date(now - DAY_MS).toISOString(),
        { input: 1_000, output: 10 }
      ),
      [historyPath]: codexRollout(
        "codex-history-unmount",
        "/repo/history-unmount",
        new Date(now - 120 * DAY_MS).toISOString(),
        { input: 2_000, output: 20 }
      )
    };
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    const bridges = createUsageBridges(files, {
      mtimes: { [recentPath]: now - 1_000, [historyPath]: now - 91 * DAY_MS }
    });
    bridges.fs.readCodexTokenLines = vi.fn(async (path: string) => {
      if (path === historyPath) await historyGate;
      return files[path]!;
    });

    const { result, unmount } = renderUsageHook(bridges);
    await waitFor(() => expect(result.current.scanning).toBe(false));
    await waitFor(() => expect(result.current.codexBackfill).toEqual({ done: 0, total: 1 }));
    const codexCachePath = `/app-data/${CODEX_PARSE_CACHE_FILE}`;
    await waitFor(() => expect(files[codexCachePath]).toBeDefined());
    // 第一段只落了近期条目；历史仍在闸后。
    expect(files[codexCachePath]).not.toContain(historyPath);

    unmount();
    releaseHistory();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 卸载后不写半截缓存：磁盘上仍只有第一段落下的近期条目。
    expect(files[codexCachePath]).not.toContain(historyPath);
  });

  it("serves recent and history Codex files from the disk cache on restart", async () => {
    const root = "/home/tester/.codex/sessions";
    const recentPath = `${root}/2026/12/20/rollout-recent-cache.jsonl`;
    const historyPath = `${root}/2026/08/01/rollout-history-cache.jsonl`;
    const now = Date.now();
    const files: Record<string, string> = {
      [recentPath]: codexRollout(
        "codex-recent-cache",
        "/repo/recent-cache",
        new Date(now - DAY_MS).toISOString(),
        { input: 1_000, output: 10 }
      ),
      [historyPath]: codexRollout(
        "codex-history-cache",
        "/repo/history-cache",
        new Date(now - 120 * DAY_MS).toISOString(),
        { input: 2_000, output: 20 }
      )
    };
    const mtimes = { [recentPath]: now - 1_000, [historyPath]: now - 91 * DAY_MS };

    const firstBridges = createUsageBridges(files, { mtimes });
    const firstReads = vi.fn(async (path: string) => files[path]!);
    firstBridges.fs.readCodexTokenLines = firstReads;
    const first = renderUsageHook(firstBridges);
    await waitFor(() => expect(first.result.current.scanning).toBe(false));
    await waitFor(() => expect(first.result.current.inputs).toHaveLength(2));
    await waitFor(() => expect(first.result.current.codexBackfill).toBeNull());
    expect(firstReads).toHaveBeenCalledTimes(2);
    const codexCachePath = `/app-data/${CODEX_PARSE_CACHE_FILE}`;
    await waitFor(() => {
      expect(files[codexCachePath]).toContain(recentPath);
      expect(files[codexCachePath]).toContain(historyPath);
    });
    first.unmount();

    const secondBridges = createUsageBridges(files, { mtimes });
    const secondReads = vi.fn(async (path: string) => files[path]!);
    secondBridges.fs.readCodexTokenLines = secondReads;
    const second = renderUsageHook(secondBridges);
    await waitFor(() => expect(second.result.current.scanning).toBe(false));
    await waitFor(() => expect(second.result.current.inputs).toHaveLength(2));
    await waitFor(() => expect(second.result.current.codexBackfill).toBeNull());

    expect(secondReads).not.toHaveBeenCalled();
    expect(second.result.current.aggregate.totals).toEqual({
      input: 3_000,
      output: 30,
      cacheCreation: 0,
      cacheRead: 0
    });
    expect(second.result.current.healthStats.codex).toMatchObject({
      files: 2,
      inspectedFiles: 2,
      cacheHits: 2
    });
  });
});
