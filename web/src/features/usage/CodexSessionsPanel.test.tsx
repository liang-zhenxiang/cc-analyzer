import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { CodexSessionsPanel } from "./CodexSessionsPanel";
import { CrossSourcePanel } from "./CrossSourcePanel";
import type { UsageSessionInput } from "./usageAggregations";

const NOW = new Date(2026, 11, 13, 12, 0, 0, 0).getTime();
const CODEX_ROOT = "/home/tester/.codex/sessions";

function iso(day: number, hour: number, minute = 0): string {
  return new Date(2026, 11, day, hour, minute).toISOString();
}

function codexRollout(options: {
  sessionId: string;
  cwd: string;
  models: string[];
  events: Array<{ at: string; input: number; cached?: number; output?: number }>;
}): string {
  const lines: string[] = [
    JSON.stringify({
      type: "session_meta",
      timestamp: options.events[0]?.at ?? iso(12, 9),
      payload: { session_id: options.sessionId, cwd: options.cwd }
    })
  ];
  let modelIndex = 0;
  for (const event of options.events) {
    lines.push(
      JSON.stringify({
        type: "turn_context",
        timestamp: event.at,
        payload: {
          model: options.models[Math.min(modelIndex, options.models.length - 1)],
          cwd: options.cwd
        }
      })
    );
    lines.push(
      JSON.stringify({
        type: "token_usage_record",
        timestamp: event.at,
        payload: {
          usage: {
            input_tokens: event.input,
            cached_input_tokens: event.cached ?? 0,
            cache_write_input_tokens: 0,
            output_tokens: event.output ?? 0
          }
        }
      })
    );
    modelIndex += 1;
  }
  // 消息与 reasoning 的哨兵：解析层就该丢掉，面板更不该渲染。
  lines.push(
    JSON.stringify({
      type: "response_item",
      timestamp: options.events[0]?.at ?? iso(12, 9),
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "CODEX-PANEL-MESSAGE-DO-NOT-RENDER" }]
      }
    })
  );
  return lines.join("\n");
}

function createCodexBridges(
  files: Record<string, string>,
  options: {
    mtimes?: Record<string, number>;
    /** 第 n 次 homeDir 调用抛错（从 1 开始）。 */
    failHomeDirOnce?: boolean;
  } = {}
): Bridges {
  const store: Record<string, string> = { ...files };
  const mtimes: Record<string, number> = { ...(options.mtimes ?? {}) };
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

  let homeDirCalls = 0;
  return {
    fs: {
      homeDir: vi.fn(async () => {
        homeDirCalls += 1;
        if (options.failHomeDirOnce && homeDirCalls === 1) {
          throw new Error("homeDir 读取失败");
        }
        return "/home/tester";
      }),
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
        for (const file of Object.keys(store)) {
          if (parentOf(file) === dir) children.set(baseOf(file), false);
        }
        return [...children].map(([name, isDir]) => ({
          name,
          is_dir: isDir,
          is_file: !isDir
        }));
      }),
      readText: vi.fn(async (path: string) => {
        const content = store[path];
        if (content === undefined) throw new Error(`文件不存在 ${path}`);
        return content;
      }),
      readHead: vi.fn(async (path: string) => store[path] ?? ""),
      readCodexTokenLines: vi.fn(async (path: string) => {
        const content = store[path];
        if (content === undefined) throw new Error(`文件不存在 ${path}`);
        return content;
      }),
      writeText: vi.fn(async (path: string, contents: string) => {
        store[path] = contents;
      }),
      writeTextAtomic: vi.fn(async (path: string, contents: string) => {
        store[path] = contents;
      }),
      stat: vi.fn(async (path: string) => {
        const content = store[path];
        if (content === undefined) throw new Error(`文件不存在 ${path}`);
        return {
          is_file: true,
          size: content.length,
          mtime_ms: mtimes[path] ?? NOW - 3_600_000
        };
      })
    },
    events: { onSessionImport: vi.fn(async () => () => undefined) }
  } as unknown as Bridges;
}

function renderPanel(bridges: Bridges, onClose = vi.fn()) {
  return {
    onClose,
    ...render(
      <BridgesProvider bridges={bridges}>
        <CodexSessionsPanel now={NOW} onClose={onClose} />
      </BridgesProvider>
    )
  };
}

const MAIN_PATH = `${CODEX_ROOT}/2026/12/12/rollout-main.jsonl`;
const SWITCH_PATH = `${CODEX_ROOT}/2026/12/13/rollout-switch.jsonl`;

function mainFiles(): Record<string, string> {
  return {
    [MAIN_PATH]: codexRollout({
      sessionId: "codex-main",
      cwd: "/repo/codex-demo",
      models: ["gpt-5-codex"],
      events: [
        { at: iso(12, 10, 5), input: 10_000, cached: 2_000, output: 500 },
        { at: iso(12, 10, 10), input: 20_000, cached: 15_000, output: 300 }
      ]
    }),
    [SWITCH_PATH]: codexRollout({
      sessionId: "codex-switch",
      cwd: "/repo/codex-two",
      models: ["gpt-5-codex", "gpt-5"],
      events: [
        { at: iso(13, 9), input: 100, output: 10 },
        { at: iso(13, 9, 5), input: 200, output: 20 }
      ]
    })
  };
}

function sessionRecord(
  id: string,
  timestamp: number,
  model: string,
  reading?: SessionUsage
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    model,
    text: "",
    isError: false,
    raw: {},
    ...(reading ? { usage: reading } : {})
  };
}

function usageInput(
  projectLabel: string,
  records: SessionRecord[],
  source?: "claude" | "codex"
): UsageSessionInput {
  return source ? { projectLabel, records, source } : { projectLabel, records };
}

const CLAUDE_ONLY_INPUTS: UsageSessionInput[] = [
  usageInput("-repo-claude", [
    sessionRecord("c1", NOW - 3_600_000, "claude-sonnet-4-5-20250929", {
      inputTokens: 100_000
    })
  ])
];

const CODEX_INPUTS: UsageSessionInput[] = [
  ...CLAUDE_ONLY_INPUTS,
  usageInput(
    "-repo-codex",
    [sessionRecord("x1", NOW - 1_800_000, "gpt-5-codex", { inputTokens: 50_000 })],
    "codex"
  )
];

describe("CodexSessionsPanel", () => {
  it("lists recent rollouts with project, model, calls and four-class token total", async () => {
    const bridges = createCodexBridges(mainFiles());
    renderPanel(bridges);

    const rows = await screen.findAllByRole("button", { name: /^Codex 会话：/ });
    expect(rows).toHaveLength(2);

    const main = rows.find((row) => row.textContent?.includes("codex-demo"));
    expect(main).toBeDefined();
    expect(main).toHaveTextContent("gpt-5-codex");
    expect(main).toHaveTextContent("2 次调用");
    // 10,500 + 20,300；缓存读取没有被 input 重复计算。
    expect(main).toHaveTextContent("30,800 token");
    // 排序：13 日的会话排在 12 日之前。
    expect(rows[0]).toHaveTextContent("codex-two");
    expect(rows[0]).toHaveAttribute("aria-expanded", "false");
  });

  it("expands a row into metadata, timeline, model switches and a day table", async () => {
    const user = userEvent.setup();
    const bridges = createCodexBridges(mainFiles());
    renderPanel(bridges);

    const switchRow = await screen.findByRole("button", {
      name: /Codex 会话：codex-two/
    });
    await user.click(switchRow);

    expect(switchRow).toHaveAttribute("aria-expanded", "true");
    const detail = screen.getByRole("region", { name: "codex-two 的 Codex 会话详情" });
    expect(detail).toBeVisible();

    // 隐私说明必须如实写「没有消息正文」，且哨兵文本不在 DOM 里。
    expect(within(detail).getByText(/没有消息正文/)).toBeVisible();
    expect(document.body).not.toHaveTextContent("CODEX-PANEL-MESSAGE-DO-NOT-RENDER");

    // 模型切换点：模型名 + 箭头；时间线有两次调用对应的两根柱。
    expect(within(detail).getByText("gpt-5-codex → gpt-5")).toBeVisible();
    expect(
      within(detail).getByRole("img", { name: /逐次调用 token 时间线：2 次调用/ })
    ).toBeVisible();
    expect(detail.querySelectorAll('[data-probe="codex-timeline-bar"]')).toHaveLength(2);

    // 按天表：只有本地 12/13 一行，合计 330 token。
    const table = within(detail).getByRole("table", { name: /按本地日汇总/ });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toHaveTextContent("2026-12-13");
    expect(rows[1]).toHaveTextContent("330");

    await user.click(switchRow);
    expect(screen.queryByRole("region", { name: "codex-two 的 Codex 会话详情" })).toBeNull();
  });

  it("supports Enter to expand and Escape to collapse while keeping focus on the row", async () => {
    const user = userEvent.setup();
    renderPanel(createCodexBridges(mainFiles()));

    const row = await screen.findByRole("button", { name: /Codex 会话：codex-demo/ });
    row.focus();
    await user.keyboard("{Enter}");
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "codex-demo 的 Codex 会话详情" })).toBeVisible();

    await user.keyboard("{Escape}");
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "codex-demo 的 Codex 会话详情" })).toBeNull();
    expect(row).toHaveFocus();
  });

  it("shows an honest empty state when the window has no Codex sessions", async () => {
    renderPanel(createCodexBridges({}));
    expect(await screen.findByText("近 90 天没有 Codex 会话")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Codex 会话：/ })).toBeNull();
  });

  it("ignores rollouts whose mtime is outside the 90-day window", async () => {
    const oldPath = `${CODEX_ROOT}/2025/01/01/rollout-old.jsonl`;
    renderPanel(
      createCodexBridges(
        {
          ...mainFiles(),
          [oldPath]: codexRollout({
            sessionId: "codex-old",
            cwd: "/repo/old-demo",
            models: ["gpt-5-codex"],
            events: [{ at: iso(12, 8), input: 9_999 }]
          })
        },
        { mtimes: { [oldPath]: NOW - 100 * 86_400_000 } }
      )
    );

    await screen.findAllByRole("button", { name: /^Codex 会话：/ });
    expect(screen.queryByText("old-demo")).toBeNull();
  });

  it("reports a scan failure and retries", async () => {
    const user = userEvent.setup();
    renderPanel(createCodexBridges(mainFiles(), { failHomeDirOnce: true }));

    expect(await screen.findByText("没能读取 Codex 会话")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("button", { name: /Codex 会话：codex-demo/ })).toBeVisible();
    expect(screen.queryByText("没能读取 Codex 会话")).toBeNull();
  });

  it("closes through the 收起 button", async () => {
    const user = userEvent.setup();
    const { onClose } = renderPanel(createCodexBridges(mainFiles()));

    await user.click(await screen.findByRole("button", { name: "收起 Codex 会话" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Codex 会话入口（跨来源对比 actions 区）", () => {
  it("renders the entry only when the cross-source panel has Codex data", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <CrossSourcePanel
        inputs={CODEX_INPUTS}
        days={7}
        now={NOW}
        onToggleCodexSessions={onToggle}
      />
    );

    const entry = screen.getByRole("button", { name: "Codex 会话" });
    expect(entry).toHaveAttribute("aria-expanded", "false");
    entry.click();
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<CrossSourcePanel inputs={CLAUDE_ONLY_INPUTS} days={7} now={NOW} onToggleCodexSessions={onToggle} />);
    // 纯 Claude：整张跨来源面板都不存在，入口自然也不存在。
    expect(screen.queryByRole("button", { name: "Codex 会话" })).toBeNull();
  });

  it("does not render the entry without a toggle handler", () => {
    render(<CrossSourcePanel inputs={CODEX_INPUTS} days={7} now={NOW} />);
    expect(screen.queryByRole("button", { name: "Codex 会话" })).toBeNull();
  });
});
