import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges } from "../../api/types";
import {
  clearSessionNote,
  resetSessionNotesForTest,
  setSessionNote
} from "../sessions/sessionNotes";
import { sharedSearchIndex } from "./searchIndex";
import { SearchPalette } from "./SearchPalette";

/**
 * The palette is tested through the real hook + index stack on a fake
 * `~/.claude/projects` tree. Timestamps land minutes ago so relative-time
 * labels stay stable, and the shared singleton is wiped between cases so
 * tests do not inherit each other's sessions.
 */

const PROJECTS_ROOT = "/home/tester/.claude/projects";

function messageJsonl(id: string, text: string): string {
  return JSON.stringify({
    type: "user",
    timestamp: new Date(Date.now() - 60_000).toISOString(),
    uuid: id,
    message: { role: "user", content: text }
  });
}

function createBridges(files: Record<string, string>): Bridges {
  const byDir = new Map<string, string[]>();
  const childDirs = new Map<string, Set<string>>();
  for (const path of Object.keys(files)) {
    const segments = path.split("/");
    const dir = segments.slice(0, -1).join("/");
    byDir.set(dir, [...(byDir.get(dir) ?? []), segments[segments.length - 1]]);
    let current = dir;
    while (current !== "" && current !== "/") {
      const parent = current.slice(0, current.lastIndexOf("/")) || "/";
      const name = current.slice(current.lastIndexOf("/") + 1);
      childDirs.set(parent, (childDirs.get(parent) ?? new Set()).add(name));
      current = parent;
    }
  }
  const stat = (path: string) => ({
    is_file: path.endsWith(".jsonl"),
    size: files[path]?.length ?? 0,
    mtime_ms: Date.now()
  });
  return {
    fs: {
      readDir: vi.fn(async (path: string) => {
        const dirs = [...(childDirs.get(path) ?? [])].map((name) => ({
          name,
          is_dir: true,
          is_file: false
        }));
        const entries = (byDir.get(path) ?? []).map((name) => ({
          name,
          is_dir: false,
          is_file: name.endsWith(".jsonl")
        }));
        return [...dirs, ...entries];
      }),
      readText: vi.fn(async (path: string) => {
        const content = files[path];
        if (content === undefined) throw new Error("no such file");
        return content;
      }),
      readHead: vi.fn(async (path: string) => files[path] ?? ""),
      writeText: vi.fn(async () => undefined),
      stat: vi.fn(async (path: string) => stat(path)),
      homeDir: vi.fn(async () => "/home/tester"),
      appDataDir: vi.fn(async () => "/home/tester/Library/Application Support/cc-analyzer")
    },
    proc: {} as Bridges["proc"],
    system: {} as Bridges["system"],
    clipboard: {} as Bridges["clipboard"],
    dialog: {} as Bridges["dialog"],
    events: { onSessionImport: vi.fn(async () => () => undefined) },
    monitor: {} as Bridges["monitor"],
    updater: {} as Bridges["updater"]
  };
}

const FILES = {
  [`${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`]: messageJsonl("u1", "修复 parser 里的空指针"),
  [`${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`]: messageJsonl("u2", "parser 的测试也要补"),
  // 带 SGR 序列的消息体：命中摘要必须把它剥成纯文本（`\u001b[33m` 是字节不是文字）。
  [`${PROJECTS_ROOT}/-repo-ansi/ccc.jsonl`]: messageJsonl(
    "u3",
    "\u001b[33m构建失败\u001b[0m：先修 src/app.ts:12。"
  )
};

/**
 * 一个会话里凑齐五类来源，且五条正文/路径都含同一个查询词——这样一次搜索就能
 * 同时验证「五种标签各渲染一次」与「按来源过滤只剩路径」。
 */
function sourceJsonl(): string {
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const lines = [
    {
      type: "user",
      uuid: "src-u1",
      timestamp: minutesAgo(8),
      message: { role: "user", content: "关键词 我提的问题" }
    },
    {
      type: "assistant",
      uuid: "src-a1",
      timestamp: minutesAgo(7),
      message: { role: "assistant", content: [{ type: "text", text: "关键词 助手的回答" }] }
    },
    // 一次成功的 Bash：没有路径、不是错误 → 工具输出。
    {
      type: "assistant",
      uuid: "src-a2",
      timestamp: minutesAgo(6),
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t-bash", name: "Bash", input: { command: "npm run build" } }
        ]
      }
    },
    {
      type: "user",
      uuid: "src-r2",
      timestamp: minutesAgo(5),
      toolUseResult: { type: "tool_use_result", stdout: "关键词 命令的标准输出", stderr: "" },
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t-bash", content: "关键词 命令的标准输出" }
        ]
      }
    },
    // 一次 Edit：结构化结果给了文件路径 → 文件路径（路径里带查询词）。
    {
      type: "assistant",
      uuid: "src-a3",
      timestamp: minutesAgo(4),
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t-edit",
            name: "Edit",
            input: { file_path: "/repo/关键词/entry.ts", old_string: "a", new_string: "b" }
          }
        ]
      }
    },
    {
      type: "user",
      uuid: "src-r3",
      timestamp: minutesAgo(3),
      toolUseResult: { type: "tool_use_result", filePath: "/repo/关键词/entry.ts" },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t-edit", content: "已更新" }]
      }
    },
    // 一次失败的 Bash：is_error → 错误（与工具输出互斥）。
    {
      type: "assistant",
      uuid: "src-a4",
      timestamp: minutesAgo(2),
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t-fail", name: "Bash", input: { command: "npm test" } }
        ]
      }
    },
    {
      type: "user",
      uuid: "src-r4",
      timestamp: minutesAgo(1),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t-fail",
            is_error: true,
            content: "关键词 构建失败"
          }
        ]
      }
    }
  ];
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

const SOURCE_FILES = {
  [`${PROJECTS_ROOT}/-repo-sources/sources.jsonl`]: sourceJsonl()
};

function renderPalette(
  files: Record<string, string> = FILES,
  overrides: {
    onReveal?: (path: string, recordId: string | null) => void;
    onRevealCodex?: (path: string) => void;
  } = {}
) {
  const onReveal = overrides.onReveal ?? vi.fn();
  const onRevealCodex = overrides.onRevealCodex ?? vi.fn();
  const onClose = vi.fn();
  const bridges = createBridges(files);
  const view = render(
    <BridgesProvider bridges={bridges}>
      <SearchPalette
        open
        onClose={onClose}
        onReveal={onReveal}
        onRevealCodex={onRevealCodex}
      />
    </BridgesProvider>
  );
  return { onReveal, onRevealCodex, onClose, bridges, ...view };
}

const inputOf = () => screen.getByLabelText("搜索会话记录");
const chipOf = (name: string) => screen.getByRole("button", { name });
/**
 * 结果行的可访问名以「来源文案：」开头，chip 只有来源文案本身——用冒号区分。
 * 用 queryAll 而不是 getAll：过滤到「一个来源都不选」时结果是空集，而这一档
 * 恰恰是要断言的合法状态，不该在断言前先抛错。
 */
const rows = () =>
  screen.queryAllByRole("button", {
    name: /^(我|助手|工具输出|文件路径|错误|备注与标签|Codex 会话)：/
  });

describe("SearchPalette", () => {
  beforeEach(() => {
    sharedSearchIndex.clear();
  });

  it("打开即有焦点与空态提示；索引完成后可搜出跨项目分组", async () => {
    renderPalette();
    const input = inputOf();
    expect(input).toHaveFocus();
    expect(screen.getByText("搜索会话消息、工具输出与文件路径（⌘K 关闭）")).toBeInTheDocument();

    await userEvent.type(input, "parser");
    await waitForGroups();
    expect(screen.getByTitle("-repo-alpha")).toBeInTheDocument();
    expect(screen.getByText(/条命中/)).toBeInTheDocument();
  });

  it("↑↓ 移动焦点行，Enter 触发 onReveal（path + recordId）并关闭", async () => {
    const onReveal = vi.fn();
    const { onClose } = renderPalette(FILES, { onReveal });
    const input = inputOf();
    await userEvent.type(input, "parser");
    const items = await screen.findAllByRole("button", { name: /修复|测试/ });
    expect(items.length).toBeGreaterThanOrEqual(2);

    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{Enter}");
    // 同时刻的两个会话组间次序由插入序决定，断言接受任一夹具路径。
    expect(onReveal).toHaveBeenCalledTimes(1);
    const [revealedPath] = onReveal.mock.calls[0];
    expect([
      `${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`,
      `${PROJECTS_ROOT}/-repo-beta/bbb.jsonl`
    ]).toContain(revealedPath);
    expect(onReveal.mock.calls[0][1]).toEqual(expect.any(String));
    expect(onClose).toHaveBeenCalled();
  });

  it("无命中且索引完成 → 明确说没有匹配，并给出已索引条目数", async () => {
    renderPalette();
    await userEvent.type(inputOf(), "不存在的词");
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toMatch(
        /^没有匹配的记录 · 已索引 [\d,]+ 条$/
      )
    );
    // 默认筛选下的零命中是 zero，不是「筛选后零命中」。
    expect(screen.getByRole("status")).toHaveAttribute("data-state", "zero");
  });

  it("命中摘要里没有转义字节，按屏幕上看到的字能读到正文", async () => {
    renderPalette();
    await userEvent.type(inputOf(), "构建失败");
    const item = await screen.findByRole("button", { name: /构建失败/ });
    const snippet = item.textContent ?? "";
    expect(snippet).toContain("构建失败");
    expect(snippet).toContain("先修 src/app.ts:12。");
    // 用户读到的是 `[33m` 还是红字，区别就在这两个断言上。
    expect(snippet).not.toContain("\u001b");
    expect(snippet).not.toContain("[33m");
  });
});

describe("来源标签", () => {
  beforeEach(() => {
    sharedSearchIndex.clear();
  });

  it("五类来源各一枚标签，文案与 data-source 一一对应", async () => {
    renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "关键词");
    const found = await waitForRows(5);

    const pairs = found.map((row) => {
      const label = row.querySelector("[data-probe='search-source']");
      expect(label, "结果行必须带来源标签锚点").not.toBeNull();
      return [label!.getAttribute("data-source"), label!.textContent];
    });
    expect(pairs).toEqual(
      expect.arrayContaining([
        ["user", "我"],
        ["assistant", "助手"],
        ["tool-output", "工具输出"],
        ["file-path", "文件路径"],
        ["error", "错误"]
      ])
    );

    // 只有文件路径着强调色：其余四类共用中性 chip 的类名。
    const labelClass = (source: string) =>
      found
        .find((row) => row.querySelector(`[data-probe='search-source'][data-source='${source}']`))!
        .querySelector("[data-probe='search-source']")!.className;
    expect(labelClass("file-path")).toContain("sourceFilePath");
    expect(labelClass("error")).not.toContain("sourceFilePath");
    expect(labelClass("user")).not.toContain("sourceFilePath");
  });

  it("结果行的可访问名是「来源文案：片段」", async () => {
    renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(5);

    const pathRow = screen.getByRole("button", { name: "文件路径：/repo/关键词/entry.ts" });
    expect(pathRow).toHaveAttribute("title", "/repo/关键词/entry.ts");
    expect(screen.getByRole("button", { name: /^错误：关键词 构建失败$/ })).toBeInTheDocument();
  });
});

describe("来源过滤器", () => {
  beforeEach(() => {
    sharedSearchIndex.clear();
  });

  it("默认七个来源全选，八枚 chip 的档位与锚点齐全", async () => {
    renderPalette(SOURCE_FILES);
    const group = screen.getByRole("group", { name: "按来源过滤搜索结果" });
    expect(group).toHaveAttribute("data-probe", "search-filters");
    const chips = group.querySelectorAll("[data-probe='search-filter-chip']");
    expect([...chips].map((chip) => chip.getAttribute("data-source"))).toEqual([
      "all",
      "user",
      "assistant",
      "tool-output",
      "file-path",
      "error",
      "note",
      "codex"
    ]);
    expect([...chips].map((chip) => chip.textContent)).toEqual([
      "全部",
      "我",
      "助手",
      "工具输出",
      "文件路径",
      "错误",
      "备注与标签",
      "Codex 会话"
    ]);
    for (const chip of chips) expect(chip).toHaveAttribute("aria-pressed", "true");
  });

  it("只看文件路径：消息类命中消失，只剩路径那一行", async () => {
    renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(5);

    // 全部 → 清空 → 只留文件路径（集合运算就是契约里的过滤语义）。
    await userEvent.click(chipOf("全部"));
    await waitFor(() => expect(rows()).toHaveLength(0));
    await userEvent.click(chipOf("文件路径"));

    const remaining = await waitForRows(1);
    expect(remaining[0].querySelector("[data-probe='search-source']")!.getAttribute("data-source")).toBe(
      "file-path"
    );
    expect(chipOf("文件路径")).toHaveAttribute("aria-pressed", "true");
    expect(chipOf("我")).toHaveAttribute("aria-pressed", "false");
    expect(chipOf("全部")).toHaveAttribute("aria-pressed", "false");
  });

  it("「全部」是快捷开关：点一次清空、再点恢复全选", async () => {
    renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(5);

    await userEvent.click(chipOf("全部"));
    expect(chipOf("全部")).toHaveAttribute("aria-pressed", "false");
    await waitFor(() => expect(rows()).toHaveLength(0));
    // 来源不是五档全选 = 筛选非默认：这是「筛选后零命中」，不是「没有匹配的记录」。
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveAttribute("data-state", "filtered-zero")
    );
    expect(screen.getByRole("status").textContent).toBe("当前筛选下没有命中");
    expect(screen.getByRole("button", { name: "清除筛选" })).toBeInTheDocument();

    await userEvent.click(chipOf("全部"));
    expect(chipOf("全部")).toHaveAttribute("aria-pressed", "true");
    await waitForRows(5);
  });

  it("输入糖：`路径:` 前缀只清到文件路径这一类，且不参与子串匹配", async () => {
    renderPalette(SOURCE_FILES);
    const input = inputOf();
    await userEvent.type(input, "路径:关键词");

    // 前缀被剥掉，留在输入框里的是真正的查询串。
    expect(input).toHaveValue("关键词");
    const remaining = await waitForRows(1);
    expect(remaining[0].querySelector("[data-probe='search-source']")!.getAttribute("data-source")).toBe(
      "file-path"
    );
    expect(chipOf("文件路径")).toHaveAttribute("aria-pressed", "true");
    expect(chipOf("助手")).toHaveAttribute("aria-pressed", "false");
  });

  it("焦点在 chip 上时 Enter 只切档，不跳到会话", async () => {
    const onReveal = vi.fn();
    renderPalette(SOURCE_FILES, { onReveal });
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(5);

    const assistantChip = chipOf("助手");
    assistantChip.focus();
    await userEvent.keyboard("{Enter}");

    expect(onReveal).not.toHaveBeenCalled();
    expect(assistantChip).toHaveAttribute("aria-pressed", "false");
    // 助手那一档关掉后：我 / 工具输出 / 文件路径 / 错误 四条仍在。
    await waitForRows(4);
  });
});

describe("进度读数", () => {
  beforeEach(() => {
    sharedSearchIndex.clear();
  });

  it("命中数后面跟着条目数（会话口径的进度分数不改成条目数）", async () => {
    renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(5);

    const status = screen.getByRole("status");
    // 五条记录各出一个条目：会话口径说 1/1，条目口径说 5 条。
    expect(status.textContent).toBe("5 条命中 · 已索引 5 条");
  });
});

/**
 * 样式判据：路径片段必须等宽 + 单行省略，且**不许**出现 `direction: rtl`
 * ——左对齐省略是刻意的取舍（RTL 会把开头的 `/` 重排到尾部，产出语义错误的路径）。
 */
describe("样式（CSS 不变量）", () => {
  const css = readFileSync(
    resolve(process.cwd(), "src/features/search/SearchPalette.module.css"),
    "utf8"
  ).replace(/\/\*[\s\S]*?\*\//g, "");

  it("路径片段：等宽字体、单行省略，且没有 direction: rtl", () => {
    expect(css).toMatch(/\.snippetPath\s*\{[^}]*font-family:\s*var\(--font-mono\)/s);
    expect(css).toMatch(/\.snippetPath\s*\{[^}]*white-space:\s*nowrap/s);
    expect(css).toMatch(/\.snippetPath\s*\{[^}]*text-overflow:\s*ellipsis/s);
    expect(css).toMatch(/\.snippetPath\s*\{[^}]*min-width:\s*0/s);
    expect(css).not.toMatch(/direction:\s*rtl/);
  });

  it("标签与过滤条只用令牌，来源标签不带危险色", () => {
    expect(css).toMatch(/\.source\s*\{[^}]*background:\s*var\(--bg-inset\)/s);
    expect(css).toMatch(/\.source\s*\{[^}]*color:\s*var\(--text-secondary\)/s);
    expect(css).toMatch(/\.sourceFilePath\s*\{[^}]*background:\s*var\(--accent-soft\)/s);
    expect(css).toMatch(/\.sourceFilePath\s*\{[^}]*color:\s*var\(--accent\)/s);
    expect(css).toMatch(/\.chip\s*\{[^}]*height:\s*var\(--control-h-sm\)/s);
    expect(css).toMatch(/\.chipActive\s*\{[^}]*border-color:\s*var\(--accent\)/s);
    expect(css).not.toMatch(/--danger/);
  });

  it("结果行的三件（标签 / 片段 / 时间）同高对齐，片段可伸缩", () => {
    expect(css).toMatch(/\.item\s*\{[^}]*align-items:\s*center/s);
    expect(css).toMatch(/\.snippet\s*\{[^}]*flex:\s*1 1 auto/s);
    expect(css).toMatch(/\.source\s*\{[^}]*flex:\s*none/s);
    expect(css).toMatch(/\.time\s*\{[^}]*flex:\s*none/s);
  });

  it("长片段不把结果行撑出面板：会话网格列可收缩，行自身 min-width 为 0", () => {
    expect(css).toMatch(/\.session\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    expect(css).toMatch(/\.item\s*\{[^}]*min-width:\s*0/s);
  });
});

/** 索引是渐进构建的：等分组标题出现即代表两条夹具都已进索引。 */
async function waitForGroups() {
  await waitFor(() => {
    const groups = screen.getAllByRole("heading").map((node) => node.textContent);
    // 分组标题与侧栏、用量页共用 formatProjectPath：不把编码目录名
    // （前导 `-`）直接铺给用户；编码名完整留在 title 上。
    expect(groups).toContain("repo-alpha");
    expect(groups).toContain("repo-beta");
  });
}

async function waitForRows(count: number): Promise<HTMLElement[]> {
  await waitFor(() => expect(rows()).toHaveLength(count));
  return rows();
}

describe("I7 保存的搜索", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  const saveButton = () => screen.getByRole("button", { name: "保存" });
  const savedCards = () => document.querySelectorAll('[data-probe="saved-search"]');

  it("没有保存也不在空态时显示保存区块", () => {
    renderPalette();
    expect(document.querySelector('[data-probe="saved-searches"]')).toBeNull();
    expect(window.localStorage.getItem("cca-saved-searches")).toBeNull();
  });

  it("保存当前查询后，空态出现卡片，点卡片把查询填回输入框", async () => {
    const user = userEvent.setup();
    renderPalette(SOURCE_FILES);

    await user.type(inputOf(), "关键词");
    await user.click(saveButton());
    await user.clear(screen.getByLabelText("保存的搜索名称"));
    await user.type(screen.getByLabelText("保存的搜索名称"), "构建排查");
    await user.click(screen.getByRole("button", { name: "存" }));

    const stored = JSON.parse(window.localStorage.getItem("cca-saved-searches") ?? "[]");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ name: "构建排查", query: "关键词" });

    await user.clear(inputOf());
    expect(savedCards()).toHaveLength(1);

    await user.click(savedCards()[0] as HTMLElement);
    expect(inputOf()).toHaveValue("关键词");
  });

  it("重名不覆盖，只提示换名并保留原有一条", async () => {
    const user = userEvent.setup();
    renderPalette(SOURCE_FILES);

    await user.type(inputOf(), "关键词");
    await user.click(saveButton());
    await user.clear(screen.getByLabelText("保存的搜索名称"));
    await user.type(screen.getByLabelText("保存的搜索名称"), "构建排查");
    await user.click(screen.getByRole("button", { name: "存" }));

    await user.clear(inputOf());
    await user.type(inputOf(), "构建");
    await user.click(saveButton());
    await user.clear(screen.getByLabelText("保存的搜索名称"));
    await user.type(screen.getByLabelText("保存的搜索名称"), " 构建排查 ");
    await user.click(screen.getByRole("button", { name: "存" }));

    expect(screen.getByRole("alert")).toHaveTextContent("已有同名搜索，换个名字保存");
    const stored = JSON.parse(window.localStorage.getItem("cca-saved-searches") ?? "[]");
    expect(stored).toHaveLength(1);
    expect(stored[0].query).toBe("关键词");
  });

  it("删除一条后卡片与存储同时消失", async () => {
    const user = userEvent.setup();
    renderPalette(SOURCE_FILES);

    await user.type(inputOf(), "关键词");
    await user.click(saveButton());
    await user.clear(screen.getByLabelText("保存的搜索名称"));
    await user.type(screen.getByLabelText("保存的搜索名称"), "构建排查");
    await user.click(screen.getByRole("button", { name: "存" }));
    await user.clear(inputOf());

    await user.click(screen.getByRole("button", { name: "删除保存的搜索 构建排查" }));
    expect(savedCards()).toHaveLength(0);
    expect(JSON.parse(window.localStorage.getItem("cca-saved-searches") ?? "[]")).toEqual([]);
  });
});

/**
 * 搜索历史（Issue #571）：最近 10 条搜索词，只存本机 `cca-search-history-v1`。
 * 记录时机：选择结果 / 关闭面板时记录非空查询；不逐键记录。
 */
describe("搜索历史（Issue #571）", () => {
  const HISTORY_KEY = "cca-search-history-v1";

  beforeEach(() => {
    sharedSearchIndex.clear();
    window.localStorage.clear();
  });

  const historyBlock = () => document.querySelector('[data-probe="search-history"]');
  const historyItems = () =>
    [...document.querySelectorAll<HTMLElement>('[data-probe="search-history-item"]')];
  const historyQueries = () =>
    historyItems().map((node) => node.getAttribute("data-query"));
  const storedHistory = () => JSON.parse(window.localStorage.getItem(HISTORY_KEY) ?? "[]");

  function seedHistory(list: Array<{ query: string; at: number }>) {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  }

  it("空历史不渲染区块；空查询关闭不记录", async () => {
    const { onClose } = renderPalette(SOURCE_FILES);
    expect(historyBlock()).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
    expect(window.localStorage.getItem(HISTORY_KEY)).toBeNull();
  });

  it("Esc 关闭：输入过程中不记录，关闭时记录 trim 后的非空查询与时间戳", async () => {
    const { onClose } = renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), " 关键词 ");
    // 逐键输入不是记录时机。
    expect(window.localStorage.getItem(HISTORY_KEY)).toBeNull();

    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();
    const stored = storedHistory();
    expect(stored).toEqual([{ query: "关键词", at: expect.any(Number) }]);
    expect(stored[0].at).toBeGreaterThan(0);
  });

  it("点击遮罩关闭也记录非空查询", async () => {
    const { onClose } = renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "parser");
    const dialog = screen.getByRole("dialog", { name: "全局搜索" });
    await userEvent.click(dialog.parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalled();
    expect(storedHistory().map((item: { query: string }) => item.query)).toEqual(["parser"]);
  });

  it("选择结果关闭面板时记录查询（含 Enter 选择）", async () => {
    const onReveal = vi.fn();
    const { onClose } = renderPalette(SOURCE_FILES, { onReveal });
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(5);

    await userEvent.keyboard("{Enter}");
    expect(onReveal).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(storedHistory()).toEqual([{ query: "关键词", at: expect.any(Number) }]);
  });

  it("重新打开搜索面板时显示最近搜索；点击条目回填查询并出结果", async () => {
    const bridges = createBridges(SOURCE_FILES);
    const onClose = vi.fn();
    const onReveal = vi.fn();
    const renderWithOpen = (open: boolean) => (
      <BridgesProvider bridges={bridges}>
        <SearchPalette open={open} onClose={onClose} onReveal={onReveal} />
      </BridgesProvider>
    );
    const { rerender } = render(renderWithOpen(true));
    await userEvent.type(inputOf(), "关键词");
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();

    rerender(renderWithOpen(false));
    rerender(renderWithOpen(true));
    expect(historyBlock()).not.toBeNull();
    expect(historyQueries()).toEqual(["关键词"]);
    expect(historyItems()[0] as HTMLElement).toHaveAttribute("title", "关键词");

    await userEvent.click(historyItems()[0] as HTMLElement);
    expect(inputOf()).toHaveValue("关键词");
    expect(inputOf()).toHaveFocus();
    await waitForRows(5);
  });

  it("外部关闭（open 直接变 false，不经过 onClose）也补记非空查询", async () => {
    const bridges = createBridges(SOURCE_FILES);
    const renderWithOpen = (open: boolean) => (
      <BridgesProvider bridges={bridges}>
        <SearchPalette open={open} onClose={vi.fn()} onReveal={vi.fn()} />
      </BridgesProvider>
    );
    const { rerender } = render(renderWithOpen(true));
    await userEvent.type(inputOf(), "关键词");
    rerender(renderWithOpen(false));
    expect(storedHistory().map((item: { query: string }) => item.query)).toEqual(["关键词"]);
  });

  it("删除单条：只删该条并更新存储；删掉最后一条后整块消失", async () => {
    seedHistory([
      { query: "关键词", at: 2 },
      { query: "parser", at: 1 }
    ]);
    renderPalette(SOURCE_FILES);
    expect(historyQueries()).toEqual(["关键词", "parser"]);

    await userEvent.click(screen.getByRole("button", { name: "删除搜索历史 关键词" }));
    expect(historyQueries()).toEqual(["parser"]);
    expect(storedHistory()).toEqual([{ query: "parser", at: 1 }]);
    // 删除不触发回填。
    expect(inputOf()).toHaveValue("");

    await userEvent.click(screen.getByRole("button", { name: "删除搜索历史 parser" }));
    expect(historyBlock()).toBeNull();
    expect(storedHistory()).toEqual([]);
    expect(inputOf()).toHaveFocus();
  });

  it("清空需要二次确认：取消不删，确认后清空存储并收起区块", async () => {
    seedHistory([
      { query: "关键词", at: 2 },
      { query: "parser", at: 1 }
    ]);
    renderPalette(SOURCE_FILES);

    const clearButton = () =>
      document.querySelector<HTMLButtonElement>('[data-probe="search-history-clear"]')!;
    expect(clearButton()).toHaveTextContent("清空");
    await userEvent.click(clearButton());
    expect(clearButton()).toHaveTextContent("确认清空");
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();
    // 确认前不删。
    expect(historyQueries()).toEqual(["关键词", "parser"]);
    expect(storedHistory()).toHaveLength(2);

    await userEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(clearButton()).toHaveTextContent("清空");
    expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
    expect(historyQueries()).toEqual(["关键词", "parser"]);

    await userEvent.click(clearButton());
    await userEvent.click(screen.getByRole("button", { name: "确认清空" }));
    expect(historyBlock()).toBeNull();
    expect(storedHistory()).toEqual([]);
    expect(window.localStorage.getItem(HISTORY_KEY)).toBe("[]");
    expect(inputOf()).toHaveFocus();
  });

  it("查询非空时隐藏最近搜索区块；清空输入后重新显示", async () => {
    seedHistory([{ query: "关键词", at: 1 }]);
    renderPalette(SOURCE_FILES);
    expect(historyBlock()).not.toBeNull();

    await userEvent.type(inputOf(), "parser");
    expect(historyBlock()).toBeNull();

    await userEvent.clear(inputOf());
    expect(historyBlock()).not.toBeNull();
  });
});

/**
 * 搜索 2.0（#408）的分布带与筛选。
 *
 * 夹具跨六个本地自然日、三个项目：alpha 今天 2 条、-1 一条、-3 一条、-2 一条
 * 报错、-40 一条；beta -10 两条、-200 一条；gamma -200 一条。时间戳放在本地
 * 正午，避免日界抖动。所有断言走 data-probe / role / 可访问名，CSS 类名不进断言。
 */
const DIST_QUERY = "distneedle";
const DIST_ALPHA = `${PROJECTS_ROOT}/-repo-d-alpha/alpha.jsonl`;
const DIST_BETA = `${PROJECTS_ROOT}/-repo-d-beta/beta.jsonl`;
const DIST_GAMMA = `${PROJECTS_ROOT}/-repo-d-gamma/gamma.jsonl`;

function atLocalDay(offset: number, second = 0): Date {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  date.setHours(12, 0, second, 0);
  return date;
}

function isoLocalDay(offset: number): string {
  const date = atLocalDay(offset);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function distMessage(id: string, text: string, at: Date): string {
  return JSON.stringify({
    type: "user",
    timestamp: at.toISOString(),
    uuid: id,
    message: { role: "user", content: text }
  });
}

/** 一次失败的工具调用：错误正文只在 error 档出现，供三者交集断言。 */
function distError(id: string, text: string, at: Date): string[] {
  return [
    JSON.stringify({
      type: "assistant",
      timestamp: at.toISOString(),
      uuid: `${id}-use`,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: `tool-${id}`, name: "Bash", input: { command: "false" } }]
      }
    }),
    JSON.stringify({
      type: "user",
      timestamp: at.toISOString(),
      uuid: `${id}-res`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `tool-${id}`, is_error: true, content: text }]
      }
    })
  ];
}

function jsonl(lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

const DIST_FILES: Record<string, string> = {
  [DIST_ALPHA]: jsonl([
    distMessage("da-0", `${DIST_QUERY} alpha today a`, atLocalDay(0, 0)),
    distMessage("da-1", `${DIST_QUERY} alpha today b`, atLocalDay(0, 1)),
    distMessage("da-2", `${DIST_QUERY} alpha yesterday`, atLocalDay(-1)),
    distMessage("da-3", `${DIST_QUERY} alpha three days ago`, atLocalDay(-3)),
    distMessage("da-4", `${DIST_QUERY} alpha forty days ago`, atLocalDay(-40)),
    ...distError("da-err", `${DIST_QUERY} alpha failed command`, atLocalDay(-2))
  ]),
  [DIST_BETA]: jsonl([
    distMessage("db-0", `${DIST_QUERY} beta ten a`, atLocalDay(-10)),
    distMessage("db-1", `${DIST_QUERY} beta ten b`, atLocalDay(-10, 1)),
    distMessage("db-2", `${DIST_QUERY} beta old`, atLocalDay(-200))
  ]),
  [DIST_GAMMA]: jsonl([distMessage("dg-0", `${DIST_QUERY} gamma old`, atLocalDay(-200))])
};

const statusOf = () => screen.getByRole("status");
const bandOf = () => document.querySelector<HTMLElement>('[data-probe="search-distribution"]');
const barsOf = () => [
  ...document.querySelectorAll<HTMLElement>('[data-probe="search-dist-bar"]')
];
const slotsOf = () => [
  ...document.querySelectorAll<HTMLElement>('[data-probe="search-dist-slot"]')
];
const timeRadioOf = (value: string) =>
  document.querySelector<HTMLElement>(`[data-probe="search-time"] [data-value="${value}"]`);
const modeRadioOf = (value: string) =>
  document.querySelector<HTMLElement>(`[data-probe="search-dist-mode"] [data-value="${value}"]`);
const dayBarOf = (offset: number) =>
  document.querySelector<HTMLElement>(
    `[data-probe="search-dist-bar"][data-day="${isoLocalDay(offset)}"]`
  );
const captionOf = () =>
  document.querySelector<HTMLElement>('[data-probe="search-dist-caption"]');

async function searchDistribution() {
  await userEvent.type(inputOf(), DIST_QUERY);
  await waitFor(() => expect(bandOf()).not.toBeNull());
}

describe("搜索 2.0 · 筛选与分布带", () => {
  beforeEach(() => {
    sharedSearchIndex.clear();
    window.localStorage.clear();
  });

  it("默认：全部时间 / 全部项目 / 按天，无查询时没有分布带", () => {
    renderPalette(DIST_FILES);
    expect(screen.getByRole("radio", { name: "全部时间" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.getByLabelText("按项目过滤搜索结果")).toHaveValue("");
    expect(bandOf()).toBeNull();
  });

  it("有查询且有命中 → 分布带出现；7 / 30 / 90 天的槽位数为 7 / 30 / 45", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();

    expect(bandOf()).toHaveAttribute("data-mode", "day");
    expect(bandOf()).toHaveAttribute("data-total", "10");
    // 全部时间：命中跨度 -200…今天 = 201 天 → 每柱 4 天、51 个槽位。
    expect(bandOf()).toHaveAttribute("data-buckets", "51");
    expect(captionOf()!.textContent).toContain("每柱 4 天");

    await userEvent.click(timeRadioOf("7")!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "7"));
    expect(barsOf().length + slotsOf().length).toBe(7);
    expect(statusOf().textContent).toBe("5 条命中 · 已索引 10 条");

    await userEvent.click(timeRadioOf("30")!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "30"));
    expect(statusOf().textContent).toBe("7 条命中 · 已索引 10 条");

    await userEvent.click(timeRadioOf("90")!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "45"));
    expect(statusOf().textContent).toBe("8 条命中 · 已索引 10 条");
    expect(captionOf()!.textContent).toContain("每柱 2 天");
  });

  it("近 30 天点今天那根柱 → span 时间档、该柱选中；再点恢复", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();
    await userEvent.click(timeRadioOf("30")!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "30"));

    await userEvent.click(dayBarOf(0)!);
    await waitFor(() => expect(timeRadioOf("span")).not.toBeNull());
    expect(timeRadioOf("span")).toHaveAttribute("aria-checked", "true");
    // 可访问名带「当前自定义区间：」前缀，可见文案是 M/D。
    expect(timeRadioOf("span")!.textContent).toContain("当前自定义区间：");
    expect(dayBarOf(0)).toHaveAttribute("data-selected", "true");
    expect(bandOf()).toHaveAttribute("data-total", "2");
    expect(statusOf().textContent).toBe("2 条命中 · 已索引 10 条");
    expect(rows()).toHaveLength(2);

    await userEvent.click(dayBarOf(0)!);
    await waitFor(() => expect(timeRadioOf("span")).toBeNull());
    expect(timeRadioOf("30")).toHaveAttribute("aria-checked", "true");
    expect(bandOf()).toHaveAttribute("data-buckets", "30");
    expect(statusOf().textContent).toBe("7 条命中 · 已索引 10 条");
  });

  it("多日桶收窄后展开成逐日柱、没有任何柱选中；再点一天才选中", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();
    await userEvent.click(timeRadioOf("90")!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "45"));

    // -40 那天的桶从 -41 起，覆盖 -41 与 -40 两天。
    await userEvent.click(dayBarOf(-41)!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "2"));
    expect(timeRadioOf("span")!.textContent).toContain("–");
    expect(barsOf().some((bar) => bar.getAttribute("data-selected") === "true")).toBe(false);
    // 桶内逐日展开：-41 零命中是槽位，-40 是柱。
    expect(dayBarOf(-40)).not.toBeNull();
    expect(
      document.querySelector(`[data-probe="search-dist-slot"][data-day="${isoLocalDay(-41)}"]`)
    ).not.toBeNull();

    await userEvent.click(dayBarOf(-40)!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "1"));
    expect(dayBarOf(-40)).toHaveAttribute("data-selected", "true");

    await userEvent.click(dayBarOf(-40)!);
    await waitFor(() => expect(timeRadioOf("span")).toBeNull());
    expect(timeRadioOf("90")).toHaveAttribute("aria-checked", "true");
    expect(bandOf()).toHaveAttribute("data-buckets", "45");
  });

  it("零命中的日槽位不是按钮，点了不会把分布带弄消失", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();
    await userEvent.click(timeRadioOf("30")!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "30"));

    const empty = document.querySelector<HTMLElement>(
      `[data-probe="search-dist-slot"][data-day="${isoLocalDay(-5)}"]`
    );
    expect(empty).not.toBeNull();
    expect(empty!.tagName).toBe("DIV");
    fireEvent.click(empty!);

    expect(timeRadioOf("span")).toBeNull();
    expect(bandOf()).toHaveAttribute("data-buckets", "30");
  });

  it("按项目：3 段；点 alpha 段收窄到该项目，再点取消", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();
    await userEvent.click(modeRadioOf("project")!);
    await waitFor(() =>
      expect(document.querySelectorAll('[data-probe="search-dist-segment"]')).toHaveLength(3)
    );

    const segments = () => [
      ...document.querySelectorAll<HTMLElement>('[data-probe="search-dist-segment"]')
    ];
    // 计数降序：alpha 6、beta 3、gamma 1。
    expect(segments().map((node) => node.getAttribute("data-project"))).toEqual([
      "-repo-d-alpha",
      "-repo-d-beta",
      "-repo-d-gamma"
    ]);
    expect(segments()[0].getAttribute("aria-label")).toContain(
      "repo-d-alpha，6 条命中，占 60%"
    );

    await userEvent.click(segments()[0]);
    await waitFor(() => expect(screen.getByLabelText("按项目过滤搜索结果")).toHaveValue("-repo-d-alpha"));
    expect(screen.getAllByRole("heading").map((node) => node.textContent)).toEqual([
      "repo-d-alpha"
    ]);
    expect(segments()).toHaveLength(1);
    expect(segments()[0]).toHaveAttribute("data-selected", "true");
    expect(bandOf()).toHaveAttribute("data-total", "6");

    await userEvent.click(segments()[0]);
    await waitFor(() => expect(segments()).toHaveLength(3));
    expect(screen.getByLabelText("按项目过滤搜索结果")).toHaveValue("");
  });

  it("项目筛选 + 按天：天柱计数之和等于状态 total", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();
    await userEvent.selectOptions(
      screen.getByLabelText("按项目过滤搜索结果"),
      "-repo-d-alpha"
    );
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-total", "6"));

    const sum = barsOf().reduce(
      (total, bar) => total + Number(bar.getAttribute("data-count")),
      0
    );
    expect(sum).toBe(6);
    expect(statusOf().textContent).toBe("6 条命中 · 已索引 10 条");
  });

  it("来源 + 时间 + 项目是交集：错误档 + 近 7 天 + alpha 只剩那一条报错", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();

    await userEvent.click(chipOf("全部"));
    await userEvent.click(chipOf("错误"));
    await userEvent.click(timeRadioOf("7")!);
    await userEvent.selectOptions(
      screen.getByLabelText("按项目过滤搜索结果"),
      "-repo-d-alpha"
    );

    await waitFor(() => expect(bandOf()).toHaveAttribute("data-total", "1"));
    expect(statusOf().textContent).toBe("1 条命中 · 已索引 10 条");
    const remaining = rows();
    expect(remaining).toHaveLength(1);
    expect(
      remaining[0].querySelector("[data-probe='search-source']")!.getAttribute("data-source")
    ).toBe("error");
    expect(screen.getAllByRole("heading").map((node) => node.textContent)).toEqual([
      "repo-d-alpha"
    ]);
  });

  it("键盘：带内一个 Tab 止点，←/→ 只移动焦点，Enter 才应用；Home/End 到首末非空柱", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();
    await userEvent.click(timeRadioOf("90")!);
    await waitFor(() => expect(bandOf()).toHaveAttribute("data-buckets", "45"));

    const roving = barsOf().filter((bar) => bar.tabIndex === 0);
    expect(roving).toHaveLength(1);
    // 默认落点是最后一根有命中的柱（最近）。
    expect(roving[0]).toBe(barsOf()[barsOf().length - 1]);

    const bars = barsOf();
    const before = statusOf().textContent;
    // Tab 进入时焦点落在 roving 柱（最后一根非空柱）；方向键环绕移动。
    roving[0].focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(bars[0]);
    expect(statusOf().textContent).toBe(before);

    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(bars[bars.length - 1]);
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(bars[0]);
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(bars[bars.length - 1]);

    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(statusOf().textContent).not.toBe(before));
    // 桶内第一天可能零命中：焦点落在收窄后第一根非空柱，而不是 body。
    expect(document.activeElement).toBeInstanceOf(HTMLButtonElement);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("三种空态分开：无查询 idle / 默认筛选 zero / 筛选后 filtered-zero 并能清除", async () => {
    renderPalette(DIST_FILES);
    expect(statusOf()).toHaveAttribute("data-state", "idle");
    expect(bandOf()).toBeNull();

    await userEvent.type(inputOf(), "zzz-绝不存在");
    await waitFor(() => expect(statusOf()).toHaveAttribute("data-state", "zero"));
    expect(bandOf()).toBeNull();
    expect(screen.queryByRole("button", { name: "清除筛选" })).toBeNull();

    await userEvent.clear(inputOf());
    await userEvent.type(inputOf(), DIST_QUERY);
    await waitFor(() => expect(bandOf()).not.toBeNull());
    await userEvent.click(timeRadioOf("7")!);
    await userEvent.selectOptions(
      screen.getByLabelText("按项目过滤搜索结果"),
      "-repo-d-gamma"
    );
    await waitFor(() => expect(statusOf()).toHaveAttribute("data-state", "filtered-zero"));
    expect(statusOf().textContent).toBe("当前筛选下没有命中");
    expect(bandOf()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(inputOf()).toHaveFocus();
    expect(screen.getByLabelText("按项目过滤搜索结果")).toHaveValue("");
    expect(screen.getByRole("radio", { name: "全部时间" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "全部时间" })).toHaveAttribute(
        "aria-checked",
        "true"
      )
    );
    await waitFor(() => expect(statusOf()).toHaveAttribute("data-state", "hits"));
    expect(bandOf()).not.toBeNull();
  });

  it("分布口径不改变结果：按天 / 按项目切换，结果行数不变", async () => {
    renderPalette(DIST_FILES);
    await searchDistribution();
    const afterDay = rows().length;
    await userEvent.click(modeRadioOf("project")!);
    await waitFor(() =>
      expect(document.querySelectorAll('[data-probe="search-dist-segment"]')).toHaveLength(3)
    );
    expect(rows()).toHaveLength(afterDay);
  });

  it("浮层 keydown 不吞原生 select 的 ↑/↓", async () => {
    renderPalette(DIST_FILES);
    const select = screen.getByLabelText("按项目过滤搜索结果");
    select.focus();
    const event = createEvent.keyDown(select, { key: "ArrowDown" });
    fireEvent(select, event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("50 条上限：状态用分布 total 而不是被截断的结果数", async () => {
    const lines = Array.from({ length: 60 }, (_, index) =>
      distMessage(`many-${index}`, `${DIST_QUERY} 批量 ${index}`, atLocalDay(0, index))
    );
    renderPalette({
      [`${PROJECTS_ROOT}/-repo-d-many/many.jsonl`]: jsonl(lines)
    });
    await searchDistribution();

    expect(statusOf().textContent).toBe("60 条命中（显示前 50 条） · 已索引 60 条");
    expect(rows()).toHaveLength(50);
    expect(bandOf()).toHaveAttribute("data-total", "60");
    expect(bandOf()).toHaveAttribute("data-buckets", "1");
    expect(barsOf()[0]).toHaveAttribute("data-count", "60");
  });
});

/**
 * 分布带的颜色纪律：整块只允许一个图表色相，选中才引入强调色。
 * 这些断言剥掉注释再查，注释里写「不许 --danger」不能把断言喂绿。
 */
describe("搜索 2.0 · 分布带 CSS 不变量", () => {
  const read = (name: string) =>
    readFileSync(resolve(process.cwd(), "src/features/search", name), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
  const distCss = read("SearchDistribution.module.css");
  const paletteCss = read("SearchPalette.module.css");

  it("只有一个图表色相：--chart-1 / --chart-1-soft，不借分类色与语义色", () => {
    expect(distCss).toContain("var(--chart-1)");
    expect(distCss).toContain("var(--chart-1-soft)");
    for (const forbidden of [
      "--chart-2",
      "--chart-3",
      "--chart-4",
      "--chart-5",
      "--chart-6",
      "--cat-",
      "--danger",
      "--success",
      "--warning",
      "color-mix",
      "opacity"
    ]) {
      expect(distCss).not.toContain(forbidden);
    }
    expect(distCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("几何写死：柱区 30、带高不超过 56、基线用 border-strong、柱高走内联", () => {
    expect(distCss).toMatch(/\.plot\s*\{[^}]*height:\s*30px/s);
    expect(distCss).toMatch(/\.plotDay::after\s*\{[^}]*background:\s*var\(--border-strong\)/s);
    expect(distCss).not.toMatch(/\.bar\s*\{[^}]*height\s*:/s);
    expect(distCss).not.toMatch(/height:\s*(5[7-9]|[6-9]\d)px/);
  });

  it("焦点环画在控件内部，不会被带的内距裁掉", () => {
    expect(distCss).toMatch(
      /\.barSlot:focus-visible\s*\{[^}]*outline-offset:\s*var\(--focus-ring-inset\)/s
    );
    expect(distCss).toMatch(
      /\.segment:focus-visible\s*\{[^}]*outline-offset:\s*var\(--focus-ring-inset\)/s
    );
  });

  it("面板上限、范围行与状态行按规格收口", () => {
    expect(paletteCss).toMatch(/\.palette\s*\{[^}]*max-height:\s*min\(78vh,\s*720px\)/s);
    expect(paletteCss).toMatch(/\.rangeRow\s*\{[^}]*overflow-x:\s*auto/s);
    expect(paletteCss).toMatch(/\.statusRow\s*\{[^}]*min-height:\s*33px/s);
    expect(paletteCss).toMatch(/\.projectSelect\s*\{[^}]*appearance:\s*none/s);
    // 分布带以外也不新增语义色：清除筛选是动作，不是警告。
    expect(paletteCss).not.toMatch(/\.clearFilters[^}]*--warning/s);
  });
});

/**
 * 备注与标签来源（Issue #523）：索引订阅 `useSessionNotes()`，备注 / 标签
 * 修改与清除后结果随之更新；点击只落到会话（`recordId` 为 null）。
 */
describe("备注与标签来源（Issue #523）", () => {
  const SOURCE_NOTE_PATH = `${PROJECTS_ROOT}/-repo-sources/sources.jsonl`;
  const ALPHA_PATH = `${PROJECTS_ROOT}/-repo-alpha/aaa.jsonl`;

  beforeEach(() => {
    sharedSearchIndex.clear();
    resetSessionNotesForTest();
  });

  afterEach(() => {
    resetSessionNotesForTest();
  });

  const sourceOfRow = (row: HTMLElement) =>
    row.querySelector("[data-probe='search-source']")!.getAttribute("data-source");

  it("备注与标签进结果：来源标签与片段正确，点击只落到会话（recordId=null）", async () => {
    setSessionNote(ALPHA_PATH, {
      note: "排查回归验收",
      tags: ["回归", "导出验收"]
    });
    const onReveal = vi.fn();
    const { onClose } = renderPalette(FILES, { onReveal });

    await userEvent.type(inputOf(), "导出验收");
    const row = await screen.findByRole("button", { name: /^备注与标签：/ });
    expect(sourceOfRow(row)).toBe("note");
    expect(row.querySelector("[data-probe='search-source']")!.textContent).toBe("备注与标签");
    expect(row.querySelector("[data-probe='search-snippet']")!.textContent).toContain(
      "标签：回归、导出验收"
    );

    await userEvent.click(row);
    expect(onReveal).toHaveBeenCalledWith(ALPHA_PATH, null);
    expect(onClose).toHaveBeenCalled();
  });

  it("来源过滤多一档「备注与标签」：只选它时只剩备注命中", async () => {
    setSessionNote(SOURCE_NOTE_PATH, { note: "关键词 备注专属", tags: [] });
    renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(6);

    await userEvent.click(chipOf("全部"));
    await waitFor(() => expect(rows()).toHaveLength(0));
    await userEvent.click(chipOf("备注与标签"));

    const remaining = await waitForRows(1);
    expect(sourceOfRow(remaining[0])).toBe("note");
    expect(chipOf("备注与标签")).toHaveAttribute("aria-pressed", "true");
    expect(chipOf("我")).toHaveAttribute("aria-pressed", "false");
  });

  it("`备注:` 前缀只清到备注与标签这一类，并同时匹配标签名", async () => {
    setSessionNote(SOURCE_NOTE_PATH, { note: "备注正文", tags: ["回归标签"] });
    renderPalette(SOURCE_FILES);
    const input = inputOf();
    await userEvent.type(input, "备注:回归标签");

    expect(input).toHaveValue("回归标签");
    const remaining = await waitForRows(1);
    expect(sourceOfRow(remaining[0])).toBe("note");
    expect(chipOf("备注与标签")).toHaveAttribute("aria-pressed", "true");
    expect(chipOf("助手")).toHaveAttribute("aria-pressed", "false");
  });

  it("修改备注文本后旧词不再命中、新词命中（条目数不变也重算）", async () => {
    setSessionNote(SOURCE_NOTE_PATH, { note: "旧词专属", tags: [] });
    renderPalette(SOURCE_FILES);
    const input = inputOf();
    await userEvent.type(input, "旧词专属");
    await waitForRows(1);

    act(() => {
      setSessionNote(SOURCE_NOTE_PATH, { note: "新词专属", tags: [] });
    });
    await waitFor(() => expect(rows()).toHaveLength(0));

    await userEvent.clear(input);
    await userEvent.type(input, "新词专属");
    const remaining = await waitForRows(1);
    expect(sourceOfRow(remaining[0])).toBe("note");
  });

  it("清除备注与标签后旧文本不再命中（备注与标签都消失）", async () => {
    setSessionNote(SOURCE_NOTE_PATH, {
      note: "清除前的专属词",
      tags: ["临时标签"]
    });
    renderPalette(SOURCE_FILES);
    const input = inputOf();
    await userEvent.type(input, "清除前的专属词");
    await waitForRows(1);

    act(() => {
      clearSessionNote(SOURCE_NOTE_PATH);
    });
    await waitFor(() => expect(rows()).toHaveLength(0));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveAttribute("data-state", "zero")
    );

    await userEvent.clear(input);
    await userEvent.type(input, "临时标签");
    await waitFor(() => expect(screen.getByRole("status")).toHaveAttribute("data-state", "zero"));
    expect(rows()).toHaveLength(0);
  });

  it("空备注空标签不产生条目；同一会话备注与标签同时命中只出一行", async () => {
    setSessionNote(SOURCE_NOTE_PATH, { note: "", tags: [] });
    const first = renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "关键词");
    await waitForRows(5);
    expect(screen.getByRole("status").textContent).toBe("5 条命中 · 已索引 5 条");
    first.unmount();

    sharedSearchIndex.clear();
    setSessionNote(SOURCE_NOTE_PATH, {
      note: "重复词 备注",
      tags: ["重复词"]
    });
    renderPalette(SOURCE_FILES);
    await userEvent.type(inputOf(), "重复词");
    const remaining = await waitForRows(1);
    expect(sourceOfRow(remaining[0])).toBe("note");
  });
});

describe("命令面板 → 保存的搜索预填（Issue #549）", () => {
  beforeEach(() => {
    sharedSearchIndex.clear();
    window.localStorage.clear();
  });

  it("initialQuery 预填查询并立即搜索，消费后回调收口", async () => {
    const bridges = createBridges(SOURCE_FILES);
    const onClose = vi.fn();
    const onReveal = vi.fn();
    const onInitialQueryHandled = vi.fn();
    const seed = { query: "关键词", nonce: 1 };

    const { rerender } = render(
      <BridgesProvider bridges={bridges}>
        <SearchPalette open={false} onClose={onClose} onReveal={onReveal} />
      </BridgesProvider>
    );
    rerender(
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open
          onClose={onClose}
          onReveal={onReveal}
          initialQuery={seed}
          onInitialQueryHandled={onInitialQueryHandled}
        />
      </BridgesProvider>
    );

    expect(inputOf()).toHaveValue("关键词");
    expect(inputOf()).toHaveFocus();
    expect(onInitialQueryHandled).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
  });

  it("同一 nonce 不会反复覆盖用户输入；关闭后再普通打开仍清空查询", async () => {
    const bridges = createBridges(SOURCE_FILES);
    const onClose = vi.fn();
    const onReveal = vi.fn();
    const onInitialQueryHandled = vi.fn();
    const seed = { query: "关键词", nonce: 7 };

    const { rerender } = render(
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open
          onClose={onClose}
          onReveal={onReveal}
          initialQuery={seed}
          onInitialQueryHandled={onInitialQueryHandled}
        />
      </BridgesProvider>
    );
    expect(inputOf()).toHaveValue("关键词");
    expect(onInitialQueryHandled).toHaveBeenCalledTimes(1);

    // 用户继续编辑后，父层带着同一个 seed 重渲染：不得把输入拽回旧值。
    await userEvent.type(inputOf(), " 追加");
    expect(inputOf()).toHaveValue("关键词 追加");
    rerender(
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open
          onClose={onClose}
          onReveal={onReveal}
          initialQuery={{ ...seed }}
          onInitialQueryHandled={onInitialQueryHandled}
        />
      </BridgesProvider>
    );
    expect(inputOf()).toHaveValue("关键词 追加");
    expect(onInitialQueryHandled).toHaveBeenCalledTimes(1);

    // 关闭后普通打开（无 seed）：回到空查询，而不是残留上一次输入。
    rerender(
      <BridgesProvider bridges={bridges}>
        <SearchPalette open={false} onClose={onClose} onReveal={onReveal} />
      </BridgesProvider>
    );
    rerender(
      <BridgesProvider bridges={bridges}>
        <SearchPalette open onClose={onClose} onReveal={onReveal} />
      </BridgesProvider>
    );
    expect(inputOf()).toHaveValue("");
  });

  it("新 nonce 的 seed 再次打开时应用新的查询", async () => {
    const bridges = createBridges(SOURCE_FILES);
    const onInitialQueryHandled = vi.fn();
    const { rerender } = render(
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open={false}
          onClose={vi.fn()}
          onReveal={vi.fn()}
          initialQuery={{ query: "关键词", nonce: 1 }}
          onInitialQueryHandled={onInitialQueryHandled}
        />
      </BridgesProvider>
    );
    rerender(
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open
          onClose={vi.fn()}
          onReveal={vi.fn()}
          initialQuery={{ query: "关键词", nonce: 1 }}
          onInitialQueryHandled={onInitialQueryHandled}
        />
      </BridgesProvider>
    );
    expect(inputOf()).toHaveValue("关键词");
    rerender(
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open={false}
          onClose={vi.fn()}
          onReveal={vi.fn()}
          initialQuery={null}
          onInitialQueryHandled={onInitialQueryHandled}
        />
      </BridgesProvider>
    );
    rerender(
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open
          onClose={vi.fn()}
          onReveal={vi.fn()}
          initialQuery={{ query: "parser", nonce: 2 }}
          onInitialQueryHandled={onInitialQueryHandled}
        />
      </BridgesProvider>
    );
    expect(inputOf()).toHaveValue("parser");
    expect(onInitialQueryHandled).toHaveBeenCalledTimes(2);
  });
});

/**
 * Codex 会话来源（Issue #555）：来源 chip 多一档、结果行带「Codex 会话」标签、
 * 点击 / Enter 走 `onRevealCodex`；索引桥只在打开时扫描，并在扫描期间给出进度读数。
 */
describe("Codex 会话来源（Issue #555）", () => {
  const CODEX_PATH =
    "/home/tester/.codex/sessions/2026/12/01/rollout-codex-1.jsonl";

  function codexJsonl(): string {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    return [
      JSON.stringify({
        type: "session_meta",
        timestamp: at,
        payload: {
          id: "codex-session-0001",
          session_id: "codex-session-0001",
          timestamp: at,
          cwd: "/repo/codex-demo"
        }
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: at,
        payload: { model: "gpt-5-codex", effort: "medium", cwd: "/repo/codex-demo" }
      }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: at,
        payload: {
          usage: {
            input_tokens: 1_000,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 100
          }
        }
      })
    ].join("\n");
  }

  const CODEX_FILES = {
    ...FILES,
    [CODEX_PATH]: codexJsonl()
  };

  beforeEach(() => {
    sharedSearchIndex.clear();
    window.localStorage.clear();
  });

  it("来源过滤多一档「Codex 会话」：只选它时只剩 Codex 命中", async () => {
    renderPalette(CODEX_FILES);
    await userEvent.type(inputOf(), "codex-demo");
    const row = await screen.findByRole("button", { name: /^Codex 会话：/ });
    expect(row.querySelector("[data-probe='search-source']")).toHaveTextContent("Codex 会话");
    expect(row.querySelector("[data-probe='search-snippet']")).toHaveTextContent(
      "项目：codex-demo"
    );
    expect(row.querySelector("[data-probe='search-snippet']")).toHaveTextContent(
      "模型：gpt-5-codex"
    );
    // 路径不进匹配面 / 片段。
    expect(row.textContent).not.toContain("/home/tester");
    expect(row.textContent).not.toContain(".jsonl");

    await userEvent.click(chipOf("全部"));
    await waitFor(() => expect(rows()).toHaveLength(0));
    await userEvent.click(chipOf("Codex 会话"));
    const remaining = await waitForRows(1);
    expect(
      remaining[0].querySelector("[data-probe='search-source']")!.getAttribute("data-source")
    ).toBe("codex");
    expect(chipOf("Codex 会话")).toHaveAttribute("aria-pressed", "true");
    expect(chipOf("我")).toHaveAttribute("aria-pressed", "false");
  });

  it("点击 Codex 命中行调用 onRevealCodex 并关闭，不走 Claude 的 onReveal", async () => {
    const onReveal = vi.fn();
    const onRevealCodex = vi.fn();
    const { onClose } = renderPalette(CODEX_FILES, { onReveal, onRevealCodex });
    await userEvent.type(inputOf(), "codex-demo");
    const row = await screen.findByRole("button", { name: /^Codex 会话：/ });

    await userEvent.click(row);
    expect(onRevealCodex).toHaveBeenCalledWith(CODEX_PATH);
    expect(onReveal).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    // 选择 Codex 命中同样记入搜索历史（Issue #571）。
    expect(
      JSON.parse(window.localStorage.getItem("cca-search-history-v1") ?? "[]")[0]?.query
    ).toBe("codex-demo");
  });

  it("键盘 Enter 命中 Codex 行同样调用 onRevealCodex", async () => {
    const onReveal = vi.fn();
    const onRevealCodex = vi.fn();
    const { onClose } = renderPalette(CODEX_FILES, { onReveal, onRevealCodex });
    const input = inputOf();
    await userEvent.type(input, "gpt-5-codex");
    await screen.findByRole("button", { name: /^Codex 会话：/ });
    input.focus();
    await userEvent.keyboard("{Enter}");
    expect(onRevealCodex).toHaveBeenCalledWith(CODEX_PATH);
    expect(onReveal).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("`codex:` 前缀只清到 Codex 这一档", async () => {
    renderPalette(CODEX_FILES);
    const input = inputOf();
    await userEvent.type(input, "codex:codex-demo");
    expect(input).toHaveValue("codex-demo");
    const remaining = await waitForRows(1);
    expect(
      remaining[0].querySelector("[data-probe='search-source']")!.getAttribute("data-source")
    ).toBe("codex");
    expect(chipOf("Codex 会话")).toHaveAttribute("aria-pressed", "true");
    expect(chipOf("助手")).toHaveAttribute("aria-pressed", "false");
  });

  it("索引桥只在打开时扫描；扫描期间显示进度读数，关闭后不再扫描", async () => {
    const content = codexJsonl();
    const bridges = createBridges({ ...FILES, [CODEX_PATH]: content });
    let releaseCodex!: (value: string) => void;
    const gate = new Promise<string>((resolve) => {
      releaseCodex = resolve;
    });
    const readTextMock = bridges.fs.readText as unknown as {
      getMockImplementation: () => ((path: string) => Promise<string>) | undefined;
      mockImplementation: (fn: (path: string) => Promise<string>) => void;
    };
    const originalReadText = readTextMock.getMockImplementation()!;
    readTextMock.mockImplementation((path: string) =>
      path === CODEX_PATH ? gate : originalReadText(path)
    );
    const readDirMock = bridges.fs.readDir as unknown as {
      mock: { calls: unknown[][] };
    };
    const codexDirCalls = () =>
      readDirMock.mock.calls.filter(([path]) => String(path).includes(".codex")).length;

    const onClose = vi.fn();
    const onReveal = vi.fn();
    const onRevealCodex = vi.fn();
    const renderWithOpen = (open: boolean) => (
      <BridgesProvider bridges={bridges}>
        <SearchPalette
          open={open}
          onClose={onClose}
          onReveal={onReveal}
          onRevealCodex={onRevealCodex}
        />
      </BridgesProvider>
    );

    const { rerender } = render(renderWithOpen(false));
    await act(async () => {
      await Promise.resolve();
    });
    expect(codexDirCalls()).toBe(0);

    rerender(renderWithOpen(true));
    expect(await screen.findByText("Codex 会话 0/1")).toBeInTheDocument();

    await act(async () => {
      releaseCodex(content);
      await gate;
    });
    await waitFor(() =>
      expect(document.querySelector('[data-probe="search-codex-status"]')).toBeNull()
    );
    const callsWhileOpen = codexDirCalls();
    expect(callsWhileOpen).toBeGreaterThan(0);

    rerender(renderWithOpen(false));
    await act(async () => {
      await Promise.resolve();
    });
    expect(codexDirCalls()).toBe(callsWhileOpen);
  });
});
