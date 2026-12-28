import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import {
  SESSION_NOTES_STORAGE_KEY,
  SESSION_NOTE_MAX_LENGTH,
  SESSION_TAG_MAX_COUNT,
  SESSION_TAG_MAX_LENGTH,
  __reloadSessionNotesForTest,
  getSessionNote,
  resetSessionNotesForTest,
  setSessionNote
} from "../sessions/sessionNotes";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { CodexSessionsPanel } from "./CodexSessionsPanel";
import { CrossSourcePanel } from "./CrossSourcePanel";
import type { UsageSessionInput } from "./usageAggregations";

beforeEach(() => {
  resetSessionNotesForTest();
});

afterEach(() => {
  resetSessionNotesForTest();
});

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

describe("Codex 会话备注与标签（Issue #541）", () => {
  function storedNotes() {
    return JSON.parse(localStorage.getItem(SESSION_NOTES_STORAGE_KEY) ?? '{"notes":{}}') as {
      notes: Record<string, { note: string; tags: string[]; updatedAt: number }>;
    };
  }

  async function openMainDetail(user: ReturnType<typeof userEvent.setup>) {
    const row = await screen.findByRole("button", { name: /Codex 会话：codex-demo/ });
    await user.click(row);
    const detail = screen.getByRole("region", { name: "codex-demo 的 Codex 会话详情" });
    return { row, detail };
  }

  it("shows compact tag and note indicators on rows without leaking paths", async () => {
    setSessionNote(MAIN_PATH, {
      note: "排查导出字段",
      tags: ["一", "二", "三", "四"]
    });
    setSessionNote(SWITCH_PATH, { note: "", tags: ["只有标签"] });
    const { container } = renderPanel(createCodexBridges(mainFiles()));

    const rows = await screen.findAllByRole("button", { name: /^Codex 会话：/ });
    const mainRow = rows.find((row) => row.textContent?.includes("codex-demo"))!;
    const hint = mainRow.querySelector<HTMLElement>(
      '[data-probe="codex-session-note-hint"]'
    )!;
    expect(hint.textContent).toBe("一+3");
    expect(hint.querySelector('[aria-label="有备注"]')).not.toBeNull();
    expect(hint.getAttribute("title")).toBe("标签：一、二、三、四\n备注：排查导出字段");
    // 备注正文不铺在行里，只进 title。
    expect(hint.textContent).not.toContain("排查导出字段");

    const switchRow = rows.find((row) => row.textContent?.includes("codex-two"))!;
    const switchHint = switchRow.querySelector<HTMLElement>(
      '[data-probe="codex-session-note-hint"]'
    )!;
    expect(switchHint.textContent).toBe("只有标签");
    expect(switchHint.querySelector('[aria-label="有备注"]')).toBeNull();

    // 隐私：rollout 绝对路径不进入 DOM（文本或属性）。
    expect(container.innerHTML).not.toContain("/home/tester");
    expect(container.innerHTML).not.toContain("/Users/");
    expect(container.innerHTML).not.toContain(".jsonl");
  });

  it("edits and saves notes and tags from the expanded detail and updates the row", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel(createCodexBridges(mainFiles()));
    const { row, detail } = await openMainDetail(user);

    expect(within(detail).getByText("暂无备注与标签")).toBeVisible();
    const toggle = within(detail).getByRole("button", { name: "添加备注与标签" });
    expect(toggle).toHaveAttribute("data-probe", "codex-session-notes-toggle");
    await user.click(toggle);

    const editor = within(detail).getByRole("form", { name: "编辑备注与标签" });
    const noteInput = within(editor).getByLabelText("备注");
    expect(noteInput).toHaveFocus();
    expect(noteInput).toHaveAttribute("data-probe", "codex-session-note-input");
    await user.type(noteInput, "排查导出字段");

    const tagInput = within(editor).getByLabelText("添加标签");
    expect(tagInput).toHaveAttribute("data-probe", "codex-session-tag-input");
    await user.type(tagInput, "回归{Enter}");
    // 重复标签忽略。
    await user.type(tagInput, "回归{Enter}");
    await user.type(tagInput, "重要,导出");
    expect(tagInput).toHaveValue("导出");

    await user.click(within(editor).getByRole("button", { name: "保存" }));

    expect(screen.queryByRole("form", { name: "编辑备注与标签" })).toBeNull();
    expect(storedNotes().notes[MAIN_PATH]).toMatchObject({
      note: "排查导出字段",
      tags: ["回归", "重要", "导出"]
    });
    expect(getSessionNote(MAIN_PATH)?.tags).toEqual(["回归", "重要", "导出"]);
    expect(within(detail).getByText("排查导出字段")).toBeVisible();
    expect(within(detail).getByRole("button", { name: "编辑" })).toHaveFocus();

    // 行内指示订阅驱动、立即更新：三枚标签 → 首枚 + 准确余数。
    const hint = row.querySelector<HTMLElement>('[data-probe="codex-session-note-hint"]')!;
    expect(hint.textContent).toBe("回归+2");
    expect(hint.querySelector('[aria-label="有备注"]')).not.toBeNull();
    expect(hint.getAttribute("title")).toBe("标签：回归、重要、导出\n备注：排查导出字段");
    expect(container.innerHTML).not.toContain("/home/tester");
    expect(container.innerHTML).not.toContain(".jsonl");
  });

  it("clears notes from the detail and removes the stored entry", async () => {
    const user = userEvent.setup();
    setSessionNote(MAIN_PATH, { note: "待清除", tags: ["回归"] });
    renderPanel(createCodexBridges(mainFiles()));
    const { row, detail } = await openMainDetail(user);
    expect(row.querySelector('[data-probe="codex-session-note-hint"]')).not.toBeNull();

    await user.click(within(detail).getByRole("button", { name: "清除" }));

    expect(getSessionNote(MAIN_PATH)).toBeUndefined();
    expect(storedNotes().notes[MAIN_PATH]).toBeUndefined();
    expect(row.querySelector('[data-probe="codex-session-note-hint"]')).toBeNull();
    expect(within(detail).getByText("暂无备注与标签")).toBeVisible();
    expect(within(detail).queryByRole("button", { name: "清除" })).toBeNull();
    expect(within(detail).getByRole("button", { name: "添加备注与标签" })).toHaveFocus();
  });

  it("deletes the entry when saving an empty note and no tags", async () => {
    const user = userEvent.setup();
    setSessionNote(MAIN_PATH, { note: "旧备注", tags: ["回归"] });
    renderPanel(createCodexBridges(mainFiles()));
    const { row, detail } = await openMainDetail(user);

    await user.click(within(detail).getByRole("button", { name: "编辑" }));
    const editor = within(detail).getByRole("form", { name: "编辑备注与标签" });
    await user.clear(within(editor).getByLabelText("备注"));
    await user.click(within(editor).getByRole("button", { name: "移除标签 回归" }));
    await user.click(within(editor).getByRole("button", { name: "保存" }));

    expect(getSessionNote(MAIN_PATH)).toBeUndefined();
    expect(storedNotes().notes[MAIN_PATH]).toBeUndefined();
    expect(row.querySelector('[data-probe="codex-session-note-hint"]')).toBeNull();
    expect(within(detail).getByText("暂无备注与标签")).toBeVisible();
  });

  it("rejects a note over 2000 characters with a readable alert and does not save", async () => {
    const user = userEvent.setup();
    renderPanel(createCodexBridges(mainFiles()));
    const { detail } = await openMainDetail(user);

    await user.click(within(detail).getByRole("button", { name: "添加备注与标签" }));
    const editor = within(detail).getByRole("form", { name: "编辑备注与标签" });
    const noteInput = within(editor).getByLabelText("备注");
    await user.click(noteInput);
    await user.paste("字".repeat(SESSION_NOTE_MAX_LENGTH + 1));
    expect(within(editor).getByText(`${SESSION_NOTE_MAX_LENGTH + 1}/${SESSION_NOTE_MAX_LENGTH}`)).toBeVisible();

    await user.click(within(editor).getByRole("button", { name: "保存" }));

    expect(within(editor).getByRole("alert")).toHaveTextContent(
      `备注不能超过 ${SESSION_NOTE_MAX_LENGTH} 字（当前 ${SESSION_NOTE_MAX_LENGTH + 1} 字）`
    );
    expect(getSessionNote(MAIN_PATH)).toBeUndefined();
    expect(storedNotes().notes[MAIN_PATH]).toBeUndefined();
    expect(screen.getByRole("form", { name: "编辑备注与标签" })).toBeVisible();
  });

  it("rejects an over-long tag and more than 10 tags without saving", async () => {
    const user = userEvent.setup();
    renderPanel(createCodexBridges(mainFiles()));
    const { detail } = await openMainDetail(user);
    await user.click(within(detail).getByRole("button", { name: "添加备注与标签" }));
    const editor = within(detail).getByRole("form", { name: "编辑备注与标签" });
    const tagInput = within(editor).getByLabelText("添加标签");

    await user.type(tagInput, `${"长".repeat(SESSION_TAG_MAX_LENGTH + 1)}{Enter}`);
    expect(within(editor).getByRole("alert")).toHaveTextContent(
      `标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字`
    );
    expect(within(editor).queryByRole("button", { name: /移除标签/ })).toBeNull();

    await user.clear(tagInput);
    const tags = Array.from({ length: SESSION_TAG_MAX_COUNT + 1 }, (_, index) => `标签${index + 1}`);
    await user.type(tagInput, `${tags.slice(0, SESSION_TAG_MAX_COUNT).join(",")},${tags[SESSION_TAG_MAX_COUNT]}`);
    // 第 11 枚留在输入框里，保存时被拦下。
    expect(tagInput).toHaveValue(tags[SESSION_TAG_MAX_COUNT]);
    expect(within(editor).getAllByRole("button", { name: /移除标签/ })).toHaveLength(
      SESSION_TAG_MAX_COUNT
    );

    await user.click(within(editor).getByRole("button", { name: "保存" }));
    expect(within(editor).getByRole("alert")).toHaveTextContent(
      `最多添加 ${SESSION_TAG_MAX_COUNT} 个标签`
    );
    expect(getSessionNote(MAIN_PATH)).toBeUndefined();
    expect(storedNotes().notes[MAIN_PATH]).toBeUndefined();
  });

  it("supports keyboard editing: Enter opens, tag Enter/Backspace, Esc cancels without collapsing detail", async () => {
    const user = userEvent.setup();
    renderPanel(createCodexBridges(mainFiles()));

    const row = await screen.findByRole("button", { name: /Codex 会话：codex-demo/ });
    row.focus();
    await user.keyboard("{Enter}");
    const detail = screen.getByRole("region", { name: "codex-demo 的 Codex 会话详情" });

    const toggle = within(detail).getByRole("button", { name: "添加备注与标签" });
    toggle.focus();
    await user.keyboard("{Enter}");
    const editor = within(detail).getByRole("form", { name: "编辑备注与标签" });
    expect(within(editor).getByLabelText("备注")).toHaveFocus();

    const tagInput = within(editor).getByLabelText("添加标签");
    tagInput.focus();
    await user.type(tagInput, "键盘标签{Enter}");
    expect(within(editor).getByText("键盘标签")).toBeVisible();
    await user.keyboard("{Backspace}");
    expect(within(editor).queryByText("键盘标签")).toBeNull();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("form", { name: "编辑备注与标签" })).toBeNull();
    expect(detail).toBeVisible();
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(within(detail).getByRole("button", { name: "添加备注与标签" })).toHaveFocus();
  });

  it("hides the tag filter without tags, filters rows, and clears stale filters with an honest empty state", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel(createCodexBridges(mainFiles()));
    await screen.findAllByRole("button", { name: /^Codex 会话：/ });

    // 没有标签时控件不渲染。
    expect(screen.queryByRole("combobox", { name: "按标签筛选 Codex 会话" })).toBeNull();
    expect(document.querySelector('[data-probe="codex-tag-filter"]')).toBeNull();

    act(() => {
      setSessionNote(MAIN_PATH, { note: "A", tags: ["回归", "重要"] });
      setSessionNote(SWITCH_PATH, { note: "B", tags: ["回归"] });
      // 不在当前列表里的会话标签不进下拉。
      setSessionNote("/home/tester/.codex/sessions/ghost.jsonl", {
        note: "",
        tags: ["幽灵"]
      });
    });

    const select = await screen.findByRole("combobox", { name: "按标签筛选 Codex 会话" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["全部标签", "回归", "重要"]);

    await user.selectOptions(select, "重要");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Codex 会话：codex-demo/ })).toBeVisible();

    await user.selectOptions(select, "回归");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);

    // 备注编辑把唯一命中该标签的会话标签移除：保留选中，给如实空态与清除按钮。
    act(() => {
      setSessionNote(MAIN_PATH, { note: "A", tags: [] });
      setSessionNote(SWITCH_PATH, { note: "B", tags: ["重要"] });
    });
    await user.selectOptions(select, "回归");
    expect(screen.getByText("没有符合条件的 Codex 会话")).toBeVisible();
    expect(screen.queryByText(/近 90 天没有 Codex 会话/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Codex 会话：/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);
    expect(select).toHaveValue("");

    // 筛选不改变扫描结果，也不让路径进入 DOM。
    expect(container.innerHTML).not.toContain("/home/tester");
    expect(container.innerHTML).not.toContain(".jsonl");
  });

  it("falls back to an honest empty list when storage is corrupt", async () => {
    localStorage.setItem(SESSION_NOTES_STORAGE_KEY, "{not-json");
    __reloadSessionNotesForTest();
    renderPanel(createCodexBridges(mainFiles()));

    expect(await screen.findAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);
    expect(document.querySelector('[data-probe="codex-session-note-hint"]')).toBeNull();
    expect(screen.queryByRole("combobox", { name: "按标签筛选 Codex 会话" })).toBeNull();
  });
});

describe("Codex 会话搜索与多维筛选（Issue #553）", () => {
  function renderWithBridges(bridges: Bridges) {
    return render(
      <BridgesProvider bridges={bridges}>
        <CodexSessionsPanel now={NOW} onClose={vi.fn()} />
      </BridgesProvider>
    );
  }

  it("searches project, model, session id, note and tags with a clear button and count", async () => {
    const user = userEvent.setup();
    setSessionNote(MAIN_PATH, { note: "排查导出字段", tags: ["回归"] });
    setSessionNote(SWITCH_PATH, { note: "升级依赖", tags: ["维护"] });
    const { container } = renderPanel(createCodexBridges(mainFiles()));

    await screen.findAllByRole("button", { name: /^Codex 会话：/ });
    const search = screen.getByRole("textbox", { name: "搜索 Codex 会话" });
    expect(search).toHaveAttribute("data-probe", "codex-session-search");
    expect(search).toHaveAttribute("placeholder", "搜项目、模型、会话 ID、备注或标签…");
    expect(screen.getByText("2 个会话")).toBeVisible();
    expect(screen.queryByRole("button", { name: "清除搜索" })).toBeNull();

    await user.type(search, "  CODEX-DEMO  ");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Codex 会话：codex-demo/ })).toBeVisible();
    expect(screen.getByText("1 / 2 个会话")).toBeVisible();
    expect(screen.getByRole("button", { name: "清除搜索" })).toHaveAttribute(
      "data-probe",
      "codex-session-search-clear"
    );

    // 清除按钮只清空搜索，恢复全部。
    await user.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(search).toHaveValue("");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);
    expect(screen.getByText("2 个会话")).toBeVisible();

    // 模型 / 会话 ID / 备注 / 标签都在匹配面里。
    await user.type(search, "GPT-5-CODEX");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);
    expect(screen.getByText("2 / 2 个会话")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "清除搜索" }));

    for (const [query, expected] of [
      ["codex-main", "codex-demo"],
      ["排查", "codex-demo"],
      ["维护", "codex-two"]
    ] as const) {
      await user.type(search, query);
      expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
      expect(screen.getByRole("button", { name: new RegExp(`Codex 会话：${expected}`) })).toBeVisible();
      expect(screen.getByText("1 / 2 个会话")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "清除搜索" }));
    }

    // 路径 / cwd 不进匹配面：搜索路径片段得到如实空态。
    await user.type(search, "/home/tester");
    expect(screen.queryAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(0);
    expect(screen.getByText("0 / 2 个会话")).toBeVisible();
    expect(screen.getByText("没有符合条件的 Codex 会话")).toBeVisible();
    // 清掉用户输入后再验 DOM：不把会话路径 / 文件名渲染到任何地方。
    await user.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(container.innerHTML).not.toContain("/home/tester");
    expect(container.innerHTML).not.toContain(".jsonl");
  });

  it("filters by project, model and tag with intersection, count and an honest empty state", async () => {
    const user = userEvent.setup();
    setSessionNote(MAIN_PATH, { note: "", tags: ["回归"] });
    setSessionNote(SWITCH_PATH, { note: "", tags: ["回归", "维护"] });
    const { container } = renderPanel(createCodexBridges(mainFiles()));

    await screen.findAllByRole("button", { name: /^Codex 会话：/ });
    const projectSelect = screen.getByRole("combobox", { name: "按项目筛选 Codex 会话" });
    const modelSelect = screen.getByRole("combobox", { name: "按模型筛选 Codex 会话" });
    const tagSelect = screen.getByRole("combobox", { name: "按标签筛选 Codex 会话" });
    expect(projectSelect).toHaveAttribute("data-probe", "codex-project-filter");
    expect(modelSelect).toHaveAttribute("data-probe", "codex-model-filter");
    expect(
      within(projectSelect)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["全部项目", "codex-demo", "codex-two"]);
    expect(
      within(modelSelect)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["全部模型", "gpt-5", "gpt-5-codex"]);

    await user.selectOptions(tagSelect, "回归");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);
    expect(screen.getByText("2 / 2 个会话")).toBeVisible();

    await user.selectOptions(projectSelect, "codex-two");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Codex 会话：codex-two/ })).toBeVisible();
    expect(screen.getByText("1 / 2 个会话")).toBeVisible();

    // 多模型会话选任一模型都命中。
    await user.selectOptions(modelSelect, "gpt-5");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
    await user.selectOptions(modelSelect, "gpt-5-codex");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
    await user.selectOptions(modelSelect, "gpt-5");

    const search = screen.getByRole("textbox", { name: "搜索 Codex 会话" });
    await user.type(search, "demo");
    expect(screen.queryAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(0);
    expect(screen.getByText("0 / 2 个会话")).toBeVisible();
    expect(screen.getByText("没有符合条件的 Codex 会话")).toBeVisible();
    const summary = screen.getByText(/当前条件：/);
    expect(summary).toHaveTextContent("搜索「demo」");
    expect(summary).toHaveTextContent("项目「codex-two」");
    expect(summary).toHaveTextContent("模型「gpt-5」");
    expect(summary).toHaveTextContent("标签「回归」");
    expect(container.innerHTML).not.toContain("/home/tester");
    expect(container.innerHTML).not.toContain(".jsonl");

    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);
    expect(screen.getByText("2 个会话")).toBeVisible();
    expect(search).toHaveValue("");
    expect(projectSelect).toHaveValue("");
    expect(modelSelect).toHaveValue("");
    expect(tagSelect).toHaveValue("");
  });

  it("collapses a filtered-out open session and does not reopen it after clearing filters", async () => {
    const user = userEvent.setup();
    renderPanel(createCodexBridges(mainFiles()));

    const row = await screen.findByRole("button", { name: /Codex 会话：codex-demo/ });
    await user.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "codex-demo 的 Codex 会话详情" })).toBeVisible();

    const search = screen.getByRole("textbox", { name: "搜索 Codex 会话" });
    await user.type(search, "codex-two");
    expect(screen.queryByRole("region", { name: "codex-demo 的 Codex 会话详情" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);

    await user.clear(search);
    await user.type(search, "zzz-no-match");
    expect(screen.getByText("没有符合条件的 Codex 会话")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(2);
    const restored = screen.getByRole("button", { name: /Codex 会话：codex-demo/ });
    expect(restored).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "codex-demo 的 Codex 会话详情" })).toBeNull();
  });

  it("renders project and model filters even when only one project and model exist", async () => {
    const user = userEvent.setup();
    renderPanel(createCodexBridges({ [MAIN_PATH]: mainFiles()[MAIN_PATH]! }));

    await screen.findByRole("button", { name: /Codex 会话：codex-demo/ });
    expect(screen.getByText("1 个会话")).toBeVisible();
    const projectSelect = screen.getByRole("combobox", { name: "按项目筛选 Codex 会话" });
    const modelSelect = screen.getByRole("combobox", { name: "按模型筛选 Codex 会话" });
    expect(
      within(projectSelect)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["全部项目", "codex-demo"]);
    expect(
      within(modelSelect)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual(["全部模型", "gpt-5-codex"]);
    expect(screen.queryByRole("combobox", { name: "按标签筛选 Codex 会话" })).toBeNull();

    await user.selectOptions(projectSelect, "codex-demo");
    await user.selectOptions(modelSelect, "gpt-5-codex");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
    expect(screen.getByText("1 / 1 个会话")).toBeVisible();
  });

  it("falls back stale project, model and tag selections to all after a rescan", async () => {
    const user = userEvent.setup();
    setSessionNote(SWITCH_PATH, { note: "", tags: ["回归"] });
    const bridgesA = createCodexBridges(mainFiles());
    const bridgesB = createCodexBridges({ [MAIN_PATH]: mainFiles()[MAIN_PATH]! });
    const { rerender } = renderWithBridges(bridgesA);

    await screen.findAllByRole("button", { name: /^Codex 会话：/ });
    const projectSelect = screen.getByRole("combobox", { name: "按项目筛选 Codex 会话" });
    const modelSelect = screen.getByRole("combobox", { name: "按模型筛选 Codex 会话" });
    const tagSelect = screen.getByRole("combobox", { name: "按标签筛选 Codex 会话" });
    await user.selectOptions(projectSelect, "codex-two");
    await user.selectOptions(modelSelect, "gpt-5");
    await user.selectOptions(tagSelect, "回归");
    expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1);
    expect(screen.getByText("1 / 2 个会话")).toBeVisible();

    // 重新扫描（换一份 fs → 新的扫描）：旧项目 / 模型 / 标签都不存在了。
    rerender(
      <BridgesProvider bridges={bridgesB}>
        <CodexSessionsPanel now={NOW} onClose={vi.fn()} />
      </BridgesProvider>
    );
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^Codex 会话：/ })).toHaveLength(1)
    );
    expect(screen.getByRole("button", { name: /Codex 会话：codex-demo/ })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "按项目筛选 Codex 会话" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "按模型筛选 Codex 会话" })).toHaveValue("");
    expect(screen.queryByRole("combobox", { name: "按标签筛选 Codex 会话" })).toBeNull();
    expect(screen.getByText("1 个会话")).toBeVisible();
  });
});

describe("全局搜索跳转握手（Issue #555）", () => {
  function renderWithRequest(
    bridges: Bridges,
    openRequest: { path: string; nonce: number } | null,
    onOpenRequestHandled = vi.fn()
  ) {
    const view = render(
      <BridgesProvider bridges={bridges}>
        <CodexSessionsPanel
          now={NOW}
          openRequest={openRequest}
          onOpenRequestHandled={onOpenRequestHandled}
        />
      </BridgesProvider>
    );
    return { onOpenRequestHandled, ...view };
  }

  it("扫描完成后展开请求的会话、滚入视野并聚焦，然后收口", async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView =
      scrollIntoView as unknown as typeof Element.prototype.scrollIntoView;
    try {
      const { onOpenRequestHandled } = renderWithRequest(
        createCodexBridges(mainFiles()),
        { path: SWITCH_PATH, nonce: 1 }
      );

      const row = await screen.findByRole("button", { name: /Codex 会话：codex-two/ });
      await waitFor(() => expect(row).toHaveAttribute("aria-expanded", "true"));
      expect(
        screen.getByRole("region", { name: "codex-two 的 Codex 会话详情" })
      ).toBeVisible();
      await waitFor(() => expect(row).toHaveFocus());
      expect(scrollIntoView).toHaveBeenCalled();
      expect(onOpenRequestHandled).toHaveBeenCalledTimes(1);
      // 详情里仍然没有 rollout 路径。
      expect(document.body.textContent).not.toContain("/home/tester");
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("当前筛选会把目标会话筛掉时先清空筛选再展开", async () => {
    const user = userEvent.setup();
    const bridges = createCodexBridges(mainFiles());
    const onOpenRequestHandled = vi.fn();
    const { rerender } = renderWithRequest(bridges, null, onOpenRequestHandled);

    await screen.findByRole("button", { name: /Codex 会话：codex-demo/ });
    const search = screen.getByRole("textbox", { name: "搜索 Codex 会话" });
    await user.type(search, "codex-demo");
    expect(screen.queryByRole("button", { name: /Codex 会话：codex-two/ })).toBeNull();

    rerender(
      <BridgesProvider bridges={bridges}>
        <CodexSessionsPanel
          now={NOW}
          openRequest={{ path: SWITCH_PATH, nonce: 2 }}
          onOpenRequestHandled={onOpenRequestHandled}
        />
      </BridgesProvider>
    );

    const row = await screen.findByRole("button", { name: /Codex 会话：codex-two/ });
    await waitFor(() => expect(row).toHaveAttribute("aria-expanded", "true"));
    expect(search).toHaveValue("");
    await waitFor(() => expect(row).toHaveFocus());
    expect(onOpenRequestHandled).toHaveBeenCalledTimes(1);
  });

  it("找不到时给出如实提示并收口；同一 nonce 不重复应用", async () => {
    const bridges = createCodexBridges(mainFiles());
    const onOpenRequestHandled = vi.fn();
    const { rerender } = renderWithRequest(
      bridges,
      { path: `${CODEX_ROOT}/missing.jsonl`, nonce: 3 },
      onOpenRequestHandled
    );

    expect(
      await screen.findByText("未在近 90 天的 Codex 会话中找到该会话")
    ).toBeVisible();
    expect(onOpenRequestHandled).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-probe="codex-session-detail"]')).toBeNull();

    // 同一 nonce 再次到达：不再提示、不再回调。
    rerender(
      <BridgesProvider bridges={bridges}>
        <CodexSessionsPanel
          now={NOW}
          openRequest={{ path: `${CODEX_ROOT}/missing.jsonl`, nonce: 3 }}
          onOpenRequestHandled={onOpenRequestHandled}
        />
      </BridgesProvider>
    );
    expect(onOpenRequestHandled).toHaveBeenCalledTimes(1);

    // 新 nonce 的合法请求：提示消失、目标展开。
    rerender(
      <BridgesProvider bridges={bridges}>
        <CodexSessionsPanel
          now={NOW}
          openRequest={{ path: MAIN_PATH, nonce: 4 }}
          onOpenRequestHandled={onOpenRequestHandled}
        />
      </BridgesProvider>
    );
    const row = await screen.findByRole("button", { name: /Codex 会话：codex-demo/ });
    await waitFor(() => expect(row).toHaveAttribute("aria-expanded", "true"));
    expect(screen.queryByText("未在近 90 天的 Codex 会话中找到该会话")).toBeNull();
    expect(onOpenRequestHandled).toHaveBeenCalledTimes(2);
  });

  it("同一 nonce 不会把用户手动收起的会话再次展开", async () => {
    const user = userEvent.setup();
    const bridges = createCodexBridges(mainFiles());
    const onOpenRequestHandled = vi.fn();
    const request = { path: SWITCH_PATH, nonce: 5 };
    const { rerender } = renderWithRequest(bridges, request, onOpenRequestHandled);

    const row = await screen.findByRole("button", { name: /Codex 会话：codex-two/ });
    await waitFor(() => expect(row).toHaveAttribute("aria-expanded", "true"));

    await user.click(row);
    expect(row).toHaveAttribute("aria-expanded", "false");

    rerender(
      <BridgesProvider bridges={bridges}>
        <CodexSessionsPanel
          now={NOW}
          openRequest={{ ...request }}
          onOpenRequestHandled={onOpenRequestHandled}
        />
      </BridgesProvider>
    );
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(onOpenRequestHandled).toHaveBeenCalledTimes(1);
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
